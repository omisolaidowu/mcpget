import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerInspectCommand } from "../../src/cli/commands/inspect.js";
import { GitHubApiClient } from "../../src/discovery/github/github-api-client.js";
import { inspectGitHubRepository } from "../../src/discovery/github/repository-inspection.js";
import { planGitHubInstallation } from "../../src/installers/github-install-plan.js";
import {
  parseGitHubRepository,
  resolveGitHubRepository,
} from "../../src/discovery/github/repository-resolver.js";

const SHA = "a".repeat(40);
const TAG_SHA = "b".repeat(40);
const base = "/repos/acme/project";

function json(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

function mockedClient(
  files: Record<string, string> = {},
  overrides?: (url: URL, init: RequestInit | undefined) => Response | undefined,
) {
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const custom = overrides?.(url, init);
      if (custom) return custom;
      if (url.pathname === base)
        return json({
          full_name: "acme/project",
          default_branch: "main",
          private: false,
          language: "Python",
          topics: ["mcp"],
          description: "An MCP server",
        });
      if (url.pathname === `${base}/git/ref/heads/main`)
        return json({
          ref: "refs/heads/main",
          object: { type: "commit", sha: SHA },
        });
      if (url.pathname === `${base}/git/ref/heads/develop`)
        return json({
          ref: "refs/heads/develop",
          object: { type: "commit", sha: SHA },
        });
      if (url.pathname === `${base}/git/ref/tags/v1.0.0`)
        return json({
          ref: "refs/tags/v1.0.0",
          object: { type: "tag", sha: TAG_SHA },
        });
      if (url.pathname === `${base}/git/tags/${TAG_SHA}`)
        return json({ object: { type: "commit", sha: SHA } });
      if (url.pathname === `${base}/commits/aaaaaaa`) return json({ sha: SHA });
      if (url.pathname === `${base}/releases/latest`)
        return json({
          tag_name: "v1.0.0",
          published_at: "2025-01-01T00:00:00Z",
        });
      if (url.pathname === `${base}/git/trees/${SHA}`)
        return json({
          truncated: false,
          tree: Object.keys(files).map((path) => ({
            path,
            type: "blob",
            mode: "100644",
          })),
        });
      if (url.hostname === "raw.githubusercontent.com") {
        const path = decodeURIComponent(
          url.pathname.slice(`/acme/project/${SHA}/`.length),
        );
        return files[path] === undefined
          ? json(undefined, 404)
          : new Response(files[path]);
      }
      return json(undefined, 404);
    },
  );
  const client = new GitHubApiClient({
    fetchImpl,
    token: "example-token",
    maxRetries: 0,
  });
  return { client, fetchImpl };
}

