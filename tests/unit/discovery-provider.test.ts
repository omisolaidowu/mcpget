import { describe, expect, it, vi } from "vitest";
import { discoverByServiceUrl } from "../../src/discovery/search-service.js";
import type { DiscoveryProvider } from "../../src/discovery/provider.js";
import type { ServerCandidate } from "../../src/models/server-candidate.js";

const candidate: ServerCandidate = {
  candidateId: "github:owner/notion-mcp",
  name: "Notion MCP",
  description: "Search and update Notion pages and databases.",
  repositoryUrl: "https://github.com/owner/notion-mcp",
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
  sourceRegistry: "GitHub",
  sourceRecordUrl: "https://github.com/owner/notion-mcp",
  sourceReferences: [
    {
      providerId: "github",
      sourceIdentifier: "owner/notion-mcp",
      repositoryUrl: "https://github.com/owner/notion-mcp",
    },
  ],
};

describe("provider-neutral discovery contract", () => {
  it("supports provider metadata, declared capabilities, filters and pagination", async () => {
    const search = vi.fn(async () => ({
      provider: {
        id: "github",
        name: "GitHub",
        sourceType: "repository-host",
        baseUrl: "https://api.github.com",
      },
      candidates: [candidate],
      pagination: { hasMore: true, nextPage: 2, page: 1, perPage: 20 },
      metadata: { rateLimitRemaining: 4999 },
    }));
    const provider: DiscoveryProvider = {
      metadata: {
        id: "github",
        name: "GitHub",
        sourceType: "repository-host",
        baseUrl: "https://api.github.com",
      },
      capabilities: {
        searchModes: ["free-text", "keyword"],
        identifierLookup: true,
        filters: ["owner", "language", "topic"],
        pagination: "page",
      },
      search,
    };

    const result = await provider.search!({
      query: "browser automation",
      filters: { language: "TypeScript", topic: ["mcp", "automation"] },
      pagination: { page: 1, perPage: 20 },
    });

    expect(provider.capabilities.filters).toContain("topic");
    expect(search).toHaveBeenCalledWith({
      query: "browser automation",
      filters: { language: "TypeScript", topic: ["mcp", "automation"] },
      pagination: { page: 1, perPage: 20 },
    });
    expect(result.provider.id).toBe("github");
    expect(result.pagination?.nextPage).toBe(2);
    expect(result.metadata?.rateLimitRemaining).toBe(4999);
  });

  it("accepts a provider-only source in existing service discovery orchestration", async () => {
    const search = vi.fn(async () => ({
      provider: {
        id: "github",
        name: "GitHub",
        sourceType: "repository-host",
      },
      candidates: [{ ...candidate, sourceReferences: [] }],
      pagination: { hasMore: true, nextPage: 2 },
    }));
    const provider: DiscoveryProvider = {
      metadata: {
        id: "github",
        name: "GitHub",
        sourceType: "repository-host",
      },
      capabilities: {
        searchModes: ["name"],
        pagination: "page",
      },
      search,
    };

    const result = await discoverByServiceUrl("notion.com", provider);

    expect(search).toHaveBeenCalledWith({
      query: "notion",
      pagination: { perPage: 100 },
    });
    expect(result.candidateCount).toBe(1);
    expect(result.evaluations[0]?.candidate.sourceReferences).toEqual([
      expect.objectContaining({
        providerId: "github",
        sourceIdentifier: "github:owner/notion-mcp",
      }),
    ]);
    expect(result.discovery).toMatchObject({
      status: "partial",
      terminationReason: "page_limit_reached",
      pagesFetched: 1,
    });
  });
});
