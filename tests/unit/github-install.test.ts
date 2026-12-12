import {
  mkdtemp,
  mkdir,
  realpath,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { GitHubInspectionReport } from "../../src/discovery/github/repository-inspection.js";
import {
  planGitHubInstallation,
  type GitHubPackagePlan,
} from "../../src/installers/github-install-plan.js";
import {
  gitHubInstallInvocations,
  installManagedGitHub,
  managedGitHubInstallPath,
  managedGitHubLaunch,
  readManagedPackageMetadata,
  releaseManagedAssociation,
  updateManagedMetadata,
} from "../../src/installers/managed-npm.js";
import { InstallationStateStore } from "../../src/installers/state-store.js";
import { OperationJournal } from "../../src/installers/operation-journal.js";
import {
  inspectRecoveryState,
  recoverPendingOperations,
} from "../../src/installers/recovery.js";
import { createInstallationRecord } from "../../src/models/installation.js";
import type { ClientAdapter } from "../../src/installers/types.js";

const sha = "a".repeat(40);
const hasGitUvAndPython = ["git", "uv", "python"].every(
  (command) => spawnSync(command, ["--version"]).status === 0,
);

function inspection(type: "npm" | "python"): GitHubInspectionReport {
  const isNpm = type === "npm";
  const manifest = isNpm ? "package.json" : "pyproject.toml";
  return {
    schemaVersion: 1,
    mode: "github-repository-inspection",
    repository: {
      owner: "acme",
      name: "server",
      url: "https://github.com/acme/server",
      defaultBranch: "main",
    },
    selectedReference: { kind: "branch", value: "main" },
    commitSha: sha,
    classification: {
      classification: "confirmed MCP server",
      confidence: "high",
      evidence: [],
      reasons: [],
      missingInformation: [],
    },
    inspection: {
      filesInspected: [manifest, "src/server.py"],
      fileLimit: 24,
      maxFileBytes: 256_000,
      treeComplete: true,
      treeListingComplete: true,
      omittedFiles: 0,
      unreadableFiles: [],
    },
    components: [
      {
        value: isNpm ? "Node.js package" : "Python package",
        source: manifest,
        confidence: "declared",
      },
    ],
    runtimes: [],
    packageManagers: [],
    packages: [
      {
        value: isNpm ? "npm:@acme/server" : "pypi:server",
        source: manifest,
        confidence: "declared",
      },
    ],
    entryPoints: [
      { value: "server", source: manifest, confidence: "declared" },
    ],
    entryPointTargets: [
      {
        name: "server",
        target: isNpm ? "dist/cli.js" : "server:main",
        source: manifest,
      },
    ],
    environmentVariables: [],
    transports: [],
    deploymentMethods: [],
    profiles: [],
    prerequisites: [],
    securityWarnings: [],
    missingInformation: [],
    manualSteps: [],
    plan: {
      status: "preview-only",
      filesOrPackages: [],
      targetClients: "not selected",
      configurationChanges: [],
      commands: [],
      externalRequirements: [],
      manualActions: [],
      approvals: [],
      risks: [],
    },
    safety: {
      repositoryCodeExecuted: false,
      installationPerformed: false,
      configurationModified: false,
    },
  };
}

describe("GitHub installation planning", () => {
  it("plans immutable package sources, and does not execute inspection's illustrative commands", () => {
    const report = inspection("npm");
    report.plan.commands.push({
      command: "untrusted arbitrary command",
      status: "illustrative; not approved or executed",
    });
    const plan = planGitHubInstallation(report);
    expect(plan.package).toMatchObject({
      type: "npm",
      identifier: "@acme/server",
      commitSha: sha,
      entryPoint: "server",
      entryTarget: "dist/cli.js",
    });
    const invocations = gitHubInstallInvocations(
      "managed",
      plan.package!,
      false,
    );
    expect(invocations[0]?.args).toContain("--ignore-scripts");
    expect(invocations[0]?.args).toContain(
      `https://codeload.github.com/acme/server/tar.gz/${sha}`,
    );
    expect(JSON.stringify(invocations)).not.toContain(
      "untrusted arbitrary command",
    );
    expect(
      gitHubInstallInvocations("managed", plan.package!, true)[0]?.args,
    ).toContain("--foreground-scripts");
  });

  it("does not block a package on lockfiles or unrelated omitted files", () => {
    const report = inspection("python");
    report.inspection.filesInspected.push("uv.lock");
    expect(planGitHubInstallation(report)).toMatchObject({
      profile: "Standard Python",
      securityWarnings: expect.arrayContaining([
        expect.stringContaining("lockfile"),
      ]),
    });
    report.inspection.filesInspected.pop();
    report.inspection.omittedFiles = 1;
    expect(planGitHubInstallation(report).package).toBeDefined();
  });

  it("does not substitute a published version for a pinned Git source without verified artifact provenance", () => {
    const report = inspection("python");
    report.packages.push({
      value: "Python package version: 1.2.3",
      source: "pyproject.toml",
      confidence: "declared",
    });
    report.inspection.filesInspected.push("uv.lock");
    const plan = planGitHubInstallation(report);
    expect(plan.package).toMatchObject({
      repositoryUrl: report.repository.url,
    });
    expect(plan.package?.publishedWheel).toBeUndefined();
    expect(plan.securityWarnings).toContain(
      "The Python lockfile or dependency requirements are not enforced by the supported GitHub installation path.",
    );
  });

  it("does not ignore a root lockfile merely because it was omitted from inspection", () => {
    const report = inspection("python");
    report.inspection.treeComplete = false;
    report.inspection.omittedFiles = 1;
    report.inspection.omittedFilePaths = ["uv.lock"];
    const plan = planGitHubInstallation(report);
    expect(plan.package).toBeDefined();
    expect(plan.securityWarnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("inspection is incomplete"),
        expect.stringContaining("lockfile or dependency requirements"),
      ]),
    );
  });

  it("does not block a server when an unrelated addon could not be inspected", () => {
    const report = inspection("python");
    report.inspection.treeComplete = false;
    report.inspection.unreadableFiles = ["addon.py"];
    report.components.push({
      value: "Application addon or extension",
      source: "addon.py",
      confidence: "heuristic",
    });

    report.manualSteps.push("Install the application addon separately.");
    expect(planGitHubInstallation(report)).toMatchObject({
      profile: "Standard Python",
      manualActions: expect.arrayContaining([
        "Install the application addon separately.",
      ]),
    });
    expect(planGitHubInstallation(report).package).toBeDefined();
  });

  it("falls back for ambiguous packages and container-only projects", () => {
    const ambiguous = inspection("npm");
    const python = inspection("python");
    ambiguous.packages.push(...python.packages);
    ambiguous.entryPoints.push(...python.entryPoints);
    ambiguous.entryPointTargets.push(...python.entryPointTargets);
    expect(planGitHubInstallation(ambiguous).manualActions).toContain(
      "Python and Node packages are both present; the server component is ambiguous.",
    );
    const container = inspection("npm");
    container.packages = [];
    container.entryPoints = [];
    container.entryPointTargets = [];
    container.components = [
      {
        value: "Container image",
        source: "Dockerfile",
        confidence: "declared",
      },
    ];
    expect(planGitHubInstallation(container).profile).toBe("Manual-assisted");
    expect(planGitHubInstallation(container).package).toBeUndefined();
  });
});

