import type { InstallationRecord } from "../models/installation.js";
import type { RecoveryFinding } from "../installers/recovery.js";
import type { ManagedPackageInspection } from "../installers/managed-npm.js";
import path from "node:path";
import { safeTerminalText } from "./output.js";

export interface ManagementEntry {
  name: string;
  client: string;
  displayName: string;
  scope: string;
  configPath: string;
  executable?: string;
  resolvedExecutable?: string;
  endpoint?: string;
  record?: InstallationRecord;
  recordMatches?: boolean;
  approval?: "approved" | "disabled" | "pending";
}

export interface DoctorDiagnostic {
  id: string;
  displayName: string;
  ok: boolean;
  message?: string;
  configScope: string;
  configPath: string;
  configPresent?: boolean;
  entryCount: number;
  entries: Array<{ name: string; status: string; runtimeExecutable?: string }>;
  codexCliAvailable?: boolean;
}

function lines(text: string, width: number, indent = 0): string[] {
  const prefix = " ".repeat(indent);
  const available = Math.max(1, width - indent);
  const words = safeTerminalText(text, 33_000).split(" ");
  const result: string[] = [];
  let current = "";
  for (const word of words) {
    let remaining = word;
    while (remaining.length > available) {
      if (current) {
        result.push(prefix + current);
        current = "";
      }
      result.push(prefix + remaining.slice(0, available));
      remaining = remaining.slice(available);
    }
    if (!remaining) continue;
    if (current && current.length + remaining.length + 1 > available) {
      result.push(prefix + current);
      current = "";
    }
    current += `${current ? " " : ""}${remaining}`;
  }
  if (current) result.push(prefix + current);
  return result;
}

function verification(entry: ManagementEntry): string {
  if (entry.recordMatches === false)
    return "Configuration changed; MCP initialization unverified; client runtime unverified";
  const states = entry.record?.states;
  const protocol =
    states?.connection_verified.status === "completed"
      ? "MCP protocol previously initialized"
      : states?.connection_verified.status === "failed"
        ? "MCP protocol initialization previously failed"
        : "MCP initialization unverified";
  const client =
    entry.record?.client === entry.client &&
    states?.client_connection_verified.status === "completed"
      ? "client runtime previously verified"
      : "client runtime unverified";
  const issue =
    entry.approval === "pending"
      ? "Project approval pending; "
      : entry.approval === "disabled"
        ? "Project disabled; "
        : states?.authenticated.status === "authentication_required"
          ? "Authentication required; "
          : entry.record?.lastError ||
              states?.installed.status === "failed" ||
              states?.configured.status === "failed"
            ? "Setup previously failed; "
            : "";
  return `${issue}${protocol}; ${client}`;
}

function installationType(entry: ManagementEntry): string {
  if (entry.recordMatches === false) return "External / changed";
  if (!entry.record) return "External";
  if (entry.record.strategy === "managed") return "Managed";
  return entry.record.strategy === "remote" ? "Remote" : "Ephemeral";
}

function details(entry: ManagementEntry, width: number): string[] {
  const result = [
    ...lines(`Configuration: ${entry.configPath}`, width, 4),
    ...lines(`Command: ${entry.executable ?? "Not applicable"}`, width, 4),
  ];
  if (entry.executable)
    result.push(
      ...lines(
        `Executable path: ${entry.resolvedExecutable ?? "Not found"}`,
        width,
        4,
      ),
    );
  if (entry.endpoint)
    result.push(...lines(`Endpoint: ${entry.endpoint}`, width, 4));
  if (entry.record) {
    result.push(...lines(`Identity: ${entry.record.id}`, width, 4));
    if (entry.record.packageIdentifier)
      result.push(
        ...lines(
          `Package: ${entry.record.packageIdentifier}${entry.record.installedVersion ? `@${entry.record.installedVersion}` : ""}`,
          width,
          4,
        ),
      );
    if (entry.record.installationPath)
      result.push(
        ...lines(`Installation: ${entry.record.installationPath}`, width, 4),
      );
  } else result.push(...lines("Identity: Not recorded by MCPGet", width, 4));
  return result;
}

