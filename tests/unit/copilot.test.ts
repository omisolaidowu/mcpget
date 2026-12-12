import {
  link,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerManagementCommands } from "../../src/cli/commands/manage.js";
import * as atomicConfig from "../../src/installers/atomic-config.js";
import { JsonClientAdapter } from "../../src/installers/json-client-adapter.js";
import { resolveCopilotConfigPath } from "../../src/installers/adapters.js";
import { detectExistingServerMatches } from "../../src/installers/existing-server-detection.js";
import { resolveCopilotScopeContext } from "../../src/installers/copilot-scopes.js";

const prompt = vi.hoisted(() => ({ question: vi.fn() }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({ question: prompt.question, close: vi.fn() }),
}));

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  prompt.question.mockReset();
  process.exitCode = 0;
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("shared Copilot removal", () => {
  async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "mcpget-copilot-remove-"));
    roots.push(root);
    const configPath = path.join(root, ".copilot", "mcp-config.json");
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = JSON.stringify({
      mcpServers: {
        sample: { command: "node", args: ["fixture.js"] },
        other: { command: "node", args: ["keep.js"] },
      },
    });
    await writeFile(configPath, original);
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("APPDATA", path.join(root, "roaming"));
    vi.stubEnv("LOCALAPPDATA", path.join(root, "local"));
    vi.stubEnv("XDG_CONFIG_HOME", path.join(root, ".config"));
    vi.stubEnv("CODEX_HOME", path.join(root, ".codex"));
    vi.stubEnv("MCPGET_DATA_DIR", path.join(root, "data"));
    vi.stubEnv("MCPGET_COPILOT_CONFIG_PATH", configPath);
    vi.stubEnv(
      "MCPGET_CLAUDE_CONFIG_PATH",
      path.join(root, "claude-config.json"),
    );
    vi.stubEnv(
      "MCPGET_CLAUDE_CODE_CONFIG_PATH",
      path.join(root, ".claude.json"),
    );
    return { root, configPath, original };
  }

  it("explains the shared effect and leaves the entry unchanged when declined", async () => {
    const { configPath, original } = await fixture();
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });
    try {
      prompt.question.mockResolvedValue("n");
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const program = new Command();
      registerManagementCommands(program);
      await program.parseAsync([
        "node",
        "mcpget",
        "remove",
        "sample",
        "copilot-vscode",
        "--yes",
      ]);
      expect(prompt.question).toHaveBeenCalledWith(
        expect.stringMatching(/GitHub Copilot in VS Code.*GitHub Copilot CLI/),
      );
      expect(process.exitCode).toBe(130);
      expect(await readFile(configPath, "utf8")).toBe(original);
    } finally {
      if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
      else
        delete (process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY;
      if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
      else
        delete (process.stdout as NodeJS.WriteStream & { isTTY?: boolean })
          .isTTY;
    }
  });

  it("reports a configuration write failure without claiming removal", async () => {
    const { configPath, original } = await fixture();
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const write = vi
      .spyOn(atomicConfig, "writeJsonSafely")
      .mockImplementationOnce(async () => {
        expect(stderr).toHaveBeenCalledWith(
          expect.stringMatching(
            /GitHub Copilot in VS Code.*GitHub Copilot CLI/,
          ),
        );
        throw new Error("EACCES fixture configuration write");
      });
    const program = new Command();
    registerManagementCommands(program);
    await program.parseAsync([
      "node",
      "mcpget",
      "remove",
      "sample",
      "copilot-vscode",
      "--yes",
      "--confirm-shared",
      "--json",
    ]);
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("EACCES") },
    });
    expect(process.exitCode).not.toBe(0);
    expect(await readFile(configPath, "utf8")).toBe(original);
  });

  it("does not claim shared removal when another client still reports the entry", async () => {
    const { configPath } = await fixture();
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const verify = JsonClientAdapter.prototype.verifyRemoved;
    vi.spyOn(JsonClientAdapter.prototype, "verifyRemoved").mockImplementation(
      async function (this: JsonClientAdapter, name) {
        return this.id === "copilot-cli" ? false : verify.call(this, name);
      },
    );
    const program = new Command();
    registerManagementCommands(program);
    await program.parseAsync([
      "node",
      "mcpget",
      "remove",
      "sample",
      "copilot-vscode",
      "--yes",
      "--confirm-shared",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]![0] as string)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("still reports sample") },
    });
    expect(process.exitCode).not.toBe(0);
    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(written.mcpServers).not.toHaveProperty("sample");
    expect(written.mcpServers).toHaveProperty("other");
  });

  it("removes once after shared confirmation and leaves a separately linked client file untouched", async () => {
    const { root, configPath, original } = await fixture();
    const cursorPath = path.join(root, ".cursor", "mcp.json");
    await mkdir(path.dirname(cursorPath), { recursive: true });
    await link(configPath, cursorPath);
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });
    try {
      prompt.question.mockResolvedValue("y");
      const output = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const program = new Command();
      registerManagementCommands(program);
      await program.parseAsync([
        "node",
        "mcpget",
        "remove",
        "sample",
        "copilot-vscode",
        "--yes",
      ]);
      expect(prompt.question).toHaveBeenCalledOnce();
      const written = JSON.parse(await readFile(configPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(written.mcpServers).not.toHaveProperty("sample");
      expect(written.mcpServers).toHaveProperty("other");
      expect(await readFile(cursorPath, "utf8")).toBe(original);
      expect(output.mock.calls.flat().join("\n")).toContain(
        "GitHub Copilot CLI",
      );
      expect(output.mock.calls.flat().join("\n")).not.toContain("Cursor");
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
      else
        delete (process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY;
      if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
      else
        delete (process.stdout as NodeJS.WriteStream & { isTTY?: boolean })
          .isTTY;
    }
  });

  it("does not remove an entry changed while awaiting shared confirmation", async () => {
    const { configPath } = await fixture();
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });
    const changed = JSON.stringify({
      mcpServers: { sample: { command: "node", args: ["changed.js"] } },
    });
    try {
      prompt.question.mockImplementation(async () => {
        await writeFile(configPath, changed);
        return "y";
      });
      const error = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const program = new Command();
      registerManagementCommands(program);
      await program.parseAsync([
        "node",
        "mcpget",
        "remove",
        "sample",
        "copilot-vscode",
        "--yes",
      ]);
      expect(error.mock.calls.flat().join("\n")).toContain(
        "configuration changed",
      );
      expect(process.exitCode).not.toBe(0);
      expect(await readFile(configPath, "utf8")).toBe(changed);
    } finally {
      if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
      else
        delete (process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY;
      if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
      else
        delete (process.stdout as NodeJS.WriteStream & { isTTY?: boolean })
          .isTTY;
    }
  });
});

