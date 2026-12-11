import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverGitHubInstallationMethods } from "../../src/discovery/github/installation-methods.js";
import type { GitHubPackagePlan } from "../../src/installers/github-install-plan.js";
import {
  executeUpstreamOperation,
  planUpstreamOperation,
  UpstreamExecutionError,
  type UpstreamOperation,
} from "../../src/installers/upstream-execution.js";
import {
  snapshotUpstreamConfiguration,
  verifyUpstreamConfigurationUnchanged,
} from "../../src/installers/upstream-config-snapshot.js";
import { CodexAdapter } from "../../src/installers/codex-adapter.js";
import { OperationJournal } from "../../src/installers/operation-journal.js";
import { verifyStdioMcp } from "../../src/verification/mcp-connection.js";

const sha = "a".repeat(40);
const wheel = {
  name: "example",
  version: "1.2.3",
  filename: "example-1.2.3-py3-none-any.whl",
  url: "https://files.pythonhosted.org/packages/aa/bb/example-1.2.3-py3-none-any.whl",
  sha256: "b".repeat(64),
  dependencies: [],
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

function method(command: string) {
  return discoverGitHubInstallationMethods(
    [{ path: "README.md", content: `\`${command}\`` }],
    sha,
  )[0]!;
}

function nodeOperation(cwd: string, script: string): UpstreamOperation {
  return {
    methodId: "fixture",
    command: process.execPath,
    args: ["-e", script],
    cwd,
    environmentNames: ["PATH", "HOME"],
  };
}

describe("upstream execution", () => {
  it("constructs only documented server-only commands and rejects multi-client setup", () => {
    const operation = planUpstreamOperation(
      method("uvx example setup --server-only --no-client-config"),
      plan,
      "installed-executable",
      "managed-directory",
    );
    expect(operation.args).toEqual([
      "setup",
      "--server-only",
      "--no-client-config",
    ]);
    for (const command of [
      "uvx example setup",
      "uvx example setup --yes --skip-addon",
      "uvx other setup --server-only --no-client-config",
      "uvx example setup --server-only --no-client-config; echo dangerous",
    ])
      expect(() =>
        planUpstreamOperation(method(command), plan, "executable", "managed"),
      ).toThrow("unsupported");
  });

  it("runs a real process with isolated client environment and bounded stdout and stderr", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-upstream-process-"));
    try {
      const result = await executeUpstreamOperation(
        nodeOperation(
          root,
          'process.stdout.write("abcde"); process.stderr.write("warning");',
        ),
        { outputLimit: 3 },
      );
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "abc",
        stderr: "war",
        stdoutBytes: 5,
        stderrBytes: 7,
        stdoutTruncated: true,
        stderrTruncated: true,
      });
      const environment = await executeUpstreamOperation(
        nodeOperation(
          root,
          "process.stdout.write(JSON.stringify({home:process.env.HOME,config:process.env.XDG_CONFIG_HOME,token:process.env.GITHUB_TOKEN}));",
        ),
      );
      const value = JSON.parse(environment.stdout);
      expect(value.home).toBe(join(root, ".upstream-home"));
      expect(value.config).toBe(join(root, ".upstream-home", "config"));
      expect(value.token).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("executes a documented fixture operation, preserves the client, and verifies a server separately", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-upstream-e2e-"));
    try {
      const config = join(root, "config.toml");
      const original =
        '[mcp_servers.existing]\ncommand = "node"\nargs = ["existing.js"]\n';
      await writeFile(config, original);
      await writeFile(
        join(root, "setup"),
        `const fs=require("node:fs"); const path=require("node:path");
if(!process.argv.includes("--server-only") || !process.argv.includes("--no-client-config")) process.exit(3);
fs.writeFileSync(path.join(process.env.HOME,"server-installed"),"installed");
console.log("server installed");`,
      );
      const operation = planUpstreamOperation(
        method("uvx example setup --server-only --no-client-config"),
        plan,
        process.execPath,
        root,
      );
      const snapshot = await snapshotUpstreamConfiguration(
        config,
        "11111111-1111-4111-8111-111111111111",
      );
      const installed = await executeUpstreamOperation(operation);
      expect(installed.exitCode).toBe(0);
      expect(
        await readFile(
          join(root, ".upstream-home", "server-installed"),
          "utf8",
        ),
      ).toBe("installed");
      await verifyUpstreamConfigurationUnchanged(config, snapshot);
      const script = `let b='';process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const q=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(q.method==='initialize')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:'2025-11-25',capabilities:{},serverInfo:{name:'fixture',version:'1'}}})+'\\n');}});`;
      const verification = await verifyStdioMcp(process.execPath, [
        "-e",
        script,
      ]);
      expect(verification.status).toBe("connection_verified");
      const adapter = new CodexAdapter(
        config,
        undefined,
        new OperationJournal(join(root, "journal")),
      );
      const entry = {
        name: "fixture",
        command: process.execPath,
        args: ["-e", script],
      };
      await adapter.add(entry);
      expect((await adapter.verify(entry)).verified).toBe(true);
      expect(await readFile(snapshot.backupPath!, "utf8")).toBe(original);
      expect(await readFile(config, "utf8")).toContain(
        "[mcp_servers.existing]",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports nonzero exit, timeout and cancellation from real processes", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-upstream-failure-"));
    try {
      try {
        await executeUpstreamOperation(
          nodeOperation(
            root,
            'process.stderr.write("failed"); process.exit(7);',
          ),
        );
        throw new Error("Expected upstream failure.");
      } catch (error) {
        expect(error).toBeInstanceOf(UpstreamExecutionError);
        expect((error as UpstreamExecutionError).result).toMatchObject({
          exitCode: 7,
          stderr: "failed",
        });
      }
      await expect(
        executeUpstreamOperation(
          nodeOperation(root, "setInterval(() => {}, 1000)"),
          {
            timeoutMs: 200,
          },
        ),
      ).rejects.toBeInstanceOf(UpstreamExecutionError);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 200);
      try {
        await expect(
          executeUpstreamOperation(
            nodeOperation(root, "setInterval(() => {}, 1000)"),
            { signal: controller.signal },
          ),
        ).rejects.toBeInstanceOf(UpstreamExecutionError);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
