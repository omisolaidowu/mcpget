import { describe, expect, it } from "vitest";
import {
  candidatesShareStrongIdentity,
  deduplicateCandidates,
  getCandidateId,
  type ServerCandidate,
} from "../../src/models/server-candidate.js";

function candidate(
  name: string,
  overrides: Partial<ServerCandidate> = {},
): ServerCandidate {
  return {
    name,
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
    sourceRegistry: "Test provider",
    sourceRecordUrl: "https://example.test/record",
    ...overrides,
  };
}

describe("source-neutral candidate identity", () => {
  it("supports a GitHub-ready candidate without a Registry identifier", () => {
    const github = candidate("Example Server", {
      candidateId: "github:owner/example-server",
      repositoryUrl: "https://github.com/owner/example-server",
      sourceRegistry: "GitHub",
      sourceRecordUrl: "https://github.com/owner/example-server",
      sourceReferences: [
        {
          providerId: "github",
          sourceIdentifier: "owner/example-server",
          sourceRecordUrl: "https://api.github.com/repos/owner/example-server",
          repositoryUrl: "https://github.com/owner/example-server",
          revision: {
            kind: "commit",
            value: "c".repeat(40),
            commitSha: "c".repeat(40),
          },
        },
      ],
    });

    expect(github.registryIdentifier).toBeUndefined();
    expect(getCandidateId(github)).toBe("github:owner/example-server");
  });

  it("derives a stable identity from a repository reference when no candidate ID exists", () => {
    const repositoryCandidate = candidate("Example Server", {
      repositoryUrl: "https://github.com/owner/example-server",
      sourceRegistry: "GitHub",
      sourceReferences: [
        {
          providerId: "github",
          sourceIdentifier: "owner/example-server",
          repositoryUrl: "https://github.com/owner/example-server",
        },
      ],
    });

    expect(repositoryCandidate.registryIdentifier).toBeUndefined();
    expect(repositoryCandidate.candidateId).toBeUndefined();
    expect(getCandidateId(repositoryCandidate)).toBe(
      "mcpget:repository:github.com/owner/example-server",
    );
  });

  it("derives legacy identities from source identifiers, never names", () => {
    const legacy = candidate("Displayed Name", {
      registryIdentifier: "io.example/server",
    });
    const unidentified = candidate("Displayed Name");

    expect(getCandidateId(legacy)).toBe("io.example/server");
    expect(() => getCandidateId(unidentified)).toThrow(
      /names are not candidate identities/,
    );
  });

  it("preserves Registry-only identity and version provenance", () => {
    const registry = candidate("io.example/server", {
      candidateId: "io.example/server",
      registryIdentifier: "io.example/server",
      version: "1.2.3",
      sourceRegistry: "Official MCP Registry",
      sourceRecordUrl: "https://registry.example/servers/io.example%2Fserver",
      sourceReferences: [
        {
          providerId: "official-mcp-registry",
          sourceIdentifier: "io.example/server",
          registryIdentifier: "io.example/server",
          sourceRecordUrl:
            "https://registry.example/servers/io.example%2Fserver",
          version: "1.2.3",
        },
      ],
    });

    expect(deduplicateCandidates([registry])).toEqual([registry]);
  });

  it("deduplicates verified cross-provider repository matches and retains both references", () => {
    const registry = candidate("Registry title", {
      candidateId: "io.example/server",
      registryIdentifier: "io.example/server",
      repositoryUrl: "https://github.com/owner/project.git",
      sourceRegistry: "Official MCP Registry",
      sourceReferences: [
        {
          providerId: "official-mcp-registry",
          sourceIdentifier: "io.example/server",
          registryIdentifier: "io.example/server",
          repositoryUrl: "https://github.com/owner/project.git",
        },
      ],
    });
    const github = candidate("Different display title", {
      candidateId: "github:owner/project",
      repositoryUrl: "https://github.com/OWNER/project/",
      sourceRegistry: "GitHub",
      sourceRecordUrl: "https://github.com/owner/project",
      sourceReferences: [
        {
          providerId: "github",
          sourceIdentifier: "owner/project",
          repositoryUrl: "https://github.com/owner/project",
        },
      ],
    });

    expect(candidatesShareStrongIdentity(registry, github)).toBe(true);
    const [merged] = deduplicateCandidates([registry, github]);
    expect(merged?.sourceReferences?.map((item) => item.providerId)).toEqual([
      "official-mcp-registry",
      "github",
    ]);
  });

  it("matches canonical package identifiers across providers", () => {
    const registry = candidate("Registry result", {
      candidateId: "registry:one",
      sourceRegistry: "Official MCP Registry",
      operational: {
        deploymentModels: ["Local package"],
        transports: ["stdio"],
        packages: [{ registryType: "pypi", identifier: "Some_Package" }],
        remoteEndpoints: [],
        configurationInputs: [],
        authentication: "Unknown",
        clientCompatibility: "Unknown",
        setupComplexity: "Unknown",
      },
    });
    const github = candidate("GitHub result", {
      candidateId: "github:owner/repository",
      sourceRegistry: "GitHub",
      operational: {
        deploymentModels: ["Local package"],
        transports: ["stdio"],
        packages: [{ registryType: "pypi", identifier: "some-package" }],
        remoteEndpoints: [],
        configurationInputs: [],
        authentication: "Unknown",
        clientCompatibility: "Unknown",
        setupComplexity: "Unknown",
      },
    });

    expect(candidatesShareStrongIdentity(registry, github)).toBe(true);
    expect(deduplicateCandidates([registry, github])).toHaveLength(1);
  });

  it("does not merge similar names or same-provider entries by repository alone", () => {
    const first = candidate("Browser MCP", {
      candidateId: "github:owner/browser",
      repositoryUrl: "https://github.com/owner/browser",
      sourceRegistry: "GitHub",
    });
    const similarName = candidate("Browser MCP Server", {
      candidateId: "github:another/browser",
      repositoryUrl: "https://github.com/another/browser",
      sourceRegistry: "GitHub",
    });
    const sameProviderRepository = candidate("Browser MCP fork", {
      candidateId: "registry:second-entry",
      repositoryUrl: "https://github.com/owner/browser",
      sourceRegistry: "GitHub",
    });

    expect(deduplicateCandidates([first, similarName])).toHaveLength(2);
    expect(deduplicateCandidates([first, sameProviderRepository])).toHaveLength(
      2,
    );
  });
});
