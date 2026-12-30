import { logger } from "@/lib/logger";
import { connectionBinding } from "@/lib/storage/envelope-binding";
import { openSecret, sealSecret } from "@/lib/storage/encryption";
import type { SecretFieldRecord } from "@/lib/storage/secret-fields";
import { getForkStore } from "@/storagebase/store";
import { parseSiemTargets, readSiemTargets, type SiemFormat, type SiemTarget } from "./siem";

/**
 * Persistent SIEM target configuration and its admin view (StorageBase fork).
 *
 * The admin screen at `/sb-admin/siem` saves targets as one fork-store record (`storagebase_records`,
 * kind `siem-targets`, id `global`) when `STORAGE_PROVIDER` is sqlite or postgres; with `local`
 * storage the saved targets live in process memory and the state says `persistent: false`. When no
 * record has been saved the documented `STORAGEBASE_SIEM_TARGETS` env variable stays the source of
 * truth; saving from the screen overrides it until the record is changed/removed.
 *
 * Target tokens and custom header values are credentials: in the durable store they are sealed
 * with upstream's AES-GCM envelope (`sealSecret`), bound per target id and field, and the browser
 * only ever receives a `hasToken` / `hasHeaders` marker — never a stored secret. A blank secret
 * on an update keeps the stored value for the same target id (the resource-connection rule).
 */

export const SIEM_CONFIG_RECORD_KIND = "siem-targets";
export const SIEM_CONFIG_RECORD_ID = "global";
const ROUTE = "storagebase/audit/siem-config";
const MEMORY_KEY = Symbol.for("storagebase.siemConfig.memory");
const CACHE_KEY = Symbol.for("storagebase.siemConfig.cache");

export type SiemConfigSource = "saved" | "environment" | "none";

export interface SiemTargetAdminView {
  readonly id: string;
  readonly url: string;
  readonly format: SiemFormat;
  readonly tokenScheme?: string;
  readonly hasToken: boolean;
  readonly hasHeaders: boolean;
  readonly timeoutMs?: number;
  readonly attempts?: number;
  readonly index?: string;
  readonly source?: string;
  readonly sourcetype?: string;
}

export interface SiemConfigAdminState {
  readonly targets: readonly SiemTargetAdminView[];
  readonly source: SiemConfigSource;
  readonly persistent: boolean;
  readonly envConfigured: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

interface StoredSiemTarget {
  readonly id: string;
  readonly url: string;
  readonly format: SiemFormat;
  readonly token?: string;
  readonly headers?: string;
  readonly tokenScheme?: string;
  readonly timeoutMs?: number;
  readonly attempts?: number;
  readonly index?: string;
  readonly source?: string;
  readonly sourcetype?: string;
}

interface StoredSiemConfig {
  readonly id?: string;
  readonly targets: readonly StoredSiemTarget[];
  readonly updatedAt?: string;
  readonly updatedBy?: string;
}

interface MemorySiemConfig {
  readonly targets: readonly SiemTarget[];
  readonly updatedAt: string;
  readonly updatedBy: string;
}

interface EffectiveSiemConfig {
  readonly targets: readonly SiemTarget[];
  readonly source: SiemConfigSource;
  readonly persistent: boolean;
  readonly envConfigured: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

interface CacheHolder {
  [CACHE_KEY]?: Promise<EffectiveSiemConfig> | null;
}

export class SiemConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiemConfigError";
  }
}

function memoryState(): MemorySiemConfig | null {
  const holder = globalThis as { [MEMORY_KEY]?: MemorySiemConfig | null };
  return holder[MEMORY_KEY] ?? null;
}

function setMemoryState(state: MemorySiemConfig | null): void {
  const holder = globalThis as { [MEMORY_KEY]?: MemorySiemConfig | null };
  holder[MEMORY_KEY] = state;
}

function clearCache(): void {
  (globalThis as CacheHolder)[CACHE_KEY] = null;
}

/** Simulated connection record used only for the envelope binding (stable per target id). */
function bindingRecord(targetId: string): SecretFieldRecord {
  return {
    id: targetId,
    name: targetId,
    type: "siem-target",
    createdAt: "2026-01-01T00:00:00.000Z",
  } as unknown as SecretFieldRecord;
}

function sealSiemField(targetId: string, field: "token" | "headers", value: string): string {
  return sealSecret(value, connectionBinding("storagebase-siem", bindingRecord(targetId), null).field(field));
}

function openSiemField(targetId: string, field: "token" | "headers", stored: string): string | undefined {
  const read = openSecret(stored, connectionBinding("storagebase-siem", bindingRecord(targetId), null).field(field));
  if (read.kind === "plaintext" || read.kind === "v1" || read.kind === "v2") return read.value;
  logger.warn("A stored SIEM secret could not be opened; treating it as absent", {
    route: ROUTE,
    target: targetId,
    field,
  });
  return undefined;
}

