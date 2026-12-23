import { SectionShell } from "@/components/storagebase/sections/SectionShell";
import {
  renderSectionPage,
  sectionMetadata,
  type SectionSearchParams,
} from "@/components/storagebase/sections/section-route";
import { storagebaseFeatureEnabled } from "@/storagebase/features/store";

export const metadata = sectionMetadata("messaging");

/**
 * The Messaging section exists only while the admin `messaging` feature flag is ON (OFF by
 * default). A disabled module renders a short notice instead of the workbench; its routes refuse
 * the same way server-side (`SB_FEATURE_DISABLED`).
 */
export default async function MessagingPage({ searchParams }: { searchParams: SectionSearchParams }) {
  if (!(await storagebaseFeatureEnabled("messaging"))) {
    return (
      <div className="mx-auto max-w-7xl px-4 sm:px-6 py-6" data-testid="messaging-disabled">
        <h1 className="text-lg font-semibold text-fg-primary">Messaging is disabled.</h1>
        <p className="text-sm text-fg-muted mt-1">
          An administrator can enable the Messaging module under StorageBase feature flags.
        </p>
      </div>
    );
  }
  return <SectionShell>{await renderSectionPage("messaging", searchParams)}</SectionShell>;
}
