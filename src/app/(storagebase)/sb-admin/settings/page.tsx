import Link from "next/link";
import { getSession } from "@/lib/auth";
import { FeatureFlagsPanel } from "@/components/storagebase/admin/FeatureFlagsPanel";

/**
 * /sb-admin/settings (StorageBase fork): the admin-only feature-flag page. Self-guarded like
 * /sb-admin/audit, because src/proxy.ts JWT-protects /sb-admin but role-gates only /admin; the
 * server reads the session through upstream's getSession() and refuses a non-admin here.
 */
export default async function SbAdminSettingsPage() {
  const session = await getSession();
  if (session === null || session.role !== "admin") {
    return (
      <div className="mx-auto max-w-7xl px-4 sm:px-6 py-6" data-testid="sb-admin-settings-denied">
        <h1 className="text-lg font-semibold text-fg-primary">Admin access required.</h1>
        <p className="text-sm text-fg-muted mt-1">
          Sign in with an administrator account to change the StorageBase feature flags.
        </p>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 py-6" data-testid="sb-admin-settings">
      <div className="flex items-center justify-between gap-4 mb-4">
        <h1 className="text-lg font-semibold text-fg-primary">StorageBase feature flags</h1>
        <Link href="/sb-admin/audit" className="text-xs text-hue-blue-alt hover:underline">
          Audit trail
        </Link>
        <Link href="/sb-admin/siem" className="text-xs text-hue-blue-alt hover:underline">
          SIEM settings
        </Link>
      </div>
      <FeatureFlagsPanel />
    </div>
  );
}