export function formatManagementList(
  entries: ManagementEntry[],
  options: { width: number; verbose: boolean; codexNotInspected: string[] },
): string[] {
  const { width, verbose } = options;
  const result: string[] = [];
  const groups = new Map<string, ManagementEntry[]>();
  for (const entry of entries) {
    const key = `${entry.client}\0${entry.displayName}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  for (const group of groups.values()) {
    const first = group[0]!;
    if (result.length) result.push("");
    result.push(...lines(`${first.displayName} (${first.client})`, width));
    for (const entry of group) {
      result.push(...lines(`- ${entry.name}`, width, 2));
      result.push(
        ...lines(
          `${entry.scope} | ${installationType(entry)} | ${verification(entry)}`,
          width,
          4,
        ),
      );
      if (verbose) result.push(...details(entry, width));
    }
  }
  if (!entries.length) result.push("No configured MCP servers found.");
  if (options.codexNotInspected.length) {
    result.push(
      ...lines(
        verbose
          ? `Codex scope not inspected: ${options.codexNotInspected.join(" ")}`
          : "Codex project scope was not inspected; use --verbose for details.",
        width,
      ),
    );
  }
  return result;
}

function reportPathKey(value: string): string {
  if (/^[a-z]:[\\/]/i.test(value))
    return path.win32.normalize(value).toLowerCase();
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const clientNames: Record<string, string> = {
  claude: "Claude Desktop",
  "claude-code": "Claude Code",
  "copilot-vscode": "Copilot VS Code",
  "copilot-cli": "Copilot CLI",
  codex: "Codex",
  cursor: "Cursor",
};

function recordInspection(
  record: InstallationRecord,
  diagnostics: DoctorDiagnostic[],
  entries: ManagementEntry[],
): string {
  const candidates = diagnostics.filter(
    (diagnostic) =>
      diagnostic.id === record.client &&
      reportPathKey(diagnostic.configPath) ===
        reportPathKey(record.configPath) &&
      (record.configScope === undefined ||
        diagnostic.configScope === record.configScope),
  );
  if (candidates.length !== 1) return "scope not inspected or ambiguous";
  const diagnostic = candidates[0]!;
  if (diagnostic.configScope === "local" && record.projectRoot)
    return "local project association not independently verified";
  if (diagnostic.configPresent !== true)
    return "configuration unavailable; association unverified";
  if (!diagnostic.ok && diagnostic.entries.length === 0)
    return "configuration could not be inspected";
  const entry = entries.find(
    (value) =>
      value.client === record.client &&
      reportPathKey(value.configPath) === reportPathKey(record.configPath) &&
      value.scope === diagnostic.configScope &&
      value.name === record.configName,
  );
  if (!entry)
    return diagnostic.entries.some(
      (item) => item.name === safeTerminalText(record.configName),
    )
      ? "entry could not be independently matched"
      : "entry not found in inspected configuration";
  return entry?.recordMatches === true
    ? "entry present and recorded installation matched"
    : "entry present; installation reference unverified";
}

function knownRecordScope(
  record: InstallationRecord,
  diagnostics: DoctorDiagnostic[],
): string | undefined {
  if (record.configScope) return record.configScope;
  const scopes = new Set(
    diagnostics
      .filter(
        (diagnostic) =>
          diagnostic.id === record.client &&
          reportPathKey(diagnostic.configPath) ===
            reportPathKey(record.configPath),
      )
      .map((diagnostic) => diagnostic.configScope),
  );
  return scopes.size === 1 ? [...scopes][0] : undefined;
}

function affectedRecords(
  finding: RecoveryFinding,
  records: InstallationRecord[],
): InstallationRecord[] {
  return records.filter((record) => {
    if (finding.path && record.installationPath)
      return (
        reportPathKey(finding.path) ===
          reportPathKey(record.installationPath) &&
        (finding.kind !== "interrupted_operation" ||
          ((!finding.client || finding.client === record.client) &&
            (!finding.server || finding.server === record.configName)))
      );
    if (finding.path) return false;
    return (
      finding.client === record.client && finding.server === record.configName
    );
  });
}

function sameRecord(
  first: InstallationRecord,
  second: InstallationRecord,
): boolean {
  return (
    first.id === second.id &&
    first.client === second.client &&
    first.configScope === second.configScope &&
    reportPathKey(first.configPath) === reportPathKey(second.configPath)
  );
}

function isInstallationFinding(kind: string): boolean {
  return [
    "installation_state",
    "stale_installation_record",
    "interrupted_operation",
    "invalid_managed_metadata",
    "managed_directory_without_metadata",
    "orphaned_managed_package",
    "stale_managed_association",
    "missing_managed_directory",
    "invalid_managed_directory",
    "managed_directory_unavailable",
    "managed_references_unverifiable",
    "possible_quarantine",
  ].includes(kind);
}

interface InstallationCondition {
  finding?: RecoveryFinding;
  entry?: ManagementEntry;
  runtimeMissing?: boolean;
  records: InstallationRecord[];
}

interface InstallationReport {
  directory: string;
  records: InstallationRecord[];
  metadata?: ManagedPackageInspection;
  conditions: Map<string, InstallationCondition>;
}

export function formatManagementDoctor(
  diagnostics: DoctorDiagnostic[],
  entries: ManagementEntry[],
  recovery: RecoveryFinding[],
  options: {
    width: number;
    recordsAvailable: boolean;
    managedCount: number;
    codexNotInspected: string[];
    records?: InstallationRecord[];
    managedPackages?: ManagedPackageInspection[];
    recordFindings?: ReadonlyMap<RecoveryFinding, InstallationRecord>;
    requestedClient?: string;
  },
): string[] {
  const width = options.width;
  const records = options.records ?? [];
  const result: string[] = [];
  const section = (title: string) => {
    if (result.length) result.push("");
    result.push(...lines(title, width));
  };
  const item = (severity: "OK" | "WARNING" | "ERROR", message: string) =>
    result.push(...lines("[" + severity + "] " + message, width, 2));
  const recordsFor = (finding: RecoveryFinding) => {
    const record = options.recordFindings?.get(finding);
    return record ? [record] : affectedRecords(finding, records);
  };
  const reports = new Map<string, InstallationReport>();
  const otherFindings: RecoveryFinding[] = [];
  const reportFor = (directory: string) => {
    const key = reportPathKey(directory);
    const old = reports.get(key);
    if (old) return old;
    const metadata = options.managedPackages?.find(
      (value) => reportPathKey(value.directory) === key,
    );
    const report: InstallationReport = {
      directory,
      records: records.filter(
        (record) =>
          record.strategy === "managed" &&
          record.installationPath &&
          reportPathKey(record.installationPath) === key,
      ),
      ...(metadata ? { metadata } : {}),
      conditions: new Map(),
    };
    reports.set(key, report);
    return report;
  };

  for (const finding of recovery) {
    if (
      finding.kind === "configuration_without_state" ||
      (finding.kind === "installation_state" && finding.status === "verified")
    )
      continue;
    if (!isInstallationFinding(finding.kind)) {
      otherFindings.push(finding);
      continue;
    }
    const related = recordsFor(finding);
    const targets = finding.path
      ? [finding.path]
      : related.flatMap((record) =>
          record.strategy === "managed" && record.installationPath
            ? [record.installationPath]
            : [],
        );
    if (!targets.length) {
      otherFindings.push(finding);
      continue;
    }
    for (const target of new Set(targets.map(reportPathKey))) {
      const directory =
        finding.path ??
        related.find(
          (record) =>
            record.installationPath &&
            reportPathKey(record.installationPath) === target,
        )!.installationPath!;
      const report = reportFor(directory);
      const key = JSON.stringify([
        finding.kind,
        finding.status,
        finding.detail,
        finding.operationId,
      ]);
      const condition = report.conditions.get(key) ?? {
        finding,
        records: [],
      };
      for (const record of related) {
        if (
          record.installationPath &&
          reportPathKey(record.installationPath) === target
        ) {
          if (!condition.records.some((item) => sameRecord(item, record)))
            condition.records.push(record);
          if (!report.records.some((item) => sameRecord(item, record)))
            report.records.push(record);
        }
      }
      report.conditions.set(key, condition);
    }
  }

  const standaloneIssues: Array<{
    severity: "WARNING" | "ERROR";
    message: string;
  }> = [];
  for (const diagnostic of diagnostics) {
    for (const entry of diagnostic.entries) {
      const current = entries.find(
        (candidate) =>
          candidate.client === diagnostic.id &&
          candidate.name === entry.name &&
          reportPathKey(candidate.configPath) ===
            reportPathKey(diagnostic.configPath),
      );
      const status = current ? verification(current) : entry.status;
      const missingRuntime = entry.runtimeExecutable === "not found";
      const changed = current?.recordMatches === false;
      const auth = status.toLowerCase().includes("authentication required");
      const failedInit =
        current?.record?.states.connection_verified.status === "failed";
      const unverifiedInit =
        !current?.record && /(not verified|unverified|pending|required)/i.test(status);
      if (
        !missingRuntime &&
        !changed &&
        !auth &&
        !failedInit &&
        !unverifiedInit &&
        current?.approval !== "pending" &&
        current?.approval !== "disabled"
      )
        continue;

      let message =
        diagnostic.displayName +
        " (" +
        diagnostic.configScope +
        "), " +
        entry.name +
        ": ";
      let severity: "WARNING" | "ERROR" = "WARNING";
      if (missingRuntime) {
        message +=
          "configured executable " +
          (current?.executable ?? "(unknown command)") +
          " was not found. Check the command and install path.";
        severity = "ERROR";
      } else if (changed) {
        message += "configuration differs from its recorded installation. Review the client entry.";
      } else if (current?.approval === "pending") {
        message += "project configuration is waiting for client approval.";
      } else if (current?.approval === "disabled") {
        message += "project configuration is disabled in the client.";
      } else if (auth) {
        message += "authentication is required. Complete server setup in the client.";
      } else if (failedInit) {
        message += "MCP initialization previously failed; current state may differ.";
      } else {
        message += "MCP initialization has not been verified.";
      }

      if (current?.record?.strategy === "managed" && current.record.installationPath) {
        const report = reportFor(current.record.installationPath);
        if (!report.records.some((item) => sameRecord(item, current.record!)))
          report.records.push(current.record);
        report.conditions.set(
          JSON.stringify([
            "entry",
            current.client,
            current.scope,
            current.name,
          ]),
          {
            entry: current,
            runtimeMissing: missingRuntime,
            records: [],
          },
        );
      } else standaloneIssues.push({ severity, message });
    }
  }

  const managedPaths = new Map<string, InstallationRecord[]>();
  for (const record of records) {
    if (record.strategy !== "managed" || !record.installationPath) continue;
    const key = reportPathKey(record.installationPath);
    managedPaths.set(key, [...(managedPaths.get(key) ?? []), record]);
  }
  const broken = new Set<string>();
  const verify = new Set<string>();
  for (const [key, pathRecords] of managedPaths) {
    const states = recovery.filter(
      (finding) =>
        finding.kind === "installation_state" &&
        recordsFor(finding).some((record) =>
          pathRecords.some((item) => sameRecord(item, record)),
        ),
    );
    if (!states.length || states.some((finding) => finding.status !== "verified"))
      verify.add(key);
  }
  for (const [key, report] of reports) {
    const conditions = [...report.conditions.values()];
    if (
      managedPaths.has(key) &&
      conditions.some((condition) =>
        ["missing_managed_directory", "invalid_managed_directory"].includes(
          condition.finding?.kind ?? "",
        ),
      )
    )
      broken.add(key);
    if (
      managedPaths.has(key) &&
      conditions.some(
        (condition) =>
          !["missing_managed_directory", "invalid_managed_directory"].includes(
            condition.finding?.kind ?? "",
          ),
      )
    )
      verify.add(key);
  }
  for (const key of broken) verify.delete(key);

  const platform =
    process.platform === "win32"
      ? "Windows"
      : process.platform === "darwin"
        ? "macOS"
        : process.platform;
  result.push(...lines("MCPGet Doctor", width));
  section("Environment");
  item("OK", "Node " + process.version + "; " + platform + ".");

  section("Client configuration");
  if (options.requestedClient)
    result.push(
      ...lines(
        "Client: " +
          (clientNames[options.requestedClient] ?? options.requestedClient),
        width,
        2,
      ),
    );
  if (!diagnostics.length) item("WARNING", "No client configurations were inspected.");
  for (const diagnostic of diagnostics) {
    const label =
      diagnostic.displayName +
      (diagnostic.configScope === "user"
        ? ""
        : " (" + diagnostic.configScope + ")");
    const missingRuntime = diagnostic.entries.some(
      (entry) => entry.runtimeExecutable === "not found",
    );
    if (diagnostic.configPresent === false)
      item(
        "WARNING",
        label +
          ": configuration not found; " +
          diagnostic.entryCount +
          " configured servers. Configure it if you plan to use this client.",
      );
    else if (!diagnostic.ok && !missingRuntime)
      item(
        "ERROR",
        label +
          ": configuration could not be read at " +
          diagnostic.configPath +
          ". Check file syntax and access.",
      );
    else
      item(
        "OK",
        label +
          ": configuration readable; " +
          diagnostic.entryCount +
          " configured server" +
          (diagnostic.entryCount === 1 ? "." : "s."),
      );
  }
  if (options.codexNotInspected.length)
    item(
      "WARNING",
      "Codex project scope was not inspected; project settings may be missing from this report.",
    );

  section("Managed installations");
  if (!options.recordsAvailable)
    item(
      "WARNING",
      "Installation records are unavailable; health counts could not be calculated.",
    );
  else {
    result.push(
      ...lines(
        options.managedCount +
          " recorded managed installation" +
          (options.managedCount === 1 ? "" : "s") +
          " across all clients.",
        width,
        2,
      ),
    );
    item(
      broken.size ? "ERROR" : "OK",
      broken.size
        ? broken.size + " broken installation" + (broken.size === 1 ? "." : "s.")
        : "No broken managed installations.",
    );
    item(
      verify.size ? "WARNING" : "OK",
      options.managedCount === 0
        ? "No managed installations are recorded."
        : verify.size
        ? verify.size +
            " installation" +
            (verify.size === 1 ? "" : "s") +
            (verify.size === 1
              ? " requires verification."
              : " require verification.")
        : "0 installations require verification.",
    );
  }
  const quarantines = [...reports.values()].filter((report) =>
    [...report.conditions.values()].some(
      (condition) => condition.finding?.kind === "possible_quarantine",
    ),
  ).length;
  const unowned = [...reports.values()].filter((report) => {
    const conditions = [...report.conditions.values()];
    return (
      conditions.some(
        (condition) =>
          condition.finding?.kind === "managed_directory_without_metadata",
      ) &&
      !conditions.some(
        (condition) => condition.finding?.kind === "possible_quarantine",
      )
    );
  }).length;
  if (quarantines)
    item(
      "WARNING",
      quarantines +
        " quarantined director" +
        (quarantines === 1 ? "y" : "ies") +
        "; ownership metadata may be unavailable.",
    );
  if (unowned)
    item(
      "WARNING",
      unowned +
        (unowned === 1 ? " directory has" : " directories have") +
        " unavailable ownership metadata.",
    );
  if (options.requestedClient)
    item(
      "WARNING",
      "Other clients were not inspected; recorded associations are shown where available.",
    );

  section("Issues requiring attention");
  let hasIssues = false;
  const describe = (conditions: InstallationCondition[]) => {
    const messages: string[] = [];
    const add = (value: string) => {
      if (!messages.includes(value)) messages.push(value);
    };
    for (const condition of conditions) {
      const finding = condition.finding;
      if (condition.entry) {
        if (condition.runtimeMissing) add("configured executable was not found");
        else if (condition.entry.recordMatches === false)
          add("client configuration differs from its recorded installation");
        else if (condition.entry.approval === "pending")
          add("project configuration is waiting for approval");
        else if (condition.entry.approval === "disabled")
          add("project configuration is disabled");
        else if (
          condition.entry.record?.states.authenticated.status ===
          "authentication_required"
        )
          add("authentication is required");
        else if (
          condition.entry.record?.states.connection_verified.status === "failed"
        )
          add("MCP initialization previously failed; current state may differ");
        else add("MCP initialization is not verified");
        continue;
      }
      if (!finding) continue;
      switch (finding.kind) {
        case "missing_managed_directory":
          add("installation directory is missing");
          break;
        case "invalid_managed_directory":
          add("installation directory is invalid");
          break;
        case "managed_directory_unavailable":
          add("installation directory could not be inspected");
          break;
        case "stale_installation_record":
          add(
            condition.records.some(
              (record) =>
                recordInspection(record, diagnostics, entries) ===
                "entry not found in inspected configuration",
            )
              ? "recorded client entry was not found in the inspected configuration"
              : "client association is unverified",
          );
          break;
        case "stale_managed_association":
          add("managed client association is unverified");
          break;
        case "installation_state":
          if (finding.status === "failed")
            add("a previous installation step failed; current state may differ");
          else if (
            condition.records.some(
              (record) =>
                record.github &&
                record.states.setup_required.status === "setup_required",
            )
          )
            add("manual integration setup remains incomplete");
          else if (
            finding.status !== "verified" &&
            !conditions.some((item) =>
              [
                "stale_installation_record",
                "stale_managed_association",
                "missing_managed_directory",
                "invalid_managed_directory",
              ].includes(item.finding?.kind ?? ""),
            )
          )
            add("MCP initialization or installation state is unverified");
          break;
        case "interrupted_operation":
          add(
            finding.detail.startsWith("An interrupted remove ")
              ? "a removal was interrupted"
              : "an installation was interrupted",
          );
          break;
        case "managed_directory_without_metadata":
          if (
            !conditions.some(
              (item) => item.finding?.kind === "possible_quarantine",
            )
          )
            add("ownership metadata is unavailable");
          break;
        case "invalid_managed_metadata":
          add("managed installation metadata is invalid");
          break;
        case "possible_quarantine":
          add("quarantined directory; ownership metadata is unavailable; contents were left untouched");
          break;
        case "managed_references_unverifiable":
          add("client references could not be verified");
          break;
        case "orphaned_managed_package":
          add("no reference was found in inspected client configurations");
          break;
        default:
          add(finding.kind.replace(/_/g, " "));
      }
    }
    return messages;
  };
  const associations = (report: InstallationReport) => {
    const clientsByName = new Map<string, string[]>();
    const add = (name: string, clientLabel: string) => {
      const clients = clientsByName.get(name) ?? [];
      if (!clients.includes(clientLabel)) clients.push(clientLabel);
      clientsByName.set(name, clients);
    };
    for (const record of report.records) {
      const relation = options.requestedClient
        ? record.client === options.requestedClient
          ? "; requested client"
          : "; not inspected"
        : "";
      const scope =
        knownRecordScope(record, diagnostics) ?? record.configScope;
      const clientLabel =
        (clientNames[record.client] ?? record.client) +
        (scope ? ", " + scope : "") +
        relation;
      add(record.configName, clientLabel);
    }
    for (const association of report.metadata?.servers ?? []) {
      for (const client of association.clients.length
        ? association.clients
        : [""]
      ) {
        if (
          report.records.some(
            (record) =>
              record.serverIdentifier === association.serverIdentifier &&
              record.client === client,
          )
        )
          continue;
        const clientLabel =
          ((clientNames[client] ?? client) || "client unknown") +
          (options.requestedClient && client !== options.requestedClient
            ? "; not inspected"
            : "");
        add(association.serverName, clientLabel);
      }
    }
    return [...clientsByName].map(
      ([name, clients]) => name + " (" + clients.join(", ") + ")",
    );
  };
  const action = (conditions: InstallationCondition[]) => {
    const kinds = new Set(
      conditions.map((condition) => condition.finding?.kind ?? "entry"),
    );
    if (conditions.some((condition) => condition.runtimeMissing))
      return "Check the configured command and executable path.";
    if (
      kinds.has("missing_managed_directory") ||
      kinds.has("invalid_managed_directory")
    )
      return "Verify the recorded source; reinstall only if the server is still needed.";
    if (
      kinds.has("possible_quarantine") ||
      kinds.has("managed_directory_without_metadata") ||
      kinds.has("invalid_managed_metadata")
    )
      return "Inspect the directory before moving or removing it.";
    if (
      kinds.has("stale_installation_record") ||
      kinds.has("stale_managed_association") ||
      kinds.has("managed_references_unverifiable")
    )
      return "Check the listed client configuration before reconciling the association.";
    if (
      conditions.some(
        (condition) =>
          condition.finding?.kind === "installation_state" &&
          condition.finding.status === "failed",
      )
    )
      return "Inspect the current installation before retrying setup.";
    if (kinds.has("interrupted_operation"))
      return "Review the operation; run mcpget recover if reconciliation is needed.";
    if (kinds.has("orphaned_managed_package"))
      return "Check other client scopes before deciding whether cleanup is appropriate.";
    if (kinds.has("managed_directory_unavailable"))
      return "Check access permissions for the installation directory.";
    return "Confirm the server initializes in the listed client before retrying setup.";
  };

  const reportGroups = new Map<
    string,
    {
      severity: "WARNING" | "ERROR";
      title: string;
      action: string;
      reports: Array<{ label: string; details: string; path: string }>;
    }
  >();
  for (const report of reports.values()) {
    const conditions = [...report.conditions.values()];
    const messages = describe(conditions);
    const brokenDirectory = conditions.some((condition) =>
      ["missing_managed_directory", "invalid_managed_directory"].includes(
        condition.finding?.kind ?? "",
      ),
    );
    const runtimeMissing = conditions.some(
      (condition) => condition.runtimeMissing,
    );
    const directoryOnly =
      !report.records.length && !report.metadata?.servers?.length;
    const label = directoryOnly
      ? conditions.some(
          (condition) => condition.finding?.kind === "possible_quarantine",
        )
        ? "Quarantined directory"
        : "Directory with unknown ownership"
      : associations(report).join("; ") || "Managed installation";
    const severity = brokenDirectory || runtimeMissing ? "ERROR" : "WARNING";
    const kinds = new Set(
      conditions.map((condition) => condition.finding?.kind ?? "entry"),
    );
    const title = brokenDirectory
      ? "Broken installations"
      : runtimeMissing
        ? "Missing configured executables"
        : kinds.has("possible_quarantine")
          ? "Quarantined directories"
          : kinds.has("stale_installation_record") ||
          kinds.has("stale_managed_association") ||
          kinds.has("managed_references_unverifiable")
            ? "Unverified client associations"
            : kinds.has("managed_directory_without_metadata") ||
                kinds.has("invalid_managed_metadata")
              ? "Directories needing inspection"
              : "Installations needing verification";
    const recommendation = action(conditions);
    const key = JSON.stringify([severity, title, recommendation]);
    const group = reportGroups.get(key) ?? {
      severity,
      title,
      action: recommendation,
      reports: [],
    };
    group.reports.push({
      label,
      details: messages.join("; "),
      path: report.directory,
    });
    reportGroups.set(key, group);
    hasIssues = true;
  }
  for (const group of reportGroups.values()) {
    item(group.severity, group.title + " (" + group.reports.length + ")");
    for (const report of group.reports)
      result.push(
        ...lines(
          "- " +
            report.label +
            (report.details ? ": " + report.details : "") +
            ". Path: " +
            report.path,
          width,
          4,
        ),
      );
    result.push(...lines("Action: " + group.action, width, 4));
  }
  for (const issue of standaloneIssues) {
    item(issue.severity, issue.message);
    hasIssues = true;
  }

  const seen = new Set<string>();
  for (const finding of otherFindings) {
    if (
      finding.kind === "invalid_installation_state" ||
      finding.kind === "client_configuration_unavailable"
    )
      continue;
    const key = JSON.stringify([
      finding.kind,
      finding.path,
      finding.client,
      finding.server,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    const client = finding.client
      ? clientNames[finding.client] ?? finding.client
      : undefined;
    const subject =
      finding.server && client
        ? finding.server + " (" + client + "): "
        : finding.server || client
          ? (finding.server ?? client) + ": "
          : "";
    const message =
      finding.kind === "interrupted_backup_resolution"
        ? "A backup archival operation was interrupted."
        : finding.kind === "failed_backup_resolution"
          ? "A backup archival attempt failed; inspect both copies."
          : finding.kind === "interrupted_operation"
            ? "An installation or removal was interrupted; run mcpget recover after reviewing the state."
          : finding.kind === "invalid_recovery_journal"
            ? "Recovery journal could not be validated."
            : finding.kind === "invalid_backup_resolution_journal"
              ? "Backup resolution history could not be validated."
              : finding.kind === "managed_package_scan_failed"
                ? "Managed installation directories could not be inspected."
                : finding.kind.replace(/_/g, " ") + ".";
    item(
      "WARNING",
      subject + message + " Review the affected files before taking action.",
    );
    if (finding.path)
      result.push(...lines("Path: " + finding.path, width, 4));
    hasIssues = true;
  }
  if (!hasIssues)
    item("OK", "No managed installation issues require attention.");
  return result;
}
