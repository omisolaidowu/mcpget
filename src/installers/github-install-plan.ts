import { createHash } from "node:crypto";
import type { GitHubInspectionReport } from "../discovery/github/repository-inspection.js";
import type { UpstreamOperation } from "./upstream-execution.js";
import { parseGitHubRepository } from "../discovery/github/repository-resolver.js";
import {
  isPublishedPythonWheel,
  type PublishedPythonWheel,
} from "../discovery/pypi-release.js";
import {
  unverifiedComponentChecks,
  type GitHubComponentPlan,
  type GitHubComponentRelationship,
  type GitHubComponentType,
} from "../models/github-component.js";

export interface GitHubPackagePlan {
  type: "npm" | "python";
  identifier: string;
  entryPoint: string;
  entryTarget?: string;
  repositoryUrl: string;
  commitSha: string;
  declaredVersion?: string;
  publishedWheel?: PublishedPythonWheel;
}

export interface GitHubInstallPlan {
  schemaVersion: 1;
  repository: GitHubInspectionReport["repository"];
  selectedReference: GitHubInspectionReport["selectedReference"];
  commitSha: string;
  profile: "Standard Python" | "Standard Node.js" | "Manual-assisted";
  package?: GitHubPackagePlan;
  components: GitHubInspectionReport["components"];
  componentPlans: GitHubComponentPlan[];
  relationships: GitHubComponentRelationship[];
  selectedComponentId?: string;
  prerequisites: GitHubInspectionReport["prerequisites"];
  runtimes: GitHubInspectionReport["runtimes"];
  environmentVariables: GitHubInspectionReport["environmentVariables"];
  securityWarnings: string[];
  manualActions: string[];
  blockers?: string[];
  sourceChoices?: Array<{
    source: "github" | "pypi";
    available: boolean;
    status?:
      "available" | "available_with_warnings" | "unsupported" | "blocked";
    description: string;
    blockers: string[];
    warnings?: string[];
    wheel?: PublishedPythonWheel;
  }>;
  installationMethods?: GitHubInspectionReport["installationMethods"];
  upstreamOperation?: UpstreamOperation;
  missingInformation: string[];
  verification: string[];
  rollback: string[];
}

