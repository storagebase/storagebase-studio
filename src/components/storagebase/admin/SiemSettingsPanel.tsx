"use client";

import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { appFetch } from "@/lib/config/base-path";
import type { SiemFormat } from "@/storagebase/audit/siem";
import type { SiemConfigAdminState, SiemTargetAdminView } from "@/storagebase/audit/siem-config";

/**
 * The admin SIEM settings screen (StorageBase fork): list/add/edit/delete SIEM targets, test one
 * unsaved target against its real endpoint, and save the full list to the fork store. Tokens and
 * custom header values are write-only: the API answers `hasToken` / `hasHeaders`, never the secret,
 * and leaving the field blank while editing keeps the stored secret for that target id.
 */

interface TargetDraft {
  id: string;
  url: string;
  format: SiemFormat;
  hasToken: boolean;
  hasHeaders: boolean;
  token?: string;
  headers?: Record<string, string>;
  tokenScheme?: string;
  timeoutMs?: number;
  attempts?: number;
  index?: string;
  source?: string;
  sourcetype?: string;
}

interface TargetForm {
  id: string;
  url: string;
  format: SiemFormat;
  token: string;
  tokenScheme: string;
  headersText: string;
  timeoutMs: string;
  attempts: string;
  index: string;
  source: string;
  sourcetype: string;
}

interface TestResult {
  ok: boolean;
  message: string;
  status: number | null;
}

const FORMATS: readonly SiemFormat[] = ["ecs", "splunk", "cef", "json"];
const EMPTY_FORM: TargetForm = {
  id: "",
  url: "",
  format: "ecs",
  token: "",
  tokenScheme: "",
  headersText: "",
  timeoutMs: "",
  attempts: "",
  index: "",
  source: "",
  sourcetype: "",
};

function errorSentence(body: { error?: unknown } | null, fallback: string): string {
  return typeof body?.error === "string" && body.error !== "" ? body.error : fallback;
}

function draftOfView(view: SiemTargetAdminView): TargetDraft {
  return { ...view };
}

function formOfDraft(draft: TargetDraft): TargetForm {
  return {
    id: draft.id,
    url: draft.url,
    format: draft.format,
    token: "",
    tokenScheme: draft.tokenScheme ?? "",
    headersText: "",
    timeoutMs: draft.timeoutMs === undefined ? "" : String(draft.timeoutMs),
    attempts: draft.attempts === undefined ? "" : String(draft.attempts),
    index: draft.index ?? "",
    source: draft.source ?? "",
    sourcetype: draft.sourcetype ?? "",
  };
}

function targetPayload(draft: TargetDraft): Record<string, unknown> {
  const payload: Record<string, unknown> = { id: draft.id, url: draft.url, format: draft.format };
  if (draft.token !== undefined && draft.token !== "") payload.token = draft.token;
  if (draft.headers !== undefined) payload.headers = draft.headers;
  if (draft.tokenScheme !== undefined) payload.tokenScheme = draft.tokenScheme;
  if (draft.timeoutMs !== undefined) payload.timeoutMs = draft.timeoutMs;
  if (draft.attempts !== undefined) payload.attempts = draft.attempts;
  if (draft.index !== undefined) payload.index = draft.index;
  if (draft.source !== undefined) payload.source = draft.source;
  if (draft.sourcetype !== undefined) payload.sourcetype = draft.sourcetype;
  return payload;
}

function parseHeaders(text: string): { headers?: Record<string, string>; error?: string } {
  const trimmed = text.trim();
  if (trimmed === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { error: "Headers must be a JSON object of string values." };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: "Headers must be a JSON object of string values." };
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") return { error: "Headers must be a JSON object of string values." };
    headers[name] = value;
  }
  return { headers };
}

function parseOptionalNumber(
  text: string,
  label: string,
  min: number,
  integer: boolean,
): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (trimmed === "") return {};
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    return { error: `${label} must be ${integer ? "a whole number" : "a number"} at least ${min}.` };
  }
  return { value };
}

function optionalText(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed === "" ? undefined : trimmed;
}

