import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerSearchCommand } from "../../src/cli/commands/search.js";
import type {
  DiscoveryPaginationMode,
  DiscoveryProvider,
  DiscoveryProviderSearchResult,
} from "../../src/discovery/provider.js";
import type { ServerCandidate } from "../../src/models/server-candidate.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

function makeCandidate(
  id: string,
  source: "Registry" | "GitHub",
  repositoryUrl?: string,
): ServerCandidate {
  return {
    candidateId: `${source.toLowerCase()}:${id}`,
    name: id,
    description: "Search and manage data through an MCP server.",
    ...(source === "Registry" ? { registryIdentifier: id } : {}),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(source === "GitHub"
      ? {
          repository: {
            owner: "acme",
            name: "database-mcp",
            fullName: "acme/database-mcp",
            stars: 70,
            primaryLanguage: "Python",
          },
          mcpClassification: {
            classification: "confirmed MCP server" as const,
            confidence: "high" as const,
            evidence: [
              {
                source: "src/server.py",
                detail: "Server and tool registration found.",
              },
            ],
            reasons: ["Implementation evidence is present."],
            missingInformation: [],
          },
        }
      : {}),
    sourceRegistry: source,
    sourceRecordUrl: repositoryUrl ?? `https://example.test/${id}`,
    operational: {
      deploymentModels: source === "GitHub" ? ["Local package"] : [],
      transports: source === "GitHub" ? ["stdio"] : [],
      packages:
        source === "GitHub"
          ? [{ registryType: "pypi", identifier: "database-mcp" }]
          : [],
      remoteEndpoints: [],
      configurationInputs: [],
      authentication: "Unknown",
      clientCompatibility: "Unknown",
      setupComplexity: "Unknown",
    },
  };
}

