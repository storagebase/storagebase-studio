import { NextResponse } from "next/server";
import { guardRoute } from "@/lib/api/require-session";
import { logger } from "@/lib/logger";
import { readStoragebaseFeatureFlags } from "@/storagebase/features/store";
import { DEFAULT_STORAGEBASE_FEATURE_FLAGS } from "@/storagebase/features/types";

/**
 * POST /api/sb/feature-flags (StorageBase fork): the flags the browser shell enforces. Any signed-in
 * session may read them — they gate UI affordances — and an unauthenticated caller gets guardRoute's
 * 401 before the store is touched. An unreadable store answers both flags OFF (fail closed) rather
 * than enabling an export or copy by accident.
 */

const ROUTE = "POST /api/sb/feature-flags";

export async function POST(req: Request) {
  const guard = await guardRoute({ route: ROUTE, bucket: "query", request: req });
  if ("response" in guard) return guard.response;
  try {
    const state = await readStoragebaseFeatureFlags();
    return NextResponse.json(
      { flags: state.flags, persistent: state.persistent },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.warn("The StorageBase feature flags could not be read; answering both off", {
      route: ROUTE,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { flags: { ...DEFAULT_STORAGEBASE_FEATURE_FLAGS }, persistent: false },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
}