describe("component-aware GitHub plans", () => {
  it("plans an eligible server with an external application as a separate manual prerequisite", () => {
    const report = inspection("python");
    report.prerequisites.push({
      value: "External application: ExampleApp",
      source: "README.md",
      confidence: "heuristic",
    });
    const plan = planGitHubInstallation(report);
    expect(plan.package?.type).toBe("python");
    expect(plan.blockers).toEqual([]);
    expect(plan.manualActions).toContain(
      "Confirm the external application is available and complete its integration setup separately.",
    );
    expect(plan.componentPlans).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "external-application",
          status: "manual",
          verification: expect.objectContaining({
            externalApplicationAvailability: "not_verified",
            integrationConnectivity: "not_verified",
          }),
        }),
      ]),
    );
  });

  it("plans a managed Python server alongside manual addon and application components and a possible container alternative", () => {
    const report = inspection("python");
    report.components.push(
      {
        value: "Application addon or extension",
        source: "plugin.py",
        confidence: "heuristic",
      },
      {
        value: "Container image",
        source: "Dockerfile",
        confidence: "declared",
      },
    );
    report.prerequisites.push({
      value: "External application: ExampleApp",
      source: "README.md",
      confidence: "heuristic",
    });
    report.manualSteps.push("Install the application addon separately.");
    report.missingInformation.push(
      "External application version and integration-service requirements require manual verification.",
    );
    const plan = planGitHubInstallation(report);
    expect(plan.profile).toBe("Standard Python");
    expect(plan.package?.type).toBe("python");
    expect(plan.manualActions).toContain(
      "Install the application addon separately.",
    );
    expect(plan.componentPlans).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "mcp-server",
          method: "managed-python",
        }),
        expect.objectContaining({ type: "desktop-addon", method: "manual" }),
        expect.objectContaining({
          type: "external-application",
          method: "manual",
        }),
        expect.objectContaining({
          type: "container-deployment",
          method: "manual",
        }),
      ]),
    );
    expect(plan.relationships).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "manual-prerequisite",
          confidence: "heuristic",
        }),
        expect.objectContaining({
          type: "alternative-deployment",
          confidence: "heuristic",
        }),
        expect.objectContaining({
          type: "supporting-integration",
          confidence: "heuristic",
        }),
      ]),
    );
    expect(
      plan.componentPlans.find((item) => item.type === "mcp-server")
        ?.verification,
    ).toMatchObject({
      mcpInitialization: "not_verified",
      integrationConnectivity: "not_verified",
    });
  });

  it("keeps a Node server and IDE extension separate and discloses an unenforced lockfile", () => {
    const report = inspection("npm");
    report.components.push({
      value: "IDE integration or extension",
      source: "editor/package.json",
      confidence: "declared",
    });
    report.inspection.filesInspected.push("package-lock.json");
    const plan = planGitHubInstallation(report);
    expect(plan.profile).toBe("Standard Node.js");
    expect(plan.securityWarnings).toContain(
      "The Node lockfile is not enforced by the supported GitHub installation path.",
    );
    expect(plan.componentPlans).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "mcp-server",
          method: "managed-npm",
          dependencyFiles: ["package-lock.json"],
        }),
        expect.objectContaining({ type: "ide-extension", method: "manual" }),
      ]),
    );
  });

  it("does not claim to enforce recognized Python lockfiles or requirements", () => {
    for (const lock of [
      "uv.lock",
      "poetry.lock",
      "pdm.lock",
      "Pipfile.lock",
      "requirements.lock",
      "requirements.txt",
    ]) {
      const report = inspection("python");
      report.inspection.filesInspected.push(lock);
      const plan = planGitHubInstallation(report);
      expect(plan.package, lock).toBeDefined();
      expect(plan.componentPlans[0]).toMatchObject({
        method: "managed-python",
        dependencyFiles: [lock],
        dependencyStatus: "not_enforced",
      });
    }
  });

  it("treats a container-only repository as manual rather than selecting a local server", () => {
    const report = inspection("python");
    report.components = [
      {
        value: "Container image",
        source: "Dockerfile",
        confidence: "declared",
      },
    ];
    report.packages = [];
    report.entryPoints = [];
    report.entryPointTargets = [];
    const plan = planGitHubInstallation(report);
    expect(plan.package).toBeUndefined();
    expect(plan.componentPlans).toEqual([
      expect.objectContaining({
        type: "container-deployment",
        method: "manual",
      }),
    ]);
    expect(plan.relationships).toEqual([]);
  });

  it("assigns distinct stable identities to independently identified server packages without automating unsupported nested installs", () => {
    const report = inspection("python");
    const second = "services/second/pyproject.toml";
    report.components.push({
      value: "Python package",
      source: second,
      confidence: "declared",
    });
    report.packages.push({
      value: "pypi:second",
      source: second,
      confidence: "declared",
    });
    report.entryPoints.push({
      value: "second",
      source: second,
      confidence: "declared",
    });
    report.entryPointTargets.push({
      name: "second",
      target: "second:main",
      source: second,
    });
    const first = planGitHubInstallation(report);
    const servers = first.componentPlans.filter(
      (item) => item.type === "mcp-server",
    );
    expect(new Set(servers.map((item) => item.id)).size).toBe(2);
    expect(first.selectedComponentId).toBeUndefined();
    expect(first.package).toBeUndefined();
    const selected = planGitHubInstallation(report, servers[1]!.id);
    expect(selected.selectedComponentId).toBe(servers[1]!.id);
    expect(selected.package).toBeUndefined();
    expect(selected.componentPlans.map((item) => item.id)).toEqual(
      servers.map((item) => item.id),
    );
    expect(() => planGitHubInstallation(report, "component:invalid")).toThrow(
      "selected component",
    );
  });

  it("fails closed for older reports that cannot attribute nested server evidence", () => {
    const report = inspection("python");
    report.components.push({
      value: "Node.js package",
      source: "nested/package.json",
      confidence: "declared",
    });
    const plan = planGitHubInstallation(report);
    expect(plan.package).toBeUndefined();
    expect(plan.manualActions).toContain(
      "Nested package server evidence is present or unavailable; root package attribution is uncertain.",
    );
  });
});

