import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const cli = join(root, "dist", "cli", "index.js");
const preload = pathToFileURL(
  join(root, "tests", "fixtures", "offline-install-processes.mjs"),
).href;
const hasPythonAndUv =
  spawnSync("uv", ["--version"]).status === 0 &&
  spawnSync("python", ["--version"]).status === 0;

async function environment(temporaryRoot = tmpdir()) {
  const home = await mkdtemp(join(temporaryRoot, "mcpget-offline-cli-"));
  const codex = join(home, ".codex");
  await mkdir(codex);
  const config = join(codex, "config.toml");
  await writeFile(config, '[mcp_servers.existing]\ncommand = "node"\n');
  const wheel = join(home, "fixture_python-1.0.0-py3-none-any.whl");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: codex,
    MCPGET_DATA_DIR: join(home, "data"),
    MCPGET_OFFLINE_ROOT: home,
    MCPGET_OFFLINE_WHEEL: wheel,
    NODE_OPTIONS: "",
  };
  return { home, config, wheel, env };
}

function shortWindowsPath(directory: string): string {
  if (process.platform !== "win32") return directory;
  const script = `
    Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public static class TestShortPath { [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern uint GetShortPathName(string input, StringBuilder output, uint length); }'
    $buffer = New-Object System.Text.StringBuilder 32768
    if ([TestShortPath]::GetShortPathName($env:MCPGET_TEST_SHORT_PATH, $buffer, $buffer.Capacity) -eq 0) { throw 'Cannot get short path.' }
    [Console]::Write($buffer.ToString())
  `;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, MCPGET_TEST_SHORT_PATH: directory },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function install(reference: string, env: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    ["--import", preload, cli, "install", reference, "codex", "--json"],
    { cwd: root, env, encoding: "utf8", timeout: 90_000 },
  );
}

async function expectInitialized(
  result: ReturnType<typeof install>,
  config: string,
  name: string,
) {
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status, result.stdout).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: true,
    data: {
      states: {
        installed: { status: "completed" },
        configured: { status: "completed" },
        connection_verified: { status: "completed" },
      },
    },
  });
  const contents = await readFile(config, "utf8");
  expect(contents).toContain("[mcp_servers.existing]");
  expect(contents).toContain(`[mcp_servers.${name}]`);
  if (name === "fixture-npm")
    expect(parseToml(contents)).toMatchObject({
      mcp_servers: {
        "fixture-npm": {
          command: process.execPath,
          args: [expect.stringMatching(/[/\\]fixture-npm[/\\]server\.js$/)],
        },
      },
    });
}

describe("offline built CLI installation smoke tests", () => {
  it("initializes the npm executable from a short path with spaces", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget long fixture path "));
    try {
      const context = await environment(shortWindowsPath(root));
      await expectInitialized(
        install("npm:fixture-npm@1.0.0", context.env),
        context.config,
        "fixture-npm",
      );
      expect(await readFile(context.config, "utf8")).toContain(
        "mcpget long fixture path ",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("installs an npm fixture when the temporary home has a linked ancestor", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcpget-offline-linked-"));
    try {
      const actual = join(root, "actual");
      const linked = join(root, "linked");
      await mkdir(actual);
      await symlink(
        actual,
        linked,
        process.platform === "win32" ? "junction" : "dir",
      );
      const context = await environment(linked);
      await expectInitialized(
        install("npm:fixture-npm@1.0.0", context.env),
        context.config,
        "fixture-npm",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a fixture executable that resolves outside its temporary home", async () => {
    const context = await environment();
    const outside = await mkdtemp(join(tmpdir(), "mcpget-offline-outside-"));
    try {
      const target = join(outside, "server.js");
      await writeFile(target, "process.exit(0)");
      const linked = join(context.home, "outside-link");
      await symlink(
        outside,
        linked,
        process.platform === "win32" ? "junction" : "dir",
      );
      const script = `
        import { spawn } from "node:child_process";
        try {
          spawn(process.execPath, [process.argv[1]]);
          process.exitCode = 1;
        } catch (error) {
          if (!String(error).includes("Offline fixture rejected")) throw error;
        }
      `;
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          preload,
          "--input-type=module",
          "-e",
          script,
          join(linked, "server.js"),
        ],
        { cwd: root, env: context.env, encoding: "utf8", timeout: 30_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    } finally {
      await rm(context.home, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects a second npm invocation after the fixture installation", async () => {
    const context = await environment();
    try {
      const prefix = join(context.home, "package");
      await mkdir(prefix);
      const script = `
        import { spawn } from "node:child_process";
        import { once } from "node:events";
        const args = ["npm-cli.js", "install", "--prefix", process.argv[1], "--", "fixture-npm@1.0.0"];
        const [code] = await once(spawn(process.execPath, args), "exit");
        if (code !== 0) throw new Error("Fixture installation failed.");
        try {
          const child = spawn(process.execPath, args);
          await once(child, "exit");
          process.exitCode = 1;
        } catch (error) {
          if (!String(error).includes("Offline fixture rejected")) throw error;
        }
      `;
      const result = spawnSync(
        process.execPath,
        ["--import", preload, "--input-type=module", "-e", script, prefix],
        { cwd: root, env: context.env, encoding: "utf8", timeout: 30_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    } finally {
      await rm(context.home, { recursive: true, force: true });
    }
  });

  it("installs an npm fixture and initializes it without invoking npm", async () => {
    const context = await environment();
    try {
      await expectInitialized(
        install("npm:fixture-npm@1.0.0", context.env),
        context.config,
        "fixture-npm",
      );
    } finally {
      await rm(context.home, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasPythonAndUv)(
    "installs a local Python wheel and initializes it without network access",
    async () => {
      const context = await environment();
      try {
        const script = `import sys, zipfile
dist = "fixture_python-1.0.0.dist-info/"
server = """import json, sys
def main():
    for line in sys.stdin:
        message = json.loads(line)
        if message.get('method') == 'initialize':
            print(json.dumps({'jsonrpc':'2.0','id':message['id'],'result':{'protocolVersion':'2025-11-25','capabilities':{},'serverInfo':{'name':'fixture','version':'1.0.0'}}}), flush=True)
"""
with zipfile.ZipFile(sys.argv[1], "w") as archive:
    archive.writestr("fixture_python.py", server)
    archive.writestr(dist + "METADATA", "Metadata-Version: 2.1\\nName: fixture-python\\nVersion: 1.0.0\\n")
    archive.writestr(dist + "WHEEL", "Wheel-Version: 1.0\\nGenerator: fixture\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
    archive.writestr(dist + "entry_points.txt", "[console_scripts]\\nfixture-python = fixture_python:main\\n")
    archive.writestr(dist + "RECORD", "")
`;
        const created = spawnSync("python", ["-c", script, context.wheel], {
          cwd: context.home,
          env: context.env,
          encoding: "utf8",
          timeout: 30_000,
        });
        expect(created.status, created.stderr).toBe(0);
        await expectInitialized(
          install("pypi:fixture-python==1.0.0", context.env),
          context.config,
          "fixture-python",
        );
      } finally {
        await rm(context.home, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
