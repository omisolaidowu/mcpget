export interface ServiceIdentity {
  hostname: string;
  domain: string;
  canonicalName: string;
  productName: string;
  productAliases: string[];
  domains: string[];
  registrySearchTerms: string[];
  isLocalOrIp: boolean;
}

export interface RegistryInputRequirement {
  name: string;
  required?: boolean;
  secret?: boolean;
  kind?: "secret" | "directory_path" | "configuration";
  description?: string;
  deployment: "local-package" | "remote-endpoint";
}

export interface PackageReference {
  registryType?: string;
  identifier?: string;
  version?: string;
  runtimeHint?: string;
}

export type CandidateRevisionKind = "branch" | "tag" | "commit";

export interface CandidateRevision {
  kind: CandidateRevisionKind;
  value: string;
  commitSha?: string;
}

export interface CandidateSourceReference {
  providerId: string;
  sourceIdentifier: string;
  sourceRecordUrl?: string;
  registryIdentifier?: string;
  repositoryUrl?: string;
  packageIdentifiers?: PackageReference[];
  version?: string;
  revision?: CandidateRevision;
}

export type McpServerClassification =
  | "confirmed MCP server"
  | "likely MCP server"
  | "MCP-related project"
  | "not an MCP server";

export type EvidenceConfidence = "high" | "medium" | "low";

export interface CandidateEvidence {
  source: string;
  detail: string;
}

export interface CandidateClassification {
  classification: McpServerClassification;
  confidence: EvidenceConfidence;
  evidence: CandidateEvidence[];
  reasons: string[];
  missingInformation: string[];
}

export interface RepositoryReleaseMetadata {
  tagName: string;
  name?: string;
  publishedAt?: string;
  url?: string;
}

export interface RepositoryLicenseMetadata {
  spdxId?: string;
  name?: string;
}

export interface RepositoryMetadata {
  owner: string;
  name: string;
  fullName: string;
  defaultBranch?: string;
  latestRelease?: RepositoryReleaseMetadata;
  stars?: number;
  forks?: number;
  openIssuesCount?: number;
  primaryLanguage?: string;
  createdAt?: string;
  updatedAt?: string;
  license?: RepositoryLicenseMetadata;
  topics?: string[];
}

export interface OperationalMetadata {
  deploymentModels: Array<"Local package" | "Remote endpoint">;
  transports: string[];
  packages: PackageReference[];
  remoteEndpoints: string[];
  configurationInputs: RegistryInputRequirement[];
  authentication: "Unknown";
  clientCompatibility: "Unknown";
  setupComplexity: "Unknown";
}

export interface ServerCandidate {
  /** Stable MCPGet identity. Older callers may omit this and use a strong source identifier. */
  candidateId?: string;
  name: string;
  title?: string;
  description?: string;
  registryIdentifier?: string;
  registryNamespace?: string;
  version?: string;
  registryStatus?: string;
  publishedAt?: string;
  updatedAt?: string;
  isLatest?: boolean;
  repositoryUrl?: string;
  websiteUrl?: string;
  repository?: RepositoryMetadata;
  mcpClassification?: CandidateClassification;
  operational: OperationalMetadata;
  sourceRegistry: string;
  sourceRecordUrl: string;
  /** All known provider records for this MCP project. */
  sourceReferences?: CandidateSourceReference[];
}

const REGISTRY_PROVIDER_ID = "official-mcp-registry";

export function getCandidateId(candidate: ServerCandidate): string {
  const explicitId = candidate.candidateId?.trim();
  if (explicitId) return explicitId;

  const registryIdentifier = candidate.registryIdentifier?.trim();
  if (registryIdentifier) return registryIdentifier;

  const keys = candidateIdentityKeys(candidate);
  const preferredKey =
    keys.find((key) => key.startsWith("repository:")) ??
    keys.find((key) => key.startsWith("package:")) ??
    keys[0];
  if (preferredKey) return `mcpget:${preferredKey}`;

  throw new Error(
    "An MCP candidate requires a stable identifier; names are not candidate identities.",
  );
}

export function candidateIdentityKeys(candidate: ServerCandidate): string[] {
  const keys = new Set<string>();
  const addRepository = (value: string | undefined): void => {
    const repository = canonicalRepositoryUrl(value);
    if (repository) keys.add(`repository:${repository}`);
  };
  const addPackage = (pkg: PackageReference): void => {
    const packageKey = canonicalPackageIdentifier(pkg);
    if (packageKey) keys.add(`package:${packageKey}`);
  };

  const candidateId = candidate.candidateId?.trim();
  if (candidateId) keys.add(`candidate:${candidateId}`);

  const references = candidate.sourceReferences ?? [];
  for (const reference of references) {
    const providerId = reference.providerId.trim().toLowerCase();
    const sourceIdentifier = reference.sourceIdentifier.trim();
    if (providerId && sourceIdentifier)
      keys.add(
        `source:${providerId}:${canonicalSourceIdentifier(providerId, sourceIdentifier)}`,
      );
    if (reference.registryIdentifier?.trim())
      keys.add(
        `registry:${providerId || REGISTRY_PROVIDER_ID}:${reference.registryIdentifier.trim()}`,
      );
    addRepository(reference.repositoryUrl);
    for (const pkg of reference.packageIdentifiers ?? []) addPackage(pkg);
  }

  const registryIdentifier = candidate.registryIdentifier?.trim();
  if (registryIdentifier)
    keys.add(`registry:${REGISTRY_PROVIDER_ID}:${registryIdentifier}`);
  addRepository(candidate.repositoryUrl);
  for (const pkg of candidate.operational.packages) addPackage(pkg);
  return [...keys];
}

