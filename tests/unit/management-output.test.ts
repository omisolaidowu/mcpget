import { describe, expect, it } from "vitest";
import {
  formatManagementDoctor,
  formatManagementList,
  type DoctorDiagnostic,
  type ManagementEntry,
} from "../../src/cli/management-output.js";
import type { InstallationRecord } from "../../src/models/installation.js";
import { createInstallationRecord } from "../../src/models/installation.js";

const longPath = `C:\\Users\\example\\${"long-directory\\".repeat(7)}server.exe`;
const record = createInstallationRecord({
  id: "fixture/server",
  serverIdentifier: "fixture/server",
  displayName: "Sample",
  client: "copilot-vscode",
  source: "fixture",
  strategy: "managed",
  configName: "sample",
  configPath: "C:\\Users\\example\\.copilot\\mcp-config.json",
  installationPath: "C:\\Users\\example\\managed\\sample",
  packageIdentifier: "fixture-package",
  configScope: "user",
});
record.states.connection_verified.status = "completed";
record.states.client_connection_verified.status = "completed";

const entries: ManagementEntry[] = [
  {
    name: "sample",
    client: "copilot-vscode",
    displayName: "Copilot VS Code",
    scope: "user",
    configPath: record.configPath,
    executable: longPath,
    record,
  },
  {
    name: "sample",
    client: "copilot-cli",
    displayName: "Copilot CLI",
    scope: "user",
    configPath: record.configPath,
    executable: longPath,
    record,
  },
  {
    name: "external",
    client: "cursor",
    displayName: "Cursor",
    scope: "project",
    configPath: "C:\\workspace\\.cursor\\mcp.json",
    executable: "node",
  },
];

