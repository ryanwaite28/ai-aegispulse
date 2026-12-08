// Ports shared by several ingestion use cases (architecture review: no use case imports another use case's types).
// Implemented in storage/ (RegistryTenantStatus over the kit's <= 60 s tenant settings cache, FR-TEN-08).

/** Whether a tenant may submit (webhooks FR-TEN-02, transactions FR-TXN-01). */
export interface TenantStatusPort {
  isActive(tenantId: string): Promise<boolean>;
}

/** Validators of the last successful fetch, sent back as a conditional request (FR-CON-02). */
export interface FeedValidators {
  readonly etag: string | null;
  readonly lastModified: string | null;
}

export type FeedResult =
  | { readonly kind: "not_modified" }
  | {
      readonly kind: "fetched";
      readonly body: string;
      readonly etag: string | null;
      readonly lastModified: string | null;
    };

/** A feed that could not be fetched. `reason` is a fixed code (HTTP_503, TIMEOUT, TOO_LARGE, BLOCKED_…, FETCH_FAILED). */
export class FeedFetchError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Fetches a connector's feed under the SSRF guard (implemented in storage/feed-fetcher.ts). */
export interface FeedFetchPort {
  fetch(url: string, allowedHosts: readonly string[], validators: FeedValidators): Promise<FeedResult>;
}