describe("Copilot user configuration", () => {
  it("uses COPILOT_HOME or ~/.copilot for the shared native file", () => {
    expect(
      resolveCopilotConfigPath({
        home: "C:\\Users\\test",
        copilotHome: "C:\\CopilotHome",
        platform: "win32",
      }),
    ).toBe("C:\\CopilotHome\\mcp-config.json");
    expect(
      resolveCopilotConfigPath({
        home: "C:\\Users\\test",
        platform: "win32",
      }),
    ).toBe("C:\\Users\\test\\.copilot\\mcp-config.json");
    expect(
      resolveCopilotConfigPath({
        home: "/home/test",
        copilotHome: "/srv/copilot",
        platform: "linux",
      }),
    ).toBe("/srv/copilot/mcp-config.json");
    expect(
      resolveCopilotConfigPath({
        home: "/home/test",
        platform: "linux",
      }),
    ).toBe("/home/test/.copilot/mcp-config.json");
  });

  it.each(["copilot-vscode", "copilot-cli"] as const)(
    "writes portable mcpServers entries for %s and preserves unrelated state",
    async (client) => {
      const root = await mkdtemp(path.join(tmpdir(), "mcpget-copilot-"));
      roots.push(root);
      const configPath = path.join(root, "mcp-config.json");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        JSON.stringify({
          account: "preserve",
          mcpServers: {
            existing: {
              type: "stdio",
              command: "node",
              args: ["keep.js"],
              env: { EXISTING: "keep" },
              tools: ["*"],
            },
          },
        }),
      );
      const adapter = new JsonClientAdapter(
        client,
        client === "copilot-vscode"
          ? "GitHub Copilot in VS Code"
          : "GitHub Copilot CLI",
        configPath,
      );
      await adapter.add({
        name: "notion",
        command: "node",
        args: ["server.js"],
        env: { NOTION_TOKENS_DIR: "C:\\tokens" },
        type: "stdio",
      });
      const written = JSON.parse(await readFile(configPath, "utf8")) as {
        account: string;
        mcpServers: Record<string, unknown>;
      };
      expect(written.account).toBe("preserve");
      expect(written.mcpServers.existing).toEqual({
        type: "stdio",
        command: "node",
        args: ["keep.js"],
        env: { EXISTING: "keep" },
        tools: ["*"],
      });
      expect(written.mcpServers.notion).toMatchObject({
        type: "stdio",
        command: "node",
        args: ["server.js"],
        env: { NOTION_TOKENS_DIR: "C:\\tokens" },
      });
      await expect(
        adapter.verify({
          name: "notion",
          command: "node",
          args: ["server.js"],
          env: { NOTION_TOKENS_DIR: "C:\\tokens" },
          type: "stdio",
        }),
      ).resolves.toMatchObject({ verified: true });
    },
  );

  it("treats VS Code and CLI shares as one duplicate target", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "mcpget-copilot-duplicate-"),
    );
    roots.push(root);
    const configPath = path.join(root, "mcp-config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          notion: {
            type: "http",
            url: "https://mcp.notion.com/mcp",
            tools: ["*"],
          },
        },
      }),
    );
    const vscode = new JsonClientAdapter(
      "copilot-vscode",
      "GitHub Copilot in VS Code",
      configPath,
    );
    const cli = new JsonClientAdapter(
      "copilot-cli",
      "GitHub Copilot CLI",
      configPath,
    );
    const registrations = [
      ...(await vscode.readRegistrations()),
      ...(await cli.readRegistrations()),
    ];
    const deduplicated = registrations.filter(
      (registration, index) =>
        registrations.findIndex(
          (candidate) =>
            candidate.configPath === registration.configPath &&
            candidate.name === registration.name,
        ) === index,
    );
    const matches = detectExistingServerMatches(
      "com.notion/mcp",
      {
        name: "notion",
        url: "https://mcp.notion.com/mcp",
        transport: "http",
        type: "http",
      },
      undefined,
      deduplicated,
      [],
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.classification).toBe("confirmed_duplicate");
  });

  it("removes only the selected entry and preserves unrelated Copilot configuration", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mcpget-copilot-remove-"));
    roots.push(root);
    const configPath = path.join(root, "mcp-config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        account: "preserve",
        mcpServers: {
          notion: { type: "http", url: "https://mcp.notion.com/mcp" },
          other: { type: "stdio", command: "node", args: ["other.js"] },
        },
      }),
    );
    const adapter = new JsonClientAdapter(
      "copilot-cli",
      "GitHub Copilot CLI",
      configPath,
    );
    await adapter.remove("notion");
    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      account: string;
      mcpServers: Record<string, unknown>;
    };
    expect(written.account).toBe("preserve");
    expect(written.mcpServers).not.toHaveProperty("notion");
    expect(written.mcpServers).toHaveProperty("other");
  });

  it("writes VS Code project .mcp.json with top-level mcpServers", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "mcpget-copilot-vscode-project-"),
    );
    roots.push(root);
    await mkdir(path.join(root, ".git"));
    const configPath = path.join(root, ".mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          existing: { type: "stdio", command: "node", args: ["keep.js"] },
        },
        otherSetting: "preserve",
      }),
    );
    const adapter = new JsonClientAdapter(
      "copilot-vscode",
      "GitHub Copilot in VS Code",
      configPath,
      undefined,
      "project",
      "mcpServers",
    );
    await adapter.add({
      name: "notion",
      url: "https://mcp.notion.com/mcp",
      transport: "http",
      type: "http",
    });
    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      otherSetting: string;
      mcpServers: Record<string, unknown>;
    };
    expect(written.otherSetting).toBe("preserve");
    expect(written.mcpServers.existing).toBeDefined();
    expect(written.mcpServers.notion).toMatchObject({
      type: "http",
      url: "https://mcp.notion.com/mcp",
    });
  });

  it.each([
    [
      "mcpServers",
      JSON.stringify({
        mcpServers: {
          existing: { type: "stdio", command: "node", args: ["keep.js"] },
        },
        otherSetting: "preserve",
      }),
    ],
    [
      "bare",
      JSON.stringify({
        existing: { type: "stdio", command: "node", args: ["keep.js"] },
        otherSetting: "preserve",
      }),
    ],
  ] as const)(
    "writes Copilot CLI project %s format and preserves unrelated state",
    async (_format, contents) => {
      const root = await mkdtemp(
        path.join(tmpdir(), "mcpget-copilot-cli-project-"),
      );
      roots.push(root);
      const configPath = path.join(root, ".mcp.json");
      await writeFile(configPath, contents);
      const adapter = new JsonClientAdapter(
        "copilot-cli",
        "GitHub Copilot CLI",
        configPath,
        undefined,
        "project",
        _format,
      );
      await adapter.add({
        name: "notion",
        url: "https://mcp.notion.com/mcp",
        transport: "http",
        type: "http",
      });
      const written = JSON.parse(await readFile(configPath, "utf8")) as {
        otherSetting: string;
        mcpServers?: Record<string, unknown>;
      };
      expect(written.otherSetting).toBe("preserve");
      if (_format === "mcpServers")
        expect(written.mcpServers?.notion).toMatchObject({
          type: "http",
          url: "https://mcp.notion.com/mcp",
        });
      else {
        const bare = written as unknown as Record<string, unknown>;
        expect((bare.notion as Record<string, unknown>).url).toBe(
          "https://mcp.notion.com/mcp",
        );
      }
    },
  );

  it("discovers VS Code and CLI project targets with native paths", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mcpget-copilot-context-"));
    roots.push(root);
    await mkdir(path.join(root, ".git"));
    await mkdir(path.join(root, ".github"));
    const homeConfig = path.join(root, ".copilot", "mcp-config.json");
    const context = await resolveCopilotScopeContext({
      cwd: root,
      userConfigPath: homeConfig,
    });
    expect(context.projectRoot).toBe(root);
    expect(
      context.targets
        .filter((target) => target.scope === "project")
        .map((target) => `${target.id}:${target.configPath}`),
    ).toEqual([
      `copilot-vscode:${path.join(root, ".mcp.json")}`,
      `copilot-cli:${path.join(root, ".mcp.json")}`,
      `copilot-cli:${path.join(root, ".github", "mcp.json")}`,
    ]);
  });

  it("sees project entries as separate targets from the shared user file", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "mcpget-copilot-precedence-"),
    );
    roots.push(root);
    const userPath = path.join(root, "mcp-config.json");
    const projectPath = path.join(root, ".mcp.json");
    await writeFile(
      userPath,
      JSON.stringify({
        mcpServers: {
          notion: { type: "http", url: "https://mcp.notion.com/mcp" },
        },
      }),
    );
    await writeFile(
      projectPath,
      JSON.stringify({
        mcpServers: {
          notion: { type: "http", url: "https://project.example/mcp" },
        },
      }),
    );
    const user = new JsonClientAdapter(
      "copilot-vscode",
      "GitHub Copilot in VS Code",
      userPath,
    );
    const project = new JsonClientAdapter(
      "copilot-vscode",
      "GitHub Copilot in VS Code",
      projectPath,
      undefined,
      "project",
      "mcpServers",
    );
    const matches = detectExistingServerMatches(
      "com.notion/mcp",
      {
        name: "notion",
        url: "https://project.example/mcp",
        transport: "http",
        type: "http",
      },
      undefined,
      [
        ...(await user.readRegistrations()),
        ...(await project.readRegistrations()),
      ],
      [],
    );
    expect(
      matches.some((match) => match.classification === "name_conflict"),
    ).toBe(true);
  });
});
