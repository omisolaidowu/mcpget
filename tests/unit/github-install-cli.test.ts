import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitHubInspectionReport } from "../../src/discovery/github/repository-inspection.js";
import { PyPiReleaseError } from "../../src/discovery/pypi-release.js";
import {
  createInstallationRecord,
  type InstallationRecord,
} from "../../src/models/installation.js";

const mocks = vi.hoisted(() => ({
  install: vi.fn(),
  update: vi.fn(),
  release: vi.fn(),
  verify: vi.fn(),
  records: [] as unknown[],
  begin: vi.fn(),
  advance: vi.fn(),
  complete: vi.fn(),
  upstreamPreview: vi.fn(),
  upstreamExecution: vi.fn(),
}));

vi.mock(
  "../../src/installers/upstream-execution.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../src/installers/upstream-execution.js")
      >();
    return { ...actual, executeUpstreamOperation: mocks.upstreamExecution };
  },
);

vi.mock("../../src/installers/upstream-preview.js", () => ({
  runUpstreamPreview: mocks.upstreamPreview,
}));

vi.mock("../../src/installers/managed-npm.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/installers/managed-npm.js")
    >();
  return {
    ...actual,
    installManagedGitHub: mocks.install,
    updateManagedMetadata: mocks.update,
    releaseManagedAssociation: mocks.release,
  };
});

vi.mock("../../src/installers/state-store.js", () => ({
  InstallationStateStore: class {
    async all() {
      return mocks.records;
    }
    async get() {
      return undefined;
    }
    async put(record: unknown) {
      mocks.records.push(structuredClone(record));
    }
  },
}));

vi.mock("../../src/installers/operation-journal.js", () => ({
  OperationJournal: class {
    async list() {
      return [];
    }
    async listBackupResolutions() {
      return [];
    }
    async begin() {
      await mocks.begin();
      return { id: "11111111-1111-4111-8111-111111111111" };
    }
    async advance() {
      await mocks.advance();
    }
    async complete() {
      await mocks.complete();
    }
  },
}));

vi.mock("../../src/verification/mcp-connection.js", () => ({
  verifyStdioMcp: mocks.verify,
  verifyHttpMcp: vi.fn(),
}));

import {
  registerInstallCommand,
  reportStates,
} from "../../src/cli/commands/install.js";
import {
  managedGitHubInstallPath,
  managedGitHubLaunch,
} from "../../src/installers/managed-npm.js";
import { planGitHubInstallation } from "../../src/installers/github-install-plan.js";
import { CodexAdapter } from "../../src/installers/codex-adapter.js";
import { discoverGitHubInstallationMethods } from "../../src/discovery/github/installation-methods.js";

const sha = "a".repeat(40);