function draftFromForm(form: TargetForm, existing?: TargetDraft): { draft?: TargetDraft; error?: string } {
  const id = form.id.trim();
  const url = form.url.trim();
  if (id === "" || url === "") return { error: "Target ID and URL are required." };
  const headers = parseHeaders(form.headersText);
  if (headers.error !== undefined) return { error: headers.error };
  const timeout = parseOptionalNumber(form.timeoutMs, "Timeout ms", 1, false);
  if (timeout.error !== undefined) return { error: timeout.error };
  const attempts = parseOptionalNumber(form.attempts, "Attempts", 1, true);
  if (attempts.error !== undefined) return { error: attempts.error };
  const token = form.token === "" ? existing?.token : form.token;
  const headerValues = headers.headers === undefined ? existing?.headers : headers.headers;
  const hasHeaders = headerValues === undefined ? existing?.hasHeaders === true : Object.keys(headerValues).length > 0;
  const draft: TargetDraft = {
    id,
    url,
    format: form.format,
    hasToken: form.token !== "" || existing?.hasToken === true,
    hasHeaders,
    ...(token !== undefined && token !== "" ? { token } : {}),
    ...(headerValues !== undefined ? { headers: headerValues } : {}),
    ...(optionalText(form.tokenScheme) === undefined ? {} : { tokenScheme: optionalText(form.tokenScheme) }),
    ...(timeout.value === undefined ? {} : { timeoutMs: timeout.value }),
    ...(attempts.value === undefined ? {} : { attempts: attempts.value }),
    ...(optionalText(form.index) === undefined ? {} : { index: optionalText(form.index) }),
    ...(optionalText(form.source) === undefined ? {} : { source: optionalText(form.source) }),
    ...(optionalText(form.sourcetype) === undefined ? {} : { sourcetype: optionalText(form.sourcetype) }),
  };
  return { draft };
}

