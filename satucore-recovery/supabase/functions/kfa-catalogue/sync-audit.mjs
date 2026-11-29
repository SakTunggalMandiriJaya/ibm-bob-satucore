export function buildKfaSyncLogRecord({ tenantId, sourceVersion, startedAt, completedAt, status, recordsReceived, errorSummary = null }) {
  return {
    tenant_id: tenantId,
    reference_name: "SATUSEHAT KFA",
    source_url: "https://api-satusehat-stg.dto.kemkes.go.id/kfa-v2/products/all",
    source_version: sourceVersion,
    sync_status: status,
    records_received: recordsReceived,
    error_summary: errorSummary,
    started_at: startedAt,
    completed_at: completedAt
  };
}
