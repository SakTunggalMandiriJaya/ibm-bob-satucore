import { describe, expect, it } from "vitest";
import { buildKfaSyncLogRecord } from "./sync-audit.mjs";

describe("KFA synchronization audit record", () => {
  it("uses the live reference_sync_logs schema for a completed sync", () => {
    expect(buildKfaSyncLogRecord({
      tenantId: "tenant-a",
      sourceVersion: "KFA-API-v2",
      startedAt: "2026-11-29T01:00:00.000Z",
      completedAt: "2026-11-29T01:00:03.000Z",
      status: "completed",
      recordsReceived: 50
    })).toEqual({
      tenant_id: "tenant-a",
      reference_name: "SATUSEHAT KFA",
      source_url: "https://api-satusehat-stg.dto.kemkes.go.id/kfa-v2/products/all",
      source_version: "KFA-API-v2",
      sync_status: "completed",
      records_received: 50,
      error_summary: null,
      started_at: "2026-11-29T01:00:00.000Z",
      completed_at: "2026-11-29T01:00:03.000Z"
    });
  });

  it("records failed syncs with the allowed failed status and error_summary fields", () => {
    const record = buildKfaSyncLogRecord({
      tenantId: "tenant-a",
      sourceVersion: "KFA-API-v2",
      startedAt: "2026-11-29T01:00:00.000Z",
      completedAt: "2026-11-29T01:00:03.000Z",
      status: "failed",
      recordsReceived: 50,
      errorSummary: "Catalogue upsert failed"
    });
    expect(record.sync_status).toBe("failed");
    expect(record.error_summary).toBe("Catalogue upsert failed");
    expect(record).not.toHaveProperty("status");
    expect(record).not.toHaveProperty("records_processed");
    expect(record).not.toHaveProperty("metadata");
  });
});
