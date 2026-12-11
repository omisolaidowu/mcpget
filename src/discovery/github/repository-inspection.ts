import { parse } from "smol-toml";
import type { CandidateClassification } from "../../models/server-candidate.js";
import {
  discoverGitHubInstallationMethods,
  type GitHubInstallationMethod,
} from "./installation-methods.js";
import { GitHubApiClient, GitHubApiError } from "./github-api-client.js";
import {
  classifyGitHubRepository,
  findServerImplementationPaths,
  type GitHubRepositoryFile,
} from "./repository-classifier.js";
import {
  parseGitHubRepository,
  resolveGitHubRepository,
  type ResolvedGitHubRepository,
  type SelectedReference,
} from "./repository-resolver.js";

type Confidence = "declared" | "heuristic";
interface Detection {
  value: string;
  source: string;
  confidence: Confidence;
}

export interface GitHubInspectionReport {
  schemaVersion: 1;
  mode: "github-repository-inspection";
  repository: ResolvedGitHubRepository["repository"];
  selectedReference: SelectedReference;
  commitSha: string;
  latestRelease?: ResolvedGitHubRepository["latestRelease"];
  classification: CandidateClassification;
  serverImplementationPaths?: string[];
  pythonPackageDataPaths?: string[];
  inspection: {
    filesInspected: string[];
    fileLimit: number;
    maxFileBytes: number;
    treeComplete: boolean;
    treeListingComplete: boolean;
    omittedFiles: number;
    unreadableFiles: string[];
    omittedFilePaths?: string[];
    pythonComponentScope?: {
      excludedFiles: string[];
      relevantFilesComplete: true;
    };
  };
  components: Detection[];
  runtimes: Detection[];
  packageManagers: Detection[];
  packages: Detection[];
  entryPoints: Detection[];
  entryPointTargets: Array<{ name: string; target: string; source: string }>;
  environmentVariables: Array<Detection & { required: "unknown" }>;
  transports: Detection[];
  deploymentMethods: Detection[];
  installationMethods?: GitHubInstallationMethod[];
  profiles: string[];
  prerequisites: Detection[];
  securityWarnings: string[];
  missingInformation: string[];
  manualSteps: string[];
  plan: {
    status: "preview-only";
    filesOrPackages: Detection[];
    targetClients: "not selected";
    configurationChanges: string[];
    commands: Array<{
      command: string;
      status: "illustrative; not approved or executed";
    }>;
    externalRequirements: Detection[];
    manualActions: string[];
    approvals: string[];
    risks: string[];
  };
  safety: {
    repositoryCodeExecuted: false;
    installationPerformed: false;
    configurationModified: false;
  };
}

const FILE_LIMIT = 24;
const FILE_BYTES = 256_000;
interface TreeFile {
  path: string;
  regular: boolean;
}

export async function inspectGitHubRepository(
  input: string,
  selection?: SelectedReference,
  client: GitHubApiClient = new GitHubApiClient({ maxFileBytes: FILE_BYTES }),
): Promise<GitHubInspectionReport> {
  const identity = parseGitHubRepository(input);
  const resolved = await resolveGitHubRepository(client, identity, selection);
  const {
    files,
    treeComplete,
    treeListingComplete,
    omittedFiles,
    unreadableFiles,
    missing,
    treeFiles,
    omittedFilePaths,
  } = await retrieveFiles(client, resolved);
  return analyzeRepository(
    resolved,
    files,
    treeComplete,
    treeListingComplete,
    omittedFiles,
    unreadableFiles,
    missing,
    treeFiles,
    omittedFilePaths,
  );
}