function pageResult(
  providerId: string,
  candidates: ServerCandidate[],
  pagination?: DiscoveryProviderSearchResult["pagination"],
  metadata?: Record<string, unknown>,
): DiscoveryProviderSearchResult {
  return {
    provider: {
      id: providerId,
      name: providerId === "github" ? "GitHub" : "Official MCP Registry",
      sourceType: providerId === "github" ? "public-repository" : "registry",
    },
    candidates,
    ...(pagination ? { pagination } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function mockProvider(
  id: string,
  pagination: DiscoveryPaginationMode,
  search: NonNullable<DiscoveryProvider["search"]>,
): DiscoveryProvider {
  return {
    metadata: {
      id,
      name: id === "github" ? "GitHub" : "Official MCP Registry",
      sourceType: id === "github" ? "public-repository" : "registry",
    },
    capabilities: {
      searchModes: ["free-text", "name"],
      identifierLookup: true,
      filters: id === "github" ? ["language", "minStars", "sort"] : [],
      pagination,
    },
    search,
  };
}

function registerUnifiedCommand(
  program: Command,
  registry: DiscoveryProvider,
  github: DiscoveryProvider,
): void {
  registerSearchCommand(program, undefined, { registry, github });
}

describe("unified search CLI", () => {
  it("emits a versioned Registry-only result with provider and pagination metadata", async () => {
    const registryCandidate = makeCandidate(
      "io.github.acme/database-mcp",
      "Registry",
      "https://github.com/acme/database-mcp",
    );
    const registry = mockProvider(
      "official-mcp-registry",
      "cursor",
      async (request) => {
        expect(request.query).toBe("browser automation");
        return pageResult(
          "official-mcp-registry",
          [registryCandidate],
          { hasMore: false, perPage: 5 },
          { version: "latest" },
        );
      },
    );
    const github = mockProvider("github", "page", async () =>
      pageResult("github", []),
    );
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerUnifiedCommand(program, registry, github);

    await program.parseAsync([
      "node",
      "mcpget",
      "search",
      "browser automation",
      "--source",
      "registry",
      "--json",
    ]);

    const payload = JSON.parse(output.mock.calls[0]?.[0] as string) as {
      schemaVersion: number;
      ok: boolean;
      data: {
        schemaVersion: number;
        mode: string;
        query: string;
        selectedSources: string[];
        results: Array<Record<string, unknown>>;
        providers: Array<Record<string, unknown>>;
      };
    };
    expect(payload).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        schemaVersion: 1,
        mode: "unified-discovery",
        query: "browser automation",
        selectedSources: ["registry"],
      },
    });
    expect(payload.data.results[0]).toMatchObject({
      candidateId: "registry:io.github.acme/database-mcp",
      registryIdentifier: "io.github.acme/database-mcp",
      sourceProvenance: [
        {
          providerId: "official-mcp-registry",
          sourceIdentifier: "io.github.acme/database-mcp",
        },
      ],
      mcpClassification: {
        classification: "not assessed",
        confidence: "not assessed",
      },
    });
    expect(payload.data.providers[0]).toMatchObject({
      pagesFetched: 1,
      pageMetadata: [{ version: "latest" }],
      pagination: { mode: "cursor", hasMore: false },
    });
    expect(output).toHaveBeenCalledOnce();
  });

  it("keeps the existing default Registry JSON schema unchanged", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerSearchCommand(program, {
      async searchByName() {
        return [
          makeCandidate(
            "io.github.acme/notion-mcp",
            "Registry",
            "https://github.com/acme/notion-mcp",
          ),
        ];
      },
    });

    await program.parseAsync([
      "node",
      "mcpget",
      "search",
      "notion.com",
      "--json",
    ]);

    const payload = JSON.parse(output.mock.calls[0]?.[0] as string) as {
      schemaVersion: number;
      data: {
        schemaVersion: number;
        service: { name: string };
        candidates: unknown[];
      };
    };
    expect(payload.schemaVersion).toBe(1);
    expect(payload.data.schemaVersion).toBe(3);
    expect(payload.data.service.name).toBe("Notion");
    expect(payload.data.candidates).toHaveLength(1);
  });

  it("passes GitHub filters and presents repository classification and popularity safely", async () => {
    const githubCandidate = makeCandidate(
      "42",
      "GitHub",
      "https://github.com/acme/database-mcp",
    );
    const githubSearch = vi.fn(async (request) => {
      expect(request.filters).toEqual({
        language: "Python",
        minStars: 50,
        sort: "stars",
      });
      return pageResult("github", [githubCandidate], {
        hasMore: false,
        page: 1,
        perPage: 5,
      });
    });
    const registry = mockProvider("official-mcp-registry", "cursor", async () =>
      pageResult("official-mcp-registry", []),
    );
    const github = mockProvider("github", "page", githubSearch);
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerUnifiedCommand(program, registry, github);

    await program.parseAsync([
      "node",
      "mcpget",
      "search",
      "database",
      "--source",
      "github",
      "--language",
      "Python",
      "--min-stars",
      "50",
      "--sort",
      "stars",
    ]);

    const rendered = output.mock.calls.flat().join("\n");
    expect(githubSearch).toHaveBeenCalledOnce();
    expect(rendered).toContain("GitHub stars: 70");
    expect(rendered).toContain("not verified adoption");
    expect(rendered).toContain("Primary language: Python");
    expect(rendered).toContain("MCP classification: confirmed MCP server");
    expect(rendered).toContain("Classification confidence: high");
    expect(rendered).toContain(
      "Declared installation metadata (not verified): pypi:database-mcp",
    );
  });

  it("deduplicates combined sources and emits both provenance references", async () => {
    const repositoryUrl = "https://github.com/acme/shared-mcp";
    const registry = mockProvider("official-mcp-registry", "cursor", async () =>
      pageResult(
        "official-mcp-registry",
        [makeCandidate("io.github.acme/shared", "Registry", repositoryUrl)],
        { hasMore: false },
      ),
    );
    const github = mockProvider("github", "page", async () =>
      pageResult(
        "github",
        [makeCandidate("1234", "GitHub", `${repositoryUrl}.git`)],
        { hasMore: false },
      ),
    );
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerUnifiedCommand(program, registry, github);

    await program.parseAsync([
      "node",
      "mcpget",
      "search",
      "shared",
      "--source",
      "all",
      "--json",
    ]);

    const payload = JSON.parse(output.mock.calls[0]?.[0] as string) as {
      data: {
        results: Array<{
          sourceProvenance: Array<{ providerId: string }>;
        }>;
      };
    };
    expect(payload.data.results).toHaveLength(1);
    expect(
      payload.data.results[0]?.sourceProvenance.map((ref) => ref.providerId),
    ).toEqual(["official-mcp-registry", "github"]);
  });

  it("returns successful partial JSON and identifies the failed provider", async () => {
    const registry = mockProvider("official-mcp-registry", "cursor", async () =>
      pageResult(
        "official-mcp-registry",
        [makeCandidate("registry-one", "Registry")],
        { hasMore: false },
      ),
    );
    const github = mockProvider("github", "page", async () => {
      throw new Error("GitHub is rate limited.");
    });
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerUnifiedCommand(program, registry, github);

    await program.parseAsync([
      "node",
      "mcpget",
      "search",
      "database",
      "--source",
      "all",
      "--json",
    ]);

    const payload = JSON.parse(output.mock.calls[0]?.[0] as string) as {
      ok: boolean;
      warnings: string[];
      data: {
        pagination: { status: string };
        results: unknown[];
        providerErrors: Array<{ source: string; message: string }>;
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data.results).toHaveLength(1);
    expect(payload.data.pagination.status).toBe("partial");
    expect(payload.data.providerErrors).toMatchObject([
      { source: "github", message: "GitHub is rate limited." },
    ]);
    expect(payload.warnings.join(" ")).toContain(
      "successful provider results are retained",
    );
  });

  it("returns a structured failure with provider details when every source fails", async () => {
    const registry = mockProvider(
      "official-mcp-registry",
      "cursor",
      async () => {
        throw new Error("Registry offline.");
      },
    );
    const github = mockProvider("github", "page", async () => {
      throw new Error("GitHub offline.");
    });
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerUnifiedCommand(program, registry, github);

    await program.parseAsync([
      "node",
      "mcpget",
      "search",
      "database",
      "--source",
      "all",
      "--json",
    ]);

    const payload = JSON.parse(output.mock.calls[0]?.[0] as string) as {
      ok: boolean;
      error: { code: string };
      partial: {
        query: string;
        selectedSources: string[];
        results: unknown[];
        providerErrors: Array<{ source: string }>;
      };
    };
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("OPERATIONAL_FAILURE");
    expect(payload.partial).toMatchObject({
      query: "database",
      selectedSources: ["registry", "github"],
      results: [],
    });
    expect(
      payload.partial.providerErrors.map((failure) => failure.source),
    ).toEqual(["registry", "github"]);
    expect(process.exitCode).toBe(1);
  });

  it("validates source names, empty queries, and unsupported Registry filters", async () => {
    const search = vi.fn(async () => pageResult("github", []));
    const registry = mockProvider("official-mcp-registry", "cursor", search);
    const github = mockProvider("github", "page", search);
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const makeProgram = () => {
      const program = new Command();
      registerUnifiedCommand(program, registry, github);
      return program;
    };

    await makeProgram().parseAsync([
      "node",
      "mcpget",
      "search",
      "database",
      "--source",
      "unknown",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]?.[0] as string)).toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(search).not.toHaveBeenCalled();

    output.mockClear();
    await makeProgram().parseAsync([
      "node",
      "mcpget",
      "search",
      "",
      "--source",
      "github",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]?.[0] as string)).toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(search).not.toHaveBeenCalled();

    output.mockClear();
    await makeProgram().parseAsync([
      "node",
      "mcpget",
      "search",
      "database",
      "--source",
      "registry",
      "--language",
      "Python",
      "--json",
    ]);
    expect(JSON.parse(output.mock.calls[0]?.[0] as string)).toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(search).not.toHaveBeenCalled();
  });

  it("documents unified options in the search help", () => {
    const program = new Command();
    registerUnifiedCommand(
      program,
      mockProvider("official-mcp-registry", "cursor", async () =>
        pageResult("official-mcp-registry", []),
      ),
      mockProvider("github", "page", async () => pageResult("github", [])),
    );
    const searchCommand = program.commands.find(
      (command) => command.name() === "search",
    );
    const help = searchCommand?.helpInformation() ?? "";

    expect(help).toContain("--source <source>");
    expect(help).toContain("--sort <sort>");
    expect(help).toContain("--language <language>");
    expect(help).toContain("--min-stars <count>");
  });
});
