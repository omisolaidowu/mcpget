export type GitHubComponentType =
  | "mcp-server"
  | "desktop-addon"
  | "ide-extension"
  | "external-application"
  | "container-deployment"
  | "supporting-component";

export type ComponentVerificationState =
  "pending" | "verified" | "failed" | "not_verified" | "not_applicable";

export interface ComponentVerification {
  packageInstallation: ComponentVerificationState;
  executableAvailability: ComponentVerificationState;
  mcpInitialization: ComponentVerificationState;
  externalApplicationAvailability: ComponentVerificationState;
  addonInstallation: ComponentVerificationState;
  integrationConnectivity: ComponentVerificationState;
}

export interface GitHubComponentPlan {
  id: string;
  type: GitHubComponentType;
  confidence: "declared" | "heuristic";
  name: string;
  source: { repositoryUrl: string; commitSha: string; path: string };
  evidence: Array<{
    value: string;
    source: string;
    confidence: "declared" | "heuristic";
  }>;
  method: "managed-python" | "managed-npm" | "manual";
  profile: "Standard Python" | "Standard Node.js" | "Manual-assisted";
  eligibility: string;
  packageIdentifier?: string;
  runtimeRequirements: string[];
  dependencyFiles: string[];
  dependencyStatus: "unknown" | "not_enforced";
  environmentVariables: string[];
  environmentVariableRequiredness: "unknown";
  prerequisites: string[];
  approvals: string[];
  manualActions: string[];
  recovery: string[];
  status: "pending" | "installed" | "failed" | "manual" | "unknown";
  lifecycleStatus?:
    | "not_installed"
    | "installed"
    | "configured"
    | "verified"
    | "pending_manual_integration"
    | "failed"
    | "unknown";
  verification: ComponentVerification;
}

export interface GitHubComponentRelationship {
  from: string;
  to: string;
  type:
    | "required-dependency"
    | "optional-dependency"
    | "manual-prerequisite"
    | "alternative-deployment"
    | "supporting-integration";
  confidence: "declared" | "heuristic";
  explanation: string;
}

export function unverifiedComponentChecks(): ComponentVerification {
  return {
    packageInstallation: "not_verified",
    executableAvailability: "not_verified",
    mcpInitialization: "not_verified",
    externalApplicationAvailability: "not_verified",
    addonInstallation: "not_verified",
    integrationConnectivity: "not_verified",
  };
}
