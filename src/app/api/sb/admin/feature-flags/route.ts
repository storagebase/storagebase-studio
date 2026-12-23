import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { INVALID_REQUEST_BODY, readJsonObject } from "@/lib/api/json-object-body";
import { adminRequiredResponse, auditRoleDenial, guardRoute } from "@/lib/api/require-session";
import { logger } from "@/lib/logger";
import { storagebaseRequestContext } from "@/storagebase/audit/request-context";
import { recordStoragebaseAuditEvent } from "@/storagebase/audit/sink";
import { readStoragebaseFeatureFlags, writeStoragebaseFeatureFlags } from "@/storagebase/features/store";
import { normalizeStoragebaseFeatureFlags, type StoragebaseFeatureFlags } from "@/storagebase/features/types";

/**
 * GET/POST /api/sb/admin/feature-flags (StorageBase fork): the admin-only switches for the fork's
 * export, copy and messaging-module feature flags. All default OFF; only an admin reads or writes, and
 * every write leaves one `feature_flag` audit event naming the flags' new values (never a secret).
 *
 * Like the fork audit route, the path is JWT-protected by src/proxy.ts but not role-gated by it,
 * so the role check lives here after upstream's guardRoute and a denial goes through upstream's
 * auditRoleDenial. Fork-local `SB_FEATURE_FLAGS_*` error codes are answered directly.
 */

const GET_ROUTE = "GET /api/sb/admin/feature-flags";
const POST_ROUTE = "POST /api/sb/admin/feature-flags";

function forkError(message: string, code: string, statusCode: number): NextResponse {
  return NextResponse.json({ error: message, code, statusCode }, { status: statusCode });
}

async function requireAdmin(
  request: Request,
  route: string,
): Promise<{ session: { role: string; username?: string } } | { response: NextResponse }> {
  const guard = await guardRoute({ route, bucket: "query", request });
  if ("response" in guard) return { response: guard.response };
  if (guard.session.role !== "admin") {
    auditRoleDenial({ route, session: guard.session, request });
    return { response: adminRequiredResponse() };
  }
  return { session: guard.session };
}

function readFlagsBody(body: Record<string, unknown>): StoragebaseFeatureFlags | null {
  if (typeof body.export !== "boolean" || typeof body.copy !== "boolean") return null;
  // `messaging` is optional for older callers that only knew the two action flags; omitted is OFF.
  const messaging = body.messaging === undefined ? false : body.messaging;
  if (typeof messaging !== "boolean") return null;
  return normalizeStoragebaseFeatureFlags({ export: body.export, copy: body.copy, messaging });
}

export async function GET(req: Request) {
  const admission = await requireAdmin(req, GET_ROUTE);
  if ("response" in admission) return admission.response;
  try {
    const state = await readStoragebaseFeatureFlags();
    return NextResponse.json(
      {
        flags: state.flags,
        persistent: state.persistent,
        updatedAt: state.updatedAt,
        updatedBy: state.updatedBy,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("The StorageBase feature flags could not be read", error, { route: GET_ROUTE });
    return forkError("The feature flags could not be read.", "SB_FEATURE_FLAGS_READ_FAILED", 500);
  }
}

export async function POST(req: Request) {
  const admission = await requireAdmin(req, POST_ROUTE);
  if ("response" in admission) return admission.response;
  const body = await readJsonObject(req);
  if (body === null) {
    return forkError(INVALID_REQUEST_BODY, "SB_FEATURE_FLAGS_INVALID_BODY", 400);
  }
  const flags = readFlagsBody(body);
  if (flags === null) {
    return forkError("The feature flags must be booleans.", "SB_FEATURE_FLAGS_INVALID_BODY", 400);
  }
  try {
    const state = await writeStoragebaseFeatureFlags(flags, admission.session.username || admission.session.role);
    try {
      recordStoragebaseAuditEvent({
        id: randomUUID(),
        type: "feature_flag",
        action: "feature.update",
        target: "feature-flags",
        user: admission.session.username || admission.session.role,
        role: admission.session.role,
        result: "success",
        details: `export=${state.flags.export},copy=${state.flags.copy},messaging=${state.flags.messaging}`,
        ...storagebaseRequestContext(req),
      });
    } catch (auditError) {
      logger.error("Failed to record the feature_flag audit event", auditError, { route: POST_ROUTE });
    }
    return NextResponse.json(
      {
        flags: state.flags,
        persistent: state.persistent,
        updatedAt: state.updatedAt,
        updatedBy: state.updatedBy,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("The StorageBase feature flags could not be written", error, { route: POST_ROUTE });
    return forkError("The feature flags could not be saved.", "SB_FEATURE_FLAGS_WRITE_FAILED", 500);
  }
}