function report(type: "npm" | "python"): GitHubInspectionReport {
  const manifest = type === "npm" ? "package.json" : "pyproject.toml";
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
        value: type === "npm" ? "Node.js package" : "Python package",
        source: manifest,
        confidence: "declared",
      },
      {
        value: "MCP server",
        source: "Static implementation classification",
        confidence: "heuristic",
      },
    ],
    runtimes: [],
    packageManagers: [],
    packages: [
      {
        value: type === "npm" ? "npm:@acme/server" : "pypi:server",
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
        target: type === "npm" ? "dist/cli.js" : "server:main",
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

const environment = {
  codex: process.env.CODEX_HOME,
  data: process.env.MCPGET_DATA_DIR,
};
afterEach(() => {
  if (environment.codex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = environment.codex;
  if (environment.data === undefined) delete process.env.MCPGET_DATA_DIR;
  else process.env.MCPGET_DATA_DIR = environment.data;
  mocks.records.length = 0;
  vi.clearAllMocks();
  vi.restoreAllMocks();
  process.exitCode = 0;
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "mcpget-github-cli-"));
  const codex = path.join(root, "codex");
  await mkdir(codex);
  const config = path.join(codex, "config.toml");
  const original =
    '[mcp_servers.existing]\ncommand = "node"\nargs = ["existing.js"]\n';
  await writeFile(config, original);
  process.env.CODEX_HOME = codex;
  process.env.MCPGET_DATA_DIR = path.join(root, "data");
  return { root, config, original };
}

describe("GitHub installation CLI", () => {
  function publishedFixture() {
    const inspected = report("python");
    inspected.packages.push({
      value: "Python package version: 1.2.3",
      source: "pyproject.toml",
      confidence: "declared",
    });
    inspected.inspection.filesInspected.push("uv.lock");
    inspected.inspection.omittedFiles = 3;
    inspected.inspection.treeComplete = false;
    inspected.components.push({
      value: "Application addon or extension",
      source: "addon.py",
      confidence: "heuristic",
    });
    inspected.manualSteps.push("Install the application addon separately.");
    const wheel = {
      name: "server",
      version: "1.2.3",
      filename: "server-1.2.3-py3-none-any.whl",
      url: "https://files.pythonhosted.org/packages/aa/bb/server-1.2.3-py3-none-any.whl",
      sha256: "a".repeat(64),
      requiresPython: ">=3.10",
      dependencies: ["mcp>=1"],
    };
    return { inspected, wheel };
  }

  it("requires separate approval for a selected upstream installation", async () => {
    const { inspected, wheel } = publishedFixture();
    inspected.installationMethods = discoverGitHubInstallationMethods(
      [
        {
          path: "README.md",
          content: "`uvx server setup --server-only --no-client-config`",
        },
      ],
      sha,
    );
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "codex",
      "--github-source",
      "pypi",
      "--allow-unlocked-dependencies",
      "--upstream-method",
      inspected.installationMethods[0]!.id,
      "--yes",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: false,
      error: { code: "MISSING_REQUIRED_INPUT" },
    });
    expect(mocks.upstreamExecution).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("does not report a configured PyPI package as the selected GitHub source", async () => {
    const f = await fixture();
    try {
      const { inspected, wheel } = publishedFixture();
      const pypiPlan = planGitHubInstallation(
        inspected,
        undefined,
        wheel,
      ).package!;
      const pypiPath = managedGitHubInstallPath(pypiPlan);
      const executable = path.join(pypiPath, "venv", "Scripts", "server.exe");
      const config = `${f.original}\n[mcp_servers.server]\ncommand = ${JSON.stringify(executable)}\n`;
      await writeFile(f.config, config);
      mocks.records.push(
        createInstallationRecord({
          id: "mcpget:repository:github.com/acme/server",
          serverIdentifier: "mcpget:repository:github.com/acme/server",
          displayName: "server",
          client: "codex",
          source: "PyPI server==1.2.3",
          strategy: "managed",
          installationPath: pypiPath,
          packageIdentifier: "server",
          configName: "server",
          configPath: f.config,
          configScope: "user",
        }),
      );
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--github-source",
        "github",
        "--allow-repository-build",
        "--yes",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: expect.stringContaining("registration name"),
        },
      });
      expect(mocks.install).not.toHaveBeenCalled();
      expect(await readFile(f.config, "utf8")).toBe(config);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
  it("previews a supported upstream operation without executing it", async () => {
    const { inspected, wheel } = publishedFixture();
    inspected.installationMethods = discoverGitHubInstallationMethods(
      [
        {
          path: "README.md",
          content: "`uvx server setup --server-only --no-client-config`",
        },
      ],
      sha,
    );
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--github-source",
      "pypi",
      "--upstream-method",
      inspected.installationMethods[0]!.id,
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: true,
      data: {
        upstreamOperation: {
          args: ["setup", "--server-only", "--no-client-config"],
          environmentNames: expect.arrayContaining(["HOME", "XDG_CONFIG_HOME"]),
        },
      },
    });
    expect(mocks.upstreamExecution).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("rejects a multi-client upstream installer and suggests the managed route", async () => {
    const { inspected, wheel } = publishedFixture();
    inspected.installationMethods = discoverGitHubInstallationMethods(
      [{ path: "README.md", content: "`uvx server setup`" }],
      sha,
    );
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--github-source",
      "pypi",
      "--upstream-method",
      inspected.installationMethods[0]!.id,
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: false,
      error: {
        code: "UNSUPPORTED_OPERATION",
        message: expect.stringContaining(
          "Use the managed installation instead",
        ),
      },
    });
    expect(mocks.upstreamExecution).not.toHaveBeenCalled();
  });

  it("records an approved server-only upstream operation and preserves the selected client configuration", async () => {
    const f = await fixture();
    try {
      const { inspected, wheel } = publishedFixture();
      inspected.installationMethods = discoverGitHubInstallationMethods(
        [
          {
            path: "README.md",
            content: "`uvx server setup --server-only --no-client-config`",
          },
        ],
        sha,
      );
      const packagePlan = planGitHubInstallation(
        inspected,
        undefined,
        wheel,
      ).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: wheel.version,
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.upstreamExecution.mockResolvedValue({
        exitCode: 0,
        stdout: "private output",
        stderr: "",
        stdoutBytes: 14,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      mocks.verify.mockResolvedValue({
        status: "connection_verified",
        detail: "connected",
        startupVerified: true,
      });
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--github-source",
        "pypi",
        "--allow-unlocked-dependencies",
        "--upstream-method",
        inspected.installationMethods[0]!.id,
        "--approve-upstream-execution",
        "--yes",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: true,
        data: {
          states: {
            configured: { status: "completed" },
            setup_required: { status: "setup_required" },
          },
        },
      });
      const saved = mocks.records.at(-1) as InstallationRecord;
      const execution = saved.github?.upstreamExecutions?.[0];
      expect(execution).toMatchObject({
        status: "completed",
        approval: "explicit",
        exitCode: 0,
        args: ["setup", "--server-only", "--no-client-config"],
        stdoutBytes: 14,
        source: {
          type: "pypi",
          package: "server",
          version: "1.2.3",
          sha256: wheel.sha256,
          inspectionCommit: sha,
        },
      });
      expect(JSON.stringify(saved)).not.toContain("private output");
      expect(await readFile(execution!.configBackupPath!, "utf8")).toBe(
        f.original,
      );
      const config = await readFile(f.config, "utf8");
      expect(config).toContain("[mcp_servers.existing]");
      expect(config).toContain("[mcp_servers.server]");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    "compares an upstream command through a linked managed root (same executable: %s)",
    async (sameExecutable) => {
      const f = await fixture();
      try {
        const actual = path.join(f.root, "actual-data");
        const linked = path.join(f.root, "linked-data");
        await mkdir(actual);
        await symlink(
          actual,
          linked,
          process.platform === "win32" ? "junction" : "dir",
        );
        process.env.MCPGET_DATA_DIR = linked;
        const { inspected, wheel } = publishedFixture();
        inspected.installationMethods = discoverGitHubInstallationMethods(
          [
            {
              path: "README.md",
              content: "`uvx server setup --server-only --no-client-config`",
            },
          ],
          sha,
        );
        const packagePlan = planGitHubInstallation(
          inspected,
          undefined,
          wheel,
        ).package!;
        const directory = managedGitHubInstallPath(packagePlan);
        const planned = managedGitHubLaunch(packagePlan, directory).command;
        await mkdir(path.dirname(planned), { recursive: true });
        await writeFile(planned, "fixture");
        mocks.install.mockResolvedValue({
          directory,
          packageIdentifier: packagePlan.identifier,
          installedVersion: wheel.version,
          command: sameExecutable
            ? await realpath(planned)
            : path.join(f.root, "different-executable"),
          args: [],
          reused: false,
          lifecycleScriptsEnabled: false,
        });
        mocks.upstreamExecution.mockResolvedValue({
          exitCode: 0,
          stdout: "",
          stderr: "",
          stdoutBytes: 0,
          stderrBytes: 0,
          stdoutTruncated: false,
          stderrTruncated: false,
        });
        mocks.verify.mockResolvedValue({
          status: "connection_verified",
          detail: "connected",
          startupVerified: true,
        });
        const output = vi
          .spyOn(console, "log")
          .mockImplementation(() => undefined);
        const program = new Command();
        registerInstallCommand(
          program,
          undefined,
          undefined,
          async () => inspected,
          async () => wheel,
        );
        await program.parseAsync([
          "node",
          "mcpget",
          "install",
          "github:acme/server",
          "codex",
          "--github-source",
          "pypi",
          "--upstream-method",
          inspected.installationMethods[0]!.id,
          "--approve-upstream-execution",
          "--json",
        ]);
        const payload = JSON.parse(output.mock.calls[0]![0] as string);
        if (sameExecutable) {
          expect(payload).toMatchObject({
            ok: true,
            data: { states: { configured: { status: "completed" } } },
          });
          expect(mocks.upstreamExecution).toHaveBeenCalledWith(
            expect.objectContaining({ command: planned }),
          );
        } else {
          expect(payload).toMatchObject({
            ok: false,
            error: {
              message: expect.stringContaining(
                "does not match the approved upstream operation",
              ),
            },
          });
          expect(mocks.upstreamExecution).not.toHaveBeenCalled();
        }
        expect(await readFile(f.config, "utf8")).toContain(
          "[mcp_servers.existing]",
        );
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    },
  );

  it("retains the backup and stops if upstream changes the selected client unexpectedly", async () => {
    const f = await fixture();
    try {
      const { inspected, wheel } = publishedFixture();
      inspected.installationMethods = discoverGitHubInstallationMethods(
        [
          {
            path: "README.md",
            content: "`uvx server setup --server-only --no-client-config`",
          },
        ],
        sha,
      );
      const packagePlan = planGitHubInstallation(
        inspected,
        undefined,
        wheel,
      ).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: wheel.version,
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.upstreamExecution.mockImplementation(async () => {
        await writeFile(f.config, "[unexpected]\nvalue = 1\n");
        return {
          exitCode: 0,
          stdout: "",
          stderr: "",
          stdoutBytes: 0,
          stderrBytes: 0,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      });
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--github-source",
        "pypi",
        "--allow-unlocked-dependencies",
        "--upstream-method",
        inspected.installationMethods[0]!.id,
        "--approve-upstream-execution",
        "--yes",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: false,
        error: { code: "OPERATIONAL_FAILURE" },
      });
      const execution = (mocks.records.at(-1) as InstallationRecord).github
        ?.upstreamExecutions?.[0];
      expect(execution?.status).toBe("failed");
      expect(await readFile(execution!.configBackupPath!, "utf8")).toBe(
        f.original,
      );
      expect(await readFile(f.config, "utf8")).toBe(
        "[unexpected]\nvalue = 1\n",
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("requires a distinct approval before executing an upstream preview", async () => {
    const { inspected, wheel } = publishedFixture();
    inspected.installationMethods = discoverGitHubInstallationMethods(
      [
        { path: "README.md", content: "`uvx server setup`" },
        {
          path: "cli.py",
          content: 'p = sub.add_parser("setup")\np.add_argument("--dry-run")',
        },
      ],
      sha,
    );
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
      "--github-source",
      "pypi",
      "--allow-unlocked-dependencies",
      "--upstream-preview",
      inspected.installationMethods[0]!.id,
    ]);
    expect(error.mock.calls.flat().join(" ")).toContain(
      "--approve-upstream-execution",
    );
    expect(mocks.upstreamPreview).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("does not use repository-build approval for upstream preview dependencies", async () => {
    const { inspected, wheel } = publishedFixture();
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
      "--github-source",
      "pypi",
      "--upstream-preview",
      "example",
      "--allow-repository-build",
      "--approve-upstream-execution",
    ]);
    expect(error.mock.calls.flat().join(" ")).toContain(
      "--allow-unlocked-dependencies",
    );
    expect(mocks.upstreamPreview).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("runs only the explicitly approved upstream preview without configuring a client", async () => {
    const { inspected, wheel } = publishedFixture();
    inspected.installationMethods = discoverGitHubInstallationMethods(
      [
        { path: "README.md", content: "`uvx server setup`" },
        {
          path: "cli.py",
          content: 'p = sub.add_parser("setup")\np.add_argument("--dry-run")',
        },
      ],
      sha,
    );
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
      "--github-source",
      "pypi",
      "--allow-unlocked-dependencies",
      "--upstream-preview",
      inspected.installationMethods[0]!.id,
      "--approve-upstream-execution",
    ]);
    expect(mocks.upstreamPreview).toHaveBeenCalledWith(
      inspected.installationMethods[0],
      expect.objectContaining({ publishedWheel: wheel }),
    );
    expect(output.mock.calls.flat().join("\n")).toContain(
      "may inspect multiple clients",
    );
    expect(mocks.install).not.toHaveBeenCalled();
    expect(mocks.begin).not.toHaveBeenCalled();
  });

  it("shows a separate published choice without substituting it for GitHub source", async () => {
    const { inspected, wheel } = publishedFixture();
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: true,
      data: {
        profile: "Standard Python",
        sourceChoices: expect.arrayContaining([
          expect.objectContaining({
            source: "github",
            available: true,
            status: "available_with_warnings",
            blockers: [],
          }),
          expect.objectContaining({
            source: "pypi",
            available: true,
            status: "available_with_warnings",
            blockers: [],
            wheel: expect.objectContaining({
              version: "1.2.3",
              sha256: wheel.sha256,
            }),
          }),
        ]),
      },
    });
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("reports a blocked PyPI lookup without blocking the available GitHub source", async () => {
    const { inspected } = publishedFixture();
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => {
        throw new PyPiReleaseError("Could not retrieve the PyPI release.");
      },
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: true,
      data: {
        sourceChoices: expect.arrayContaining([
          expect.objectContaining({
            source: "github",
            available: true,
            status: "available_with_warnings",
            blockers: [],
          }),
          expect.objectContaining({
            source: "pypi",
            available: false,
            status: "blocked",
            blockers: ["Could not retrieve the PyPI release."],
          }),
        ]),
      },
    });
    expect(process.exitCode).toBe(0);
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("requires an explicit source choice when GitHub and PyPI differ", async () => {
    const { inspected, wheel } = publishedFixture();
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
      async () => wheel,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "codex",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: false,
      error: {
        code: "MISSING_REQUIRED_INPUT",
        message: expect.stringContaining("--github-source"),
      },
    });
    expect(mocks.install).not.toHaveBeenCalled();
    expect(mocks.begin).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "installs the chosen wheel with repository-build flag and dependency approval=%s",
    async (dependencyApproval) => {
      const f = await fixture();
      const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
      try {
        Object.defineProperty(process.stdin, "isTTY", {
          configurable: true,
          value: true,
        });
        Object.defineProperty(process.stdout, "isTTY", {
          configurable: true,
          value: true,
        });
        const { inspected, wheel } = publishedFixture();
        const packagePlan = planGitHubInstallation(
          inspected,
          undefined,
          wheel,
        ).package!;
        const directory = managedGitHubInstallPath(packagePlan);
        mocks.install.mockResolvedValue({
          directory,
          packageIdentifier: packagePlan.identifier,
          installedVersion: wheel.version,
          ...managedGitHubLaunch(packagePlan, directory),
          reused: false,
          lifecycleScriptsEnabled: false,
        });
        mocks.verify.mockResolvedValue({
          status: "connection_verified",
          detail: "connected",
          startupVerified: true,
        });
        const selector = vi.fn().mockResolvedValue("pypi");
        const output = vi
          .spyOn(console, "log")
          .mockImplementation(() => undefined);
        const program = new Command();
        registerInstallCommand(
          program,
          undefined,
          selector,
          async () => inspected,
          async () => wheel,
        );
        await program.parseAsync([
          "node",
          "mcpget",
          "install",
          "https://github.com/acme/server",
          "codex",
          "--allow-repository-build",
          ...(dependencyApproval ? ["--allow-unlocked-dependencies"] : []),
        ]);
        expect(selector).toHaveBeenCalledWith(
          expect.stringContaining("not verified as identical"),
          ["pypi", "github"],
          expect.anything(),
        );
        expect(mocks.install).toHaveBeenCalledWith(
          packagePlan,
          180_000,
          expect.objectContaining({
            allowRepositoryBuild: false,
            allowUnlockedDependencies: true,
          }),
        );
        expect(output.mock.calls.flat().join("\n")).toContain(
          "MCP installed successfully.",
        );
        const config = await readFile(f.config, "utf8");
        expect(config).toContain("[mcp_servers.existing]");
        expect(config).toContain("[mcp_servers.server]");
      } finally {
        if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
        else Reflect.deleteProperty(process.stdin, "isTTY");
        if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
        else Reflect.deleteProperty(process.stdout, "isTTY");
        await rm(f.root, { recursive: true, force: true });
      }
    },
  );

  it("installs an explicitly selected wheel while retaining manual integration and artifact provenance", async () => {
    const f = await fixture();
    try {
      const { inspected, wheel } = publishedFixture();
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const packagePlan = planGitHubInstallation(
        inspected,
        undefined,
        wheel,
      ).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: wheel.version,
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.verify.mockResolvedValue({
        status: "connection_verified",
        detail: "connected",
        startupVerified: true,
      });
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--github-source",
        "pypi",
        "--allow-repository-build",
        "--allow-unlocked-dependencies",
        "--allow-lifecycle-scripts",
        "--json",
      ]);
      expect(mocks.install).toHaveBeenCalledWith(
        packagePlan,
        180_000,
        expect.objectContaining({
          allowRepositoryBuild: false,
          allowUnlockedDependencies: true,
          allowLifecycleScripts: false,
        }),
      );
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: true,
        data: {
          installation: {
            github: { publishedWheel: { sha256: wheel.sha256 } },
          },
          states: {
            installed: { status: "completed" },
            configured: { status: "completed" },
            setup_required: { status: "setup_required" },
            connection_verified: { status: "completed" },
          },
        },
      });
      expect(mocks.records.at(-1)).toMatchObject({
        source: expect.stringContaining("PyPI server==1.2.3"),
        github: {
          publishedWheel: { sha256: wheel.sha256 },
          componentPlans: expect.arrayContaining([
            expect.objectContaining({
              type: "mcp-server",
              lifecycleStatus: "verified",
              verification: expect.objectContaining({
                integrationConnectivity: "not_verified",
              }),
            }),
            expect.objectContaining({
              type: "desktop-addon",
              lifecycleStatus: "pending_manual_integration",
            }),
          ]),
        },
      });
      const saved = await readFile(f.config, "utf8");
      expect(saved).toContain("[mcp_servers.existing]");
      expect(saved).toContain("[mcp_servers.server]");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("applies repository-build approval only after GitHub is selected", async () => {
    const f = await fixture();
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    try {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: true,
      });
      Object.defineProperty(process.stdout, "isTTY", {
        configurable: true,
        value: true,
      });
      const { inspected, wheel } = publishedFixture();
      const packagePlan = planGitHubInstallation(inspected).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: "1.2.3",
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.verify.mockResolvedValue({
        status: "connection_verified",
        detail: "connected",
        startupVerified: true,
      });
      const selector = vi.fn().mockResolvedValue("github");
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        selector,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--allow-repository-build",
        "--allow-unlocked-dependencies",
      ]);
      expect(selector).toHaveBeenCalledWith(
        expect.stringContaining("Choose a source"),
        ["pypi", "github"],
        expect.anything(),
      );
      expect(mocks.install).toHaveBeenCalledWith(packagePlan, 180_000, {
        allowLifecycleScripts: false,
        allowRepositoryBuild: true,
      });
      expect(process.exitCode).toBe(0);
    } finally {
      if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
      else Reflect.deleteProperty(process.stdout, "isTTY");
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("validates an upstream method against the selected source", async () => {
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    try {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: true,
      });
      Object.defineProperty(process.stdout, "isTTY", {
        configurable: true,
        value: true,
      });
      const { inspected, wheel } = publishedFixture();
      const selector = vi.fn().mockResolvedValue("github");
      const error = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        selector,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--upstream-method",
        "example",
        "--approve-upstream-execution",
      ]);
      expect(selector).toHaveBeenCalledOnce();
      expect(error.mock.calls.flat().join(" ")).toContain(
        "--upstream-method requires the selected PyPI source",
      );
      expect(mocks.install).not.toHaveBeenCalled();
      expect(mocks.upstreamExecution).not.toHaveBeenCalled();
    } finally {
      if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  it("reports a wheel server initialization failure while retaining the installed configuration", async () => {
    const f = await fixture();
    try {
      const { inspected, wheel } = publishedFixture();
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const packagePlan = planGitHubInstallation(
        inspected,
        undefined,
        wheel,
      ).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: wheel.version,
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.verify.mockResolvedValue({
        status: "initialization_failed",
        detail: "server failed",
        startupVerified: false,
      });
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--github-source",
        "pypi",
        "--allow-unlocked-dependencies",
        "--yes",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: false,
        error: { code: "OPERATIONAL_FAILURE" },
        partial: {
          record: {
            states: {
              installed: { status: "completed" },
              configured: { status: "completed" },
              connection_verified: { status: "failed" },
              setup_required: { status: "setup_required" },
            },
          },
        },
      });
      expect(mocks.records.at(-1)).toMatchObject({
        github: {
          componentPlans: expect.arrayContaining([
            expect.objectContaining({
              type: "mcp-server",
              lifecycleStatus: "failed",
            }),
          ]),
        },
      });
      expect(await readFile(f.config, "utf8")).toContain(
        "[mcp_servers.server]",
      );
      expect(process.exitCode).toBe(1);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("summarizes a successful dry-run without lengthy inspection details", async () => {
    const inspected = report("npm");
    inspected.runtimes.push({
      value: "Node.js",
      source: "package.json",
      confidence: "declared",
    });
    inspected.environmentVariables.push({
      value: "API_KEY",
      source: "server.js",
      confidence: "heuristic",
      required: "unknown",
    });
    inspected.securityWarnings.push("Review this untrusted repository.");
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
    ]);
    const text = output.mock.calls.flat().join("\n");
    expect(text).toContain("GitHub MCP installation preview");
    expect(text).toContain("Server: @acme/server");
    expect(text).toContain("Client: not selected");
    expect(text).toContain("Source: GitHub");
    expect(text).toContain(`Version: ${sha.slice(0, 12)}`);
    expect(text).toContain("Install @acme/server.");
    expect(text).toContain("Dry-run completed. No changes made.");
    expect(text).not.toContain("Review this untrusted repository.");
    expect(text).not.toContain("Proposed installation command:");
    expect(text).not.toContain("API_KEY");
    expect(text).not.toContain("Runtime:");
    expect(text).not.toContain("Verification:");
    expect(text).not.toContain("Rollback:");
    expect(process.exitCode).toBe(0);
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("reports unenforced lockfiles and optional components in a dry-run", async () => {
    const inspected = report("python");
    inspected.inspection.omittedFiles = 2;
    inspected.inspection.treeComplete = false;
    inspected.inspection.filesInspected.push("uv.lock");
    inspected.inspection.unreadableFiles.push("src/server/bundled/addon.py");
    inspected.pythonPackageDataPaths = ["src/server/bundled/addon.py"];
    inspected.components.push(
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
    inspected.manualSteps.push("Install the addon separately.");
    inspected.prerequisites.push({
      value: "External application: ExampleApp",
      source: "README.md",
      confidence: "heuristic",
    });
    inspected.securityWarnings.push("Repository code is untrusted.");
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
    ]);
    const text = output.mock.calls.flat().join("\n");
    expect(text).toContain("Create an isolated Python environment.");
    expect(text).toContain("Optional integration:");
    expect(text).toContain("addon or extension requires separate setup");
    expect(text).toContain("GitHub dependency lockfiles are not enforced");
    expect(text).toContain("Some declared package data was not inspected");
    expect(text).toContain("Dry-run completed. No changes made.");
    expect(text).not.toContain("Blocker:");
    expect(text).not.toContain("container");
    expect(text).not.toContain("Repository code is untrusted.");
    expect(text).not.toContain("External prerequisite");
    expect(process.exitCode).toBe(0);
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("names the selected client and PyPI source in a successful preview", async () => {
    const f = await fixture();
    try {
      const { inspected, wheel } = publishedFixture();
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
        async () => wheel,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--github-source",
        "pypi",
        "--dry-run",
      ]);
      const text = output.mock.calls.flat().join("\n");
      expect(text).toContain("Client: Codex");
      expect(text).toContain("Source: PyPI (separate from GitHub)");
      expect(text).toContain(`Version: ${wheel.version}`);
      expect(text).toContain("Configure Codex.");
      expect(text).toContain("Dry-run completed. No changes made.");
      expect(await readFile(f.config, "utf8")).toBe(f.original);
      expect(mocks.install).not.toHaveBeenCalled();
      expect(mocks.begin).not.toHaveBeenCalled();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("reports unsupported server plans without implying an installation is available", async () => {
    const inspected = report("npm");
    inspected.entryPoints = [];
    inspected.entryPointTargets = [];
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
    ]);
    const text = output.mock.calls.flat().join("\n");
    expect(text).toContain("Status: Unsupported.");
    expect(text).toContain("No unambiguous root package");
    expect(text).toContain("Dry-run completed. No changes made.");
    expect(text).not.toContain("- Install ");
    expect(process.exitCode).toBe(0);
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("keeps complete JSON identical with and without verbose presentation", async () => {
    const inspected = report("npm");
    inspected.inspection.omittedFiles = 1;
    inspected.inspection.treeComplete = false;
    inspected.missingInformation.push("One relevant file was omitted.");
    inspected.securityWarnings.push("Review untrusted source.");
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const flags of [["--json"], ["--json", "--verbose"]]) {
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "--dry-run",
        ...flags,
      ]);
    }
    const normal = JSON.parse(output.mock.calls[0]![0] as string);
    const verbose = JSON.parse(output.mock.calls[1]![0] as string);
    expect(verbose).toEqual(normal);
    expect(normal).toMatchObject({
      schemaVersion: 1,
      ok: true,
      command: "install",
      data: {
        mode: "github-install-plan",
        profile: "Standard Node.js",
        changesApplied: false,
        inspectionReport: {
          inspection: { omittedFiles: 1 },
          missingInformation: ["One relevant file was omitted."],
        },
      },
      warnings: expect.arrayContaining(["Review untrusted source."]),
    });
  });

  it("selects an eligible root server component in a dry-run", async () => {
    const inspected = report("npm");
    const id = planGitHubInstallation(inspected).selectedComponentId!;
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--component",
      id,
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: true,
      data: {
        selectedComponentId: id,
        profile: "Standard Node.js",
        componentPlans: expect.arrayContaining([
          expect.objectContaining({ id, method: "managed-npm" }),
        ]),
      },
    });
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("rejects an unknown component without installing or modifying a client", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(program, undefined, undefined, async () =>
      report("npm"),
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--component",
      "component:unknown",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(mocks.install).not.toHaveBeenCalled();
    expect(mocks.begin).not.toHaveBeenCalled();
  });

  it("allows explicit selection among independent server components without enabling unsupported installation", async () => {
    const inspected = report("python");
    const path = "other/pyproject.toml";
    inspected.components.push({
      value: "Python package",
      source: path,
      confidence: "declared",
    });
    inspected.packages.push({
      value: "pypi:other",
      source: path,
      confidence: "declared",
    });
    inspected.entryPoints.push({
      value: "other",
      source: path,
      confidence: "declared",
    });
    inspected.entryPointTargets.push({
      name: "other",
      target: "other:main",
      source: path,
    });
    const id = planGitHubInstallation(inspected).componentPlans.find(
      (component) => component.source.path === path,
    )!.id;
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--component",
      id,
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: true,
      data: {
        selectedComponentId: id,
        profile: "Manual-assisted",
        commands: [],
      },
    });
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("renders a SHA-pinned dry-run without modifying configuration, state, or packages", async () => {
    const f = await fixture();
    try {
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const inspector = vi.fn(async () => report("npm"));
      const program = new Command();
      registerInstallCommand(program, undefined, undefined, inspector);
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "--client",
        "codex",
        "--branch",
        "main",
        "--dry-run",
        "--json",
      ]);
      const payload = JSON.parse(output.mock.calls[0]![0] as string);
      expect(payload).toMatchObject({
        ok: true,
        data: {
          mode: "github-install-plan",
          commitSha: sha,
          dryRun: true,
          changesApplied: false,
          target: { client: "codex" },
        },
      });
      expect(payload.data.commands[0].args).toContain("--ignore-scripts");
      expect(payload.data.commands[0].args).toContain(
        `https://codeload.github.com/acme/server/tar.gz/${sha}`,
      );
      expect(inspector).toHaveBeenCalledWith("github:acme/server", {
        kind: "branch",
        value: "main",
      });
      expect(await readFile(f.config, "utf8")).toBe(f.original);
      expect(mocks.install).not.toHaveBeenCalled();
      expect(mocks.begin).not.toHaveBeenCalled();
      expect(mocks.records).toEqual([]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("shows runtime, environment, component, verification and rollback details in a human dry-run", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const inspected = report("npm");
    inspected.runtimes.push({
      value: "Node.js",
      source: "package.json",
      confidence: "declared",
    });
    inspected.prerequisites.push({
      value: "External application",
      source: "README.md",
      confidence: "heuristic",
    });
    inspected.environmentVariables.push({
      value: "API_KEY",
      source: "server.js",
      confidence: "heuristic",
      required: "unknown",
    });
    const program = new Command();
    registerInstallCommand(
      program,
      undefined,
      undefined,
      async () => inspected,
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "install",
      "github:acme/server",
      "--dry-run",
      "--verbose",
    ]);
    const text = output.mock.calls.flat().join("\n");
    expect(text).toContain("Component: Node.js package");
    expect(text).toContain("Runtime: Node.js");
    expect(text).toContain("Prerequisite: External application");
    expect(text).toContain(
      "Environment variable (requiredness unknown): API_KEY",
    );
    expect(text).toContain("Verification:");
    expect(text).toContain("Rollback:");
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("uses the managed Python path without separate build approval", async () => {
    const f = await fixture();
    try {
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const inspected = report("python");
      const packagePlan = planGitHubInstallation(inspected).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: "1.0.0",
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.verify.mockResolvedValue({
        status: "connection_verified",
        detail: "connected",
        startupVerified: true,
      });
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "--client",
        "codex",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: true,
        data: {
          installation: {
            github: { profile: "Standard Python", commitSha: sha },
          },
        },
      });
      expect(mocks.install).toHaveBeenCalledWith(packagePlan, 180_000, {
        allowLifecycleScripts: false,
        allowRepositoryBuild: true,
      });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("includes lockfile limitations without blocking a dry-run", async () => {
    const f = await fixture();
    try {
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const inspected = report("python");
      inspected.inspection.filesInspected.push("uv.lock");
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "--dry-run",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: true,
        data: {
          profile: "Standard Python",
          changesApplied: false,
          securityWarnings: expect.arrayContaining([
            expect.stringContaining("lockfile"),
          ]),
        },
      });
      expect(process.exitCode).toBe(0);
      expect(mocks.install).not.toHaveBeenCalled();
      expect(await readFile(f.config, "utf8")).toBe(f.original);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("installs through the existing journal and verifies configuration while preserving other servers", async () => {
    const f = await fixture();
    try {
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const inspected = report("npm");
      const packagePlan = planGitHubInstallation(inspected).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      const launch = managedGitHubLaunch(packagePlan, directory);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: "1.0.0",
        ...launch,
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.verify.mockResolvedValue({
        status: "connection_verified",
        detail: "connected",
        startupVerified: true,
      });
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--yes",
        "--json",
      ]);
      const payload = JSON.parse(output.mock.calls[0]![0] as string);
      expect(payload).toMatchObject({
        ok: true,
        data: {
          installation: { strategy: "managed", github: { commitSha: sha } },
          inspectionReport: {
            commitSha: sha,
            inspection: { filesInspected: ["package.json", "src/server.py"] },
          },
          githubPlan: { commitSha: sha, profile: "Standard Node.js" },
        },
      });
      expect(mocks.install).toHaveBeenCalledWith(packagePlan, 180_000, {
        allowLifecycleScripts: false,
        allowRepositoryBuild: false,
      });
      expect(mocks.begin).toHaveBeenCalledOnce();
      expect(mocks.advance).toHaveBeenCalled();
      expect(mocks.complete).toHaveBeenCalled();
      const saved = await readFile(f.config, "utf8");
      expect(saved).toContain("[mcp_servers.existing]");
      expect(saved).toContain("[mcp_servers.server]");
      expect(mocks.records.at(-1)).toMatchObject({
        github: { commitSha: sha },
        states: {
          installed: { status: "completed" },
          configured: { status: "completed" },
          connection_verified: { status: "completed" },
        },
      });
      const human = reportStates(
        mocks.records.at(-1) as InstallationRecord,
        true,
      );
      expect(human).toContain("mcpInitialization=verified");
      expect(human).toContain("integrationConnectivity=not_verified");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it.each(["python", "npm"] as const)(
    "succeeds for an installed %s server while reporting manual integration pending",
    async (type) => {
      const f = await fixture();
      try {
        const output = vi
          .spyOn(console, "log")
          .mockImplementation(() => undefined);
        const inspected = report(type);
        inspected.components.push({
          value: "Application addon or extension",
          source: "addon.py",
          confidence: "heuristic",
        });
        inspected.manualSteps.push("Install the application addon separately.");
        inspected.prerequisites.push({
          value: "External application: ExampleApp",
          source: "README.md",
          confidence: "heuristic",
        });
        const packagePlan = planGitHubInstallation(inspected).package!;
        const directory = managedGitHubInstallPath(packagePlan);
        mocks.install.mockResolvedValue({
          directory,
          packageIdentifier: packagePlan.identifier,
          installedVersion: "1.0.0",
          ...managedGitHubLaunch(packagePlan, directory),
          reused: false,
          lifecycleScriptsEnabled: false,
        });
        mocks.verify.mockResolvedValue({
          status: "connection_verified",
          detail: "connected",
          startupVerified: true,
        });
        const program = new Command();
        registerInstallCommand(
          program,
          undefined,
          undefined,
          async () => inspected,
        );
        await program.parseAsync([
          "node",
          "mcpget",
          "install",
          "github:acme/server",
          "codex",
          ...(type === "python" ? ["--allow-repository-build"] : []),
          "--yes",
          "--json",
        ]);
        const payload = JSON.parse(output.mock.calls[0]![0] as string);
        expect(payload).toMatchObject({
          ok: true,
          data: {
            states: {
              installed: { status: "completed" },
              configured: { status: "completed" },
              setup_required: { status: "setup_required" },
              connection_verified: { status: "completed" },
            },
          },
          warnings: expect.arrayContaining([
            expect.stringContaining(
              "external integration has not been verified",
            ),
          ]),
        });
        expect(process.exitCode).toBe(0);
        expect(await readFile(f.config, "utf8")).toContain(
          "[mcp_servers.server]",
        );
        expect(mocks.install).toHaveBeenCalledWith(
          packagePlan,
          180_000,
          expect.objectContaining({ allowRepositoryBuild: type === "python" }),
        );
        expect(mocks.records.at(-1)).toMatchObject({
          github: {
            manualActions: expect.arrayContaining([
              "Install the application addon separately.",
              "Confirm the external application is available and complete its integration setup separately.",
            ]),
            componentPlans: expect.arrayContaining([
              expect.objectContaining({
                type: "mcp-server",
                verification: {
                  packageInstallation: "verified",
                  executableAvailability: "verified",
                  mcpInitialization: "verified",
                  externalApplicationAvailability: "not_verified",
                  addonInstallation: "not_verified",
                  integrationConnectivity: "not_verified",
                },
              }),
              expect.objectContaining({
                type: "desktop-addon",
                status: "manual",
                verification: expect.objectContaining({
                  addonInstallation: "not_verified",
                }),
              }),
            ]),
          },
          states: {
            configured: { status: "completed" },
            setup_required: { status: "setup_required" },
            connection_verified: { status: "completed" },
          },
        });
        const human = reportStates(
          mocks.records.at(-1) as InstallationRecord,
          false,
          planGitHubInstallation(inspected),
        );
        expect(human).toContain("MCP installed successfully.");
        expect(human).toContain("Status: Installed and initialized");
        expect(human).toContain("addon or extension requires separate setup");
        expect(human).not.toContain("Security warning:");
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    },
  );

  it("reports verification failure rather than treating a written configuration as success", async () => {
    const f = await fixture();
    try {
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const inspected = report("npm");
      inspected.manualSteps.push("Install the application addon separately.");
      inspected.components.push({
        value: "Application addon or extension",
        source: "addon.py",
        confidence: "heuristic",
      });
      const packagePlan = planGitHubInstallation(inspected).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: "1.0.0",
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.verify.mockResolvedValue({
        status: "initialization_failed",
        detail: "fixture connection failed",
        startupVerified: false,
      });
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--yes",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: false,
        error: { code: "OPERATIONAL_FAILURE" },
        warnings: expect.arrayContaining([
          expect.stringContaining("external integration has not been verified"),
        ]),
      });
      expect(mocks.records.at(-1)).toMatchObject({
        github: {
          componentPlans: expect.arrayContaining([
            expect.objectContaining({
              type: "mcp-server",
              verification: expect.objectContaining({
                packageInstallation: "verified",
                executableAvailability: "verified",
                mcpInitialization: "failed",
                integrationConnectivity: "not_verified",
              }),
            }),
          ]),
        },
        states: {
          configured: { status: "completed" },
          connection_verified: { status: "failed" },
          setup_required: { status: "setup_required" },
        },
      });
      expect(
        reportStates(
          mocks.records.at(-1) as InstallationRecord,
          false,
          planGitHubInstallation(inspected),
        ),
      ).toContain("Installation failed.\nReason: fixture connection failed");
      expect(process.exitCode).toBe(1);
      expect(await readFile(f.config, "utf8")).toContain(
        "[mcp_servers.existing]",
      );
      expect(await readFile(f.config, "utf8")).toContain(
        "[mcp_servers.server]",
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("does not change client configuration when package installation fails", async () => {
    const f = await fixture();
    try {
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      mocks.install.mockRejectedValue(new Error("fixture installation failed"));
      const program = new Command();
      registerInstallCommand(program, undefined, undefined, async () =>
        report("npm"),
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--yes",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: false,
      });
      expect(await readFile(f.config, "utf8")).toBe(f.original);
      expect(mocks.verify).not.toHaveBeenCalled();
      expect(mocks.records.at(-1)).toMatchObject({
        github: {
          componentPlans: expect.arrayContaining([
            expect.objectContaining({
              type: "mcp-server",
              status: "failed",
              verification: expect.objectContaining({
                packageInstallation: "failed",
                executableAvailability: "not_verified",
              }),
            }),
          ]),
        },
        states: { installed: { status: "failed" } },
      });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("reports configuration failure and releases the managed association", async () => {
    const f = await fixture();
    try {
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      vi.spyOn(CodexAdapter.prototype, "add").mockRejectedValue(
        new Error("fixture configuration failure"),
      );
      const inspected = report("npm");
      const packagePlan = planGitHubInstallation(inspected).package!;
      const directory = managedGitHubInstallPath(packagePlan);
      mocks.install.mockResolvedValue({
        directory,
        packageIdentifier: packagePlan.identifier,
        installedVersion: "1.0.0",
        ...managedGitHubLaunch(packagePlan, directory),
        reused: false,
        lifecycleScriptsEnabled: false,
      });
      mocks.verify.mockResolvedValue({
        status: "connection_verified",
        detail: "connected",
        startupVerified: true,
      });
      const program = new Command();
      registerInstallCommand(
        program,
        undefined,
        undefined,
        async () => inspected,
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "install",
        "github:acme/server",
        "codex",
        "--yes",
        "--json",
      ]);
      expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
        ok: false,
      });
      expect(mocks.release).toHaveBeenCalledOnce();
      expect(mocks.records.at(-1)).toMatchObject({
        states: {
          installed: { status: "completed" },
          configured: { status: "failed" },
        },
      });
      expect(await readFile(f.config, "utf8")).toBe(f.original);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});
