import type { ServerCandidate } from "../models/server-candidate.js";

export type DiscoverySearchMode = "free-text" | "name" | "keyword";
export type DiscoveryPaginationMode = "cursor" | "page" | "offset" | "none";

export interface DiscoveryProviderMetadata {
  id: string;
  name: string;
  sourceType: string;
  baseUrl?: string;
}

export interface DiscoveryProviderCapabilities {
  searchModes?: readonly DiscoverySearchMode[];
  identifierLookup?: boolean;
  filters?: readonly string[];
  pagination?: DiscoveryPaginationMode;
}

export interface DiscoverySearchRequest {
  query: string;
  filters?: Readonly<
    Record<string, string | number | boolean | readonly string[]>
  >;
  pagination?: {
    cursor?: string;
    page?: number;
    offset?: number;
    perPage?: number;
  };
}

export interface DiscoveryProviderSearchResult {
  provider: DiscoveryProviderMetadata;
  candidates: ServerCandidate[];
  pagination?: {
    hasMore?: boolean;
    nextCursor?: string;
    nextPage?: number;
    nextOffset?: number;
    page?: number;
    perPage?: number;
  };
  metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Provider methods are optional because discovery sources expose different
 * capabilities. Implementations declare supported operations separately.
 */
export interface DiscoveryProvider {
  readonly metadata: DiscoveryProviderMetadata;
  readonly capabilities: DiscoveryProviderCapabilities;
  search?(
    request: DiscoverySearchRequest,
  ): Promise<DiscoveryProviderSearchResult>;
  getByIdentifier?(identifier: string): Promise<ServerCandidate>;
}
