import { WorkspaceOwnerGate } from "@/components/auth/WorkspaceOwnerGate";
import { StorageBaseShell } from "@/components/storagebase/sections/StorageBaseShell";
import { EngineCatalogProvider } from "@/components/client-catalog-provider";
import Studio from "@/components/Studio";

export default function Page() {
  return (
    <WorkspaceOwnerGate>
      <EngineCatalogProvider>
        <StorageBaseShell>
          <Studio />
        </StorageBaseShell>
      </EngineCatalogProvider>
    </WorkspaceOwnerGate>
  );
}
