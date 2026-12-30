import Link from "next/link";
import { getSession } from "@/lib/auth";
import { SiemSettingsPanel } from "@/components/storagebase/admin/SiemSettingsPanel";

/**
 * /sb-admin/siem (StorageBase fork): the admin-only SIEM target screen where an administrator can
 * add/edit/delete targets, test one against its endpoint and save the list. Self-guarded like the
 * other `/sb-admin` pages because src/proxy.ts role-gates only `/admin`.
 */
export default async function SbAdminSiemPage() {
  const session = await getSession();
  if (session === null || session.role !== "admin") {
    return (
      <div className="mx-auto max-w-7xl px-4 sm:px-6 py-6" data-testid="sb-admin-siem-denied">
        <h1 className="text-lg font-semibold text-fg-primary">Admin access required.</h1>
        <p className="text-sm text-fg-muted mt-1">Sign in with an administrator account to configure SIEM settings.</p>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 py-6" data-testid="sb-admin-siem">
      <div className="flex items-center gap-4 mb-4">
        <h1 className="text-lg font-semibold text-fg-primary mr-auto">StorageBase SIEM settings</h1>
        <Link href="/sb-admin/audit" className="text-xs text-hue-blue-alt hover:underline">
          Audit trail
        </Link>
        <Link href="/sb-admin/settings" className="text-xs text-hue-blue-alt hover:underline">
          Feature flags
        </Link>
      </div>
      <SiemSettingsPanel />
    </div>
  );
}