export function planGitHubInstallation(
  report: GitHubInspectionReport,
  selectedComponentId?: string,
  publishedWheel?: PublishedPythonWheel,
): GitHubInstallPlan {
  const identity = parseGitHubRepository(report.repository.url);
  if (
    identity.owner.toLowerCase() !== report.repository.owner.toLowerCase() ||
    identity.name.toLowerCase() !== report.repository.name.toLowerCase() ||
    !/^[a-f0-9]{40}$/.test(report.commitSha)
  )
    throw new Error("The GitHub inspection identity or commit SHA is invalid.");

  const python = rootPackage(report, "pyproject.toml", "pypi:");
  const node = rootPackage(report, "package.json", "npm:");
  if (
    publishedWheel &&
    (!python ||
      !python.declaredVersion ||
      !isPublishedPythonWheel(publishedWheel) ||
      publishedWheel.name.toLowerCase().replace(/[-_.]+/g, "-") !==
        python.identifier.toLowerCase().replace(/[-_.]+/g, "-") ||
      publishedWheel.version !== python.declaredVersion)
  )
    throw new Error(
      "The published wheel does not match the declared Python package identity and version.",
    );
  const serverManifests = report.components.filter(
    (component) =>
      (component.value === "Python package" ||
        component.value === "Node.js package") &&
      rootPackage(
        report,
        component.source,
        component.value === "Python package" ? "pypi:" : "npm:",
      ),
  );
  const serverIds = serverManifests.map((component) =>
    componentId(identity.url, "mcp-server", component.source),
  );
  const nestedPackageDirectories = report.components
    .filter(
      (component) =>
        (component.value === "Python package" ||
          component.value === "Node.js package") &&
        component.source.includes("/"),
    )
    .map((component) =>
      component.source.slice(0, component.source.lastIndexOf("/") + 1),
    );
  const implementationPaths = report.serverImplementationPaths;
  const nestedServerEvidence =
    nestedPackageDirectories.length > 0 &&
    (implementationPaths === undefined ||
      nestedPackageDirectories.some((directory) =>
        implementationPaths.some((path) => path.startsWith(directory)),
      ));
  if (selectedComponentId && !serverIds.includes(selectedComponentId))
    throw new Error(
      "The selected component is not an identified MCP server package.",
    );
  const selectedId =
    selectedComponentId ?? (serverIds.length === 1 ? serverIds[0] : undefined);
  const manualActions = [...report.manualSteps];
  if (
    report.prerequisites.some((item) =>
      /^External application:/i.test(item.value),
    ) &&
    !manualActions.some((action) => /external application/i.test(action))
  )
    manualActions.push(
      "Confirm the external application is available and complete its integration setup separately.",
    );
  const warnings = [...report.securityWarnings];
  const inspected = new Set(
    [
      ...report.inspection.filesInspected,
      ...report.inspection.unreadableFiles,
      ...(report.inspection.omittedFilePaths ?? []),
    ].map((path) => path.toLowerCase()),
  );
  const inspectionAdequate =
    report.inspection.treeListingComplete &&
    ((report.inspection.omittedFiles === 0 &&
      report.inspection.unreadableFiles.length === 0) ||
      (Boolean(python) &&
        !node &&
        report.inspection.pythonComponentScope?.relevantFilesComplete ===
          true));
  let selected: GitHubPackagePlan | undefined;
  let profile: GitHubInstallPlan["profile"] = "Manual-assisted";
  const blockers: string[] = [];
  if (publishedWheel && !inspectionAdequate)
    warnings.push(
      "GitHub inspection is incomplete and does not establish the published wheel's contents.",
    );
  if (
    inspectionAdequate &&
    report.inspection.pythonComponentScope?.relevantFilesComplete
  )
    warnings.push(
      "Some repository files were not inspected; the declared Python component scope excludes them. This is not a security audit.",
    );
  if (
    !["confirmed MCP server", "likely MCP server"].includes(
      report.classification.classification,
    )
  )
    blockers.push(
      "MCP server implementation evidence is insufficient for automatic installation.",
    );
  if (!inspectionAdequate && !publishedWheel)
    warnings.push(
      "Repository inspection is incomplete; installation uses the selected package's own build inputs.",
    );
  const unreadablePackageData = (report.pythonPackageDataPaths ?? []).filter(
    (path) => report.inspection.unreadableFiles.includes(path),
  );
  if (python && unreadablePackageData.length && !publishedWheel)
    warnings.push(
      `The Python server package declares unreadable package-data files: ${unreadablePackageData.join(", ")}; installation may fail if they are required.`,
    );
  if (python && node)
    blockers.push(
      "Python and Node packages are both present; the server component is ambiguous.",
    );
  if (serverIds.length > 1)
    blockers.push(
      "Multiple server packages require component-specific implementation evidence and source installation support; install manually.",
    );
  if (nestedServerEvidence)
    blockers.push(
      "Nested package server evidence is present or unavailable; root package attribution is uncertain.",
    );
  if (
    python &&
    !publishedWheel &&
    [
      "uv.lock",
      "poetry.lock",
      "pdm.lock",
      "pipfile.lock",
      "requirements.lock",
      "requirements.txt",
    ].some((path) => inspected.has(path))
  )
    warnings.push(
      "The Python lockfile or dependency requirements are not enforced by the supported GitHub installation path.",
    );
  if (
    node &&
    [
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "bun.lockb",
    ].some((path) => inspected.has(path))
  )
    warnings.push(
      "The Node lockfile is not enforced by the supported GitHub installation path.",
    );
  if (!python && !node)
    blockers.push(
      "No unambiguous root package and executable entry point were identified.",
    );
  manualActions.push(...blockers);
  if (!blockers.length && python) {
    profile = "Standard Python";
    selected = {
      type: "python",
      ...python,
      repositoryUrl: identity.url,
      commitSha: report.commitSha,
      ...(publishedWheel ? { publishedWheel } : {}),
    };
    if (publishedWheel)
      warnings.push(
        "The selected PyPI wheel is a separate artifact; its identity with the pinned GitHub revision and publisher provenance are not verified.",
        "Dependencies are resolved without the repository lockfile. Only wheels are installed; dependency versions, hashes, and transitive source URLs are not locked.",
        "Package and dependency code can execute when the server starts; managed environments are not security sandboxes.",
      );
    else
      warnings.push(
        "Installing a Python source package can execute its build backend.",
      );
  } else if (!blockers.length && node) {
    profile = "Standard Node.js";
    selected = {
      type: "npm",
      ...node,
      repositoryUrl: identity.url,
      commitSha: report.commitSha,
    };
    warnings.push(
      "npm lifecycle scripts are disabled unless explicitly approved; the MCP server itself is untrusted code.",
    );
  }
  const { componentPlans, relationships } = buildComponentPlans(
    report,
    selected,
    selectedId,
    manualActions,
  );
  if (
    selected &&
    !componentPlans.some(
      (component) =>
        component.id === selectedId &&
        component.packageIdentifier === selected.identifier &&
        component.method ===
          (selected.type === "python" ? "managed-python" : "managed-npm"),
    )
  )
    throw new Error(
      "The selected package does not match an eligible component plan.",
    );
  return {
    schemaVersion: 1,
    repository: report.repository,
    selectedReference: report.selectedReference,
    commitSha: report.commitSha,
    profile,
    ...(selected ? { package: selected } : {}),
    components: report.components,
    componentPlans,
    relationships,
    ...(selectedId ? { selectedComponentId: selectedId } : {}),
    prerequisites: report.prerequisites,
    runtimes: report.runtimes,
    environmentVariables: report.environmentVariables,
    installationMethods: report.installationMethods ?? [],
    securityWarnings: [...new Set(warnings)],
    manualActions: [...new Set(manualActions)],
    blockers,
    missingInformation: report.missingInformation,
    verification: [
      "Verify the installed package identity, version and executable.",
      "Verify the client configuration and run a bounded MCP initialization.",
      "External application and addon installation require separate verification.",
    ],
    rollback: [
      "Use the existing client configuration backup and transaction recovery.",
      "Remove an isolated managed package only after ownership and reference checks.",
    ],
  };
}

