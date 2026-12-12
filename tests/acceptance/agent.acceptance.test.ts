import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  managedInstallPath,
  readManagedPackageMetadata,
} from "../../src/installers/managed-npm.js";
import { InstallationStateStore } from "../../src/installers/state-store.js";
import { createInstallationRecord } from "../../src/models/installation.js";

const root = join(process.cwd());
const cli = join(root, "dist", "cli", "index.js");
const preload = pathToFileURL(
  join(root, "tests", "fixtures", "acceptance-fetch.mjs"),
).href;
const denyChildren = pathToFileURL(
  join(root, "tests", "fixtures", "deny-child-processes.mjs"),
).href;
const tempRoots: string[] = [];

beforeAll(() => {
  tempRoots.length = 0;
});

afterAll(async () => {
  await Promise.all(
    tempRoots.map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function isolatedEnvironment(mode = "primary") {
  const home = await mkdtemp(join(tmpdir(), "mcpget-agent-home-"));
  const codexHome = join(home, ".codex");
  await mkdir(codexHome, { recursive: true });
  tempRoots.push(home);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: codexHome,
    MCPGET_COPILOT_CONFIG_PATH: join(home, ".copilot", "mcp-config.json"),
    MCPGET_CLAUDE_CODE_CONFIG_PATH: join(home, ".claude.json"),
    MCPGET_CLAUDE_CONFIG_PATH: join(
      home,
      ".config",
      "Claude",
      "claude_desktop_config.json",
    ),
    MCPGET_DATA_DIR: join(home, ".mcpget-data"),
    MCPGET_ACCEPTANCE_MODE: mode,
    NODE_OPTIONS:
      `${process.env.NODE_OPTIONS ?? ""} --import=${preload}`.trim(),
  };
  return { home, codexHome, env };
}

function run(args: string[], env: NodeJS.ProcessEnv, cwd = root) {
  return spawnSync(
    process.execPath,
    ["--import", preload, "--import", denyChildren, cli, ...args],
    {
      cwd,
      env,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
}

function parseJson(result: ReturnType<typeof run>, expectedStderr = "") {
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe(expectedStderr);
  expect(result.stdout.trim()).not.toBe("");
  return JSON.parse(result.stdout);
}

function expectEnvelope(
  payload: {
    schemaVersion: number;
    ok: boolean;
    command: string;
    warnings: unknown[];
    data?: unknown;
    error?: { code: string; message: string };
  },
  command: string,
  ok: boolean,
) {
  expect(payload.schemaVersion).toBe(1);
  expect(payload.ok).toBe(ok);
  expect(payload.command).toBe(command);
  expect(Array.isArray(payload.warnings)).toBe(true);
  if (ok) expect(payload).toHaveProperty("data");
  else {
    expect(payload.error?.code).toBeTypeOf("string");
    expect(payload.error?.message).toBeTypeOf("string");
  }
  expect(JSON.stringify(payload)).not.toContain("ACCEPTANCE_SECRET");
  expect(JSON.stringify(payload)).not.toContain("secret-token");
}

describe("MCPGet built CLI agent workflow", () => {
  it("reports scoped, cross-client and unverified installation findings without changing state", async () => {
    const { home, env } = await isolatedEnvironment();
    const project = join(home, "workspace");
    const cursorPath = join(home, ".cursor", "mcp.json");
    const codexPath = join(home, ".codex", "config.toml");
    const installRoot = join(env.MCPGET_DATA_DIR, "installations");
    const selectedMissing = join(installRoot, "selected-missing");
    const otherMissing = join(installRoot, "other-missing");
    const shared = managedInstallPath(
      "@fixture/server",
      undefined,
      installRoot,
    );
    const unknown = join(installRoot, "unknown");
    await mkdir(project, { recursive: true });
    await mkdir(join(home, ".cursor"), { recursive: true });
    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(shared, { recursive: true });
    await mkdir(unknown, { recursive: true });
    const cursorConfig = JSON.stringify({ mcpServers: {} });
    const codexConfig = '[mcp_servers.other]\ncommand = "node"\n';
    await writeFile(cursorPath, cursorConfig);
    await writeFile(codexPath, codexConfig);
    await writeFile(
      join(shared, "mcpget-installation.json"),
      JSON.stringify({
        schemaVersion: 1,
        packageIdentifier: "@fixture/server",
        installedVersion: "1.0.0",
        installationType: "npm",
        installationLocation: shared,
        installedAt: new Date().toISOString(),
        servers: [
          {
            serverIdentifier: "fixture/shared",
            serverName: "shared-server",
            clients: ["codex"],
            configurationEntries: ["shared-server"],
            verificationStatus: "not_verified",
          },
        ],
      }),
    );
    const store = new InstallationStateStore(
      join(home, ".mcpget", "installations.json"),
    );
    for (const [name, client, configPath, installationPath] of [
      ["selected-server", "cursor", cursorPath, selectedMissing],
      ["other-server", "codex", codexPath, otherMissing],
      ["shared-server", "codex", codexPath, shared],
    ] as const) {
      await store.put(
        createInstallationRecord({
          id: name === "shared-server" ? "fixture/shared" : name,
          serverIdentifier: name === "shared-server" ? "fixture/shared" : name,
          displayName: name,
          client,
          source: "fixture",
          strategy: "managed",
          configName: name,
          configPath,
          configScope: "user",
          installationPath,
        }),
      );
    }
    const stateBefore = await readFile(store.path, "utf8");
    const metadataPath = join(shared, "mcpget-installation.json");
    const metadataBefore = await readFile(metadataPath, "utf8");
    const report = run(["doctor", "cursor"], env, project);
    expect(report.error).toBeUndefined();
    const flattened = report.stdout.replace(/\s+/g, " ");
    const compact = report.stdout.replace(/\s/g, "");
    for (const directory of [selectedMissing, otherMissing, shared, unknown])
      expect(compact).toContain(directory.replace(/\s/g, ""));
    for (const name of ["selected-server", "other-server", "shared-server"])
      expect(flattened).toContain(name);
    expect(flattened).toContain("Cursor, user; requested client");
    expect(flattened).toContain(
      "Codex, user; not inspected",
    );
    expect(flattened).toContain("installation directory is missing");
    expect(flattened).toContain("managed client association is unverified");
    expect(flattened).toContain("ownership metadata is unavailable");
    const json = run(["doctor", "cursor", "--json"], env, project);
    const jsonPayload = parseJson(json);
    expectEnvelope(jsonPayload, "doctor", true);
    expect(jsonPayload.data.recovery).toContainEqual(
      expect.objectContaining({
        kind: "stale_managed_association",
        status: "incomplete",
        detail: expect.stringContaining("could not be verified"),
      }),
    );
    expect(JSON.stringify(jsonPayload)).not.toContain("recordFindings");
    expect(await readFile(cursorPath, "utf8")).toBe(cursorConfig);
    expect(await readFile(codexPath, "utf8")).toBe(codexConfig);
    expect(await readFile(store.path, "utf8")).toBe(stateBefore);
    expect(await readFile(metadataPath, "utf8")).toBe(metadataBefore);
    await expect(access(unknown)).resolves.toBeUndefined();
  });

  it("reports invalid and missing managed metadata with recovery guidance", async () => {
    const { home, env } = await isolatedEnvironment();
    const project = join(home, "workspace");
    const cursorPath = join(home, ".cursor", "mcp.json");
    const invalid = join(env.MCPGET_DATA_DIR, "installations", "invalid");
    const missing = join(env.MCPGET_DATA_DIR, "installations", "missing");
    await mkdir(project, { recursive: true });
    await mkdir(join(home, ".cursor"), { recursive: true });
    await mkdir(invalid, { recursive: true });
    await mkdir(missing, { recursive: true });
    await writeFile(cursorPath, JSON.stringify({ mcpServers: {} }));
    await writeFile(join(invalid, "mcpget-installation.json"), "{}");

    const doctor = run(["doctor", "cursor"], env, project);
    expect(doctor.error).toBeUndefined();
    const text = doctor.stdout.replace(/\s+/g, " ");
    expect(text).toContain("managed installation metadata is invalid");
    expect(text).toContain("ownership metadata is unavailable");
    expect(text).toContain("Action:");
    const compactDoctor = doctor.stdout.replace(/\s/g, "");
    expect(compactDoctor).toContain(invalid.replace(/\s/g, ""));
    expect(compactDoctor).toContain(missing.replace(/\s/g, ""));

  });

  it("removes an independent client's last managed package without shared approval", async () => {
    const { home, env } = await isolatedEnvironment();
    const project = join(home, "workspace");
    const cursorPath = join(home, ".cursor", "mcp.json");
    const directory = managedInstallPath(
      "@fixture/server",
      undefined,
      join(env.MCPGET_DATA_DIR, "installations"),
    );
    const executable = join(directory, "server.js");
    await mkdir(project, { recursive: true });
    await mkdir(join(home, ".cursor"), { recursive: true });
    await mkdir(directory, { recursive: true });
    await writeFile(executable, "fixture");
    await writeFile(
      cursorPath,
      JSON.stringify({
        mcpServers: {
          sample: { command: "node", args: [executable] },
          unrelated: { command: "node", args: ["keep.js"] },
        },
      }),
    );
    await writeFile(
      join(directory, "mcpget-installation.json"),
      JSON.stringify({
        schemaVersion: 1,
        packageIdentifier: "@fixture/server",
        installedVersion: "1.0.0",
        installationType: "npm",
        installationLocation: directory,
        installedAt: new Date().toISOString(),
        servers: [
          {
            serverIdentifier: "fixture/server",
            serverName: "Sample",
            clients: ["cursor"],
            configurationEntries: ["sample"],
            verificationStatus: "verified",
          },
        ],
      }),
    );
    const store = new InstallationStateStore(
      join(home, ".mcpget", "installations.json"),
    );
    await store.put(
      createInstallationRecord({
        id: "fixture/server",
        serverIdentifier: "fixture/server",
        displayName: "Sample",
        client: "cursor",
        source: "fixture",
        strategy: "managed",
        configName: "sample",
        configPath: cursorPath,
        configScope: "user",
        installationPath: directory,
        packageIdentifier: "@fixture/server",
      }),
    );
    const removed = run(
      ["remove", "sample", "cursor", "--yes", "--json"],
      env,
      project,
    );
    expect(removed.status).toBe(0);
    expect(parseJson(removed)).toMatchObject({
      ok: true,
      data: { removed: true, packageRemoved: true, packageKept: false },
    });
    const written = JSON.parse(await readFile(cursorPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(written.mcpServers).not.toHaveProperty("sample");
    expect(written.mcpServers).toHaveProperty("unrelated");
    await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await store.all()).toEqual([]);
  });

  it.each(["none", "cursor-json", "cursor-human"] as const)(
    "removes a shared Copilot entry with reference mode=%s",
    async (mode) => {
      const sharedWithCursor = mode !== "none";
      const human = mode === "cursor-human";
      const { home, env } = await isolatedEnvironment();
      const project = join(home, "workspace");
      const copilotPath = join(home, ".copilot", "mcp-config.json");
      const cursorPath = join(home, ".cursor", "mcp.json");
      const installRoot = join(env.MCPGET_DATA_DIR, "installations");
      const directory = managedInstallPath(
        "@fixture/server",
        undefined,
        installRoot,
      );
      const executable = join(directory, "server.js");
      const serverId = "fixture/server";
      const configName = "sample";
      env.MCPGET_COPILOT_CONFIG_PATH = copilotPath;
      env.MCPGET_CLAUDE_CODE_CONFIG_PATH = join(home, ".claude.json");
      await mkdir(project, { recursive: true });
      await mkdir(join(home, ".copilot"), { recursive: true });
      await mkdir(join(home, ".cursor"), { recursive: true });
      await mkdir(directory, { recursive: true });
      await writeFile(executable, "fixture");
      const selectedConfig = JSON.stringify({
        account: "preserve",
        mcpServers: {
          sample: { command: "node", args: [executable] },
          unrelated: { command: "node", args: ["keep.js"] },
        },
      });
      const cursorConfig = JSON.stringify({
        mcpServers: sharedWithCursor
          ? {
              sample: { command: "node", args: [executable] },
              unrelated: { command: "node", args: ["keep.js"] },
            }
          : { unrelated: { command: "node", args: ["keep.js"] } },
      });
      await writeFile(copilotPath, selectedConfig);
      await writeFile(cursorPath, cursorConfig);
      const clients: Array<"copilot-vscode" | "copilot-cli" | "cursor"> = [
        "copilot-vscode",
        "copilot-cli",
      ];
      if (sharedWithCursor) clients.push("cursor");
      await writeFile(
        join(directory, "mcpget-installation.json"),
        JSON.stringify({
          schemaVersion: 1,
          packageIdentifier: "@fixture/server",
          installedVersion: "1.0.0",
          installationType: "npm",
          installationLocation: directory,
          installedAt: new Date().toISOString(),
          servers: [
            {
              serverIdentifier: serverId,
              serverName: "Sample",
              clients,
              configurationEntries: [configName],
              verificationStatus: "verified",
            },
          ],
        }),
      );
      const store = new InstallationStateStore(
        join(home, ".mcpget", "installations.json"),
      );
      for (const client of clients) {
        await store.put(
          createInstallationRecord({
            id: serverId,
            serverIdentifier: serverId,
            displayName: "Sample",
            client,
            source: "fixture",
            strategy: "managed",
            configName,
            configPath: client === "cursor" ? cursorPath : copilotPath,
            configScope: "user",
            installationPath: directory,
            packageIdentifier: "@fixture/server",
          }),
        );
      }

      if (mode === "cursor-json") {
        const listing = run(["list"], env, project);
        expect(listing.status).toBe(0);
        expect(listing.stdout.match(/- sample/g)).toHaveLength(3);
        expect(listing.stdout).toContain("GitHub Copilot in VS Code");
        expect(listing.stdout).toContain("GitHub Copilot CLI");
        expect(listing.stdout).toContain("Cursor");
        expect(listing.stdout).toContain("Managed");
        expect(listing.stdout).not.toContain(copilotPath);
        const verbose = run(
          ["list", "copilot-vscode", "--verbose"],
          env,
          project,
        );
        expect(verbose.status).toBe(0);
        expect(verbose.stdout.replace(/\s/g, "")).toContain(
          copilotPath.replace(/\s/g, ""),
        );
        expect(verbose.stdout).toContain("Executable path:");
        expect(verbose.stdout).toContain("fixture/server");
        await writeFile(
          copilotPath,
          JSON.stringify({
            mcpServers: {
              sample: { command: "node", args: ["different.js"] },
            },
          }),
        );
        const changed = run(["list", "copilot-vscode"], env, project);
        expect(changed.status).toBe(0);
        expect(changed.stdout).toContain("External / changed");
        expect(changed.stdout).toContain("Configuration changed");
        await writeFile(copilotPath, selectedConfig);
      }

      const denied = run(
        ["remove", configName, "copilot-vscode", "--yes", "--json"],
        env,
        project,
      );
      expect(denied.status).toBe(4);
      expect(parseJson(denied)).toMatchObject({
        ok: false,
        error: {
          code: "MISSING_REQUIRED_INPUT",
          message: expect.stringContaining("--confirm-shared"),
        },
      });
      expect(await readFile(copilotPath, "utf8")).toBe(selectedConfig);
      expect(await readFile(cursorPath, "utf8")).toBe(cursorConfig);

      const removed = run(
        [
          "remove",
          configName,
          "copilot-vscode",
          "--yes",
          "--confirm-shared",
          ...(human ? [] : ["--json"]),
        ],
        env,
        project,
      );
      expect(removed.status).toBe(0);
      if (human) {
        expect(removed.stderr).toBe("");
        expect(removed.stdout).toContain(
          "Package retained because it is still referenced by:",
        );
        expect(removed.stdout).toContain("Cursor (user scope): sample");
      } else {
        expect(
          parseJson(
            removed,
            "Shared configuration: removal affects GitHub Copilot in VS Code and GitHub Copilot CLI.\n",
          ),
        ).toMatchObject({
          ok: true,
          data: {
            removed: true,
            affectedClients: expect.arrayContaining([
              "copilot-vscode",
              "copilot-cli",
            ]),
            packageKept: sharedWithCursor,
            packageRemoved: !sharedWithCursor,
          },
        });
      }
      const written = JSON.parse(await readFile(copilotPath, "utf8")) as {
        account: string;
        mcpServers: Record<string, unknown>;
      };
      expect(written.account).toBe("preserve");
      expect(written.mcpServers).not.toHaveProperty(configName);
      expect(written.mcpServers).toHaveProperty("unrelated");
      expect(await readFile(cursorPath, "utf8")).toBe(cursorConfig);
      expect((await store.all()).map((record) => record.client)).toEqual(
        sharedWithCursor ? ["cursor"] : [],
      );
      if (sharedWithCursor) {
        expect(await readManagedPackageMetadata(directory)).toMatchObject({
          servers: [
            {
              clients: ["cursor"],
              configurationEntries: [configName],
            },
          ],
        });
      } else {
        await expect(access(directory)).rejects.toMatchObject({
          code: "ENOENT",
        });
      }

      const repeated = run(
        [
          "remove",
          configName,
          "copilot-vscode",
          "--yes",
          "--confirm-shared",
          "--json",
        ],
        env,
        project,
      );
      expect(repeated.status).toBe(2);
      expect(parseJson(repeated)).toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      expect(await readFile(cursorPath, "utf8")).toBe(cursorConfig);
    },
    30_000,
  );

  it("installs Copilot project scope without changing user or unrelated project state", async () => {
    const isolated = await isolatedEnvironment("primary");
    const project = join(isolated.home, "workspace");
    await mkdir(join(project, ".git"), { recursive: true });
    await writeFile(
      join(project, ".mcp.json"),
      JSON.stringify({
        account: "preserve",
        mcpServers: {
          existing: { type: "stdio", command: "node", args: ["keep.js"] },
        },
      }),
    );
    isolated.env.MCPGET_COPILOT_CONFIG_PATH = join(
      isolated.home,
      ".copilot",
      "mcp-config.json",
    );
    await mkdir(join(isolated.home, ".copilot"), { recursive: true });
    await writeFile(
      isolated.env.MCPGET_COPILOT_CONFIG_PATH,
      JSON.stringify({
        account: "keep-user",
        mcpServers: {
          existing: { type: "stdio", command: "node", args: ["keep.js"] },
        },
      }),
    );

    const install = run(
      [
        "install",
        "com.notion/acceptance-test",
        "copilot-vscode",
        "--scope",
        "project",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      { ...isolated.env, PWD: project },
      project,
    );
    expect(install.status).toBe(0);
    const payload = parseJson(install);
    expectEnvelope(payload, "install", true);
    expect(payload.data.configuration).toMatchObject({
      scope: "project",
      status: "completed",
    });

    const projectConfig = JSON.parse(
      await readFile(join(project, ".mcp.json"), "utf8"),
    ) as { account: string; mcpServers: Record<string, unknown> };
    expect(projectConfig.account).toBe("preserve");
    expect(projectConfig.mcpServers.existing).toBeDefined();
    expect(
      projectConfig.mcpServers["notion-acceptance-test-mcp"],
    ).toMatchObject({
      type: "http",
      url: "https://93.184.216.34/mcp",
    });

    const userConfig = JSON.parse(
      await readFile(isolated.env.MCPGET_COPILOT_CONFIG_PATH, "utf8"),
    ) as { account: string; mcpServers: Record<string, unknown> };
    expect(userConfig.account).toBe("keep-user");
    expect(userConfig.mcpServers).not.toHaveProperty(
      "notion-acceptance-test-mcp",
    );

    const list = run(
      ["list", "copilot-vscode", "--scope", "project", "--json"],
      { ...isolated.env, PWD: project },
      project,
    );
    expect(list.status).toBe(0);
    const listPayload = parseJson(list);
    expectEnvelope(listPayload, "list", true);
    expect(listPayload.data.count).toBe(2);
    const listVerbose = run(
      ["list", "copilot-vscode", "--scope", "project", "--json", "--verbose"],
      { ...isolated.env, PWD: project },
      project,
    );
    expect(listVerbose.status).toBe(0);
    expect(parseJson(listVerbose)).toEqual(listPayload);

    const inspect = run(
      ["inspect", "com.notion/acceptance-test", "--for", "notion", "--json"],
      { ...isolated.env, PWD: project },
      project,
    );
    expect(inspect.status).toBe(0);
    const inspectPayload = parseJson(inspect);
    expectEnvelope(inspectPayload, "inspect", true);
    expect(inspectPayload.data.installedRecords.length).toBeGreaterThan(0);

    const doctor = run(
      ["doctor", "copilot-vscode", "--scope", "project", "--json"],
      { ...isolated.env, PWD: project },
      project,
    );
    expect(doctor.status).toBe(0);
    const doctorPayload = parseJson(doctor);
    expectEnvelope(doctorPayload, "doctor", true);

    const remove = run(
      [
        "remove",
        "notion-acceptance-test-mcp",
        "copilot-vscode",
        "--scope",
        "project",
        "--yes",
        "--confirm-shared",
        "--json",
      ],
      { ...isolated.env, PWD: project },
      project,
    );
    expect(remove.status).toBe(0);
    expect(remove.stderr).toBe(
      "Shared configuration: removal affects GitHub Copilot in VS Code and GitHub Copilot CLI.\n",
    );
    const remaining = JSON.parse(
      await readFile(join(project, ".mcp.json"), "utf8"),
    ) as { account: string; mcpServers: Record<string, unknown> };
    expect(remaining.account).toBe("preserve");
    expect(remaining.mcpServers.existing).toBeDefined();
  });

  it("installs and deduplicates Copilot VS Code and CLI through their shared user file", async () => {
    const isolated = await isolatedEnvironment("primary");
    const copilotHome = join(isolated.home, ".copilot");
    await mkdir(copilotHome, { recursive: true });
    isolated.env.MCPGET_COPILOT_CONFIG_PATH = join(
      copilotHome,
      "mcp-config.json",
    );
    await writeFile(
      isolated.env.MCPGET_COPILOT_CONFIG_PATH,
      JSON.stringify({
        account: "preserve",
        mcpServers: {
          existing: {
            type: "stdio",
            command: "node",
            args: ["keep.js"],
          },
        },
      }),
    );

    for (const client of ["copilot-vscode", "copilot-cli"]) {
      const install = run(
        [
          "install",
          "com.notion/acceptance-test",
          client,
          "--candidate",
          "com.notion/acceptance-test",
          "--source",
          "remote",
          "--yes",
          "--json",
        ],
        isolated.env,
      );
      if (client === "copilot-vscode") {
        expect(install.status).toBe(0);
        const payload = parseJson(install);
        expectEnvelope(payload, "install", true);
        expect(payload.data.configuration.status).toBe("completed");
      } else {
        expect(install.status).toBe(0);
        const payload = parseJson(install);
        expectEnvelope(payload, "install", true);
        expect(payload.data.alreadyConfigured).toBe(true);
      }
    }

    const written = JSON.parse(
      await readFile(isolated.env.MCPGET_COPILOT_CONFIG_PATH, "utf8"),
    ) as {
      account: string;
      mcpServers: Record<string, unknown>;
    };
    expect(written.account).toBe("preserve");
    expect(written.mcpServers.existing).toBeDefined();
    expect(written.mcpServers["notion-acceptance-test-mcp"]).toMatchObject({
      type: "http",
      url: "https://93.184.216.34/mcp",
    });

    const inspect = run(
      ["inspect", "com.notion/acceptance-test", "--for", "notion", "--json"],
      isolated.env,
    );
    expect(inspect.status).toBe(0);
    const inspectPayload = parseJson(inspect);
    expectEnvelope(inspectPayload, "inspect", true);
    expect(inspectPayload.data.server.registryIdentifier).toBe(
      "com.notion/acceptance-test",
    );

    const list = run(["list", "copilot-vscode", "--json"], isolated.env);
    expect(list.status).toBe(0);
    const listPayload = parseJson(list);
    expectEnvelope(listPayload, "list", true);
    expect(listPayload.data.count).toBe(2);

    const doctor = run(["doctor", "copilot-cli", "--json"], isolated.env);
    expect(doctor.status).toBe(0);
    const doctorPayload = parseJson(doctor);
    expectEnvelope(doctorPayload, "doctor", true);

    const remove = run(
      [
        "remove",
        "notion-acceptance-test-mcp",
        "copilot-cli",
        "--yes",
        "--confirm-shared",
        "--json",
      ],
      isolated.env,
    );
    expect(remove.status).toBe(0);
    const removePayload = parseJson(
      remove,
      "Shared configuration: removal affects GitHub Copilot CLI and GitHub Copilot in VS Code.\n",
    );
    expectEnvelope(removePayload, "remove", true);

    const remaining = JSON.parse(
      await readFile(isolated.env.MCPGET_COPILOT_CONFIG_PATH, "utf8"),
    ) as { account: string; mcpServers: Record<string, unknown> };
    expect(remaining.account).toBe("preserve");
    expect(remaining.mcpServers.existing).toBeDefined();
    expect(remaining.mcpServers).not.toHaveProperty(
      "notion-acceptance-test-mcp",
    );
    expect(
      await new InstallationStateStore(
        join(isolated.home, ".mcpget", "installations.json"),
      ).all(),
    ).toEqual([]);

    const recover = run(["recover", "--yes", "--json"], isolated.env);
    expect([0, 1]).toContain(recover.status);
  });

  it("installs Claude Code user scope with lifecycle and JSON output preserved", async () => {
    const isolated = await isolatedEnvironment("primary");
    isolated.env.MCPGET_CLAUDE_CODE_CONFIG_PATH = join(
      isolated.home,
      ".claude.json",
    );
    await writeFile(
      isolated.env.MCPGET_CLAUDE_CODE_CONFIG_PATH,
      JSON.stringify({
        account: "preserve",
        mcpServers: {
          existing: { type: "stdio", command: "node", args: ["keep.js"] },
        },
      }),
    );

    const install = run(
      [
        "install",
        "com.notion/acceptance-test",
        "claude-code",
        "--scope",
        "user",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      isolated.env,
    );
    expect(install.status).toBe(0);
    const payload = parseJson(install);
    expectEnvelope(payload, "install", true);
    expect(payload.data.configuration).toMatchObject({
      scope: "user",
      status: "completed",
    });
    const written = JSON.parse(
      await readFile(isolated.env.MCPGET_CLAUDE_CODE_CONFIG_PATH, "utf8"),
    ) as {
      account: string;
      mcpServers: Record<string, unknown>;
    };
    expect(written.account).toBe("preserve");
    expect(written.mcpServers.existing).toBeDefined();
    expect(written.mcpServers["notion-acceptance-test-mcp"]).toBeDefined();
  });

  it("resolves known Notion domains to the same service search", async () => {
    const { env } = await isolatedEnvironment("primary");

    for (const query of [
      "notion",
      "notion.com",
      "www.notion.com",
      "notion.so",
      "www.notion.so",
    ]) {
      const search = run(["search", query, "--json"], env);
      expect(search.status).toBe(0);
      const payload = parseJson(search);
      expectEnvelope(payload, "search", true);
      expect(payload.data.service.name).toBe("Notion");
      expect(payload.data.summary.matchedCandidates).toBeGreaterThan(0);
      expect(payload.data.candidates[0].registryIdentifier).toBe(
        "com.notion/acceptance-test",
      );
    }

    const unknown = run(["search", "docs.unknown.example", "--json"], env);
    expect(unknown.status).toBe(0);
    const unknownPayload = parseJson(unknown);
    expectEnvelope(unknownPayload, "search", true);
    expect(unknownPayload.data.summary.matchedCandidates).toBe(0);
  });

  it("discovers, inspects, installs, lists, and removes a controlled remote server", async () => {
    const { codexHome, env } = await isolatedEnvironment("primary");
    await writeFile(
      join(codexHome, "config.toml"),
      'model = "keep"\n\n[mcp_servers.existing]\nurl = "https://example.test/mcp"\n',
    );

    const search = run(["search", "notion.so", "--json"], env);
    expect(search.status).toBe(0);
    const searchPayload = parseJson(search);
    expectEnvelope(searchPayload, "search", true);
    const candidateId =
      searchPayload.data.recommendation.candidateId ??
      searchPayload.data.candidates[0]?.registryIdentifier;
    expect(candidateId).toBe("com.notion/acceptance-test");

    const inspect = run(
      ["inspect", candidateId, "--for", "notion.so", "--json"],
      env,
    );
    expect(inspect.status).toBe(0);
    const inspectPayload = parseJson(inspect);
    expectEnvelope(inspectPayload, "inspect", true);
    expect(inspectPayload.data.server.registryIdentifier).toBe(candidateId);
    expect(inspectPayload.data.operational.remoteEndpoints).toContain(
      "https://93.184.216.34/mcp",
    );

    const install = run(
      [
        "install",
        candidateId,
        "codex",
        "--candidate",
        candidateId,
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      env,
    );
    expect(install.status).toBe(0);
    const installPayload = parseJson(install);
    expectEnvelope(installPayload, "install", true);
    expect(installPayload.data.configuration.status).toBe("completed");
    expect(installPayload.data.states.connection_verified.status).toBe(
      "completed",
    );
    expect(installPayload.data.installation).toMatchObject({
      remoteEndpoint: "https://93.184.216.34/mcp",
      remoteEndpointTrust: "public_https",
    });

    const configPath = join(codexHome, "config.toml");
    const config = await readFile(configPath, "utf8");
    expect(config).toContain('model = "keep"');
    expect(config).toContain("[mcp_servers.existing]");
    expect(config).toContain("[mcp_servers.notion-acceptance-test-mcp]");
    expect(config).toContain('url = "https://93.184.216.34/mcp"');

    const list = run(["list", "codex", "--json"], env);
    expect(list.status).toBe(0);
    const listPayload = parseJson(list);
    expectEnvelope(listPayload, "list", true);
    expect(
      (
        listPayload.data as {
          servers: Array<{ name: string }>;
        }
      ).servers.some((server) => server.name === "notion-acceptance-test-mcp"),
    ).toBe(true);

    const remove = run(
      ["remove", "notion-acceptance-test-mcp", "codex", "--yes", "--json"],
      env,
    );
    expect(remove.status).toBe(0);
    const removePayload = parseJson(remove);
    expectEnvelope(removePayload, "remove", true);
    expect(removePayload.data.removed).toBe(true);

    const remaining = await readFile(configPath, "utf8");
    expect(remaining).not.toContain("[mcp_servers.notion-acceptance-test-mcp]");
    expect(remaining).toContain("[mcp_servers.existing]");
  });

  it("allows non-interactive installation but still requires approval for removal", async () => {
    const { codexHome, env } = await isolatedEnvironment("primary");
    await writeFile(
      join(codexHome, "config.toml"),
      '[mcp_servers.existing]\nurl = "https://example.test/mcp"\n',
    );

    const install = run(
      [
        "install",
        "com.notion/acceptance-test",
        "codex",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "remote",
        "--json",
      ],
      env,
    );
    expect(install.status).toBe(0);
    const installPayload = parseJson(install);
    expectEnvelope(installPayload, "install", true);

    const remove = run(["remove", "existing", "codex", "--json"], env);
    expect(remove.status).toBe(4);
    const removePayload = parseJson(remove);
    expectEnvelope(removePayload, "remove", false);
    expect(removePayload.error.code).toBe("MISSING_REQUIRED_INPUT");
  });

  it("redacts configured endpoint credentials for every client in JSON and human list output", async () => {
    const isolated = await isolatedEnvironment();
    const endpoint =
      "https://user-info-secret:password-secret@example.com/mcp?token=query-token-secret&region=us#access_token=fragment-token-secret";
    const configurations = [
      {
        client: "codex",
        path: join(isolated.codexHome, "config.toml"),
        contents: `[mcp_servers.remote]\nurl = ${JSON.stringify(endpoint)}\n`,
      },
      {
        client: "claude",
        path: join(
          isolated.home,
          ".config",
          "Claude",
          "claude_desktop_config.json",
        ),
        contents: `${JSON.stringify({
          mcpServers: { remote: { url: endpoint } },
        })}\n`,
      },
      {
        client: "cursor",
        path: join(isolated.home, ".cursor", "mcp.json"),
        contents: `${JSON.stringify({
          mcpServers: { remote: { url: endpoint } },
        })}\n`,
      },
    ];
    const secrets = [
      "user-info-secret",
      "password-secret",
      "query-token-secret",
      "fragment-token-secret",
    ];

    for (const configuration of configurations) {
      await mkdir(join(configuration.path, ".."), { recursive: true });
      await writeFile(configuration.path, configuration.contents);
      const json = run(["list", configuration.client, "--json"], isolated.env);
      expect(json.status).toBe(0);
      const payload = parseJson(json);
      expectEnvelope(payload, "list", true);
      expect(JSON.stringify(payload)).toContain("region=us");
      for (const secret of secrets) {
        expect(json.stdout).not.toContain(secret);
      }

      const human = run(
        ["list", configuration.client, "--verbose"],
        isolated.env,
      );
      expect(human.status).toBe(0);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("region=us");
      for (const secret of secrets) {
        expect(human.stdout).not.toContain(secret);
      }
      const defaultDoctor = run(
        ["doctor", configuration.client],
        isolated.env,
      );
      expect(defaultDoctor.status).toBe(0);
      expect(defaultDoctor.stdout).not.toContain("region=us");
      for (const secret of secrets) {
        expect(defaultDoctor.stdout).not.toContain(secret);
      }
      expect(await readFile(configuration.path, "utf8")).toBe(
        configuration.contents,
      );
    }
  });

  it("does not let --yes bypass the remote destination policy", async () => {
    const { env } = await isolatedEnvironment();
    const result = run(
      ["install", "https://127.0.0.1/mcp", "codex", "--yes", "--json"],
      env,
    );
    expect(result.status).toBe(2);
    const payload = parseJson(result);
    expectEnvelope(payload, "install", false);
    expect(payload.error.code).toBe("INVALID_INPUT");
    expect(payload.error.message).toMatch(/loopback|private|local-network/i);
  });

  it("rejects direct endpoint credentials before output or persistence", async () => {
    const isolated = await isolatedEnvironment();
    const credentials = {
      code: "authorization-code-secret",
      code_verifier: "pkce-verifier-secret",
      access_token: "access-token-secret",
      refresh_token: "refresh-token-secret",
      client_secret: "client-secret-value",
      token: "generic-token-secret",
      authorization: "authorization-header-secret",
    };
    const query = new URLSearchParams(credentials);
    query.set("region", "us");
    const result = run(
      [
        "install",
        `https://93.184.216.34/mcp?${query.toString()}`,
        "codex",
        "--yes",
        "--json",
      ],
      isolated.env,
    );
    expect(result.status).toBe(2);
    const payload = parseJson(result);
    expectEnvelope(payload, "install", false);
    expect(payload.error.code).toBe("INVALID_INPUT");
    for (const secret of Object.values(credentials)) {
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
      expect(JSON.stringify(payload)).not.toContain(secret);
    }
    await expect(access(join(isolated.home, ".mcpget"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      access(join(isolated.home, ".mcpget-data")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      access(join(isolated.codexHome, "config.toml")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects ambiguous candidates and invalid candidate IDs", async () => {
    const ambiguous = await isolatedEnvironment("ambiguous");
    const search = run(["search", "notion.so", "--json"], ambiguous.env);
    expect(search.status).toBe(0);
    const searchPayload = parseJson(search);
    expect(searchPayload.data.candidates.length).toBeGreaterThanOrEqual(2);

    const install = run(
      ["install", "notion.com", "codex", "--yes", "--json"],
      ambiguous.env,
    );
    expect(install.status).toBe(2);
    const installPayload = parseJson(install);
    expectEnvelope(installPayload, "install", false);
    expect(installPayload.error.code).toBe("INVALID_INPUT");

    const invalid = await isolatedEnvironment("invalid-candidate");
    const invalidInstall = run(
      [
        "install",
        "com.notion/missing",
        "codex",
        "--candidate",
        "com.notion/missing",
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      invalid.env,
    );
    expect(invalidInstall.status).toBe(1);
    const invalidPayload = parseJson(invalidInstall);
    expectEnvelope(invalidPayload, "install", false);
  });

  it("rejects unsupported sources and reports missing credentials honestly", async () => {
    const unsupported = await isolatedEnvironment("primary");
    const unsupportedInstall = run(
      [
        "install",
        "com.notion/acceptance-test",
        "codex",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "pypi:not-a-package",
        "--yes",
        "--json",
      ],
      unsupported.env,
    );
    expect(unsupportedInstall.status).toBe(3);
    const unsupportedPayload = parseJson(unsupportedInstall);
    expectEnvelope(unsupportedPayload, "install", false);
    expect(unsupportedPayload.error.code).toBe("UNSUPPORTED_OPERATION");

    const missing = await isolatedEnvironment("missing-credential");
    const missingInstall = run(
      [
        "install",
        "com.notion/acceptance-test",
        "codex",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      missing.env,
    );
    expect(missingInstall.status).toBe(4);
    const missingPayload = parseJson(missingInstall);
    expectEnvelope(missingPayload, "install", false);
    expect(missingPayload.error.code).toBe("MISSING_REQUIRED_INPUT");
  });

  it("does not expose secrets and does not hide invalid configuration failures", async () => {
    const invalidConfig = await isolatedEnvironment("primary");
    await writeFile(
      join(invalidConfig.codexHome, "config.toml"),
      "[mcp_servers.\n",
    );
    const install = run(
      [
        "install",
        "com.notion/acceptance-test",
        "codex",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      invalidConfig.env,
    );
    expect(install.status).toBe(1);
    const payload = parseJson(install);
    expectEnvelope(payload, "install", false);
    expect(JSON.stringify(payload)).not.toContain("ACCEPTANCE_SECRET");

    const after = await readFile(
      join(invalidConfig.codexHome, "config.toml"),
      "utf8",
    );
    expect(after).toBe("[mcp_servers.\n");
  });

  it("fails safely when the Codex configuration path is inaccessible", async () => {
    const isolated = await isolatedEnvironment("primary");
    await rm(isolated.codexHome, { recursive: true, force: true });
    await writeFile(isolated.codexHome, "blocker");
    const install = run(
      [
        "install",
        "com.notion/acceptance-test",
        "codex",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      isolated.env,
    );
    expect(install.status).toBe(1);
    const payload = parseJson(install);
    expectEnvelope(payload, "install", false);
  });

  it("reports MCP verification failure without accidental success", async () => {
    const isolated = await isolatedEnvironment("failure");
    const install = run(
      [
        "install",
        "com.notion/acceptance-test",
        "codex",
        "--candidate",
        "com.notion/acceptance-test",
        "--source",
        "remote",
        "--yes",
        "--json",
      ],
      isolated.env,
    );
    expect(install.status).toBe(1);
    const payload = parseJson(install);
    expectEnvelope(payload, "install", false);
  });

  it("returns correct JSON exit behavior for nonexistent removal", async () => {
    const isolated = await isolatedEnvironment("primary");
    await writeFile(
      join(isolated.codexHome, "config.toml"),
      'model = "keep"\n',
    );
    const remove = run(
      ["remove", "missing-server", "codex", "--yes", "--json"],
      isolated.env,
    );
    expect(remove.status).toBe(2);
    const payload = parseJson(remove);
    expectEnvelope(payload, "remove", false);
    expect(payload.error.code).toBe("INVALID_INPUT");
  });
});