describe("management human output", () => {
  it("groups every client association and wraps narrow output without paths", () => {
    const result = formatManagementList(entries, {
      width: 36,
      verbose: false,
      codexNotInspected: [],
    });
    const text = result.join("\n");
    expect(result.every((line) => line.length <= 36)).toBe(true);
    expect(text.match(/- sample/g)).toHaveLength(2);
    expect(text).toContain("Copilot VS Code");
    expect(text).toContain("Copilot CLI");
    expect(text).toContain("Managed");
    expect(text).toContain("External");
    const flattened = text.replace(/\s+/g, " ");
    expect(flattened).toContain("MCP protocol previously initialized");
    expect(flattened).toContain("client runtime previously verified");
    expect(flattened).toContain("client runtime unverified");
    expect(text).not.toContain("C:\\");
    expect(text).not.toContain("\t");
  });

  it("shows paths and identity in verbose output without widening lines", () => {
    const result = formatManagementList(entries.slice(0, 1), {
      width: 40,
      verbose: true,
      codexNotInspected: [],
    });
    expect(result.every((line) => line.length <= 40)).toBe(true);
    const compact = result.join("").replace(/\s/g, "");
    expect(compact).toContain(longPath);
    expect(compact).toContain(record.configPath);
    expect(compact).toContain("fixture/server");
  });

  it("does not claim historical verification after the configuration changes", () => {
    const text = formatManagementList(
      [{ ...entries[0]!, recordMatches: false }],
      { width: 80, verbose: false, codexNotInspected: [] },
    ).join(" ");
    expect(text).toContain("External / changed");
    expect(text).toContain("Configuration changed");
    expect(text).not.toContain("previously initialized");
    expect(text).not.toContain("previously verified");
  });

  const renderDoctor = (
    diagnostics: DoctorDiagnostic[] = [],
    recovery: Parameters<typeof formatManagementDoctor>[2] = [],
    entries: ManagementEntry[] = [],
    options: Partial<Parameters<typeof formatManagementDoctor>[3]> = {},
  ) =>
    formatManagementDoctor(diagnostics, entries, recovery, {
      width: 90,
      recordsAvailable: true,
      managedCount: 0,
      codexNotInspected: [],
      ...options,
    }).join("\n");
  const makeRecord = (
    id: string,
    client: InstallationRecord["client"],
    directory: string,
    configName = "sample",
  ) =>
    createInstallationRecord({
      id,
      serverIdentifier: id,
      displayName: configName,
      client,
      source: "fixture",
      strategy: "managed",
      configName,
      configPath: "C:\\config\\" + client + ".json",
      configScope: "user",
      installationPath: directory,
    });

  it("uses one concise structure for empty and configured clients", () => {
    const diagnostics: DoctorDiagnostic[] = [
      {
        id: "claude",
        displayName: "Claude Desktop",
        ok: true,
        configScope: "user",
        configPath: "C:\\config\\claude.json",
        configPresent: true,
        entryCount: 0,
        entries: [],
      },
      {
        id: "cursor",
        displayName: "Cursor",
        ok: true,
        configScope: "project",
        configPath: "C:\\workspace\\.cursor\\mcp.json",
        configPresent: true,
        entryCount: 2,
        entries: [
          { name: "one", status: "configuration present" },
          { name: "two", status: "configuration present" },
        ],
      },
    ];
    const normal = renderDoctor(diagnostics);
    expect(normal).toContain("MCPGet Doctor");
    expect(normal).toContain("Environment");
    expect(normal).toContain("Client configuration");
    expect(normal).toContain(
      "Claude Desktop: configuration readable; 0 configured servers.",
    );
    expect(normal).toContain(
      "Cursor (project): configuration readable; 2 configured servers.",
    );
    expect(normal).toContain("Managed installations");
    expect(normal).toContain("No broken managed installations.");
    expect(normal).toContain("Issues requiring attention");
    expect(normal).toContain("No managed installation issues require attention.");
    expect(normal).not.toContain("Configuration:");
    expect(normal).not.toContain("Identity:");
  });

  it("groups multiple conditions and shared clients once per installation path", () => {
    const first = makeRecord("first-copilot", "copilot-vscode", "C:\\managed\\first");
    const shared = makeRecord("first-codex", "codex", "C:\\managed\\first");
    const sameName = makeRecord("second", "cursor", "C:\\managed\\second");
    const missingFirst = {
      kind: "missing_managed_directory",
      status: "failed" as const,
      detail: "Missing.",
      path: first.installationPath!,
    };
    const stale = {
      kind: "stale_installation_record",
      status: "incomplete" as const,
      detail: "Entry absent.",
      client: first.client,
      server: first.configName,
    };
    const failed = {
      kind: "installation_state",
      status: "failed" as const,
      detail: "A step failed.",
      client: first.client,
      server: first.configName,
    };
    const missingSecond = { ...missingFirst, path: sameName.installationPath! };
    const diagnostics: DoctorDiagnostic[] = [
      {
        id: "copilot-vscode",
        displayName: "Copilot VS Code",
        ok: true,
        configScope: "user",
        configPath: first.configPath,
        configPresent: true,
        entryCount: 0,
        entries: [],
      },
    ];
    const output = renderDoctor(
      diagnostics,
      [missingFirst, stale, failed, missingSecond],
      [],
      {
        managedCount: 2,
        requestedClient: "copilot-vscode",
        records: [first, shared, sameName],
        recordFindings: new Map([
          [stale, first],
          [failed, first],
        ]),
      },
    );
    const flat = output.replace(/\s+/g, " ");
    expect(output.match(/C:\\managed\\first/g)).toHaveLength(1);
    expect(output.match(/C:\\managed\\second/g)).toHaveLength(1);
    expect(flat).toContain("2 broken installations");
    expect(flat).toContain("0 installations require verification");
    expect(flat).toContain("sample (Copilot VS Code, user; requested client, Codex, user; not inspected)");
    expect(flat).toContain("installation directory is missing");
    expect(flat).toContain("recorded client entry was not found");
    expect(flat).toContain("previous installation step failed");
    expect(output).toContain("Broken installations (2)");
    expect(output.match(/- sample \(/g)).toHaveLength(2);
    expect(flat).toContain("Other clients were not inspected");
  });

  it("keeps requested-client health separate from broken and unverified other clients", () => {
    const broken = makeRecord("broken", "codex", "C:\\managed\\broken", "blender");
    const unclear = makeRecord("unclear", "cursor", "C:\\managed\\unclear", "shared");
    const missing = {
      kind: "missing_managed_directory",
      status: "failed" as const,
      detail: "Missing.",
      path: broken.installationPath!,
    };
    const association = {
      kind: "stale_managed_association",
      status: "incomplete" as const,
      detail: "Could not verify.",
      path: unclear.installationPath!,
    };
    const state = {
      kind: "installation_state",
      status: "incomplete" as const,
      detail: "Incomplete.",
      client: unclear.client,
      server: unclear.configName,
    };
    const claude: DoctorDiagnostic = {
      id: "claude",
      displayName: "Claude Desktop",
      ok: true,
      configScope: "user",
      configPath: "C:\\config\\claude.json",
      configPresent: true,
      entryCount: 0,
      entries: [],
    };
    const output = renderDoctor(
      [claude],
      [missing, association, state],
      [],
      {
        managedCount: 2,
        requestedClient: "claude",
        records: [broken, unclear],
        recordFindings: new Map([[state, unclear]]),
      },
    ).replace(/\s+/g, " ");
    expect(output).toContain(
      "Client: Claude Desktop [OK] Claude Desktop: configuration readable; 0 configured servers.",
    );
    expect(output).toContain("1 broken installation");
    expect(output).toContain("1 installation requires verification");
    expect(output).toContain("blender (Codex, user; not inspected)");
    expect(output).toContain("shared (Cursor, user; not inspected)");
    expect(output).toContain("Other clients were not inspected");
    expect(output).not.toContain("Claude Desktop: configuration could not be read");
    expect(output).not.toContain("Claude Desktop: installation directory is missing");
  });

  it("reports quarantines and missing ownership metadata without implying provenance", () => {
    const directory =
      "C:\\managed\\eae5030ff7a79ae6787b8f6b.quarantine-iyJYl6";
    const quarantine = {
      kind: "possible_quarantine",
      status: "ambiguous" as const,
      detail: "Reserved name pattern.",
      path: directory,
    };
    const ownership = {
      kind: "managed_directory_without_metadata",
      status: "incomplete" as const,
      detail: "Metadata absent.",
      path: directory,
    };
    const output = renderDoctor([], [quarantine, ownership], [], {
      managedPackages: [{ directory, status: "metadata_missing" }],
    });
    expect(output).toContain("1 quarantined directory");
    expect(output.replace(/\s+/g, " ")).toContain("ownership metadata is unavailable");
    expect(output).toContain("Quarantined directory");
    expect(output).toContain("contents");
    expect(output).not.toContain("MCPGet created");
    expect(output.match(/C:\\managed\\eae5030ff7a79ae6787b8f6b\.quarantine-iyJYl6/g)).toHaveLength(1);
  });

  it("reports multiple broken paths and keeps failed history in one grouped issue", () => {
    const first = makeRecord("one", "copilot-vscode", "C:\\managed\\one");
    const second = makeRecord("two", "codex", "C:\\managed\\two");
    const missingOne = {
      kind: "missing_managed_directory",
      status: "failed" as const,
      detail: "Missing.",
      path: first.installationPath!,
    };
    const stale = {
      kind: "stale_installation_record",
      status: "incomplete" as const,
      detail: "Entry missing.",
      client: first.client,
      server: first.configName,
    };
    const failed = {
      kind: "installation_state",
      status: "failed" as const,
      detail: "An installation step failed.",
      client: first.client,
      server: first.configName,
    };
    const missingTwo = { ...missingOne, path: second.installationPath! };
    const output = renderDoctor(
      [
        {
          id: first.client,
          displayName: "Copilot VS Code",
          ok: true,
          configScope: "user",
          configPath: first.configPath,
          configPresent: true,
          entryCount: 0,
          entries: [],
        },
      ],
      [missingOne, stale, failed, missingTwo],
      [],
      {
        managedCount: 2,
        records: [first, second],
        recordFindings: new Map([
          [stale, first],
          [failed, first],
        ]),
      },
    ).replace(/\s+/g, " ");
    expect(output).toContain("2 broken installations");
    expect(output).toContain("0 installations require verification");
    expect(output).toContain("recorded client entry was not found");
    expect(output).toContain("previous installation step failed");
    expect(output.match(/installation directory is missing/g)).toHaveLength(2);
    expect(output.match(/C:\\managed\\one/g)).toHaveLength(1);
  });

  it("does not count a missing configured executable as a broken package directory", () => {
    const installed = makeRecord(
      "managed",
      "copilot-vscode",
      "C:\\managed\\verified",
    );
    installed.states.connection_verified.status = "completed";
    const state = {
      kind: "installation_state",
      status: "verified" as const,
      detail: "Protocol initialized.",
      client: installed.client,
      server: installed.configName,
    };
    const entry: ManagementEntry = {
      name: installed.configName,
      client: installed.client,
      displayName: "Copilot VS Code",
      scope: "user",
      configPath: installed.configPath,
      executable: "C:\\managed\\verified\\missing.exe",
      record: installed,
      recordMatches: true,
    };
    const diagnostic: DoctorDiagnostic = {
      id: installed.client,
      displayName: "Copilot VS Code",
      ok: false,
      configScope: "user",
      configPath: installed.configPath,
      configPresent: true,
      entryCount: 1,
      entries: [
        {
          name: installed.configName,
          status: "MCP protocol initialized",
          runtimeExecutable: "not found",
        },
      ],
    };
    const output = renderDoctor(
      [diagnostic],
      [state],
      [entry],
      {
        managedCount: 1,
        records: [installed],
        recordFindings: new Map([[state, installed]]),
      },
    );
    expect(output).toContain("Missing configured executables (1)");
    expect(output).toContain("sample (Copilot VS Code, user)");
    expect(output).toContain("configured executable was not found");
    expect(output).toContain("No broken managed installations");
    expect(output).toContain("1 installation requires verification");
    expect(output).not.toContain("client runtime verified");
  });
});