export function declaredPythonPackage(
  report: GitHubInspectionReport,
): { identifier: string; version: string } | undefined {
  const candidate = rootPackage(report, "pyproject.toml", "pypi:");
  if (
    !candidate?.declaredVersion ||
    !/^\d+(?:\.\d+){1,3}$/.test(candidate.declaredVersion)
  )
    return undefined;
  return {
    identifier: candidate.identifier,
    version: candidate.declaredVersion,
  };
}

function componentId(
  repositoryUrl: string,
  type: GitHubComponentType,
  source: string,
): string {
  return `component:${createHash("sha256")
    .update(`${repositoryUrl.toLowerCase()}|${type}|${source}`)
    .digest("hex")
    .slice(0, 24)}`;
}

function buildComponentPlans(
  report: GitHubInspectionReport,
  selected: GitHubPackagePlan | undefined,
  selectedId: string | undefined,
  manualActions: string[],
): {
  componentPlans: GitHubComponentPlan[];
  relationships: GitHubComponentRelationship[];
} {
  const componentPlans: GitHubComponentPlan[] = [];
  const relationships: GitHubComponentRelationship[] = [];
  const add = (
    type: GitHubComponentType,
    detection: GitHubInspectionReport["components"][number],
    identifier?: string,
  ): void => {
    const id = componentId(
      report.repository.url,
      type,
      type === "external-application"
        ? `${detection.source}|${detection.value}`
        : detection.source,
    );
    if (componentPlans.some((item) => item.id === id)) return;
    const automated = type === "mcp-server" && id === selectedId && selected;
    const method = automated
      ? selected.type === "python"
        ? "managed-python"
        : "managed-npm"
      : "manual";
    const dependencyFiles =
      type === "mcp-server"
        ? [
            ...report.inspection.filesInspected,
            ...report.inspection.unreadableFiles,
          ].filter((path) => {
            const directory = detection.source.includes("/")
              ? detection.source.slice(0, detection.source.lastIndexOf("/") + 1)
              : "";
            return (
              path.startsWith(directory) &&
              !path.slice(directory.length).includes("/") &&
              /^(?:uv\.lock|poetry\.lock|pdm\.lock|pipfile\.lock|requirements\.(?:lock|txt)|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i.test(
                path.slice(directory.length),
              )
            );
          })
        : [];
    componentPlans.push({
      id,
      type,
      confidence: type === "mcp-server" ? "heuristic" : detection.confidence,
      name: identifier ?? detection.value,
      source: {
        repositoryUrl: report.repository.url,
        commitSha: report.commitSha,
        path: detection.source,
      },
      evidence: [detection],
      method,
      profile: automated
        ? selected.type === "python"
          ? "Standard Python"
          : "Standard Node.js"
        : "Manual-assisted",
      eligibility: automated
        ? "Root package and executable are eligible for the existing managed installer."
        : type === "mcp-server"
          ? (manualActions.at(-1) ??
            "This package is not supported by the managed installer.")
          : "This component requires independent manual review and setup.",
      ...(identifier ? { packageIdentifier: identifier } : {}),
      runtimeRequirements:
        automated && selected.publishedWheel
          ? selected.publishedWheel.requiresPython
            ? [`Python ${selected.publishedWheel.requiresPython}`]
            : []
          : report.runtimes
              .filter((item) => item.source === detection.source)
              .map((item) => item.value),
      dependencyFiles,
      dependencyStatus: dependencyFiles.length ? "not_enforced" : "unknown",
      environmentVariables: report.environmentVariables
        .filter((item) => item.source === detection.source)
        .map((item) => item.value),
      environmentVariableRequiredness: "unknown",
      prerequisites: report.prerequisites
        .filter((item) => item.source === detection.source)
        .map((item) => item.value),
      approvals: automated
        ? selected.publishedWheel
          ? []
          : selected.type === "python"
            ? []
            : [
                "Client configuration approval; lifecycle scripts require separate approval.",
              ]
        : type === "container-deployment"
          ? [
              "A container build requires explicit user approval; MCPGet does not build it.",
            ]
          : type === "mcp-server" && detection.value === "Python package"
            ? [
                "Python source builds can execute code and require explicit user approval.",
              ]
            : type === "mcp-server" && detection.value === "Node.js package"
              ? [
                  "Package lifecycle scripts can execute code and require explicit user approval.",
                ]
              : type === "desktop-addon" || type === "ide-extension"
                ? [
                    "Application extension installation requires explicit user approval.",
                  ]
                : [],
      manualActions: automated
        ? []
        : type === "container-deployment"
          ? [
              "Review this deployment separately; it is not selected or built automatically.",
            ]
          : ["Review and configure this component manually."],
      recovery: automated
        ? [
            "Use the client backup, operation journal and managed package ownership checks.",
          ]
        : [
            "Review manual changes and follow the application's own recovery instructions.",
          ],
      status: automated ? "pending" : "manual",
      lifecycleStatus:
        type === "desktop-addon" ||
        type === "ide-extension" ||
        type === "external-application"
          ? "pending_manual_integration"
          : "unknown",
      verification: unverifiedComponentChecks(),
    });
  };
  for (const detection of report.components) {
    if (
      detection.value === "Python package" ||
      detection.value === "Node.js package"
    ) {
      const pkg = rootPackage(
        report,
        detection.source,
        detection.value === "Python package" ? "pypi:" : "npm:",
      );
      if (pkg) add("mcp-server", detection, pkg.identifier);
      else if (
        !report.components.some(
          (item) =>
            item.source === detection.source &&
            item.value === "IDE integration or extension",
        )
      )
        add("supporting-component", detection);
    } else if (detection.value === "Application addon or extension")
      add("desktop-addon", detection);
    else if (detection.value === "IDE integration or extension")
      add("ide-extension", detection);
    else if (
      detection.value === "Container image" ||
      detection.value === "Container orchestration"
    )
      add("container-deployment", detection);
    else if (
      detection.value === "MCP manifest or configuration" ||
      detection.value === "Installation script"
    )
      add("supporting-component", detection);
  }
  for (const prerequisite of report.prerequisites)
    if (prerequisite.value.startsWith("External application: "))
      add("external-application", prerequisite);

  const servers = componentPlans.filter((item) => item.type === "mcp-server");
  const applications = componentPlans.filter(
    (item) => item.type === "external-application",
  );
  for (const component of componentPlans) {
    if (component.type === "container-deployment" && servers.length === 1)
      relationships.push({
        from: component.id,
        to: servers[0]!.id,
        type: "alternative-deployment",
        confidence: "heuristic",
        explanation:
          "Possible alternative deployment; its relationship to the package requires review.",
      });
    if (
      (component.type === "desktop-addon" ||
        component.type === "ide-extension") &&
      applications.length === 1
    ) {
      component.prerequisites.push(
        `Possible external application prerequisite: ${applications[0]!.name}`,
      );
      relationships.push({
        from: component.id,
        to: applications[0]!.id,
        type: "manual-prerequisite",
        confidence: "heuristic",
        explanation:
          "The external application may be required; verify this relationship manually.",
      });
    }
    if (
      (component.type === "desktop-addon" ||
        component.type === "ide-extension") &&
      servers.length === 1
    )
      relationships.push({
        from: component.id,
        to: servers[0]!.id,
        type: "supporting-integration",
        confidence: "heuristic",
        explanation:
          "This may support the server; verify the relationship manually.",
      });
  }
  return { componentPlans, relationships };
}

function rootPackage(
  report: GitHubInspectionReport,
  manifest: string,
  prefix: string,
):
  | {
      identifier: string;
      entryPoint: string;
      entryTarget?: string;
      declaredVersion?: string;
    }
  | undefined {
  const packages = report.packages.filter(
    (item) =>
      item.source === manifest &&
      item.value.startsWith(prefix) &&
      item.confidence === "declared",
  );
  const entries = report.entryPoints.filter(
    (item) => item.source === manifest && item.confidence === "declared",
  );
  if (packages.length !== 1 || entries.length !== 1) return undefined;
  const identifier = packages[0]!.value.slice(prefix.length);
  let entryPoint = entries[0]!.value;
  if (
    prefix === "npm:" &&
    entryPoint === identifier &&
    identifier.startsWith("@")
  )
    entryPoint = identifier.split("/")[1] ?? "";
  const identifierPattern =
    prefix === "npm:"
      ? /^(?:@[a-z0-9._~-]+\/)?[a-z0-9][a-z0-9._~-]*$/i
      : /^[a-z0-9][a-z0-9._-]*$/i;
  if (
    !identifierPattern.test(identifier) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(entryPoint)
  )
    return undefined;
  const targets = report.entryPointTargets.filter(
    (item) => item.source === manifest && item.name === entryPoint,
  );
  if (targets.length !== 1) return undefined;
  const versionPrefix =
    prefix === "npm:"
      ? "Node.js package version: "
      : "Python package version: ";
  const version = report.packages
    .find(
      (item) =>
        item.source === manifest && item.value.startsWith(versionPrefix),
    )
    ?.value.slice(versionPrefix.length);
  return {
    identifier,
    entryPoint,
    ...(targets[0] ? { entryTarget: targets[0].target } : {}),
    ...(version ? { declaredVersion: version } : {}),
  };
}