async function retrieveFiles(
  client: GitHubApiClient,
  resolved: ResolvedGitHubRepository,
): Promise<{
  files: GitHubRepositoryFile[];
  treeComplete: boolean;
  treeListingComplete: boolean;
  omittedFiles: number;
  unreadableFiles: string[];
  missing: string[];
  treeFiles?: TreeFile[];
  omittedFilePaths: string[];
}> {
  const { owner, name } = resolved.repository;
  const url = new URL(
    `${client.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/trees/${resolved.commitSha}`,
  );
  url.searchParams.set("recursive", "1");
  let response: unknown;
  try {
    response = await client.getJson(url, true);
  } catch (error) {
    if (
      error instanceof GitHubApiError &&
      error.reason === "response_too_large"
    )
      return {
        files: [],
        treeComplete: false,
        treeListingComplete: false,
        omittedFiles: 0,
        unreadableFiles: [],
        omittedFilePaths: [],
        missing: ["Repository tree exceeded the API response size limit."],
      };
    throw error;
  }
  if (response === undefined)
    return {
      files: [],
      treeComplete: false,
      treeListingComplete: false,
      omittedFiles: 0,
      unreadableFiles: [],
      omittedFilePaths: [],
      missing: ["Repository tree was unavailable."],
    };
  if (
    !isRecord(response) ||
    !Array.isArray(response.tree) ||
    typeof response.truncated !== "boolean"
  )
    throw new GitHubApiError(
      "GitHub repository tree response is malformed.",
      "invalid_response",
    );

  const entries = response.tree.flatMap(
    (entry): Array<{ path: string; regular: boolean }> => {
      if (
        !isRecord(entry) ||
        entry.type !== "blob" ||
        typeof entry.path !== "string" ||
        !safePath(entry.path) ||
        filePriority(entry.path) === undefined
      )
        return [];
      return [
        {
          path: entry.path,
          regular: ["100644", "100755"].includes(String(entry.mode)),
        },
      ];
    },
  );
  entries.sort(
    (a, b) =>
      (filePriority(a.path) ?? 99) - (filePriority(b.path) ?? 99) ||
      a.path.localeCompare(b.path, "en"),
  );
  const selected = entries.slice(0, FILE_LIMIT);
  const treeFiles: TreeFile[] | undefined =
    !response.truncated &&
    response.tree.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.path === "string" &&
        safePath(entry.path) &&
        ((entry.type === "tree" && String(entry.mode) === "040000") ||
          (entry.type === "blob" &&
            ["100644", "100755"].includes(String(entry.mode)))),
    )
      ? response.tree
          .filter((entry): entry is Record<string, unknown> => isRecord(entry))
          .filter((entry) => entry.type === "blob")
          .map((entry) => ({ path: String(entry.path), regular: true }))
      : undefined;
  const missing: string[] = [];
  if (response.truncated)
    missing.push("GitHub returned a truncated repository tree.");
  if (entries.length > FILE_LIMIT)
    missing.push(`Inspection was limited to ${FILE_LIMIT} relevant files.`);
  const files: GitHubRepositoryFile[] = [];
  const unreadableFiles: string[] = [];
  for (const { path, regular } of selected) {
    if (!regular) {
      unreadableFiles.push(path);
      missing.push(`File is a symlink or has an unsupported mode: ${path}`);
      continue;
    }
    const raw = new URL(
      `${client.rawBaseUrl}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${resolved.commitSha}/${path.split("/").map(encodeURIComponent).join("/")}`,
    );
    const content = await client.getText(raw);
    if (content === undefined) {
      unreadableFiles.push(path);
      missing.push(
        `File unavailable, invalid UTF-8, or over the size limit: ${path}`,
      );
    } else files.push({ path, content });
  }
  return {
    files,
    treeComplete:
      !response.truncated &&
      entries.length <= FILE_LIMIT &&
      files.length === selected.length,
    treeListingComplete: !response.truncated,
    omittedFiles: Math.max(0, entries.length - FILE_LIMIT),
    unreadableFiles,
    missing,
    ...(treeFiles ? { treeFiles } : {}),
    omittedFilePaths: entries.slice(FILE_LIMIT).map((entry) => entry.path),
  };
}

