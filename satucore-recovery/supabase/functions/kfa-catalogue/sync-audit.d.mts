export function buildKfaSyncLogRecord(input: {
  tenantId: string;
  sourceVersion: string;
  startedAt: string;
  completedAt: string;
  status: "completed" | "failed";
  recordsReceived: number;
  errorSummary?: string | null;
}): {
  tenant_id: string;
  reference_name: string;
  source_url: string;
  source_version: string;
  sync_status: "completed" | "failed";
  records_received: number;
  error_summary: string | null;
  started_at: string;
  completed_at: string;
};
