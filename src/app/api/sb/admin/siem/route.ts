import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { INVALID_REQUEST_BODY, readJsonObject } from "@/lib/api/json-object-body";
import { adminRequiredResponse, auditRoleDenial, guardRoute } from "@/lib/api/require-session";
import type { UserPayload } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { storagebaseRequestContext } from "@/storagebase/audit/request-context";
import { recordStoragebaseAuditEvent } from "@/storagebase/audit/sink";
import { sendSiemTestEvent } from "@/storagebase/audit/siem";
import {
  prepareSiemTestTarget,
  readSiemAdminState,
  saveSiemAdminTargets,
  SiemConfigError,
} from "@/storagebase/audit/siem-config";

/**
 * GET/POST /api/sb/admin/siem (StorageBase fork): the admin-only SIEM target configuration.
 *
 * GET answers the masked targets (`hasToken` / `hasHeaders`, never a stored secret), where they come
 * from (saved record, `STORAGEBASE_SIEM_TARGETS` env or none), whether they persist and who last
 * saved them. POST takes `{ action: "save", targets: [...] }` to persist the full list or
 * `{ action: "test", target: {...} }` to send one synthetic event to a single target and report
 * the HTTP outcome; a blank token/header on an existing id keeps the stored secret.
 *
 * Admin-only like the rest of `/sb-admin`: guardRoute first, then the role check whose denial is
 * recorded through upstream's `auditRoleDenial`. Fork-local `SB_SIEM_*` error codes are answered
 * directly. Every save leaves one `siem_config` audit event (target count and ids only).
 */

const GET_ROUTE = "GET /api/sb/admin/siem";
const POST_ROUTE = "POST /api/sb/admin/siem";

function forkError(message: string, code: string, statusCode: number): NextResponse {
  return NextResponse.json({ error: message, code, statusCode }, { status: statusCode });
}

async function requireAdmin(
  request: Request,
  route: string,
): Promise<{ session: UserPayload } | { response: NextResponse }> {
  const guard = await guardRoute({ route, bucket: "query", request });
  if ("response" in guard) return { response: guard.response };
  if (guard.session.role !== "admin") {
    auditRoleDenial({ route, session: guard.session, request });
    return { response: adminRequiredResponse() };
  }
  return { session: guard.session };
}

export async function GET(req: Request) {
  const admission = await requireAdmin(req, GET_ROUTE);
  if ("response" in admission) return admission.response;
  try {
    const state = await readSiemAdminState();
    return NextResponse.json(state, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.error("The StorageBase SIEM configuration could not be read", error, { route: GET_ROUTE });
    return forkError("The SIEM settings could not be read.", "SB_SIEM_READ_FAILED", 500);
  }
}

export async function POST(req: Request) {
  const admission = await requireAdmin(req, POST_ROUTE);
  if ("response" in admission) return admission.response;
  const body = await readJsonObject(req);
  if (body === null) return forkError(INVALID_REQUEST_BODY, "SB_SIEM_INVALID_BODY", 400);

  if (body.action === "test") {
    try {
      const target = await prepareSiemTestTarget(body.target);
      const result = await sendSiemTestEvent(target);
      return NextResponse.json({ ...result, targetId: target.id });
    } catch (error) {
      if (error instanceof SiemConfigError) return forkError(error.message, "SB_SIEM_INVALID_TARGET", 400);
      logger.error("The SIEM test could not be sent", error, { route: POST_ROUTE });
      return forkError("The SIEM test could not be sent.", "SB_SIEM_TEST_FAILED", 500);
    }
  }

  if (body.action !== "save") {
    return forkError('"action" must be "save" or "test".', "SB_SIEM_INVALID_ACTION", 400);
  }

  const actor = admission.session.username || admission.session.role;
  try {
    const state = await saveSiemAdminTargets(body.targets, actor);
    try {
      const ids = state.targets
        .slice(0, 20)
        .map((target) => target.id)
        .join(",");
      recordStoragebaseAuditEvent({
        id: randomUUID(),
        type: "siem_config",
        action: "siem.update",
        target: "siem-targets",
        user: actor,
        role: admission.session.role,
        result: "success",
        details: `targets=${state.targets.length}${ids === "" ? "" : `,ids=${ids}`}`,
        ...storagebaseRequestContext(req),
      });
    } catch (auditError) {
      logger.error("Failed to record the siem_config audit event", auditError, { route: POST_ROUTE });
    }
    return NextResponse.json(state, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof SiemConfigError) return forkError(error.message, "SB_SIEM_INVALID_TARGET", 400);
    logger.error("The StorageBase SIEM configuration could not be saved", error, { route: POST_ROUTE });
    return forkError("The SIEM settings could not be saved.", "SB_SIEM_WRITE_FAILED", 500);
  }
}