const pythonFiles = {
  "README.md":
    "# MCP server\nInstall the application addon and start the application.",
  "pyproject.toml": `[project]
name = "example-server"
requires-python = ">=3.10"
dependencies = ["mcp>=1"]
[project.scripts]
example-server = "server:main"`,
  "src/server.py": `from mcp.server.fastmcp import FastMCP
import os
server = FastMCP("example")
@server.tool()
def test():
    return os.environ["SERVICE_TOKEN"]`,
  "blender_addon.py": "def register():\n    register_class(MyAddon)",
};

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe("GitHub repository resolution", () => {
  it("validates GitHub identifiers and rejects URLs with credentials, paths, or query strings", () => {
    expect(parseGitHubRepository("github:acme/project.git")).toEqual({
      owner: "acme",
      name: "project",
      url: "https://github.com/acme/project",
    });
    expect(parseGitHubRepository("https://github.com/acme/project/").name).toBe(
      "project",
    );
    for (const value of [
      "https://github.com/acme/project/tree/main",
      "https://user:pass@github.com/acme/project",
      "https://github.com/acme/project?token=secret",
      "https://evil.example/acme/project",
      "github:../project",
    ])
      expect(() => parseGitHubRepository(value)).toThrow();
  });

  it("resolves default and explicit branches, annotated tags and abbreviated commits to full SHAs", async () => {
    const { client } = mockedClient();
    const identity = parseGitHubRepository("github:acme/project");
    for (const ref of [
      undefined,
      { kind: "branch", value: "develop" },
      { kind: "tag", value: "v1.0.0" },
      { kind: "commit", value: "aaaaaaa" },
    ] as const) {
      const resolved = await resolveGitHubRepository(client, identity, ref);
      expect(resolved.commitSha).toBe(SHA);
      expect(resolved.latestRelease?.tagName).toBe("v1.0.0");
    }
  });

  it("reports missing and private repositories and API rate limits", async () => {
    const identity = parseGitHubRepository("github:acme/project");
    const missing = mockedClient({}, () => json(undefined, 404));
    await expect(
      resolveGitHubRepository(missing.client, identity),
    ).rejects.toMatchObject({ status: 404 });
    const privateRepo = mockedClient({}, () =>
      json({
        full_name: "acme/project",
        default_branch: "main",
        private: true,
      }),
    );
    await expect(
      resolveGitHubRepository(privateRepo.client, identity),
    ).rejects.toThrow("Only public");
    const rateLimited = mockedClient({}, () =>
      json({ message: "rate limit" }, 403, { "x-ratelimit-remaining": "0" }),
    );
    await expect(
      resolveGitHubRepository(rateLimited.client, identity),
    ).rejects.toMatchObject({ reason: "rate_limit" });
  });

  it("rejects malformed, moving, and mismatched reference responses", async () => {
    const { client } = mockedClient({}, (url) =>
      url.pathname.endsWith("/git/ref/heads/main")
        ? json({
            ref: "refs/heads/other",
            object: { type: "commit", sha: SHA },
          })
        : undefined,
    );
    await expect(
      resolveGitHubRepository(
        client,
        parseGitHubRepository("github:acme/project"),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });
    await expect(
      resolveGitHubRepository(
        client,
        parseGitHubRepository("github:acme/project"),
        { kind: "commit", value: "main" },
      ),
    ).rejects.toMatchObject({ reason: "invalid_query" });
  });
});