function headersOf(target: SiemTarget): Record<string, string> | undefined {
  if (target.headers === undefined || Object.keys(target.headers).length === 0) return undefined;
  return { ...target.headers };
}

function envTargets(): SiemTarget[] {
  return [...readSiemTargets()];
}

function envConfigured(): boolean {
  const raw = process.env.STORAGEBASE_SIEM_TARGETS;
  return typeof raw === "string" && raw.trim() !== "";
}

function toStoredTarget(target: SiemTarget): StoredSiemTarget {
  const stored: Record<string, unknown> = {
    id: target.id,
    url: target.url,
    format: target.format,
  };
  for (const field of ["tokenScheme", "timeoutMs", "attempts", "index", "source", "sourcetype"] as const) {
    if (target[field] !== undefined) stored[field] = target[field];
  }
  if (target.token !== undefined && target.token !== "") stored.token = sealSiemField(target.id, "token", target.token);
  const headers = headersOf(target);
  if (headers !== undefined) stored.headers = sealSiemField(target.id, "headers", JSON.stringify(headers));
  return stored as unknown as StoredSiemTarget;
}

function fromStoredTarget(stored: StoredSiemTarget): SiemTarget {
  const target: Record<string, unknown> = {
    id: stored.id,
    url: stored.url,
    format: stored.format,
  };
  for (const field of ["tokenScheme", "timeoutMs", "attempts", "index", "source", "sourcetype"] as const) {
    if (stored[field] !== undefined) target[field] = stored[field];
  }
  if (typeof stored.token === "string" && stored.token !== "") {
    const token = openSiemField(stored.id, "token", stored.token);
    if (token !== undefined && token !== "") target.token = token;
  }
  if (typeof stored.headers === "string" && stored.headers !== "") {
    const opened = openSiemField(stored.id, "headers", stored.headers);
    if (opened !== undefined) {
      try {
        const parsed: unknown = JSON.parse(opened);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === "string") headers[name] = value;
          }
          if (Object.keys(headers).length > 0) target.headers = headers;
        }
      } catch {
        logger.warn("Stored SIEM headers are not valid JSON; ignoring them", {
          route: ROUTE,
          target: stored.id,
        });
      }
    }
  }
  return target as unknown as SiemTarget;
}

function stateFromTargets(
  targets: readonly SiemTarget[],
  source: SiemConfigSource,
  persistent: boolean,
  updatedAt: string | null,
  updatedBy: string | null,
): EffectiveSiemConfig {
  return { targets, source, persistent, envConfigured: envConfigured(), updatedAt, updatedBy };
}

async function loadEffectiveSiemConfig(): Promise<EffectiveSiemConfig> {
  const store = await getForkStore();
  if (store === null) {
    const memory = memoryState();
    if (memory !== null) {
      return stateFromTargets(memory.targets, "saved", false, memory.updatedAt, memory.updatedBy);
    }
    const env = envTargets();
    return stateFromTargets(env, env.length > 0 ? "environment" : "none", false, null, null);
  }
  const records = await store.listRecords<StoredSiemConfig>(SIEM_CONFIG_RECORD_KIND);
  const record = records.find((entry) => (entry as { id?: unknown }).id === SIEM_CONFIG_RECORD_ID);
  if (record !== undefined) {
    const targets = (Array.isArray(record.targets) ? record.targets : []).map(fromStoredTarget);
    return stateFromTargets(
      targets,
      "saved",
      true,
      typeof record.updatedAt === "string" ? record.updatedAt : null,
      typeof record.updatedBy === "string" ? record.updatedBy : null,
    );
  }
  const env = envTargets();
  return stateFromTargets(env, env.length > 0 ? "environment" : "none", true, null, null);
}

/** Effective targets for audit delivery; unreadable store falls back to the env config. */
export async function resolveEffectiveSiemTargets(): Promise<readonly SiemTarget[]> {
  const holder = globalThis as CacheHolder;
  if (!holder[CACHE_KEY]) {
    holder[CACHE_KEY] = loadEffectiveSiemConfig().catch((error) => {
      logger.warn("The saved SIEM configuration could not be read; falling back to the environment", {
        route: ROUTE,
        error: error instanceof Error ? error.message : String(error),
      });
      const env = envTargets();
      return stateFromTargets(env, env.length > 0 ? "environment" : "none", false, null, null);
    });
  }
  const config = await holder[CACHE_KEY];
  return config.targets;
}

function adminView(target: SiemTarget): SiemTargetAdminView {
  const headers = headersOf(target);
  return {
    id: target.id,
    url: target.url,
    format: target.format,
    ...(target.tokenScheme !== undefined ? { tokenScheme: target.tokenScheme } : {}),
    hasToken: target.token !== undefined && target.token !== "",
    hasHeaders: headers !== undefined,
    ...(target.timeoutMs !== undefined ? { timeoutMs: target.timeoutMs } : {}),
    ...(target.attempts !== undefined ? { attempts: target.attempts } : {}),
    ...(target.index !== undefined ? { index: target.index } : {}),
    ...(target.source !== undefined ? { source: target.source } : {}),
    ...(target.sourcetype !== undefined ? { sourcetype: target.sourcetype } : {}),
  };
}

