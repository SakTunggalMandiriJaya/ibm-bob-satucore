import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("SATUSEHAT MPI audit-repair RPC wiring", () => {
  const indexSource = readFileSync(join(
    process.cwd(), "supabase", "functions", "satusehat-mpi-lookup", "index.ts"
  ), "utf8");
  const migration = readFileSync(join(
    process.cwd(), "supabase", "migrations", "20261215000004_mark_satusehat_mpi_audit_repair.sql"
  ), "utf8");

  it("uses the RPC in both audit-repair callers without a client-side read/replace", () => {
    const helperStart = indexSource.indexOf("const persistConfirmationAuditRepairMarker");
    const helperEnd = indexSource.indexOf('stage = "human_confirmation_rpc"', helperStart);
    const helper = indexSource.slice(helperStart, helperEnd);

    expect(helper).toContain('admin.rpc("mark_satusehat_mpi_audit_repair"');
    expect(helper).toContain("p_evidence_id: evidenceId");
    expect(helper).toContain("p_tenant_id: repairTenantId");
    expect(helper).toContain("p_repair_reason: repairReason");
    expect(helper).not.toContain(".select(");
    expect(helper).not.toContain(".update(");
    expect(indexSource.match(/await persistConfirmationAuditRepairMarker\(/g)).toHaveLength(2);
    expect(indexSource).toContain("human_mpi_match_confirmed_audit_insert_failed_reconcile");
    expect(indexSource).toContain("human_mpi_match_confirmed_audit_insert_failed");
    expect(indexSource).not.toContain("PGRST301");
  });

  it("defines a constrained, tenant-scoped JSONB merge and service-role-only RPC", () => {
    expect(migration).toContain("returns table(updated_id uuid)");
    expect(migration).toContain("if p_repair_reason is null or p_repair_reason not in");
    expect(migration).toContain("'human_mpi_match_confirmed_audit_insert_failed_reconcile'");
    expect(migration).toContain("'human_mpi_match_confirmed_audit_insert_failed'");
    expect(migration).toContain("pim.candidate_results ||");
    expect(migration).toContain("pim.id = p_evidence_id");
    expect(migration).toContain("pim.tenant_id = p_tenant_id");
    expect(migration).toContain("pim.matching_service = 'satusehat_mpi'");
    expect(migration).toContain("pg_catalog.jsonb_typeof(pim.candidate_results) = 'object'");
    expect(migration).toContain("'audit_repair_required', true");
    expect(migration).toContain("'audit_repair_reason', p_repair_reason");
    expect(migration).not.toContain("p_candidate_results");
    expect(migration).toContain("from public, anon, authenticated");
    expect(migration).toContain("to service_role");
    expect(migration).toContain("security invoker");
    expect(migration).toContain("set search_path = ''");
  });
});
