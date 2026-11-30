// Ports shared by several ingestion use cases (architecture review: no use case imports another use case's types).
// Implemented in storage/ (RegistryTenantStatus over the kit's <= 60 s tenant settings cache, FR-TEN-08).

/** Whether a tenant may submit (webhooks FR-TEN-02, transactions FR-TXN-01). */
export interface TenantStatusPort {
  isActive(tenantId: string): Promise<boolean>;
}
