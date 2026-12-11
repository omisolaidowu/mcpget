import { access, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { discoverGitHubInstallationMethods } from "../../src/discovery/github/installation-methods.js";
import type { PublishedPythonWheel } from "../../src/discovery/pypi-release.js";
import type { GitHubPackagePlan } from "../../src/installers/github-install-plan.js";
import { runUpstreamPreview } from "../../src/installers/upstream-preview.js";

const sha = "a".repeat(40);
const wheel = {
  name: "example",
  version: "1.2.3",
  filename: "example-1.2.3-py3-none-any.whl",
  url: "https://files.pythonhosted.org/packages/aa/bb/example-1.2.3-py3-none-any.whl",
  sha256: "b".repeat(64),
  dependencies: ["mcp>=1"],
};
const plan: GitHubPackagePlan = {
  type: "python",
  identifier: "example",
  entryPoint: "example",
  repositoryUrl: "https://github.com/acme/example",
  commitSha: sha,
  declaredVersion: "1.2.3",
  publishedWheel: wheel,
};
const method = discoverGitHubInstallationMethods(
  [
    { path: "README.md", content: "`uvx example setup`" },
    {
      path: "cli.py",
      content: 'p = sub.add_parser("setup")\np.add_argument("--dry-run")',
    },
  ],
  sha,
)[0]!;

describe("approved upstream preview", () => {
  it("uses the selected wheel, runs only the dry-run, isolates the environment and cleans temporary files", async () => {
    let wheelPath = "";
    const download = vi.fn(
      async (_wheel: PublishedPythonWheel, path: string) => {
        wheelPath = path;
        await writeFile(path, "fixture");
      },
    );
    const run = vi.fn(async () => {});
    await runUpstreamPreview(method, plan, { download, run });
    expect(download).toHaveBeenCalledWith(wheel, wheelPath);
    expect(run).toHaveBeenCalledWith(
      "uvx",
      expect.arrayContaining([
        "--isolated",
        "--no-config",
        "--no-cache",
        "--no-build",
        "--no-python-downloads",
        "--from",
        wheelPath,
        "example",
        "setup",
        "--dry-run",
      ]),
      180_000,
      expect.objectContaining({
        stdio: "inherit",
        env: expect.not.objectContaining({ GITHUB_TOKEN: expect.anything() }),
      }),
    );
    await expect(access(wheelPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unverified options, different revisions, different packages and arbitrary shell commands", async () => {
    const run = vi.fn(async () => {});
    for (const candidate of [
      { ...method, options: [] },
      { ...method, source: { ...method.source, commitSha: "c".repeat(40) } },
      { ...method, command: "uvx other setup" },
      { ...method, command: "uvx example setup; echo injected" },
    ])
      await expect(
        runUpstreamPreview(candidate, plan, { run }),
      ).rejects.toThrow("unsupported");
    expect(run).not.toHaveBeenCalled();
  });

  it("surfaces upstream errors and cleans up the temporary wheel", async () => {
    let wheelPath = "";
    const download = vi.fn(
      async (_wheel: PublishedPythonWheel, path: string) => {
        wheelPath = path;
        await writeFile(path, "fixture");
      },
    );
    await expect(
      runUpstreamPreview(method, plan, {
        download,
        run: vi.fn(async () => {
          throw new Error("upstream failed");
        }),
      }),
    ).rejects.toThrow("upstream failed");
    await expect(access(wheelPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