describe("component recovery reporting", () => {
  it("does not describe initialized MCP as a verified integration while manual setup remains", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-component-status-"));
    try {
      const configPath = join(root, "config.json");
      const store = new InstallationStateStore(join(root, "state.json"));
      const record = createInstallationRecord({
        id: "github:server",
        serverIdentifier: "github:server",
        displayName: "server",
        client: "codex",
        source: "github",
        strategy: "managed",
        configName: "server",
        configPath,
        github: {
          repositoryUrl: "https://github.com/acme/server",
          owner: "acme",
          repository: "server",
          selectedReference: { kind: "branch", value: "main" },
          commitSha: sha,
          profile: "Standard Node.js",
          manualActions: ["Install addon manually."],
          components: [],
        },
      });
      record.states.configured = { status: "completed", detail: "Configured." };
      record.states.connection_verified = {
        status: "completed",
        detail: "Initialized.",
      };
      record.states.setup_required = {
        status: "setup_required",
        detail: "Addon pending.",
      };
      await store.put(record);
      const client: ClientAdapter = {
        id: "codex",
        displayName: "Codex",
        configPath: () => configPath,
        configScope: () => "user",
        detect: async () => true,
        read: async () => ({
          server: { name: "server", command: "node", args: [] },
        }),
        add: async () => {
          throw new Error("not used");
        },
        remove: async () => {
          throw new Error("not used");
        },
        verify: async () => ({ verified: false, detail: "not used" }),
      };
      const findings = await inspectRecoveryState({
        stateStore: store,
        journal: new OperationJournal(join(root, "operations")),
        adapters: [client],
        installRoot: join(root, "installations"),
      });
      expect(findings).toContainEqual(
        expect.objectContaining({
          kind: "installation_state",
          status: "configured",
          detail: expect.stringContaining(
            "manual integration setup remains incomplete",
          ),
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("managed GitHub packages", () => {
  it.each(["npm", "python"] as const)(
    "accepts a %s executable when an ancestor of the managed root is a directory link",
    async (type) => {
      const root = await mkdtemp(join(tmpdir(), "mcpget-linked-root-"));
      try {
        const actual = join(root, "actual");
        const linked = join(root, "linked");
        await mkdir(actual);
        await symlink(
          actual,
          linked,
          process.platform === "win32" ? "junction" : "dir",
        );
        const plan = planGitHubInstallation(inspection(type)).package!;
        const installRoot = join(
          process.platform === "win32"
            ? linked.toUpperCase().replace(/\\/g, "/")
            : linked,
          "installations",
        );
        const installer = async (directory: string) => {
          if (type === "npm") {
            const packageDir = join(
              directory,
              "node_modules",
              "@acme",
              "server",
            );
            await mkdir(join(packageDir, "dist"), { recursive: true });
            await writeFile(
              join(packageDir, "package.json"),
              JSON.stringify({
                name: "@acme/server",
                version: "1.0.0",
                bin: { server: "dist/cli.js" },
              }),
            );
            await writeFile(join(packageDir, "dist", "cli.js"), "fixture");
          } else {
            const venv = join(directory, "venv");
            const scripts = join(
              venv,
              process.platform === "win32" ? "Scripts" : "bin",
            );
            const site =
              process.platform === "win32"
                ? join(venv, "Lib", "site-packages")
                : join(venv, "lib", "python3.12", "site-packages");
            const dist = join(site, "server-1.0.0.dist-info");
            await mkdir(scripts, { recursive: true });
            await mkdir(dist, { recursive: true });
            await writeFile(
              join(
                scripts,
                process.platform === "win32" ? "server.exe" : "server",
              ),
              "fixture",
            );
            await writeFile(
              join(dist, "METADATA"),
              "Name: server\nVersion: 1.0.0\n",
            );
            await writeFile(
              join(dist, "entry_points.txt"),
              "[console_scripts]\nserver = server:main\n",
            );
          }
        };
        const options = {
          installRoot,
          runInstaller: installer,
          allowRepositoryBuild: type === "python",
        };
        const first = await installManagedGitHub(plan, 1000, options);
        const second = await installManagedGitHub(plan, 1000, options);
        expect(first.installedVersion).toBe("1.0.0");
        expect(second.reused).toBe(true);
        if (type === "python")
          expect(first.command).toBe(
            await realpath(managedGitHubLaunch(plan, first.directory).command),
          );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["npm", "python"] as const)(
    "rejects a %s executable redirected within its managed package",
    async (type) => {
      const root = await mkdtemp(join(tmpdir(), "mcpget-linked-executable-"));
      try {
        const plan = planGitHubInstallation(inspection(type)).package!;
        await expect(
          installManagedGitHub(plan, 1000, {
            installRoot: root,
            allowRepositoryBuild: type === "python",
            runInstaller: async (directory) => {
              const parent =
                type === "npm"
                  ? join(directory, "node_modules", "@acme", "server")
                  : join(directory, "venv");
              const actual = join(parent, "redirected");
              const linked = join(
                parent,
                type === "npm"
                  ? "dist"
                  : process.platform === "win32"
                    ? "Scripts"
                    : "bin",
              );
              await mkdir(actual, { recursive: true });
              await symlink(
                actual,
                linked,
                process.platform === "win32" ? "junction" : "dir",
              );
              if (type === "npm") {
                await writeFile(
                  join(parent, "package.json"),
                  JSON.stringify({
                    name: "@acme/server",
                    version: "1.0.0",
                    bin: { server: "dist/cli.js" },
                  }),
                );
                await writeFile(join(actual, "cli.js"), "fixture");
              } else {
                await writeFile(
                  join(
                    actual,
                    process.platform === "win32" ? "server.exe" : "server",
                  ),
                  "fixture",
                );
              }
            },
          }),
        ).rejects.toThrow("differs from the planned configuration path");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!hasGitUvAndPython)(
    "runs the Python Git-source commands against an isolated offline repository",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "mcpget-git-python-"));
      try {
        const repository = join(root, "repository");
        const template = join(root, "empty-template");
        await mkdir(repository);
        await mkdir(template);
        await writeFile(
          join(repository, "pyproject.toml"),
          '[build-system]\nrequires = []\nbuild-backend = "fixture_backend"\nbackend-path = ["."]\n',
        );
        await writeFile(
          join(repository, "fixture_backend.py"),
          `import os, zipfile
def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    name = "fixture_server-1.0.0-py3-none-any.whl"
    dist = "fixture_server-1.0.0.dist-info/"
    with zipfile.ZipFile(os.path.join(wheel_directory, name), "w") as archive:
        archive.writestr("fixture_server/__init__.py", "def main(): return None\\n")
        archive.writestr("fixture_server/bundled/addon.py", "# optional addon\\n")
        archive.writestr(dist + "METADATA", "Metadata-Version: 2.1\\nName: fixture-server\\nVersion: 1.0.0\\n")
        archive.writestr(dist + "WHEEL", "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
        archive.writestr(dist + "entry_points.txt", "[console_scripts]\\nfixture-server = fixture_server:main\\n")
        archive.writestr(dist + "RECORD", "")
    return name
`,
        );
        const env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          PATHEXT: process.env.PATHEXT,
          HOME: root,
          USERPROFILE: root,
          TMP: root,
          TEMP: root,
          TMPDIR: root,
          UV_CACHE_DIR: join(root, "uv-cache"),
          UV_OFFLINE: "1",
          UV_PYTHON_DOWNLOADS: "never",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: join(root, "missing-gitconfig"),
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${pathToFileURL(repository).href}.insteadOf`,
          GIT_CONFIG_VALUE_0: "https://fixture.invalid/repository",
          GIT_ALLOW_PROTOCOL: "file",
          GIT_TERMINAL_PROMPT: "0",
        };
        const run = (command: string, args: string[], cwd = root) => {
          const result = spawnSync(command, args, {
            cwd,
            env,
            encoding: "utf8",
            timeout: 60_000,
          });
          expect(result.error).toBeUndefined();
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
          return result.stdout.trim();
        };
        run("git", ["init", "--quiet", `--template=${template}`, repository]);
        run("git", ["add", "pyproject.toml", "fixture_backend.py"], repository);
        run(
          "git",
          [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "fixture",
          ],
          repository,
        );
        const commit = run("git", ["rev-parse", "HEAD"], repository);
        const report = inspection("python");
        report.commitSha = commit;
        const plan = planGitHubInstallation(report).package!;
        const directory = join(root, "installation");
        const [venv, install] = gitHubInstallInvocations(
          directory,
          plan,
          false,
        );
        run(venv!.command, venv!.args);
        expect(install!.args.at(-1)).toBe(
          `git+https://github.com/acme/server@${commit}`,
        );
        const args = [
          ...install!.args.slice(0, -1),
          `git+https://fixture.invalid/repository@${commit}`,
        ];
        run(install!.command, args);
        const python = join(
          directory,
          "venv",
          process.platform === "win32" ? "Scripts" : "bin",
          process.platform === "win32" ? "python.exe" : "python",
        );
        expect(
          run(python, [
            "-c",
            "import importlib.metadata as m, fixture_server; print(m.version('fixture-server'))",
          ]),
        ).toBe("1.0.0");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("installs and verifies the exact npm package in the shared managed metadata and association system", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-github-npm-"));
    try {
      const plan = planGitHubInstallation(inspection("npm")).package!;
      const install = vi.fn(async (directory: string) => {
        const packageDir = join(directory, "node_modules", "@acme", "server");
        await mkdir(join(packageDir, "dist"), { recursive: true });
        await writeFile(
          join(packageDir, "package.json"),
          JSON.stringify({
            name: "@acme/server",
            version: "1.2.3",
            bin: { server: "dist/cli.js" },
          }),
        );
        await writeFile(join(packageDir, "dist", "cli.js"), "not executed");
      });
      const first = await installManagedGitHub(plan, 1000, {
        installRoot: root,
        runInstaller: install,
      });
      const second = await installManagedGitHub(plan, 1000, {
        installRoot: root,
        runInstaller: install,
      });
      expect(install).toHaveBeenCalledOnce();
      expect(second.reused).toBe(true);
      expect(await readManagedPackageMetadata(first.directory)).toMatchObject({
        installationType: "github-npm",
        github: { repositoryUrl: plan.repositoryUrl, commitSha: sha },
        installedVersion: "1.2.3",
      });
      await updateManagedMetadata(first, {
        serverIdentifier: "github:server",
        serverName: "server",
        client: "codex",
        configurationEntry: "server",
        verificationStatus: "verified",
      });
      await updateManagedMetadata(first, {
        serverIdentifier: "github:server",
        serverName: "server",
        client: "cursor",
        configurationEntry: "server",
        verificationStatus: "verified",
      });
      expect(
        await releaseManagedAssociation(
          first.directory,
          "github:server",
          "codex",
          "server",
          root,
          [],
        ),
      ).toBe(false);
      expect(await readManagedPackageMetadata(first.directory)).toMatchObject({
        servers: [{ clients: ["cursor"] }],
      });
      expect(
        await releaseManagedAssociation(
          first.directory,
          "github:server",
          "cursor",
          "server",
          root,
          [],
        ),
      ).toBe(true);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a package directory that resolves outside the managed installation", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-github-symlink-"));
    try {
      const outside = join(root, "unrelated");
      await mkdir(outside);
      await writeFile(join(outside, "keep"), "unchanged");
      const plan = planGitHubInstallation(inspection("npm")).package!;
      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot: join(root, "installations"),
          runInstaller: async (directory) => {
            const scope = join(directory, "node_modules", "@acme");
            await mkdir(scope, { recursive: true });
            await symlink(
              outside,
              join(scope, "server"),
              process.platform === "win32" ? "junction" : "dir",
            );
          },
        }),
      ).rejects.toThrow("outside its managed installation directory");
      expect(await readFile(join(outside, "keep"), "utf8")).toBe("unchanged");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires explicit Python build approval and validates the executable and package metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-github-python-"));
    try {
      const plan = planGitHubInstallation(inspection("python")).package!;
      const install = vi.fn(async (directory: string) => {
        const venv = join(directory, "venv");
        const scripts = join(
          venv,
          process.platform === "win32" ? "Scripts" : "bin",
        );
        const site =
          process.platform === "win32"
            ? join(venv, "Lib", "site-packages")
            : join(venv, "lib", "python3.12", "site-packages");
        await mkdir(scripts, { recursive: true });
        await mkdir(join(site, "server-1.0.0.dist-info"), { recursive: true });
        await writeFile(
          join(scripts, `server${process.platform === "win32" ? ".exe" : ""}`),
          "fixture",
        );
        await writeFile(
          join(site, "server-1.0.0.dist-info", "METADATA"),
          "Name: server\nVersion: 1.0.0\n",
        );
        await writeFile(
          join(site, "server-1.0.0.dist-info", "entry_points.txt"),
          "[console_scripts]\nserver = server:main\n",
        );
      });
      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot: root,
          runInstaller: install,
        }),
      ).rejects.toThrow("explicit");
      expect(install).not.toHaveBeenCalled();
      const directory = managedGitHubInstallPath(plan, root);
      await mkdir(join(directory, "venv"), { recursive: true });
      await writeFile(join(directory, "venv", "partial"), "preserve");
      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot: root,
          runInstaller: install,
          allowRepositoryBuild: true,
        }),
      ).rejects.toThrow(directory);
      expect(install).not.toHaveBeenCalled();
      const quarantined = join(root, "quarantined");
      await rename(directory, quarantined);
      const result = await installManagedGitHub(plan, 1000, {
        installRoot: root,
        runInstaller: install,
        allowRepositoryBuild: true,
      });
      expect(result.installedVersion).toBe("1.0.0");
      expect(await readManagedPackageMetadata(result.directory)).toMatchObject({
        installationType: "github-python",
        github: { commitSha: sha },
      });
      expect(
        gitHubInstallInvocations(result.directory, plan, false)[1]?.args,
      ).toContain(`git+https://github.com/acme/server@${sha}`);
      expect(await readFile(join(quarantined, "venv", "partial"), "utf8")).toBe(
        "preserve",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("isolates a wheel source, requires unlocked-dependency approval, and detects tampering on reuse", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-pypi-managed-"));
    try {
      const report = inspection("python");
      report.packages.push({
        value: "Python package version: 1.0.0",
        source: "pyproject.toml",
        confidence: "declared",
      });
      report.inspection.filesInspected.push("uv.lock");
      const data = Buffer.from("wheel fixture");
      const wheel = {
        name: "server",
        version: "1.0.0",
        filename: "server-1.0.0-py3-none-any.whl",
        url: "https://files.pythonhosted.org/packages/aa/bb/server-1.0.0-py3-none-any.whl",
        sha256: createHash("sha256").update(data).digest("hex"),
        requiresPython: ">=3.10",
        dependencies: ["mcp>=1"],
      };
      const plan = planGitHubInstallation(report, undefined, wheel).package!;
      const install = vi.fn(async (directory: string) => {
        const venv = join(directory, "venv");
        const scripts = join(
          venv,
          process.platform === "win32" ? "Scripts" : "bin",
        );
        const site =
          process.platform === "win32"
            ? join(venv, "Lib", "site-packages")
            : join(venv, "lib", "python3.12", "site-packages");
        await mkdir(scripts, { recursive: true });
        await mkdir(join(site, "server-1.0.0.dist-info"), { recursive: true });
        await writeFile(join(directory, wheel.filename), data);
        await writeFile(
          join(scripts, `server${process.platform === "win32" ? ".exe" : ""}`),
          "fixture",
        );
        await writeFile(
          join(site, "server-1.0.0.dist-info", "METADATA"),
          "Name: server\nVersion: 1.0.0\n",
        );
        await writeFile(
          join(site, "server-1.0.0.dist-info", "entry_points.txt"),
          "[console_scripts]\nserver = server:main\n",
        );
      });
      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot: root,
          runInstaller: install,
        }),
      ).rejects.toThrow("unlocked dependencies");
      expect(install).not.toHaveBeenCalled();
      const result = await installManagedGitHub(plan, 1000, {
        installRoot: root,
        runInstaller: install,
        allowUnlockedDependencies: true,
      });
      expect(await readManagedPackageMetadata(result.directory)).toMatchObject({
        installationType: "github-pypi",
        github: { publishedWheel: { sha256: wheel.sha256 } },
      });
      const store = new InstallationStateStore(join(root, "records.json"));
      const record = createInstallationRecord({
        id: "github:server",
        serverIdentifier: "github:server",
        displayName: "server",
        client: "codex",
        source: "PyPI server==1.0.0",
        strategy: "managed",
        configName: "server",
        configPath: join(root, "config.toml"),
        installationPath: result.directory,
        packageIdentifier: "server",
        installedVersion: "1.0.0",
        github: {
          repositoryUrl: plan.repositoryUrl,
          owner: "acme",
          repository: "server",
          selectedReference: { kind: "branch", value: "main" },
          commitSha: sha,
          profile: "Standard Python",
          publishedWheel: wheel,
          manualActions: [],
          components: [],
        },
      });
      await store.put(record);
      expect((await store.all())[0]?.github?.publishedWheel).toEqual(wheel);
      const invocation = gitHubInstallInvocations(
        result.directory,
        plan,
        false,
      )[1]!;
      expect(
        gitHubInstallInvocations(result.directory, plan, false)[0]?.args,
      ).toEqual(
        expect.arrayContaining(["--python", ">=3.10", "--no-python-downloads"]),
      );
      expect(invocation.args).toEqual(
        expect.arrayContaining(["--only-binary", ":all:"]),
      );
      expect(invocation.args).toContain(join(result.directory, wheel.filename));
      const reused = await installManagedGitHub(plan, 1000, {
        installRoot: root,
        runInstaller: install,
        allowUnlockedDependencies: true,
      });
      expect(reused.reused).toBe(true);
      await writeFile(join(result.directory, wheel.filename), "tampered");
      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot: root,
          runInstaller: install,
          allowUnlockedDependencies: true,
        }),
      ).rejects.toThrow("no longer matches");
      await writeFile(join(result.directory, wheel.filename), data);
      await updateManagedMetadata(result, {
        serverIdentifier: "github:server",
        serverName: "server",
        client: "codex",
        configurationEntry: "server",
        verificationStatus: "configuration_pending",
      });
      await writeFile(record.configPath, "{}");
      const journal = new OperationJournal(join(root, "operations"));
      const operation = await journal.begin({
        kind: "install",
        client: "codex",
        configPath: record.configPath,
        configName: "server",
        serverIdentifier: "github:server",
        installationPath: result.directory,
        packageIdentifier: plan.identifier,
      });
      await journal.advance(operation.id, "association_reserved");
      const client: ClientAdapter = {
        id: "codex",
        displayName: "Codex",
        configPath: () => record.configPath,
        configScope: () => "user",
        detect: async () => true,
        read: async () => ({}),
        add: async () => {
          throw new Error("recovery must not write configuration");
        },
        verify: async () => ({ verified: false, detail: "absent" }),
        remove: async () => false,
        verifyRemoved: async () => true,
      };
      expect(
        await recoverPendingOperations({
          adapters: [client],
          stateStore: store,
          journal,
          installRoot: root,
        }),
      ).toContainEqual(
        expect.objectContaining({
          operationId: operation.id,
          status: "reconciled",
        }),
      );
      expect((await store.all())[0]).toMatchObject({
        github: { publishedWheel: { sha256: wheel.sha256 } },
        states: { configured: { status: "failed" } },
      });
      expect(
        await readManagedPackageMetadata(result.directory),
      ).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes only the failed source's isolated directory on installation failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-github-failed-"));
    try {
      const plan: GitHubPackagePlan = planGitHubInstallation(
        inspection("npm"),
      ).package!;
      const other = join(root, "unrelated");
      await mkdir(other);
      await writeFile(join(other, "keep"), "unchanged");
      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot: root,
          runInstaller: async (directory) => {
            await writeFile(join(directory, "partial"), "partial");
            throw new Error("failed fixture");
          },
        }),
      ).rejects.toThrow("failed fixture");
      expect(await readFile(join(other, "keep"), "utf8")).toBe("unchanged");
      expect(await readdir(root)).toEqual(["unrelated"]);
      expect(
        managedGitHubInstallPath({ ...plan, commitSha: "b".repeat(40) }, root),
      ).not.toBe(managedGitHubInstallPath(plan, root));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves an unverified GitHub directory and permits retry after it is moved aside", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-github-stale-"));
    try {
      const installRoot = join(root, "installations");
      const plan = planGitHubInstallation(inspection("npm")).package!;
      const directory = managedGitHubInstallPath(plan, installRoot);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "unverified"), "keep");
      const install = vi.fn(async (target: string) => {
        const packageDir = join(target, "node_modules", "@acme", "server");
        await mkdir(join(packageDir, "dist"), { recursive: true });
        await writeFile(
          join(packageDir, "package.json"),
          JSON.stringify({
            name: "@acme/server",
            version: "1.0.0",
            bin: { server: "dist/cli.js" },
          }),
        );
        await writeFile(join(packageDir, "dist", "cli.js"), "fixture");
      });

      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot,
          runInstaller: install,
        }),
      ).rejects.toThrow(directory);
      expect(install).not.toHaveBeenCalled();
      expect(await readFile(join(directory, "unverified"), "utf8")).toBe(
        "keep",
      );
      const metadataPath = join(directory, "mcpget-installation.json");
      await writeFile(metadataPath, "{ malformed");
      await expect(
        installManagedGitHub(plan, 1000, {
          installRoot,
          runInstaller: install,
        }),
      ).rejects.toThrow("metadata is malformed");
      expect(await readFile(metadataPath, "utf8")).toBe("{ malformed");
      expect(install).not.toHaveBeenCalled();
      await rm(metadataPath);
      const quarantined = join(root, "quarantined");
      await rename(directory, quarantined);
      const result = await installManagedGitHub(plan, 1000, {
        installRoot,
        runInstaller: install,
      });
      expect(result.directory).toBe(directory);
      expect(await readManagedPackageMetadata(directory)).toMatchObject({
        installationType: "github-npm",
        github: { commitSha: sha },
      });
      expect(await readFile(join(quarantined, "unverified"), "utf8")).toBe(
        "keep",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips GitHub records and recovers an interrupted installation using the existing journal", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-github-recovery-"));
    try {
      const installRoot = join(root, "installations");
      const configPath = join(root, "config.json");
      await writeFile(configPath, "{}");
      const plan = planGitHubInstallation(inspection("npm")).package!;
      const installed = await installManagedGitHub(plan, 1000, {
        installRoot,
        runInstaller: async (directory) => {
          const packageDir = join(directory, "node_modules", "@acme", "server");
          await mkdir(join(packageDir, "dist"), { recursive: true });
          await writeFile(
            join(packageDir, "package.json"),
            JSON.stringify({
              name: "@acme/server",
              version: "1.0.0",
              bin: { server: "dist/cli.js" },
            }),
          );
          await writeFile(join(packageDir, "dist", "cli.js"), "fixture");
        },
      });
      await updateManagedMetadata(installed, {
        serverIdentifier: "github:server",
        serverName: "server",
        client: "codex",
        configurationEntry: "server",
        verificationStatus: "configuration_pending",
      });
      const store = new InstallationStateStore(join(root, "state.json"));
      const record = createInstallationRecord({
        id: "github:server",
        serverIdentifier: "github:server",
        displayName: "server",
        client: "codex",
        source: "github",
        strategy: "managed",
        configName: "server",
        configPath,
        installationPath: installed.directory,
        packageIdentifier: plan.identifier,
        installedVersion: installed.installedVersion,
        github: {
          repositoryUrl: plan.repositoryUrl,
          owner: "acme",
          repository: "server",
          selectedReference: { kind: "branch", value: "main" },
          commitSha: sha,
          profile: "Standard Node.js",
          manualActions: [],
          components: [
            {
              name: "Node.js package",
              automation: "automated",
              status: "installed",
            },
          ],
        },
      });
      await store.put(record);
      expect((await store.all())[0]).toMatchObject({
        github: {
          commitSha: sha,
          selectedReference: { kind: "branch", value: "main" },
          componentPlans: [],
          componentRelationships: [],
        },
      });
      const detailed = planGitHubInstallation(inspection("npm"));
      detailed.componentPlans[0]!.status = "installed";
      detailed.componentPlans[0]!.verification.packageInstallation = "verified";
      detailed.componentPlans[0]!.verification.executableAvailability =
        "verified";
      detailed.componentPlans[0]!.verification.mcpInitialization = "verified";
      record.github!.selectedComponentId = detailed.selectedComponentId;
      record.github!.componentPlans = detailed.componentPlans;
      record.github!.componentRelationships = detailed.relationships;
      await store.put(record);
      expect((await store.all())[0]?.github?.componentPlans).toEqual(
        detailed.componentPlans,
      );
      delete detailed.componentPlans[0]!.lifecycleStatus;
      record.github!.componentPlans = detailed.componentPlans;
      await store.put(record);
      expect(
        (await store.all())[0]?.github?.componentPlans?.[0]?.lifecycleStatus,
      ).toBeUndefined();
      const journal = new OperationJournal(join(root, "operations"));
      const operation = await journal.begin({
        kind: "install",
        client: "codex",
        configPath,
        configName: "server",
        serverIdentifier: "github:server",
        installationPath: installed.directory,
        packageIdentifier: plan.identifier,
      });
      await journal.advance(operation.id, "association_reserved");
      const client: ClientAdapter = {
        id: "codex",
        displayName: "Codex",
        configPath: () => configPath,
        configScope: () => "user",
        detect: async () => true,
        read: async () => ({}),
        add: async () => {
          throw new Error("recovery must not write configuration");
        },
        verify: async () => ({ verified: false, detail: "absent" }),
        remove: async () => false,
        verifyRemoved: async () => true,
      };
      record.github!.upstreamExecutions = [
        {
          methodId: "method:fixture",
          componentId: detailed.componentPlans[0]!.id,
          command: "fixture",
          args: ["setup", "--server-only", "--no-client-config"],
          cwd: installed.directory,
          environmentNames: ["PATH", "HOME"],
          approval: "explicit",
          status: "running",
          startedAt: new Date().toISOString(),
        },
      ];
      await store.put(record);
      const interrupted = await recoverPendingOperations({
        adapters: [client],
        stateStore: store,
        journal,
        installRoot,
      });
      expect(interrupted).toContainEqual(
        expect.objectContaining({
          operationId: operation.id,
          status: "blocked",
          detail: expect.stringContaining("external effects"),
        }),
      );
      expect(await journal.list()).toHaveLength(1);
      expect(
        (await store.all())[0]?.github?.upstreamExecutions?.[0]?.status,
      ).toBe("interrupted");
      record.github!.upstreamExecutions[0]!.status = "failed";
      await store.put(record);
      const actions = await recoverPendingOperations({
        adapters: [client],
        stateStore: store,
        journal,
        installRoot,
      });
      expect(actions).toContainEqual(
        expect.objectContaining({
          operationId: operation.id,
          status: "reconciled",
          detail: expect.stringContaining("Upstream changes were not reversed"),
        }),
      );
      expect(await journal.list()).toEqual([]);
      expect((await store.all())[0]).toMatchObject({
        github: {
          commitSha: sha,
          componentPlans: expect.arrayContaining([
            expect.objectContaining({
              status: "unknown",
              verification: expect.objectContaining({
                packageInstallation: "not_verified",
                executableAvailability: "not_verified",
                mcpInitialization: "not_verified",
                integrationConnectivity: "not_verified",
              }),
            }),
          ]),
        },
        states: { configured: { status: "failed" } },
      });
      expect(await readFile(configPath, "utf8")).toBe("{}");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
