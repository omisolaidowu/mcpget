import type { RecommendationReport } from "../models/candidate-evaluation.js";
import {
  deduplicateCandidates,
  getCandidateId,
  type ServerCandidate,
} from "../models/server-candidate.js";
import { evaluateCandidates } from "./evaluate-candidates.js";
import {
  OfficialRegistryAdapter,
  type RegistrySearchResult,
} from "./registry/official-registry-adapter.js";
import type {
  DiscoveryProvider,
  DiscoveryProviderSearchResult,
} from "./provider.js";
import { resolveServiceIdentity } from "./url-resolver.js";

export interface LegacyCandidateSource {
  searchByName(name: string): Promise<ServerCandidate[]>;
  searchByNameWithMetadata?(name: string): Promise<RegistrySearchResult>;
  getByIdentifier?(identifier: string): Promise<ServerCandidate>;
}

/**
 * Accepts both the provider-neutral contract and the previous Registry-shaped
 * source interface so existing callers can migrate without a breaking change.
 */
export type CandidateSource = DiscoveryProvider | LegacyCandidateSource;

export type DiscoveryMetadata = Omit<RegistrySearchResult, "candidates">;
export type DiscoveryResult = RecommendationReport & {
  discovery: DiscoveryMetadata;
};

const completedWithoutPageMetadata: DiscoveryMetadata = {
  status: "complete",
  terminationReason: "cursor_exhausted",
  pagesFetched: 0,
  safetyLimitReached: false,
};

export async function discoverByServiceUrl(
  input: string,
  source: CandidateSource = new OfficialRegistryAdapter(),
): Promise<DiscoveryResult> {
  const identity = resolveServiceIdentity(input);
  if (identity.isLocalOrIp) {
    throw new Error(
      "Discovery requires a public service domain, not localhost or an IP address.",
    );
  }
  const discoveredCandidates: ServerCandidate[] = [];
  let pagesFetched = 0;
  let partial = false;
  let safetyLimitReached = false;
  for (const term of identity.registrySearchTerms) {
    const searchResult = await searchByTerm(source, term);
    pagesFetched += searchResult.pagesFetched;
    partial ||= searchResult.status === "partial";
    safetyLimitReached ||= searchResult.safetyLimitReached;
    discoveredCandidates.push(...searchResult.candidates);
  }
  return {
    ...evaluateCandidates(
      identity,
      deduplicateCandidates(discoveredCandidates),
    ),
    discovery: {
      status: partial ? "partial" : "complete",
      terminationReason: partial ? "page_limit_reached" : "cursor_exhausted",
      pagesFetched,
      safetyLimitReached,
    },
  };
}

async function searchByTerm(
  source: CandidateSource,
  term: string,
): Promise<RegistrySearchResult> {
  const legacySource = source as Partial<LegacyCandidateSource>;
  if (typeof legacySource.searchByNameWithMetadata === "function")
    return legacySource.searchByNameWithMetadata(term);
  if (typeof legacySource.searchByName === "function") {
    return {
      ...completedWithoutPageMetadata,
      candidates: await legacySource.searchByName(term),
    };
  }
  const provider = source as DiscoveryProvider;
  if (typeof provider.search === "function") {
    const result: DiscoveryProviderSearchResult = await provider.search({
      query: term,
      pagination: { perPage: 100 },
    });
    const providerId = provider.metadata.id.trim();
    if (!providerId)
      throw new Error("The discovery provider returned an empty provider ID.");
    if (result.provider.id.trim().toLowerCase() !== providerId.toLowerCase())
      throw new Error(
        "The discovery provider result metadata does not match its declared provider ID.",
      );
    const candidates = result.candidates.map((candidate) => {
      if (
        candidate.sourceReferences?.some(
          (reference) =>
            reference.providerId.toLowerCase() === providerId.toLowerCase(),
        )
      )
        return candidate;
      return {
        ...candidate,
        sourceReferences: [
          ...(candidate.sourceReferences ?? []),
          {
            providerId,
            sourceIdentifier: getCandidateId(candidate),
            sourceRecordUrl: candidate.sourceRecordUrl,
            ...(candidate.registryIdentifier
              ? { registryIdentifier: candidate.registryIdentifier }
              : {}),
            ...(candidate.repositoryUrl
              ? { repositoryUrl: candidate.repositoryUrl }
              : {}),
            ...(candidate.operational.packages.length
              ? { packageIdentifiers: candidate.operational.packages }
              : {}),
            ...(candidate.version ? { version: candidate.version } : {}),
          },
        ],
      };
    });
    const hasMore =
      result.pagination?.hasMore ??
      Boolean(
        result.pagination?.nextCursor !== undefined ||
        result.pagination?.nextPage !== undefined ||
        result.pagination?.nextOffset !== undefined,
      );
    return {
      candidates,
      status: hasMore ? "partial" : "complete",
      terminationReason: hasMore ? "page_limit_reached" : "cursor_exhausted",
      pagesFetched: 1,
      safetyLimitReached: false,
    };
  }
  throw new Error(
    "The discovery provider does not support service-name search.",
  );
}
