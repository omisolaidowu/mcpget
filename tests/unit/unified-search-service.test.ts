import { describe, expect, it, vi } from "vitest";
import type {
  DiscoveryPaginationMode,
  DiscoveryProvider,
  DiscoveryProviderSearchResult,
} from "../../src/discovery/provider.js";
import { searchAcrossProviders } from "../../src/discovery/unified-search-service.js";
import type { ServerCandidate } from "../../src/models/server-candidate.js";

function makeCandidate(
  id: string,
  source: "Registry" | "GitHub",
  repositoryUrl?: string,
): ServerCandidate {
  return {
    candidateId: `${source.toLowerCase()}:${id}`,
    name: id,
    ...(source === "Registry" ? { registryIdentifier: id } : {}),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    sourceRegistry: source,
    sourceRecordUrl: repositoryUrl ?? `https://example.test/${id}`,
    operational: {
      deploymentModels: [],
      transports: [],
      packages: [],
      remoteEndpoints: [],
      configurationInputs: [],
      authentication: "Unknown",
      clientCompatibility: "Unknown",
      setupComplexity: "Unknown",
    },
  };
}

function provider(
  id: string,
  pagination: DiscoveryPaginationMode,
  search: NonNullable<DiscoveryProvider["search"]>,
): DiscoveryProvider {
  return {
    metadata: {
      id,
      name: id === "official-mcp-registry" ? "Official MCP Registry" : "GitHub",
      sourceType: id === "github" ? "public-repository" : "registry",
      baseUrl:
        id === "github"
          ? "https://github.com"
          : "https://registry.modelcontextprotocol.io",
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

function result(
  providerId: string,
  candidates: ServerCandidate[],
  pagination?: DiscoveryProviderSearchResult["pagination"],
  metadata?: Record<string, unknown>,
): DiscoveryProviderSearchResult {
  return {
    provider: {
      id: providerId,
      name: providerId,
      sourceType: "test",
    },
    candidates,
    ...(pagination ? { pagination } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function catalog(registry: DiscoveryProvider, github: DiscoveryProvider) {
  return { registry, github };
}

describe("unified discovery orchestration", () => {
  it("uses Registry cursor pagination until the unique result limit is met", async () => {
    const first = makeCandidate(
      "registry-one",
      "Registry",
      "https://github.com/acme/one",
    );
    const second = makeCandidate(
      "registry-two",
      "Registry",
      "https://github.com/acme/two",
    );
    const calls: Array<unknown> = [];
    const registry = provider(
      "official-mcp-registry",
      "cursor",
      async (request) => {
        calls.push(request.pagination);
        return request.pagination?.cursor
          ? result(
              "official-mcp-registry",
              [second],
              { hasMore: false, perPage: 2 },
              { version: "latest", page: 2 },
            )
          : result(
              "official-mcp-registry",
              [first],
              { hasMore: true, nextCursor: "cursor-two", perPage: 2 },
              { version: "latest", page: 1 },
            );
      },
    );
    const unusedGitHub = provider("github", "page", async () =>
      result("github", []),
    );

    const found = await searchAcrossProviders(
      { query: "database", source: "registry", limit: 2 },
      catalog(registry, unusedGitHub),
    );

    expect(calls).toEqual([
      { perPage: 2 },
      { cursor: "cursor-two", perPage: 2 },
    ]);
    expect(found.candidates.map((candidate) => candidate.name)).toEqual([
      "registry-one",
      "registry-two",
    ]);
    expect(found.providers[0]).toMatchObject({
      pagesFetched: 2,
      hasMore: false,
      pageMetadata: [
        { version: "latest", page: 1 },
        { version: "latest", page: 2 },
      ],
    });
    expect(found.status).toBe("complete");
  });

  it("uses GitHub page pagination and passes provider-specific filters", async () => {
    const calls: Array<unknown> = [];
    const first = makeCandidate("42", "GitHub");
    const second = makeCandidate("43", "GitHub");
    const registry = provider("official-mcp-registry", "cursor", async () =>
      result("official-mcp-registry", []),
    );
    const github = provider("github", "page", async (request) => {
      calls.push(request);
      return request.pagination?.page === 2
        ? result("github", [second], { hasMore: false, page: 2, perPage: 2 })
        : result(
            "github",
            [first],
            { hasMore: true, nextPage: 2, page: 1, perPage: 2 },
            { rateLimit: { remaining: 4999 } },
          );
    });

    const found = await searchAcrossProviders(
      {
        query: "browser automation",
        source: "github",
        limit: 2,
        filters: { language: "Python", minStars: 50 },
      },
      catalog(registry, github),
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      query: "browser automation",
      filters: { language: "Python", minStars: 50 },
      pagination: { page: 1, perPage: 2 },
    });
    expect(calls[1]).toMatchObject({
      pagination: { page: 2, perPage: 2 },
    });
    expect(found.providers[0]?.pageMetadata).toEqual([
      { rateLimit: { remaining: 4999 } },
    ]);
    expect(found.candidates).toHaveLength(2);
  });

  it("starts independent provider searches concurrently", async () => {
    const invoked: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const makeSearch = (id: string) => async () => {
      invoked.push(id);
      if (invoked.length === 2) release();
      await gate;
      return result(id, []);
    };
    const registry = provider(
      "official-mcp-registry",
      "cursor",
      makeSearch("official-mcp-registry"),
    );
    const github = provider("github", "page", makeSearch("github"));

    const search = searchAcrossProviders(
      { query: "database", source: "all", limit: 5 },
      catalog(registry, github),
    );
    expect(invoked).toEqual(["official-mcp-registry", "github"]);
    await expect(search).resolves.toMatchObject({
      selectedSources: ["registry", "github"],
      status: "complete",
    });
  });

  it("deduplicates strong repository identities and preserves both provenances", async () => {
    const repositoryUrl = "https://github.com/acme/shared-mcp";
    const registry = provider("official-mcp-registry", "cursor", async () =>
      result(
        "official-mcp-registry",
        [makeCandidate("io.github.acme/shared", "Registry", repositoryUrl)],
        { hasMore: false },
      ),
    );
    const github = provider("github", "page", async () =>
      result(
        "github",
        [makeCandidate("1234", "GitHub", `${repositoryUrl}.git`)],
        { hasMore: false },
      ),
    );

    const found = await searchAcrossProviders(
      { query: "shared", source: "all", limit: 10 },
      catalog(registry, github),
    );

    expect(found.candidates).toHaveLength(1);
    expect(found.candidates[0]?.sourceReferences).toHaveLength(2);
    expect(
      found.candidates[0]?.sourceReferences?.map(
        (reference) => reference.providerId,
      ),
    ).toEqual(["official-mcp-registry", "github"]);
  });

  it("reports known additional pages when the user-facing result limit is reached", async () => {
    const firstRegistry = makeCandidate("registry-one", "Registry");
    const secondRegistry = makeCandidate("registry-two", "Registry");
    const githubCandidate = makeCandidate("github-one", "GitHub");
    const registrySearch = vi.fn(async () =>
      result("official-mcp-registry", [firstRegistry, secondRegistry], {
        hasMore: true,
        nextCursor: "cursor-two",
      }),
    );
    const githubSearch = vi.fn(async () =>
      result("github", [githubCandidate], { hasMore: true, nextPage: 2 }),
    );

    const found = await searchAcrossProviders(
      { query: "db", source: "all", limit: 2 },
      catalog(
        provider("official-mcp-registry", "cursor", registrySearch),
        provider("github", "page", githubSearch),
      ),
    );

    expect(found.candidates).toHaveLength(2);
    expect(registrySearch).toHaveBeenCalledOnce();
    expect(githubSearch).toHaveBeenCalledOnce();
    expect(found.status).toBe("partial");
    expect(found.moreAvailable).toBe(true);
    expect(found.warnings.join(" ")).toContain("more matches may exist");
  });

  it("continues with successful providers and reports a partial failure", async () => {
    const githubCandidate = makeCandidate("42", "GitHub");
    const registry = provider("official-mcp-registry", "cursor", async () => {
      throw new Error("Registry unavailable");
    });
    const github = provider("github", "page", async () =>
      result("github", [githubCandidate], { hasMore: false }),
    );

    const found = await searchAcrossProviders(
      { query: "server", source: "all", limit: 5 },
      catalog(registry, github),
    );

    expect(found.candidates.map((candidate) => candidate.name)).toEqual(["42"]);
    expect(found.providerErrors).toMatchObject([
      { source: "registry", message: "Registry unavailable" },
    ]);
    expect(found.status).toBe("partial");
    expect(found.warnings.join(" ")).toContain(
      "successful provider results are retained",
    );
  });

  it("retains earlier pages when a later page fails", async () => {
    const first = makeCandidate("github-one", "GitHub");
    const github = provider("github", "page", async (request) => {
      if (request.pagination?.page === 2) throw new Error("GitHub timed out");
      return result("github", [first], { hasMore: true, nextPage: 2 });
    });
    const registry = provider("official-mcp-registry", "cursor", async () =>
      result("official-mcp-registry", []),
    );

    const found = await searchAcrossProviders(
      { query: "server", source: "github", limit: 2 },
      catalog(registry, github),
    );

    expect(found.candidates).toHaveLength(1);
    expect(found.providerErrors[0]?.message).toBe("GitHub timed out");
    expect(found.moreAvailable).toBe(true);
    expect(found.status).toBe("partial");
  });

  it("reports total failures without counting invalid provider responses as success", async () => {
    const registry = provider("official-mcp-registry", "cursor", async () => {
      throw new Error("Registry unavailable");
    });
    const github = provider("github", "page", async () =>
      result("unexpected-provider", []),
    );

    const found = await searchAcrossProviders(
      { query: "server", source: "all", limit: 5 },
      catalog(registry, github),
    );

    expect(found.candidates).toEqual([]);
    expect(found.providerErrors).toHaveLength(2);
    expect(found.moreAvailable).toBe(null);
    expect(found.status).toBe("partial");
    expect(found.providers[1]).toMatchObject({ pagesFetched: 0 });
    expect(found.warnings.join(" ")).toContain(
      "All selected discovery providers failed",
    );
  });

  it("returns complete empty results and rejects unsupported filters explicitly", async () => {
    const registrySearch = vi.fn(async () =>
      result("official-mcp-registry", [], { hasMore: false }),
    );
    const registry = provider(
      "official-mcp-registry",
      "cursor",
      registrySearch,
    );
    const github = provider("github", "page", async () => result("github", []));
    const empty = await searchAcrossProviders(
      { query: "database", source: "registry", limit: 5 },
      catalog(registry, github),
    );

    expect(empty.candidates).toEqual([]);
    expect(empty.status).toBe("complete");
    expect(empty.moreAvailable).toBe(false);

    const unsupported = await searchAcrossProviders(
      {
        query: "database",
        source: "registry",
        limit: 5,
        filters: { language: "Python" },
      },
      catalog(registry, github),
    );
    expect(unsupported.providerErrors[0]?.message).toContain(
      "does not support one or more requested filters",
    );
    expect(registrySearch).toHaveBeenCalledOnce();
  });

  it("rejects empty queries before contacting providers", async () => {
    const search = vi.fn(async () => result("github", []));
    const registry = provider("official-mcp-registry", "cursor", search);
    const github = provider("github", "page", search);

    await expect(
      searchAcrossProviders(
        { query: "  ", source: "all", limit: 5 },
        catalog(registry, github),
      ),
    ).rejects.toThrow("Enter a non-empty search query.");
    expect(search).not.toHaveBeenCalled();
  });
});
