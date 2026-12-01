import type { AuthenticatedPrincipal } from "./contracts.js";

export type SecretInputResult = "saved" | "failed" | "unconfirmed";

export interface SecretInputRequestStatus {
  readonly request_id: string;
  readonly state: "pending" | "expired" | "saved" | "incomplete";
  readonly expires_at: string;
  readonly secrets?: readonly { readonly name: string; readonly state: SecretInputResult }[];
}

export interface SecretInputRequestsPort {
  create(input: {
    readonly principal: AuthenticatedPrincipal;
    readonly organizationId: string;
    readonly projectId: string;
    readonly environmentId: string;
    readonly names: readonly string[];
  }): Promise<{
    readonly request_id: string;
    readonly url: string;
    readonly expires_at: string;
  } | null>;
  status(input: {
    readonly principalId: string;
    readonly organizationId: string;
    readonly projectId: string;
    readonly environmentId: string;
    readonly requestId: string;
  }): Promise<SecretInputRequestStatus | null>;
}