describe("static GitHub inspection", () => {
  it("preserves upstream method evidence and options in inspection and installation plans", async () => {
    const { client } = mockedClient({
      ...pythonFiles,
      "README.md": "# MCP server\nRun `uvx example-server setup`.",
      "src/cli.py":
        'setup = parsers.add_parser("setup")\nsetup.add_argument("--dry-run")',
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.installationMethods).toEqual([
      expect.objectContaining({
        command: "uvx example-server setup",
        source: { path: "README.md", line: 2, commitSha: SHA },
        options: expect.arrayContaining([
          expect.objectContaining({
            name: "--dry-run",
            confidence: "heuristic",
          }),
        ]),
      }),
    ]);
    expect(planGitHubInstallation(report).installationMethods).toEqual(
      report.installationMethods,
    );
  });

  function scopedPythonFiles(): Record<string, string> {
    return {
      "README.md": "# MCP server\nInstall the addon addon.py separately.",
      "pyproject.toml": `[build-system]
requires = ["setuptools>=77", "wheel"]
build-backend = "setuptools.build_meta"
[project]
name = "example-server"
version = "1.0.0"
dependencies = ["mcp>=1"]
[project.scripts]
example-server = "server.main:main"
[tool.setuptools]
package-dir = {"" = "src"}
packages = ["server"]
include-package-data = false`,
      "src/server/__init__.py": "",
      "src/server/main.py":
        'from mcp.server.fastmcp import FastMCP\nserver = FastMCP("test")\n@server.tool()\ndef tool(): pass\ndef main(): pass',
      "addon.py": "unreadable",
      ...Object.fromEntries(
        Array.from({ length: 28 }, (_, index) => [
          `tests/test_${String(index).padStart(2, "0")}.py`,
          "pass",
        ]),
      ),
    };
  }

  it("scopes an explicit Python package independently from omitted tests and an unreadable external addon", async () => {
    const files = scopedPythonFiles();
    const { client } = mockedClient(files, (url) =>
      url.hostname === "raw.githubusercontent.com" &&
      url.pathname.endsWith("/addon.py")
        ? json(undefined, 404)
        : undefined,
    );
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.inspection.omittedFiles).toBeGreaterThan(0);
    expect(report.inspection.unreadableFiles).toContain("addon.py");
    expect(report.inspection.pythonComponentScope).toMatchObject({
      relevantFilesComplete: true,
      excludedFiles: expect.arrayContaining([
        "addon.py",
        expect.stringMatching(/^tests\//),
      ]),
    });
    const plan = planGitHubInstallation(report);
    expect(plan.package?.type).toBe("python");
    expect(plan.manualActions).toContain(
      "Review and install the application addon or extension separately.",
    );
    expect(plan.securityWarnings).toContain(
      "Some repository files were not inspected; the declared Python component scope excludes them. This is not a security audit.",
    );
  });

  it.each([
    "runtime",
    "runtime-addon-import",
    "dynamic-file-loading",
    "package-data",
    "unreadable-package-data",
    "build-script",
    "metadata-file",
    "symlink",
  ] as const)(
    "reports incomplete %s inputs without assuming the server cannot install",
    async (kind) => {
      const files = scopedPythonFiles();
      if (kind === "runtime")
        for (let index = 0; index < 30; index++)
          files[`src/server/module_${String(index).padStart(2, "0")}.py`] =
            "pass";
      if (kind === "runtime-addon-import")
        files["src/server/main.py"] += "\nimport addon";
      if (kind === "dynamic-file-loading")
        files["src/server/main.py"] += '\nopen("some-resource")';
      if (kind === "package-data" || kind === "unreadable-package-data") {
        files["pyproject.toml"] +=
          '\n[tool.setuptools.package-data]\nserver = ["addon.py"]';
        files["src/server/addon.py"] = "unreadable";
        files["README.md"] += "\nInstall addon src/server/addon.py separately.";
        if (kind === "package-data")
          files["src/server/main.py"] += "\nfrom server import addon";
      }
      if (kind === "build-script") files["setup.py"] = "pass";
      if (kind === "metadata-file")
        files["pyproject.toml"] = files["pyproject.toml"]!.replace(
          'version = "1.0.0"',
          'version = "1.0.0"\nreadme = "tests/test_27.py"',
        );
      const { client } = mockedClient(files, (url) => {
        if (kind === "symlink" && url.pathname === `${base}/git/trees/${SHA}`)
          return json({
            truncated: false,
            tree: Object.keys(files).map((path) => ({
              path,
              type: "blob",
              mode: path === "addon.py" ? "120000" : "100644",
            })),
          });
        if (
          url.hostname === "raw.githubusercontent.com" &&
          url.pathname.endsWith("/addon.py")
        )
          return json(undefined, 404);
        return undefined;
      });
      const report = await inspectGitHubRepository(
        "github:acme/project",
        undefined,
        client,
      );
      expect(report.inspection.pythonComponentScope).toBeUndefined();
      const plan = planGitHubInstallation(report);
      expect(plan.package).toBeDefined();
      expect(plan.securityWarnings.join(" ")).toContain(
        "inspection is incomplete",
      );
    },
  );

  it("does not fetch relevant symlinks or silently ignore a symlinked lockfile", async () => {
    const files = {
      "pyproject.toml": pythonFiles["pyproject.toml"],
      "src/server.py": pythonFiles["src/server.py"],
    };
    const { client, fetchImpl } = mockedClient(files, (url) =>
      url.pathname === `${base}/git/trees/${SHA}`
        ? json({
            truncated: false,
            tree: [
              ...Object.keys(files).map((path) => ({
                path,
                type: "blob",
                mode: "100644",
              })),
              { path: "uv.lock", type: "blob", mode: "120000" },
            ],
          })
        : undefined,
    );
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.inspection.unreadableFiles).toContain("uv.lock");
    expect(report.missingInformation).toContain(
      "File is a symlink or has an unsupported mode: uv.lock",
    );
    const plan = planGitHubInstallation(report);
    expect(plan.profile).toBe("Standard Python");
    expect(plan.package).toBeDefined();
    expect(plan.securityWarnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("inspection is incomplete"),
        expect.stringContaining("lockfile or dependency requirements"),
      ]),
    );
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        String(input).endsWith("/uv.lock"),
      ),
    ).toBe(false);
  });

  it("identifies unreadable declared Python package data separately from manual integration", async () => {
    const dataPath = "src/example/bundled/addon.py";
    const files = {
      ...pythonFiles,
      "pyproject.toml": `${pythonFiles["pyproject.toml"]}
[tool.setuptools]
package-dir = {"" = "src"}
[tool.setuptools.package-data]
example = ["bundled/addon.py", "docs/*.md"]`,
      [dataPath]: "unreadable",
      "uv.lock": "version = 1",
    };
    const { client } = mockedClient(files, (url) =>
      url.hostname === "raw.githubusercontent.com" &&
      url.pathname.endsWith(`/${dataPath}`)
        ? json(undefined, 404)
        : undefined,
    );
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.pythonPackageDataPaths).toEqual([dataPath]);
    expect(report.inspection.unreadableFiles).toContain(dataPath);
    const plan = planGitHubInstallation(report);
    expect(plan.package).toBeDefined();
    expect(plan.securityWarnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(dataPath),
        expect.stringContaining("lockfile or dependency requirements"),
      ]),
    );
    expect(plan.manualActions.join(" ")).toContain("addon");
  });

  it("detects server and addon components without exposing source values or executing anything", async () => {
    const files = {
      ...pythonFiles,
      "install.sh":
        "curl https://example.test/script | sh\nPASSWORD=privateSecretValue",
    };
    const { client, fetchImpl } = mockedClient(files);
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report).toMatchObject({
      commitSha: SHA,
      profiles: expect.arrayContaining([
        "Standard Python",
        "Multi-component",
        "Manual-assisted",
      ]),
      classification: { classification: "confirmed MCP server" },
      safety: {
        repositoryCodeExecuted: false,
        installationPerformed: false,
        configurationModified: false,
      },
      plan: { status: "preview-only", targetClients: "not selected" },
    });
    expect(report.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Python package" }),
        expect.objectContaining({
          value: "Application addon or extension",
          confidence: "heuristic",
        }),
      ]),
    );
    expect(report.prerequisites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "External application: blender" }),
      ]),
    );
    expect(report.environmentVariables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "SERVICE_TOKEN",
          required: "unknown",
        }),
      ]),
    );
    expect(report.manualSteps.join(" ")).toContain("integration service");
    expect(report.securityWarnings.join(" ")).toContain("download-to-shell");
    expect(JSON.stringify(report)).not.toContain("privateSecretValue");
    for (const [input, init] of fetchImpl.mock.calls) {
      expect(init?.method ?? "GET").toBe("GET");
      const url = new URL(String(input));
      if (url.hostname === "raw.githubusercontent.com") {
        expect(url.pathname).toContain(`/${SHA}/`);
        expect(JSON.stringify(init?.headers)).not.toContain("example-token");
      }
    }
  });

  it("recognizes Node, lockfiles, Docker and package lifecycle risks", async () => {
    const { client } = mockedClient({
      "package.json": JSON.stringify({
        name: "@acme/server",
        bin: { serve: "index.js" },
        engines: { node: ">=20" },
        scripts: { postinstall: "dangerous" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: 9",
      Dockerfile: "FROM node:20",
      "compose.yaml": "services: {}",
    });
    const report = await inspectGitHubRepository(
      "https://github.com/acme/project",
      undefined,
      client,
    );
    expect(report.profiles).toEqual(
      expect.arrayContaining(["Standard Node.js", "Containerized"]),
    );
    expect(report.packages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "npm:@acme/server" }),
      ]),
    );
    expect(report.packageManagers).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "pnpm" })]),
    );
    expect(report.securityWarnings.join(" ")).toContain("lifecycle scripts");
    expect(report.missingInformation.join(" ")).toContain("README");
  });

  it("reports malformed manifests and unknown profiles without assuming installability", async () => {
    const malformed = mockedClient({
      "pyproject.toml": "[project\n",
      "package.json": "{",
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      malformed.client,
    );
    expect(report.missingInformation.join(" ")).toContain(
      "Malformed Python manifest",
    );
    expect(report.missingInformation.join(" ")).toContain(
      "Malformed Node.js manifest",
    );
    const unknown = mockedClient({ "README.md": "An unrelated project" });
    const unknownReport = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      unknown.client,
    );
    expect(unknownReport.profiles).toEqual(["Unknown or unsupported"]);
    expect(unknownReport.plan.commands).toEqual([]);
    expect(unknownReport.manualSteps.join(" ")).toContain(
      "no supported installation profile",
    );
  });

  it("bounds retrieved files and reports incomplete inspection", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 35; i += 1)
      files[`src/file${i}.py`] = "print('not executed')";
    const { client, fetchImpl } = mockedClient(files);
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.inspection.filesInspected).toHaveLength(24);
    expect(report.inspection.treeComplete).toBe(false);
    expect(report.missingInformation.join(" ")).toContain("limited to 24");
    expect(
      fetchImpl.mock.calls.filter(
        ([url]) =>
          new URL(String(url)).hostname === "raw.githubusercontent.com",
      ),
    ).toHaveLength(24);
  });

  it("does not fetch symbolic links even when their names look relevant", async () => {
    const { client, fetchImpl } = mockedClient({}, (url) =>
      url.pathname === `${base}/git/trees/${SHA}`
        ? json({
            truncated: false,
            tree: [
              { path: "README.md", type: "blob", mode: "120000" },
              { path: "server.py", type: "blob", mode: "100644" },
            ],
          })
        : url.hostname === "raw.githubusercontent.com"
          ? new Response("print('static')")
          : undefined,
    );
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.inspection.filesInspected).toEqual(["server.py"]);
    expect(
      fetchImpl.mock.calls.some(([url]) => String(url).endsWith("/README.md")),
    ).toBe(false);
  });

  it("does not fetch an addon symlink while planning the server", async () => {
    const files = {
      ...pythonFiles,
      "README.md": "Install the application addon from addon.py.",
      "addon.py": "untrusted target",
    };
    const { client, fetchImpl } = mockedClient(files, (url) =>
      url.pathname === `${base}/git/trees/${SHA}`
        ? json({
            truncated: false,
            tree: Object.keys(files).map((path) => ({
              path,
              type: "blob",
              mode: path === "addon.py" ? "120000" : "100644",
            })),
          })
        : undefined,
    );
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.components).toContainEqual(
      expect.objectContaining({
        source: "addon.py",
        value: "Application addon or extension",
      }),
    );
    expect(planGitHubInstallation(report).profile).toBe("Standard Python");
    expect(
      fetchImpl.mock.calls.some(([url]) => String(url).endsWith("/addon.py")),
    ).toBe(false);
  });

  it("recognizes an oversized addon from its tree path and identifies an application from README evidence", async () => {
    const { client } = mockedClient({
      "README.md":
        "Install the Blender addon from addon.py and start its integration server.",
      "pyproject.toml": pythonFiles["pyproject.toml"],
      "src/server.py": pythonFiles["src/server.py"],
      "addon.py": "x".repeat(256_001),
    });

    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.profiles).toEqual(
      expect.arrayContaining(["Multi-component", "Manual-assisted"]),
    );
    expect(report.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "Application addon or extension",
          source: "addon.py",
        }),
        expect.objectContaining({ value: "MCP server" }),
      ]),
    );
    expect(report.prerequisites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "External application: Blender",
          source: "README.md",
        }),
      ]),
    );
    expect(report.inspection.treeComplete).toBe(false);
    expect(report.missingInformation.join(" ")).toContain(
      "size limit: addon.py",
    );
  });

  it("does not classify an unreadable addon-named file without documentation evidence", async () => {
    const { client } = mockedClient({
      "README.md": "An MCP server.",
      "addon_manager.py": "x".repeat(256_001),
      "pyproject.toml": pythonFiles["pyproject.toml"],
      "src/server.py": pythonFiles["src/server.py"],
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.components).not.toContainEqual(
      expect.objectContaining({ value: "Application addon or extension" }),
    );
    expect(report.inspection.unreadableFiles).toContain("addon_manager.py");
    expect(planGitHubInstallation(report).profile).toBe("Standard Python");
  });

  it("uses production implementation evidence rather than addon names or tests", async () => {
    const { client } = mockedClient({
      "README.md":
        "An MCP integration.\n```python\ndef register():\n    register_class(Example)\n```",
      "tests/test_addon.py": "def register():\n    register_class(Fake)",
      "src/addon_manager.py": "def manage_addon(): pass",
      "examples/extension.py": "def register():\n    register_class(Fake)",
      "setup.py": "def register():\n    register_class(Fake)",
      "src/plugin.py": "def register():\n    register_class(RealExtension)",
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    const addons = report.components.filter(
      (component) => component.value === "Application addon or extension",
    );
    expect(addons.map((component) => component.source)).toEqual([
      "src/plugin.py",
    ]);
  });
});

describe("component inspection", () => {
  it("does not attribute server evidence from a nested package to an unrelated root executable", async () => {
    const { client } = mockedClient({
      "README.md": "An MCP server.",
      "pyproject.toml": `[project]
name = "root-tool"
[project.scripts]
root-tool = "tool:main"`,
      "services/child/pyproject.toml": `[project]
name = "child"
dependencies = ["mcp>=1"]`,
      "services/child/server.py": pythonFiles["src/server.py"],
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.classification.classification).toBe("confirmed MCP server");
    const plan = planGitHubInstallation(report);
    expect(plan.package).toBeUndefined();
    expect(plan.manualActions).toContain(
      "Nested package server evidence is present or unavailable; root package attribution is uncertain.",
    );
  });

  it("plans a Python server independently of a desktop addon and optional container", async () => {
    const { client } = mockedClient({
      "README.md": "An MCP server. Install the PaintApp addon separately.",
      "pyproject.toml": pythonFiles["pyproject.toml"],
      "src/server.py": pythonFiles["src/server.py"],
      "paint_plugin.py": "def register():\n    register_class(Plugin)",
      Dockerfile: "FROM scratch",
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    const plan = planGitHubInstallation(report);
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
          type: "alternative-deployment",
          confidence: "heuristic",
        }),
      ]),
    );
  });

  it("installs the Node server separately from the IDE extension with an unenforced lockfile", async () => {
    const { client } = mockedClient({
      "README.md": "An MCP server with an IDE extension.",
      "package.json": JSON.stringify({
        name: "example-server",
        dependencies: { "@modelcontextprotocol/sdk": "^1.0.0" },
        bin: { "example-server": "src/index.js" },
      }),
      "src/index.js":
        'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";\nconst server = new McpServer({ name: "example" });\nserver.registerTool("ping", {}, () => ({}));',
      "editor/package.json": JSON.stringify({
        name: "editor-plugin",
        engines: { vscode: "^1.0.0" },
        contributes: { commands: [] },
      }),
      "package-lock.json": "{}",
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    const plan = planGitHubInstallation(report);
    expect(plan.package).toBeDefined();
    expect(report.prerequisites).not.toContainEqual(
      expect.objectContaining({ value: "External application: IDE" }),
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

  it("recognizes IDE extension metadata and a Python lockfile without executing content", async () => {
    const { client } = mockedClient({
      "package.json": JSON.stringify({
        name: "editor-plugin",
        engines: { vscode: "^1.0.0" },
        contributes: { commands: [] },
      }),
      "poetry.lock": "[[package]]\nname = 'example'",
      "README.md": "An MCP integration.",
    });
    const report = await inspectGitHubRepository(
      "github:acme/project",
      undefined,
      client,
    );
    expect(report.components).toContainEqual(
      expect.objectContaining({
        value: "IDE integration or extension",
        source: "package.json",
      }),
    );
    expect(report.packageManagers).toContainEqual(
      expect.objectContaining({ value: "Poetry" }),
    );
    expect(report.manualSteps).toContain(
      "Review the IDE extension and install it separately if required.",
    );
    expect(report.safety).toMatchObject({
      repositoryCodeExecuted: false,
      installationPerformed: false,
    });
  });
});

describe("GitHub inspection CLI", () => {
  it("uses a concise default and preserves detailed evidence with --verbose", async () => {
    const { client } = mockedClient(pythonFiles);
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const flags of [[], ["--verbose"]]) {
      const program = new Command();
      registerInspectCommand(
        program,
        { getByIdentifier: vi.fn() },
        (input, selection) => inspectGitHubRepository(input, selection, client),
      );
      await program.parseAsync([
        "node",
        "mcpget",
        "inspect",
        "github:acme/project",
        ...flags,
      ]);
    }
    const lines = output.mock.calls.map((call) => String(call[0]));
    const marker = lines.findIndex(
      (line, index) =>
        index > 0 && line.includes("Read-only GitHub Repository Inspection"),
    );
    const concise = lines.slice(0, marker).join("\n");
    const detailed = lines.slice(marker).join("\n");
    expect(concise).toContain(`acme/project @ ${SHA.slice(0, 12)}`);
    expect(concise).toContain("Security warning:");
    expect(concise).toContain("No repository code was executed");
    expect(concise).not.toContain("Environment variable");
    expect(detailed).toContain("Environment variable");
    expect(detailed).toContain("Evidence:");
    expect(detailed).toContain("filesInspected");
  });

  it("outputs a versioned JSON report and forwards the selected reference", async () => {
    const { client } = mockedClient(pythonFiles);
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const registry = { getByIdentifier: vi.fn() };
    const program = new Command();
    registerInspectCommand(program, registry, (input, selection) =>
      inspectGitHubRepository(input, selection, client),
    );
    await program.parseAsync([
      "node",
      "mcpget",
      "inspect",
      "github:acme/project",
      "--tag",
      "v1.0.0",
      "--json",
    ]);
    const payload = JSON.parse(output.mock.calls[0]![0] as string);
    expect(payload).toMatchObject({
      ok: true,
      command: "inspect",
      data: {
        mode: "github-repository-inspection",
        selectedReference: { kind: "tag", value: "v1.0.0" },
        commitSha: SHA,
        plan: { status: "preview-only" },
      },
    });
    const verboseProgram = new Command();
    registerInspectCommand(verboseProgram, registry, (input, selection) =>
      inspectGitHubRepository(input, selection, client),
    );
    await verboseProgram.parseAsync([
      "node",
      "mcpget",
      "inspect",
      "github:acme/project",
      "--tag",
      "v1.0.0",
      "--json",
      "--verbose",
    ]);
    expect(JSON.parse(output.mock.calls[1]![0] as string)).toEqual(payload);
    expect(registry.getByIdentifier).not.toHaveBeenCalled();
  });

  it("rejects conflicting references before invoking a provider", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const inspector = vi.fn();
    const program = new Command();
    registerInspectCommand(program, { getByIdentifier: vi.fn() }, inspector);
    await program.parseAsync([
      "node",
      "mcpget",
      "inspect",
      "github:acme/project",
      "--tag",
      "v1",
      "--branch",
      "main",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(inspector).not.toHaveBeenCalled();
  });
});
