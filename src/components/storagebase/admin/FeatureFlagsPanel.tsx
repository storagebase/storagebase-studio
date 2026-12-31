"use client";

import { useEffect, useState } from "react";
import { appFetch } from "@/lib/config/base-path";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { announceStoragebaseFeatureFlagsChanged } from "@/storagebase/features/client";
import {
  DEFAULT_STORAGEBASE_FEATURE_FLAGS,
  normalizeStoragebaseFeatureFlags,
  type StoragebaseFeatureFlags,
} from "@/storagebase/features/types";

/**
 * The fork's admin feature-flag panel (StorageBase fork): three switches — Export, Copy and the
 * Messaging module — all OFF by default, persisted through GET/POST /api/sb/admin/feature-flags.
 * Turning export/copy on lets every datasource be exported or copied and records an audit event
 * for each such action; turning the Messaging module on shows the Messaging section and enables
 * its Kafka workbench. Turning any off refuses the action (and the server enforces it too).
 */

interface FlagsAnswer {
  flags?: unknown;
  persistent?: unknown;
  updatedAt?: unknown;
  updatedBy?: unknown;
  error?: unknown;
}

function errorSentence(body: FlagsAnswer | null, fallback: string): string {
  return typeof body?.error === "string" && body.error !== "" ? body.error : fallback;
}

export function FeatureFlagsPanel() {
  const [flags, setFlags] = useState<StoragebaseFeatureFlags>({ ...DEFAULT_STORAGEBASE_FEATURE_FLAGS });
  const [persistent, setPersistent] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const response = await appFetch("/api/sb/admin/feature-flags", { method: "GET" });
        const body = (await response.json().catch(() => null)) as FlagsAnswer | null;
        if (!response.ok) throw new Error(errorSentence(body, `The flags could not be read (${response.status}).`));
        if (cancelled) return;
        setFlags(normalizeStoragebaseFeatureFlags(body?.flags));
        setPersistent(body?.persistent !== false);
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

  const save = async () => {
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const response = await appFetch("/api/sb/admin/feature-flags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ export: flags.export, copy: flags.copy, messaging: flags.messaging }),
      });
      const body = (await response.json().catch(() => null)) as FlagsAnswer | null;
      if (!response.ok) throw new Error(errorSentence(body, `The flags could not be saved (${response.status}).`));
      setFlags(normalizeStoragebaseFeatureFlags(body?.flags));
      setPersistent(body?.persistent !== false);
      announceStoragebaseFeatureFlagsChanged();
      setNotice("Feature flags saved.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="feature-flags-panel" className="max-w-2xl space-y-4">
      <p className="text-xs text-fg-muted leading-relaxed">
        These switches apply to every datasource. All are off by default: while a switch is off the matching action or
        module is refused in the UI and on the server, and each export or copy made while it is on is written to the
        audit trail.
      </p>
      {!persistent && !loading && (
        <p data-testid="feature-flags-persistent-warning" className="text-xs text-warning/90 leading-relaxed">
          Server storage is not enabled: changes apply to this process until restart. Set STORAGE_PROVIDER to sqlite or
          postgres to persist them.
        </p>
      )}
      {error !== null && (
        <p role="alert" data-testid="feature-flags-error" className="text-xs text-danger leading-relaxed">
          {error}
        </p>
      )}
      {notice !== null && (
        <output data-testid="feature-flags-notice" className="block text-xs text-success">
          {notice}
        </output>
      )}
      <div className="rounded-xl border border-hairline bg-panel divide-y divide-hairline">
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div>
            <label htmlFor="feature-flag-export" className="text-sm font-medium text-fg block">
              Allow exporting data
            </label>
            <p className="text-xs text-fg-muted mt-0.5">
              Query result exports, chart files and blob downloads are available and audited.
            </p>
          </div>
          <Switch
            id="feature-flag-export"
            data-testid="feature-export-switch"
            aria-label="Allow exporting data"
            checked={flags.export}
            disabled={loading || saving}
            onCheckedChange={(checked) => setFlags((current) => ({ ...current, export: checked }))}
          />
        </div>
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div>
            <label htmlFor="feature-flag-copy" className="text-sm font-medium text-fg block">
              Allow copying data
            </label>
            <p className="text-xs text-fg-muted mt-0.5">
              Result, selection and secret copies are available and audited.
            </p>
          </div>
          <Switch
            id="feature-flag-copy"
            data-testid="feature-copy-switch"
            aria-label="Allow copying data"
            checked={flags.copy}
            disabled={loading || saving}
            onCheckedChange={(checked) => setFlags((current) => ({ ...current, copy: checked }))}
          />
        </div>
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div>
            <label htmlFor="feature-flag-messaging" className="text-sm font-medium text-fg block">
              Enable Messaging module
            </label>
            <p className="text-xs text-fg-muted mt-0.5">
              Shows the Messaging section in the left menu and enables its Kafka workbench and routes.
            </p>
          </div>
          <Switch
            id="feature-flag-messaging"
            data-testid="feature-messaging-switch"
            aria-label="Enable Messaging module"
            checked={flags.messaging}
            disabled={loading || saving}
            onCheckedChange={(checked) => setFlags((current) => ({ ...current, messaging: checked }))}
          />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          className="text-xs"
          data-testid="feature-flags-save"
          disabled={loading || saving}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save feature flags"}
        </Button>
      </div>
    </div>
  );
}
