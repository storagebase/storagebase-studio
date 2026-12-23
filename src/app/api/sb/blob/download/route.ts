import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { handleResourceRequest } from "@/storagebase/resources/handle-request";
import { resolveBlobOperations, requireBlobAddress } from "@/storagebase/resources/providers/blob/blob-route";
import { auditedResourceRead } from "@/storagebase/audit/resource";
import { recordStoragebaseAuditEvent } from "@/storagebase/audit/sink";
import { storagebaseRequestContext } from "@/storagebase/audit/request-context";
import type { StoragebaseAuditCounts } from "@/storagebase/audit/types";
import { ResourceFeatureDisabledError } from "@/storagebase/resources/errors";
import { storagebaseFeatureEnabled } from "@/storagebase/features/store";

export const dynamic = "force-dynamic";

/**
 * One object's bytes as the response body. Streams end to end — the route never
 * buffers the object. Audited as `blob.download` when the download starts, with
 * the object's address and its declared size; the bytes are never read here.
 *
 * The admin export feature flag gates the route (default OFF, answering 403
 * `SB_FEATURE_DISABLED` before the provider reads anything) and when ON the
 * download also leaves one `export_operation` audit event naming the blob
 * address, connection and byte count — the proof the export happened.
 */
export async function POST(req: Parameters<typeof handleResourceRequest>[0]) {
  return handleResourceRequest(req, "api/sb/blob/download", async (connection, body, ctx) => {
    if (!(await storagebaseFeatureEnabled("export"))) {
      throw new ResourceFeatureDisabledError("Exporting is disabled by the administrator.");
    }
    const { bucket, name } = requireBlobAddress(body);
    const target = `${connection.type}:${bucket}/${name}`;
    const download = await auditedResourceRead(
      ctx,
      req,
      "blob.download",
      target,
      async () => {
        const blob = await resolveBlobOperations(connection, "blob.download");
        return blob.downloadBlob(bucket, name);
      },
      (started): StoragebaseAuditCounts => (started.sizeBytes === null ? {} : { bytes: started.sizeBytes }),
    );
    try {
      recordStoragebaseAuditEvent({
        type: "export_operation",
        action: "export.blob",
        target,
        user: ctx.session.username || ctx.session.role,
        role: ctx.session.role,
        result: "success",
        datasource: "blob",
        format: download.contentType ?? "binary",
        ...connectionFields(ctx),
        ...(download.sizeBytes === null ? {} : { counts: { bytes: download.sizeBytes } }),
        ...storagebaseRequestContext(req),
      });
    } catch (auditError) {
      logger.error("Failed to record the blob export audit event", auditError, { route: "api/sb/blob/download" });
    }
    return new NextResponse(download.body as BodyInit, {
      headers: {
        ...(download.contentType ? { "Content-Type": download.contentType } : {}),
        ...(download.sizeBytes === null ? {} : { "Content-Length": String(download.sizeBytes) }),
      },
    });
  });
}

function connectionFields(ctx: { connection: { id: string; name: string | null; type: string } }): {
  connectionId: string;
  connectionName?: string;
  engine: string;
} {
  return {
    connectionId: ctx.connection.id,
    ...(ctx.connection.name === null ? {} : { connectionName: ctx.connection.name }),
    engine: ctx.connection.type,
  };
}
