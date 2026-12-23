import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { INVALID_REQUEST_BODY, readJsonObject } from "@/lib/api/json-object-body";
import { guardRoute } from "@/lib/api/require-session";
import { logger } from "@/lib/logger";
import { storagebaseRequestContext } from "@/storagebase/audit/request-context";
import { recordStoragebaseAuditEvent } from "@/storagebase/audit/sink";
import type { StoragebaseAuditCounts } from "@/storagebase/audit/types";
import { storagebaseFeatureEnabled } from "@/storagebase/features/store";
import type { StoragebaseFeatureFlag } from "@/storagebase/features/types";

/**
 * POST /api/sb/audit/export-copy (StorageBase fork): the browser reports one export or copy that
 * the shell allowed, and the server records it as a `export_operation` / `copy_operation` fork
 * audit event — identity, role, address and user agent come from the session and request, never
 * from the report. Only action metadata is accepted (action, target, format, datasource,
 * connection fields, small numeric counts); never file content, clipboard text or a secret.
 *
 * The route refuses with `SB_FEATURE_DISABLED` while the named flag is OFF, so even a client that
 * bypasses the browser gate cannot manufacture an "enabled" audit event. Errors are fork-local
 * `SB_AUDIT_*` codes in upstream's `{ error, code, statusCode }` shape.
 */

const ROUTE = "POST /api/sb/audit/export-copy";
const TEXT_FIELDS = ["action", "target", "format", "datasource", "connectionId", "connectionName", "engine"] as const;

type ReportField = (typeof TEXT_FIELDS)[number];

function forkError(message: string, code: string, statusCode: number): NextResponse {
  return NextResponse.json({ error: message, code, statusCode }, { status: statusCode });
}

interface ExportCopyReport {
  kind: StoragebaseFeatureFlag;
  fields: Partial<Record<ReportField, string>>;
  counts?: StoragebaseAuditCounts;
}

function readReport(body: Record<string, unknown>): ExportCopyReport | null {
  const kind = body.kind;
  if (kind !== "export" && kind !== "copy") return null;
  const fields: Partial<Record<ReportField, string>> = {};
  for (const field of TEXT_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed !== "") fields[field] = trimmed;
  }
  const rawCounts = body.counts;
  if (rawCounts === undefined) return { kind, fields };
  if (typeof rawCounts !== "object" || rawCounts === null || Array.isArray(rawCounts)) return null;
  const counts: StoragebaseAuditCounts = {};
  for (const [key, value] of Object.entries(rawCounts as Record<string, unknown>)) {
    if (typeof value !== "number" && typeof value !== "boolean") return null;
    counts[key] = value;
  }
  return { kind, fields, ...(Object.keys(counts).length > 0 ? { counts } : {}) };
}

export async function POST(req: Request) {
  const guard = await guardRoute({ route: ROUTE, bucket: "query", request: req });
  if ("response" in guard) return guard.response;
  const body = await readJsonObject(req);
  if (body === null) return forkError(INVALID_REQUEST_BODY, "SB_AUDIT_INVALID_BODY", 400);
  const report = readReport(body);
  if (report === null) {
    return forkError("The export/copy report is malformed.", "SB_AUDIT_INVALID_REPORT", 400);
  }
  try {
    if (!(await storagebaseFeatureEnabled(report.kind))) {
      return forkError(
        report.kind === "export"
          ? "Exporting is disabled by the administrator."
          : "Copying is disabled by the administrator.",
        "SB_FEATURE_DISABLED",
        403,
      );
    }
    const id = randomUUID();
    const action = report.fields.action ?? (report.kind === "export" ? "export.file" : "copy.clipboard");
    const target = report.fields.target ?? (report.kind === "export" ? "file" : "clipboard");
    const format = report.fields.format ?? (report.kind === "copy" ? "text" : undefined);
    recordStoragebaseAuditEvent({
      id,
      type: report.kind === "export" ? "export_operation" : "copy_operation",
      action,
      target,
      user: guard.session.username || guard.session.role,
      role: guard.session.role,
      result: "success",
      ...storagebaseRequestContext(req),
      ...(format === undefined ? {} : { format }),
      ...(report.fields.datasource === undefined ? {} : { datasource: report.fields.datasource }),
      ...(report.fields.connectionId === undefined ? {} : { connectionId: report.fields.connectionId }),
      ...(report.fields.connectionName === undefined ? {} : { connectionName: report.fields.connectionName }),
      ...(report.fields.engine === undefined ? {} : { engine: report.fields.engine }),
      ...(report.counts === undefined ? {} : { counts: report.counts }),
    });
    return NextResponse.json({ recorded: true, id });
  } catch (error) {
    logger.error("The export/copy audit event could not be recorded", error, { route: ROUTE });
    return forkError("The audit event could not be recorded.", "SB_AUDIT_RECORD_FAILED", 500);
  }
}