function analyzeRepository(
  resolved: ResolvedGitHubRepository,
  files: GitHubRepositoryFile[],
  treeComplete: boolean,
  treeListingComplete: boolean,
  omittedFiles: number,
  unreadableFiles: string[],
  missing: string[],
  treeFiles: TreeFile[] | undefined,
  omittedFilePaths: string[],
): GitHubInspectionReport {
  const classification = classifyGitHubRepository({
    ...(resolved.description ? { description: resolved.description } : {}),
    topics: resolved.topics,
    files,
    treeAvailable: treeComplete,
  });
  const components: Detection[] = [];
  const runtimes: Detection[] = [];
  const packageManagers: Detection[] = [];
  const packages: Detection[] = [];
  const entryPoints: Detection[] = [];
  const entryPointTargets: Array<{
    name: string;
    target: string;
    source: string;
  }> = [];
  const pythonPackageDataPaths: string[] = [];
  const environmentVariables: Array<Detection & { required: "unknown" }> = [];
  const transports: Detection[] = [];
  const deploymentMethods: Detection[] = [];
  const prerequisites: Detection[] = [];
  const warnings = new Set<string>([
    "Repository contents are untrusted; detected metadata and code have not been executed or security audited.",
  ]);
  const manualSteps = new Set<string>();
  const profiles = new Set<string>();
  let python = false;
  let node = false;
  let container = false;
  let addon = false;

  for (const path of unreadableFiles) {
    if (
      !isNonProductionPath(path) &&
      isAddonPath(path) &&
      files.some(
        (file) =>
          /^readme(?:\.[^/]+)?$/i.test(basename(file.path)) &&
          documentsAddonPath(file.content, path),
      )
    ) {
      addon = true;
      addDetection(components, {
        value: "Application addon or extension",
        source: path,
        confidence: "heuristic",
      });
      manualSteps.add(
        "Review and install the application addon or extension separately.",
      );
      const application =
        /^([a-z][a-z0-9-]{1,39})[_-](?:addon|extension)\./i.exec(
          basename(path),
        )?.[1];
      if (application && !/^(?:install|setup|server|mcp)$/i.test(application))
        addDetection(prerequisites, {
          value: `External application: ${application}`,
          source: path,
          confidence: "heuristic",
        });
    }
  }
  for (const file of files) {
    const name = basename(file.path).toLowerCase();
    const add = (
      list: Detection[],
      value: string,
      confidence: Confidence = "declared",
    ) => addDetection(list, { value, source: file.path, confidence });
    if (name === "pyproject.toml") {
      python = true;
      add(components, "Python package");
      add(runtimes, "Python");
      add(deploymentMethods, "Python package");
      try {
        const parsed = parse(file.content, { unsafeKeyBehaviour: "throw" });
        const project = isRecord(parsed.project) ? parsed.project : undefined;
        if (file.path === "pyproject.toml")
          pythonPackageDataPaths.push(...exactPythonPackageDataPaths(parsed));
        if (project) {
          if (safePackage(project.name)) add(packages, `pypi:${project.name}`);
          if (safeVersion(project.version))
            add(packages, `Python package version: ${project.version}`);
          if (safeVersion(project["requires-python"]))
            add(runtimes, `Python ${project["requires-python"]}`);
          if (isRecord(project.scripts))
            for (const [key, value] of Object.entries(project.scripts))
              if (safeName(key)) {
                add(entryPoints, key);
                if (
                  typeof value === "string" &&
                  /^[A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_.]*$/.test(
                    value,
                  )
                )
                  entryPointTargets.push({
                    name: key,
                    target: value,
                    source: file.path,
                  });
              }
        }
      } catch {
        missing.push(`Malformed Python manifest: ${file.path}`);
      }
    } else if (name === "package.json") {
      node = true;
      add(components, "Node.js package");
      add(runtimes, "Node.js");
      add(deploymentMethods, "Node.js package");
      try {
        const manifest: unknown = JSON.parse(file.content);
        if (!isRecord(manifest)) throw new Error("Not an object");
        if (
          isRecord(manifest.engines) &&
          typeof manifest.engines.vscode === "string" &&
          (isRecord(manifest.contributes) ||
            Array.isArray(manifest.activationEvents))
        ) {
          add(components, "IDE integration or extension");
          manualSteps.add(
            "Review the IDE extension and install it separately if required.",
          );
        }
        if (safePackage(manifest.name)) add(packages, `npm:${manifest.name}`);
        if (safeVersion(manifest.version))
          add(packages, `Node.js package version: ${manifest.version}`);
        if (isRecord(manifest.engines) && safeVersion(manifest.engines.node))
          add(runtimes, `Node.js ${manifest.engines.node}`);
        if (typeof manifest.bin === "string" && safeName(manifest.name)) {
          add(entryPoints, manifest.name);
          const target = safeEntryTarget(manifest.bin);
          if (target)
            entryPointTargets.push({
              name: manifest.name.split("/").at(-1)!,
              target,
              source: file.path,
            });
        }
        if (isRecord(manifest.bin))
          for (const [key, value] of Object.entries(manifest.bin))
            if (safeName(key)) {
              add(entryPoints, key);
              const target = safeEntryTarget(value);
              if (target)
                entryPointTargets.push({
                  name: key,
                  target,
                  source: file.path,
                });
            }
        const scripts = manifest.scripts;
        if (
          isRecord(scripts) &&
          ["preinstall", "install", "postinstall", "prepare"].some(
            (key) => key in scripts,
          )
        )
          warnings.add(
            "Node package lifecycle scripts are declared and may run during installation.",
          );
      } catch {
        missing.push(`Malformed Node.js manifest: ${file.path}`);
      }
    } else if (name === "requirements.txt") {
      python = true;
      add(runtimes, "Python");
      add(packageManagers, "pip", "heuristic");
      add(components, "Python dependency requirements");
      add(deploymentMethods, "Python package", "heuristic");
    } else if (name === "uv.lock") add(packageManagers, "uv");
    else if (name === "poetry.lock") add(packageManagers, "Poetry");
    else if (name === "pdm.lock") add(packageManagers, "PDM");
    else if (name === "pipfile.lock") add(packageManagers, "Pipenv");
    else if (name === "package-lock.json") add(packageManagers, "npm");
    else if (name === "pnpm-lock.yaml") add(packageManagers, "pnpm");
    else if (name === "yarn.lock") add(packageManagers, "Yarn");
    else if (name === "bun.lock" || name === "bun.lockb")
      add(packageManagers, "Bun");
    else if (name === "dockerfile" || /^dockerfile\.[a-z0-9._-]+$/.test(name)) {
      container = true;
      add(components, "Container image");
      add(prerequisites, "Docker-compatible container runtime");
      add(deploymentMethods, "Container");
    } else if (/^(?:docker-)?compose(?:\.[a-z0-9_-]+)?\.ya?ml$/.test(name)) {
      container = true;
      add(components, "Container orchestration");
      add(prerequisites, "Docker Compose or compatible tool");
      add(deploymentMethods, "Container");
    }

    if (/^(?:mcp|\.mcp|server)\.(?:json|ya?ml)$/.test(name))
      add(components, "MCP manifest or configuration");
    if (/^(?:install|setup|bootstrap)(?:\.[a-z0-9]+)$/.test(name)) {
      add(components, "Installation script");
      warnings.add(
        "Repository installation scripts require manual security review and are not executed.",
      );
      manualSteps.add(
        "Review repository installation scripts before considering execution.",
      );
    }
    if (
      !isNonProductionPath(file.path) &&
      /\.py$/i.test(name) &&
      !/^(?:install|setup|bootstrap)\.py$/i.test(name) &&
      hasAddonImplementation(file.content)
    ) {
      addon = true;
      add(components, "Application addon or extension", "heuristic");
      manualSteps.add(
        "Review and install the application addon or extension separately.",
      );
      const application =
        /^([a-z][a-z0-9-]{1,39})[_-](?:addon|extension)\./i.exec(name)?.[1];
      if (application && !/^(?:install|setup|server|mcp)$/i.test(application))
        add(prerequisites, `External application: ${application}`, "heuristic");
    }
    if (/^readme(?:\.[^/]+)?$/i.test(name)) {
      for (const match of file.content.matchAll(
        /\b([A-Z][A-Za-z0-9-]{1,39})\s+(?:add-?on|extension)\b/g,
      )) {
        if (!/^(?:Application|An|The|MCP|IDE)$/i.test(match[1]!))
          add(prerequisites, `External application: ${match[1]!}`, "heuristic");
      }
    }
    if (
      /curl\b[^\n|]{0,300}\|\s*(?:ba)?sh\b|wget\b[^\n|]{0,300}\|\s*(?:ba)?sh\b/i.test(
        file.content,
      )
    )
      warnings.add(
        "A download-to-shell pattern was detected; do not run it without review.",
      );
    for (const match of file.content.matchAll(
      /(?:process\.env\.|os\.environ\s*\[\s*["']|os\.(?:getenv|environ\.get)\s*\(\s*["'])([A-Z][A-Z0-9_]{2,79})/g,
    ))
      addDetection(environmentVariables, {
        value: match[1]!,
        source: file.path,
        confidence: "heuristic",
        required: "unknown",
      });
    if (/\bstdio\b/i.test(file.content)) add(transports, "stdio", "heuristic");
    if (/\bstreamable[-_ ]http\b/i.test(file.content))
      add(transports, "streamable HTTP", "heuristic");
    if (/\b(?:sse|server.sent.events)\b/i.test(file.content))
      add(transports, "SSE", "heuristic");
  }
  if (resolved.repository.language)
    addDetection(runtimes, {
      value: `Primary language: ${resolved.repository.language}`,
      source: "GitHub repository metadata",
      confidence: "declared",
    });
  if (python) profiles.add("Standard Python");
  if (node) profiles.add("Standard Node.js");
  if (container) profiles.add("Containerized");
  if ((python && node) || (addon && (python || node || container)))
    profiles.add("Multi-component");
  if (addon || manualSteps.size) profiles.add("Manual-assisted");
  if (!profiles.size) {
    profiles.add("Unknown or unsupported");
    manualSteps.add(
      "Determine the server's installation requirements manually; no supported installation profile was identified.",
    );
  }
  if (addon) {
    manualSteps.add(
      "Start and configure the external application and its integration service if required.",
    );
    missing.push(
      "External application version and integration-service requirements require manual verification.",
    );
  }
  if (
    classification.classification === "confirmed MCP server" ||
    classification.classification === "likely MCP server"
  )
    addDetection(components, {
      value: "MCP server",
      source: "Static implementation classification",
      confidence: "heuristic",
    });
  if (!files.some((file) => /^readme(?:\.[^/]+)?$/i.test(basename(file.path))))
    missing.push("README is missing or could not be read.");
  if (!entryPoints.length)
    missing.push("A package executable entry point was not identified.");
  if (!environmentVariables.length)
    missing.push("Required environment variables could not be determined.");
  missing.push(
    "Environment variable requiredness, transport settings, and runtime compatibility require manual verification.",
  );
  if (
    python &&
    !packageManagers.some((item) => item.value === "pip" || item.value === "uv")
  )
    addDetection(packageManagers, {
      value: "pip",
      source: "Python package metadata",
      confidence: "heuristic",
    });
  if (
    node &&
    !packageManagers.some(
      (item) => item.value === "npm" || item.value === "pnpm",
    )
  )
    addDetection(packageManagers, {
      value: "npm",
      source: "Node.js package metadata",
      confidence: "heuristic",
    });

  const risks = [...warnings];
  const manualActions = [...manualSteps];
  const pythonComponentScope = assessPythonComponentScope(
    files,
    treeFiles,
    omittedFilePaths,
    unreadableFiles,
    components,
    entryPointTargets,
  );
  const installationMethods = discoverGitHubInstallationMethods(
    files,
    resolved.commitSha,
  );
  if (installationMethods.length === 40)
    missing.push(
      "Installation-method discovery reached its limit; additional documented methods may be omitted.",
    );
  return {
    schemaVersion: 1,
    mode: "github-repository-inspection",
    repository: resolved.repository,
    selectedReference: resolved.selectedReference,
    commitSha: resolved.commitSha,
    ...(resolved.latestRelease
      ? { latestRelease: resolved.latestRelease }
      : {}),
    classification,
    serverImplementationPaths: findServerImplementationPaths(files),
    ...(pythonPackageDataPaths.length
      ? { pythonPackageDataPaths: [...new Set(pythonPackageDataPaths)] }
      : {}),
    inspection: {
      filesInspected: files.map((file) => file.path),
      fileLimit: FILE_LIMIT,
      maxFileBytes: FILE_BYTES,
      treeComplete,
      treeListingComplete,
      omittedFiles,
      unreadableFiles,
      ...(omittedFilePaths.length ? { omittedFilePaths } : {}),
      ...(pythonComponentScope ? { pythonComponentScope } : {}),
    },
    components,
    runtimes,
    packageManagers,
    packages,
    entryPoints,
    entryPointTargets,
    environmentVariables,
    transports,
    deploymentMethods,
    installationMethods,
    profiles: [...profiles],
    prerequisites,
    securityWarnings: risks,
    missingInformation: [
      ...new Set([...classification.missingInformation, ...missing]),
    ],
    manualSteps: manualActions,
    plan: {
      status: "preview-only",
      filesOrPackages: [
        {
          value: `Repository source pinned to ${resolved.commitSha}`,
          source: "GitHub commit resolution",
          confidence: "declared",
        },
        ...packages,
        ...components.filter((item) =>
          /addon|extension|Container/.test(item.value),
        ),
      ],
      targetClients: "not selected",
      configurationChanges: [
        "A selected MCP client may require a server entry; no client or configuration has been selected.",
      ],
      commands: [
        ...(python
          ? [
              {
                command: "python -m pip install .",
                status: "illustrative; not approved or executed" as const,
              },
            ]
          : []),
        ...(node
          ? [
              {
                command: "npm install",
                status: "illustrative; not approved or executed" as const,
              },
            ]
          : []),
        ...(container
          ? [
              {
                command: "docker build .",
                status: "illustrative; not approved or executed" as const,
              },
            ]
          : []),
      ],
      externalRequirements: prerequisites,
      manualActions,
      approvals: [
        "Review the pinned source, dependencies, commands, target client, configuration and security risks before any installation.",
      ],
      risks,
    },
    safety: {
      repositoryCodeExecuted: false,
      installationPerformed: false,
      configurationModified: false,
    },
  };
}

function assessPythonComponentScope(
  files: GitHubRepositoryFile[],
  treeFiles: TreeFile[] | undefined,
  omittedFilePaths: string[],
  unreadableFiles: string[],
  components: Detection[],
  entryPoints: GitHubInspectionReport["entryPointTargets"],
): GitHubInspectionReport["inspection"]["pythonComponentScope"] {
  if (!treeFiles || (!omittedFilePaths.length && !unreadableFiles.length))
    return undefined;
  const manifest = files.find((file) => file.path === "pyproject.toml");
  if (!manifest) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = parse(manifest.content, { unsafeKeyBehaviour: "throw" });
  } catch {
    return undefined;
  }
  const build = isRecord(parsed["build-system"])
    ? parsed["build-system"]
    : undefined;
  const project = isRecord(parsed.project) ? parsed.project : undefined;
  const tool = isRecord(parsed.tool) ? parsed.tool : undefined;
  const setuptools =
    tool && isRecord(tool.setuptools) ? tool.setuptools : undefined;
  if (
    !build ||
    build["build-backend"] !== "setuptools.build_meta" ||
    Object.keys(build).some(
      (key) => !["requires", "build-backend"].includes(key),
    ) ||
    !Array.isArray(build.requires) ||
    !build.requires.some(
      (requirement) =>
        typeof requirement === "string" &&
        /^setuptools(?:[<>=!~,\s0-9.*]+)?$/i.test(requirement),
    ) ||
    !build.requires.every(
      (requirement) =>
        typeof requirement === "string" &&
        /^(?:setuptools|wheel)(?:[<>=!~,\s0-9.*]+)?$/i.test(requirement),
    ) ||
    !project ||
    "dynamic" in project ||
    "optional-dependencies" in project ||
    "license-files" in project ||
    "entry-points" in project ||
    "gui-scripts" in project ||
    !setuptools ||
    Object.keys(setuptools).some(
      (key) =>
        ![
          "package-dir",
          "packages",
          "include-package-data",
          "package-data",
        ].includes(key),
    ) ||
    setuptools["include-package-data"] !== false ||
    !isRecord(setuptools["package-dir"]) ||
    Object.keys(setuptools["package-dir"]).some((key) => key !== "") ||
    typeof setuptools["package-dir"][""] !== "string" ||
    !safePath(setuptools["package-dir"][""]) ||
    !Array.isArray(setuptools.packages) ||
    !setuptools.packages.length ||
    !setuptools.packages.every(
      (name) =>
        typeof name === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(name),
    )
  )
    return undefined;
  if (
    project.dependencies !== undefined &&
    (!Array.isArray(project.dependencies) ||
      !project.dependencies.every(
        (dependency) =>
          typeof dependency === "string" &&
          /^[A-Za-z0-9_.-]+(?:\[[A-Za-z0-9_,.-]+\])?\s*(?:[<>=!~,\s0-9.*]+)?$/.test(
            dependency,
          ),
      ))
  )
    return undefined;
  const data = setuptools["package-data"];
  if (
    data !== undefined &&
    (!isRecord(data) ||
      !Object.values(data).every(
        (patterns) =>
          Array.isArray(patterns) &&
          patterns.every(
            (pattern) =>
              typeof pattern === "string" &&
              /^[A-Za-z0-9_./*?+-]+$/.test(pattern) &&
              pattern
                .split("/")
                .every((part) => part !== "" && part !== "." && part !== ".."),
          ),
      ))
  )
    return undefined;
  const inspected = new Set(files.map((file) => file.path));
  const metadataFiles = [
    ...(typeof project.readme === "string" ? [project.readme] : []),
    ...(isRecord(project.license) && typeof project.license.file === "string"
      ? [project.license.file]
      : []),
  ];
  if (
    (project.readme !== undefined && typeof project.readme !== "string") ||
    metadataFiles.some((path) => !safePath(path) || !inspected.has(path)) ||
    treeFiles.some((file) =>
      /^(?:setup\.py|setup\.cfg|manifest\.in)$/i.test(file.path),
    )
  )
    return undefined;
  const root = setuptools["package-dir"][""];
  const packages = setuptools.packages as string[];
  const roots = packages.map((name) => `${root}/${name.replace(/\./g, "/")}/`);
  const targets = entryPoints.filter(
    (entry) => entry.source === "pyproject.toml",
  );
  if (
    targets.length !== 1 ||
    !packages.some(
      (name) =>
        targets[0]!.target.split(":")[0] === name ||
        targets[0]!.target.startsWith(`${name}.`),
    )
  )
    return undefined;
  const modulePath = `${root}/${targets[0]!.target.split(":")[0]!.replace(/\./g, "/")}`;
  if (
    !inspected.has(`${modulePath}.py`) &&
    !inspected.has(`${modulePath}/__init__.py`)
  )
    return undefined;
  const addons = new Set(
    components
      .filter(
        (component) => component.value === "Application addon or extension",
      )
      .map((component) => component.source),
  );
  const excludedFiles: string[] = [];
  for (const file of treeFiles) {
    if (inspected.has(file.path)) continue;
    if (
      roots.some((rootPath) => file.path.startsWith(rootPath)) ||
      metadataFiles.includes(file.path) ||
      (!/^(?:tests?|docs?|documentation|examples?)\//i.test(file.path) &&
        !addons.has(file.path))
    )
      return undefined;
    excludedFiles.push(file.path);
  }
  const excludedTokens = new Set(
    excludedFiles.flatMap((path) =>
      path
        .split(/[/.]/)
        .filter((part) => /^[A-Za-z_][A-Za-z0-9_]{2,}$/.test(part))
        .map((part) => part.toLowerCase()),
    ),
  );
  const sourceFiles = files.filter(
    (file) =>
      roots.some((rootPath) => file.path.startsWith(rootPath)) &&
      file.path.endsWith(".py"),
  );
  if (
    sourceFiles.some((file) => {
      if (
        /\b(?:__import__|__builtins__|builtins|importlib|runpy|eval|exec|compile|open|pathlib|pkg_resources|getattr|globals|locals|vars|subprocess|multiprocessing|ctypes|shutil)\b|\bsys\s*\.\s*path\b|\bos\s*\.\s*path\b/.test(
          file.content,
        )
      )
        return true;
      for (const match of file.content.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g))
        if (excludedTokens.has(match[0].toLowerCase())) return true;
      return false;
    })
  )
    return undefined;
  if (
    [...omittedFilePaths, ...unreadableFiles].some(
      (path) => !excludedFiles.includes(path),
    )
  )
    return undefined;
  return { excludedFiles, relevantFilesComplete: true };
}

function filePriority(path: string): number | undefined {
  const name = basename(path).toLowerCase();
  if (isNonProductionPath(path) && /\.(?:py|[cm]?[jt]sx?)$/i.test(name))
    return 7;
  if (/^readme(?:\.[a-z0-9]+)?$/.test(name)) return path.includes("/") ? 3 : 0;
  if (/^(?:install(?:ation)?|setup)\.md$/i.test(name)) return 3;
  if (
    /^(?:pyproject\.toml|package\.json|mcp\.json|\.mcp\.json|mcp\.ya?ml|server\.json)$/.test(
      name,
    )
  )
    return 1;
  if (
    /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|pdm\.lock|pipfile\.lock|requirements(?:\.lock|\.txt)|dockerfile(?:\.[a-z0-9._-]+)?|(?:docker-)?compose(?:\.[a-z0-9_-]+)?\.ya?ml)$/.test(
      name,
    )
  )
    return 2;
  if (/^(?:install|setup|bootstrap)\.[a-z0-9]+$/.test(name)) return 3;
  if (isAddonPath(path)) return 4;
  if (/^(?:server|main|index)\.(?:py|[cm]?[jt]sx?)$/i.test(name)) return 5;
  if (/\.(?:py|[cm]?[jt]sx?)$/i.test(name)) return 6;
  return undefined;
}

function isAddonPath(path: string): boolean {
  return (
    /(?:^|[/_.-])(?:addons?|extensions?)(?:[/_.-]|$)/i.test(path) &&
    /\.(?:py|[cm]?[jt]sx?)$/i.test(path)
  );
}

function isNonProductionPath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  const name = parts[parts.length - 1] ?? "";
  return (
    parts
      .slice(0, -1)
      .some((part) =>
        [
          "test",
          "tests",
          "__tests__",
          "examples",
          "example",
          "docs",
          "documentation",
        ].includes(part),
      ) ||
    /^(?:test_|.+_test\.)/.test(name) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)
  );
}

function hasAddonImplementation(content: string): boolean {
  return (
    /\bdef\s+register\s*\(/.test(content) &&
    /\b(?:register_class|unregister_class)\s*\(/.test(content)
  );
}

function documentsAddonPath(content: string, path: string): boolean {
  const index = content.indexOf(path);
  return (
    index >= 0 &&
    /\b(?:add-?on|extension)\b/i.test(
      content.slice(Math.max(0, index - 120), index + path.length + 120),
    )
  );
}

function safePath(path: string): boolean {
  return (
    path.length <= 240 &&
    /^[A-Za-z0-9_./@+-]+$/.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function exactPythonPackageDataPaths(
  manifest: Record<string, unknown>,
): string[] {
  const tool = isRecord(manifest.tool) ? manifest.tool : undefined;
  const setuptools =
    tool && isRecord(tool.setuptools) ? tool.setuptools : undefined;
  if (!setuptools || !isRecord(setuptools["package-data"])) return [];
  const directories = setuptools["package-dir"];
  if (
    !isRecord(directories) ||
    Object.keys(directories).some((key) => key !== "") ||
    typeof directories[""] !== "string"
  )
    return [];
  const root = directories[""];
  if (root !== "" && !safePath(root)) return [];
  const paths: string[] = [];
  for (const [name, values] of Object.entries(setuptools["package-data"])) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(name) ||
      !Array.isArray(values)
    )
      continue;
    for (const value of values) {
      if (typeof value !== "string" || !safePath(value)) continue;
      const path = [root, name.replace(/\./g, "/"), value]
        .filter(Boolean)
        .join("/");
      if (safePath(path)) paths.push(path);
    }
  }
  return paths;
}

function basename(path: string): string {
  return path.split("/").pop() ?? "";
}

function safeName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9@_./-]{1,100}$/.test(value);
}

function safeEntryTarget(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.replace(/^(?:\.\/)+/, "");
  return safePath(path) && !path.startsWith("/") ? path : undefined;
}

function safePackage(value: unknown): value is string {
  return safeName(value);
}

function safeVersion(value: unknown): value is string {
  return (
    typeof value === "string" && /^[A-Za-z0-9 .,*<>=!~^|+-]{1,100}$/.test(value)
  );
}

function addDetection<T extends Detection>(list: T[], detection: T): void {
  if (
    !list.some(
      (item) =>
        item.value === detection.value && item.source === detection.source,
    )
  )
    list.push(detection);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