export function SiemSettingsPanel() {
  const [targets, setTargets] = useState<TargetDraft[]>([]);
  const [meta, setMeta] = useState<Omit<SiemConfigAdminState, "targets">>({
    source: "none",
    persistent: true,
    envConfigured: false,
    updatedAt: null,
    updatedBy: null,
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [editing, setEditing] = useState<{ index: number | null; form: TargetForm } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const response = await appFetch("/api/sb/admin/siem", { method: "GET" });
        const body = (await response.json().catch(() => null)) as (SiemConfigAdminState & { error?: unknown }) | null;
        if (!response.ok)
          throw new Error(errorSentence(body, `The SIEM settings could not be read (${response.status}).`));
        if (cancelled) return;
        setTargets((body?.targets ?? []).map(draftOfView));
        if (body !== null) {
          setMeta({
            source: body.source,
            persistent: body.persistent,
            envConfigured: body.envConfigured,
            updatedAt: body.updatedAt,
            updatedBy: body.updatedBy,
          });
        }
        setError(null);
      } catch (readError) {
        if (!cancelled) setError(readError instanceof Error ? readError.message : String(readError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void read();
    return () => {
      cancelled = true;
    };
  }, []);

  const openAdd = () => {
    setEditing({ index: null, form: { ...EMPTY_FORM } });
    setTestResult(null);
    setError(null);
  };

  const openEdit = (index: number, target: TargetDraft) => {
    setEditing({ index, form: formOfDraft(target) });
    setTestResult(null);
    setError(null);
  };

  const updateForm = (patch: Partial<TargetForm>) => {
    setEditing((current) => (current === null ? null : { ...current, form: { ...current.form, ...patch } }));
  };

  const applyForm = () => {
    if (editing === null) return;
    const existing = editing.index === null ? undefined : targets[editing.index];
    const result = draftFromForm(editing.form, existing);
    if (result.error !== undefined || result.draft === undefined) {
      setError(result.error ?? "Invalid target.");
      return;
    }
    setTargets((current) =>
      editing.index === null
        ? [...current, result.draft as TargetDraft]
        : current.map((target, index) => (index === editing.index ? (result.draft as TargetDraft) : target)),
    );
    setEditing(null);
    setError(null);
    setNotice(
      editing.index === null
        ? "Target added to the list. Save settings to persist it."
        : "Target updated in the list. Save settings to persist it.",
    );
  };

  const removeTarget = (index: number) => {
    setTargets((current) => current.filter((_, position) => position !== index));
    setEditing((current) => {
      if (current === null) return null;
      if (current.index === index) return null;
      if (current.index !== null && current.index > index) return { ...current, index: current.index - 1 };
      return current;
    });
    setNotice("Target removed from the list. Save settings to persist it.");
  };

  const testTarget = async () => {
    if (editing === null) return;
    const existing = editing.index === null ? undefined : targets[editing.index];
    const result = draftFromForm(editing.form, existing);
    if (result.error !== undefined || result.draft === undefined) {
      setError(result.error ?? "Invalid target.");
      return;
    }
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const response = await appFetch("/api/sb/admin/siem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", target: targetPayload(result.draft) }),
      });
      const body = (await response.json().catch(() => null)) as (TestResult & { error?: unknown }) | null;
      if (!response.ok) throw new Error(errorSentence(body, `The test could not be sent (${response.status}).`));
      setTestResult({
        ok: body?.ok === true,
        message: body?.message ?? "Test finished.",
        status: body?.status ?? null,
      });
    } catch (testError) {
      setTestResult({
        ok: false,
        message: testError instanceof Error ? testError.message : String(testError),
        status: null,
      });
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const response = await appFetch("/api/sb/admin/siem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save", targets: targets.map(targetPayload) }),
      });
      const body = (await response.json().catch(() => null)) as (SiemConfigAdminState & { error?: unknown }) | null;
      if (!response.ok)
        throw new Error(errorSentence(body, `The SIEM settings could not be saved (${response.status}).`));
      setTargets((body?.targets ?? []).map(draftOfView));
      if (body !== null) {
        setMeta({
          source: body.source,
          persistent: body.persistent,
          envConfigured: body.envConfigured,
          updatedAt: body.updatedAt,
          updatedBy: body.updatedBy,
        });
      }
      setNotice("SIEM settings saved.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="siem-settings-panel" className="max-w-4xl space-y-4">
      <p className="text-xs text-fg-muted leading-relaxed">
        Every audit event in the StorageBase trail — query, resource, export, copy, feature-flag changes and mirrored
        upstream audit events — is also sent to each enabled target in its structured format. Targets saved here take
        precedence over <code className="font-mono">STORAGEBASE_SIEM_TARGETS</code>.
      </p>
      {meta.source === "environment" && (
        <p data-testid="siem-env-note" className="text-xs text-hue-blue-alt leading-relaxed">
          Using the targets from STORAGEBASE_SIEM_TARGETS. Saving here overrides the environment configuration.
        </p>
      )}
      {!meta.persistent && !loading && (
        <p data-testid="siem-persistent-warning" className="text-xs text-warning leading-relaxed">
          Server storage is not enabled: saved targets apply to this process until restart. Set STORAGE_PROVIDER to
          sqlite or postgres to persist them.
        </p>
      )}
      {meta.updatedAt !== null && (
        <p data-testid="siem-updated-meta" className="text-xs text-fg-subtle">
          Last saved {meta.updatedAt} by {meta.updatedBy ?? "admin"}
        </p>
      )}
      {error !== null && (
        <p role="alert" data-testid="siem-error" className="text-xs text-danger leading-relaxed">
          {error}
        </p>
      )}
      {notice !== null && (
        <output data-testid="siem-notice" className="block text-xs text-success">
          {notice}
        </output>
      )}
      {testResult !== null && (
        <output
          data-testid="siem-test-result"
          data-ok={testResult.ok ? "true" : "false"}
          className={testResult.ok ? "block text-xs text-success" : "block text-xs text-danger"}
        >
          {testResult.message}
        </output>
      )}

      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" className="text-xs" onClick={openAdd} disabled={loading || saving}>
          <Plus strokeWidth={1.5} className="w-3.5 h-3.5 mr-1.5" />
          Add target
        </Button>
        <Button
          size="sm"
          className="text-xs"
          data-testid="siem-save"
          disabled={loading || saving || testing}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save SIEM settings"}
        </Button>
      </div>

      {editing !== null && (
        <div data-testid="siem-target-form" className="rounded-xl border border-hairline bg-panel p-4 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label htmlFor="siem-target-id" className="text-xs text-fg-muted space-y-1 block">
              <span>Target ID</span>
              <Input
                id="siem-target-id"
                aria-label="Target ID"
                value={editing.form.id}
                onChange={(event) => updateForm({ id: event.target.value })}
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-format" className="text-xs text-fg-muted space-y-1 block">
              <span>Format</span>
              <select
                id="siem-target-format"
                aria-label="Format"
                value={editing.form.format}
                onChange={(event) => updateForm({ format: event.target.value as SiemFormat })}
                className="h-8 w-full rounded-md bg-panel border border-hairline text-xs text-fg-secondary px-2"
              >
                {FORMATS.map((format) => (
                  <option key={format} value={format}>
                    {format}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="siem-target-url" className="text-xs text-fg-muted space-y-1 block sm:col-span-2">
              <span>URL</span>
              <Input
                id="siem-target-url"
                aria-label="URL"
                value={editing.form.url}
                onChange={(event) => updateForm({ url: event.target.value })}
                placeholder="https://siem.example.com/ingest"
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-token" className="text-xs text-fg-muted space-y-1 block">
              <span>Token (blank keeps the stored token)</span>
              <Input
                id="siem-target-token"
                aria-label="Token"
                type="password"
                value={editing.form.token}
                onChange={(event) => updateForm({ token: event.target.value })}
                placeholder={
                  editing.index !== null && targets[editing.index]?.hasToken ? "Stored token kept" : "Optional token"
                }
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-token-scheme" className="text-xs text-fg-muted space-y-1 block">
              <span>Token scheme</span>
              <Input
                id="siem-target-token-scheme"
                aria-label="Token scheme"
                value={editing.form.tokenScheme}
                onChange={(event) => updateForm({ tokenScheme: event.target.value })}
                placeholder="Bearer / Splunk / ApiKey"
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-headers" className="text-xs text-fg-muted space-y-1 block sm:col-span-2">
              <span>Headers JSON (blank keeps stored headers; {"{}"} clears them)</span>
              <textarea
                id="siem-target-headers"
                aria-label="Headers JSON"
                value={editing.form.headersText}
                onChange={(event) => updateForm({ headersText: event.target.value })}
                placeholder='{"X-Api-Key":"..."}'
                className="w-full min-h-16 rounded-md bg-panel border border-hairline text-xs font-mono text-fg-secondary p-2"
              />
            </label>
            <label htmlFor="siem-target-timeout" className="text-xs text-fg-muted space-y-1 block">
              <span>Timeout ms</span>
              <Input
                id="siem-target-timeout"
                aria-label="Timeout ms"
                value={editing.form.timeoutMs}
                onChange={(event) => updateForm({ timeoutMs: event.target.value })}
                placeholder="5000"
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-attempts" className="text-xs text-fg-muted space-y-1 block">
              <span>Attempts</span>
              <Input
                id="siem-target-attempts"
                aria-label="Attempts"
                value={editing.form.attempts}
                onChange={(event) => updateForm({ attempts: event.target.value })}
                placeholder="3"
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-index" className="text-xs text-fg-muted space-y-1 block">
              <span>Splunk index</span>
              <Input
                id="siem-target-index"
                aria-label="Splunk index"
                value={editing.form.index}
                onChange={(event) => updateForm({ index: event.target.value })}
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-source" className="text-xs text-fg-muted space-y-1 block">
              <span>Splunk source</span>
              <Input
                id="siem-target-source"
                aria-label="Splunk source"
                value={editing.form.source}
                onChange={(event) => updateForm({ source: event.target.value })}
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
            <label htmlFor="siem-target-sourcetype" className="text-xs text-fg-muted space-y-1 block">
              <span>Splunk sourcetype</span>
              <Input
                id="siem-target-sourcetype"
                aria-label="Splunk sourcetype"
                value={editing.form.sourcetype}
                onChange={(event) => updateForm({ sourcetype: event.target.value })}
                className="h-8 text-xs bg-panel dark:bg-panel"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="text-xs"
              data-testid="siem-test-target"
              disabled={testing}
              onClick={() => void testTarget()}
            >
              {testing ? "Testing…" : "Test target"}
            </Button>
            <Button size="sm" className="text-xs" data-testid="siem-apply-target" onClick={applyForm}>
              Save target to list
            </Button>
            <Button variant="ghost" size="sm" className="text-xs" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      <div className="rounded-xl border border-hairline bg-panel overflow-hidden">
        {loading ? (
          <p className="p-4 text-xs text-fg-muted">Loading SIEM targets…</p>
        ) : targets.length === 0 ? (
          <p className="p-4 text-xs text-fg-muted">
            No SIEM targets configured. Audit events are kept in the fork store and stdout only.
          </p>
        ) : (
          <ul className="divide-y divide-hairline">
            {targets.map((target, index) => (
              <li
                key={`${target.id}-${index}`}
                data-testid="siem-target-row"
                className="flex flex-wrap items-center gap-3 px-4 py-3 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-fg">{target.id}</div>
                  <div className="font-mono text-fg-muted truncate">{target.url}</div>
                  <div className="text-fg-subtle mt-0.5">
                    {target.format}
                    {target.hasToken ? " · token set" : ""}
                    {target.hasHeaders ? " · headers set" : ""}
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-xs"
                  aria-label={`Edit target ${target.id}`}
                  onClick={() => openEdit(index, target)}
                >
                  Edit
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs text-danger"
                  aria-label={`Delete target ${target.id}`}
                  onClick={() => removeTarget(index)}
                >
                  <Trash2 strokeWidth={1.5} className="w-3.5 h-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