function adminState(config: EffectiveSiemConfig): SiemConfigAdminState {
  return {
    targets: config.targets.map(adminView),
    source: config.source,
    persistent: config.persistent,
    envConfigured: config.envConfigured,
    updatedAt: config.updatedAt,
    updatedBy: config.updatedBy,
  };
}

/** The admin screen's read: masked targets and where the current configuration comes from. */
export async function readSiemAdminState(): Promise<SiemConfigAdminState> {
  return adminState(await loadEffectiveSiemConfig());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CandidateResult {
  readonly target?: SiemTarget;
  readonly error?: string;
}

function candidateTarget(raw: unknown, index: number, existing: readonly SiemTarget[]): CandidateResult {
  if (!isPlainObject(raw)) return { error: `target ${index + 1} must be an object` };
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const prior = id === "" ? undefined : existing.find((target) => target.id === id);
  const candidate: Record<string, unknown> = { ...raw };
  if (raw.token !== undefined && typeof raw.token !== "string") {
    return { error: `target ${index + 1} field token must be a string` };
  }
  if (raw.token === undefined || raw.token === "") {
    if (prior?.token !== undefined) candidate.token = prior.token;
    else delete candidate.token;
  }
  if (raw.headers === undefined) {
    if (prior?.headers !== undefined) candidate.headers = { ...prior.headers };
  } else if (!isPlainObject(raw.headers)) {
    return { error: `target ${index + 1} headers must be an object of strings` };
  } else {
    for (const value of Object.values(raw.headers)) {
      if (typeof value !== "string") return { error: `target ${index + 1} headers must be an object of strings` };
    }
  }
  const parsed = parseSiemTargets(JSON.stringify([candidate]));
  if (parsed.errors.length > 0 || parsed.targets.length !== 1) {
    const message = parsed.errors[0]?.replace(/^target \d+ /, "") ?? "invalid target";
    return { error: `target ${index + 1} ${message}` };
  }
  return { target: parsed.targets[0] };
}

function validatedTargets(rawTargets: unknown, existing: readonly SiemTarget[]): SiemTarget[] {
  if (!Array.isArray(rawTargets)) throw new SiemConfigError("SIEM targets must be an array");
  const targets: SiemTarget[] = [];
  for (let index = 0; index < rawTargets.length; index += 1) {
    const result = candidateTarget(rawTargets[index], index, existing);
    if (result.error !== undefined || result.target === undefined) {
      throw new SiemConfigError(result.error ?? `target ${index + 1} is invalid`);
    }
    targets.push(result.target);
  }
  const ids = new Set<string>();
  for (const target of targets) {
    if (ids.has(target.id)) throw new SiemConfigError(`Duplicate SIEM target id "${target.id}"`);
    ids.add(target.id);
  }
  return targets;
}

/** Resolves one target from the form for a test send, preserving an existing secret when blank. */
export async function prepareSiemTestTarget(raw: unknown): Promise<SiemTarget> {
  let existing: readonly SiemTarget[] = [];
  try {
    existing = (await loadEffectiveSiemConfig()).targets;
  } catch (error) {
    logger.warn("Existing SIEM targets could not be read before the test; testing with the submitted values", {
      route: ROUTE,
      error: error instanceof Error ? error.message : String(error),
    });
    existing = envTargets();
  }
  const result = candidateTarget(raw, 0, existing);
  if (result.error !== undefined || result.target === undefined) {
    throw new SiemConfigError(result.error ?? "target is invalid");
  }
  return result.target;
}

/** Saves the admin screen's full target list (sealed when persisted) and returns the masked state. */
export async function saveSiemAdminTargets(rawTargets: unknown, actor: string): Promise<SiemConfigAdminState> {
  const current = await loadEffectiveSiemConfig();
  const targets = validatedTargets(rawTargets, current.targets);
  const updatedAt = new Date().toISOString();
  const store = await getForkStore();
  if (store === null) {
    setMemoryState({ targets, updatedAt, updatedBy: actor });
    clearCache();
    return readSiemAdminState();
  }
  const record: StoredSiemConfig = {
    targets: targets.map(toStoredTarget),
    updatedAt,
    updatedBy: actor,
  };
  await store.putRecord(SIEM_CONFIG_RECORD_KIND, SIEM_CONFIG_RECORD_ID, record, actor);
  clearCache();
  return readSiemAdminState();
}

/** Test seam: forget memory config, cache and env parse state. */
export function resetSiemConfigForTests(): void {
  setMemoryState(null);
  clearCache();
  const holder = globalThis as { [MEMORY_KEY]?: MemorySiemConfig | null };
  delete holder[MEMORY_KEY];
}