export function candidatesShareStrongIdentity(
  left: ServerCandidate,
  right: ServerCandidate,
): boolean {
  const rightKeys = new Set(candidateIdentityKeys(right));
  return candidateIdentityKeys(left).some((key) => rightKeys.has(key));
}

/**
 * Deduplicates only on provider-qualified identifiers, repository URLs, or
 * canonical package coordinates. Display names and descriptive metadata are
 * intentionally excluded.
 */
export function deduplicateCandidates(
  candidates: ServerCandidate[],
): ServerCandidate[] {
  const parents = candidates.map((_, index) => index);
  const ranks = candidates.map(() => 0);
  const find = (index: number): number => {
    if (parents[index] !== index) parents[index] = find(parents[index]!);
    return parents[index]!;
  };
  const join = (left: number, right: number): void => {
    let leftRoot = find(left);
    let rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    if (ranks[leftRoot]! < ranks[rightRoot]!) {
      [leftRoot, rightRoot] = [rightRoot, leftRoot];
    }
    parents[rightRoot] = leftRoot;
    if (ranks[leftRoot] === ranks[rightRoot])
      ranks[leftRoot] = ranks[leftRoot]! + 1;
  };
  const firstByKey = new Map<string, number>();

  candidates.forEach((candidate, index) => {
    for (const key of candidateIdentityKeys(candidate)) {
      const previous = firstByKey.get(key);
      if (previous === undefined) firstByKey.set(key, index);
      else if (!key.startsWith("repository:") && !key.startsWith("package:")) {
        join(index, previous);
      } else if (hasDistinctProviders(candidate, candidates[previous]!)) {
        join(index, previous);
      }
    }
  });

  const groups = new Map<number, ServerCandidate[]>();
  candidates.forEach((candidate, index) => {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), candidate]);
  });
  return [...groups.values()].map((group) =>
    group.length === 1 ? group[0]! : mergeCandidateGroup(group),
  );
}

function mergeCandidateGroup(group: ServerCandidate[]): ServerCandidate {
  const primary = group[group.length - 1]!;
  const sourceReferences = new Map<string, CandidateSourceReference>();

  for (const candidate of group) {
    for (const reference of sourceReferencesFor(candidate)) {
      const key = [
        reference.providerId.toLowerCase(),
        canonicalSourceIdentifier(
          reference.providerId.toLowerCase(),
          reference.sourceIdentifier,
        ),
        reference.sourceRecordUrl ?? "",
        reference.version ?? "",
        reference.revision?.kind ?? "",
        reference.revision?.value ?? "",
      ].join("\0");
      sourceReferences.set(key, reference);
    }
  }

  const repositoryUrl =
    primary.repositoryUrl ??
    group.find((candidate) => candidate.repositoryUrl)?.repositoryUrl;
  return {
    ...primary,
    candidateId: getCandidateId(primary),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    sourceReferences: [...sourceReferences.values()],
  };
}

function sourceReferencesFor(
  candidate: ServerCandidate,
): CandidateSourceReference[] {
  if (candidate.sourceReferences?.length) return candidate.sourceReferences;
  const providerId =
    candidate.sourceRegistry.toLowerCase() === "official mcp registry"
      ? REGISTRY_PROVIDER_ID
      : candidate.sourceRegistry.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const sourceIdentifier =
    candidate.registryIdentifier?.trim() ||
    candidate.candidateId?.trim() ||
    candidate.repositoryUrl;
  if (!sourceIdentifier) return [];
  return [
    {
      providerId,
      sourceIdentifier,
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
  ];
}

function hasDistinctProviders(
  left: ServerCandidate,
  right: ServerCandidate,
): boolean {
  const providers = (candidate: ServerCandidate): Set<string> => {
    const references = sourceReferencesFor(candidate);
    if (references.length)
      return new Set(
        references.map((reference) => reference.providerId.toLowerCase()),
      );
    return new Set([candidate.sourceRegistry.toLowerCase()]);
  };
  const leftProviders = providers(left);
  const rightProviders = providers(right);
  return [...leftProviders].some((provider) => !rightProviders.has(provider));
}

function canonicalSourceIdentifier(
  providerId: string,
  sourceIdentifier: string,
): string {
  return providerId === "github"
    ? sourceIdentifier.toLowerCase()
    : sourceIdentifier;
}

function canonicalRepositoryUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password ||
      !url.hostname
    )
      return undefined;
    const pathname = url.pathname
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    return `${url.host.toLowerCase()}${pathname}`;
  } catch {
    return undefined;
  }
}

function canonicalPackageIdentifier(pkg: PackageReference): string | undefined {
  const registryType = pkg.registryType?.trim().toLowerCase();
  const identifier = pkg.identifier?.trim();
  if (!registryType || !identifier) return undefined;

  if (registryType === "npm") {
    if (!/^(?:@[a-z0-9._~-]+\/)?[a-z0-9][a-z0-9._~-]*$/i.test(identifier))
      return undefined;
    return `${registryType}:${identifier.toLowerCase()}`;
  }
  if (registryType === "pypi") {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(identifier)) return undefined;
    return `${registryType}:${identifier.toLowerCase().replace(/[._-]+/g, "-")}`;
  }
  if (registryType === "oci") {
    if (!/^[a-z0-9][a-z0-9._/:@-]*$/i.test(identifier)) return undefined;
    return `${registryType}:${identifier.toLowerCase()}`;
  }
  return `${registryType}:${identifier}`;
}
