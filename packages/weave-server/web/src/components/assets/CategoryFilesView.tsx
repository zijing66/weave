import type { AssetEntry, AssetScope, FileAssetUpdate } from '@/lib/api';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { useT } from '@/i18n/I18nProvider';
import { FileAssetTree } from '@/components/FileAssetTree';
import { PackageX } from 'lucide-react';
import { RuntimePlaceholder } from './CategoryTabs';
import type { RuntimeTab } from './category-types';

export function CategoryFilesView({
  isGlobal,
  scope,
  runtimeTab,
  treeAssets,
  globalTreeAssets,
  fileUpdates,
  onOpenFile,
  homeDir,
}: {
  isGlobal: boolean;
  scope: AssetScope;
  runtimeTab: RuntimeTab;
  treeAssets: AssetEntry[];
  globalTreeAssets: AssetEntry[];
  fileUpdates?: FileAssetUpdate[];
  onOpenFile: (relPath: string) => void;
  homeDir: string | null;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  if (!isGlobal) {
    if (treeAssets.length === 0) {
      return runtimeTab !== 'all' ? (
        <RuntimePlaceholder
          harness={runtimeTab}
          text={t('category.emptyFilesOtherHarness', {
            harness: catalog.labelOf(runtimeTab),
          })}
        />
      ) : (
        <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 flex flex-col items-center justify-center text-center gap-3">
          <PackageX className="h-8 w-8 text-neutral-600" />
          <p className="text-xs text-neutral-500">{t('category.emptyFilesProject')}</p>
        </div>
      );
    }
    return (
      <FileAssetTree
        scope={scope}
        assets={treeAssets}
        updates={fileUpdates}
        onOpenFile={onOpenFile}
        home={homeDir}
      />
    );
  }
  if (globalTreeAssets.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 flex flex-col items-center justify-center text-center gap-3">
        <PackageX className="h-8 w-8 text-neutral-600" />
        <div>
          <p className="text-sm font-medium text-neutral-300">{t('category.globalFilesTitle')}</p>
          <p className="text-xs text-neutral-500 mt-1 max-w-xs">
            {t('category.emptyFilesGlobalDesc')}
          </p>
        </div>
      </div>
    );
  }
  return (
    <FileAssetTree
      scope={scope}
      assets={globalTreeAssets}
      updates={fileUpdates}
      onOpenFile={onOpenFile}
      home={homeDir}
    />
  );
}
