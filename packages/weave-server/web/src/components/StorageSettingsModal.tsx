import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { api, type ProjectRow, type ProjectStorageResult } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { DirectoryPickerModal, cleanPath } from '@/components/DirectoryPickerModal';
import { Input } from '@/components/ui/input';
import { Dialog } from '@/components/ui/dialog';
import { Image, FolderCog, Loader2 } from 'lucide-react';

interface StorageSettingsModalProps {
  project: ProjectRow | null;
  onClose: () => void;
}

/**
 * 项目配置（项目卡设置按钮）：附件存储路径 + 终端窗口行为（hideWindow 开关）。
 * 路径空 = 全局默认（`<data>/uploads`）；存量文件留原处，新上传走新路径。
 */
export function StorageSettingsModal({ project, onClose }: StorageSettingsModalProps) {
  const t = useT();
  const { show } = useToast();
  const [loaded, setLoaded] = useState<ProjectStorageResult | null>(null);
  const [images, setImages] = useState('');
  const [files, setFiles] = useState('');
  const [hideWindow, setHideWindow] = useState(true);
  const [saving, setSaving] = useState(false);
  /** 正在为哪一档选目录（null = 选择器关着）。 */
  const [picking, setPicking] = useState<'images' | 'files' | null>(null);

  useEffect(() => {
    if (!project) return;
    setLoaded(null);
    api
      .getProjectStorage(project.id)
      .then((r) => {
        setLoaded(r);
        setImages(r.storage.images ?? '');
        setFiles(r.storage.files ?? '');
        setHideWindow(r.storage.hideWindow !== false);
      })
      .catch((e: unknown) => {
        show('error', t('project.storageLoadFailed', { error: errorText(e) }));
        onClose();
      });
  }, [project]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty =
    loaded !== null &&
    (images !== (loaded.storage.images ?? '') ||
      files !== (loaded.storage.files ?? '') ||
      hideWindow !== (loaded.storage.hideWindow !== false));

  const save = (): void => {
    if (!project || !dirty) return;
    setSaving(true);
    api
      .putProjectStorage(project.id, {
        images: images.trim() || null,
        files: files.trim() || null,
        hideWindow,
      })
      .then((r) => {
        setLoaded(r);
        setImages(r.storage.images ?? '');
        setFiles(r.storage.files ?? '');
        setHideWindow(r.storage.hideWindow !== false);
        show('success', t('project.storageSaved'));
      })
      .catch((e: unknown) => show('error', t('project.storageSaveFailed', { error: errorText(e) })))
      .finally(() => setSaving(false));
  };

  if (!project) return null;

  return (
    <>
      <Dialog
        open={!!project}
        onClose={onClose}
        width={560}
        icon={<FolderCog className="h-4 w-4 text-blue-400" />}
        title={t('project.storageTitle', { name: project.name })}
        className="max-h-full max-lg:h-full max-lg:max-h-none max-lg:max-w-none max-lg:rounded-none"
        bodyClassName="p-4 space-y-4 max-lg:p-3"
        footer={
          <>
            <p className="min-w-0 flex-1 truncate text-10 text-neutral-600">
              {t('project.storageKeepHint')}
              {dirty && <span className="text-amber-400"> · {t('common.unsaved')}</span>}
            </p>
            <button
              onClick={onClose}
              className="shrink-0 rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700 max-lg:py-2"
            >
              {t('common.cancel')}
            </button>
            <button
              onClick={save}
              disabled={!dirty || saving}
              className="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed max-lg:py-2"
            >
              {saving ? t('common.saving') : t('common.save')}
            </button>
          </>
        }
      >
        {loaded === null ? (
          <div className="flex items-center justify-center py-10 text-neutral-500">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : (
          <>
            <p className="text-11 leading-relaxed text-neutral-500">
              {t('project.storageIntro')}
            </p>
            {(['images', 'files'] as const).map((slot) => {
              const value = slot === 'images' ? images : files;
              const setValue = slot === 'images' ? setImages : setFiles;
              const effective = loaded.effective[slot];
              return (
                <div key={slot} className="space-y-1.5">
                  <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
                    {slot === 'images' ? (
                      <Image className="h-3.5 w-3.5 text-blue-400" />
                    ) : (
                      <FolderCog className="h-3.5 w-3.5 text-blue-400" />
                    )}
                    {t(slot === 'images' ? 'project.storageImages' : 'project.storageFiles')}
                  </label>
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                      onBlur={() => setValue(cleanPath(value))}
                      placeholder={t('project.storagePlaceholder')}
                      spellCheck={false}
                      className="flex-1 min-w-0 rounded-lg border border-edge/[0.08] bg-neutral-900 px-2.5 py-1.5 text-xs font-mono text-neutral-200 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setPicking(slot)}
                      className="shrink-0 rounded-lg border border-edge/[0.08] bg-edge/[0.02] px-2.5 py-1.5 text-xs text-neutral-300 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08]"
                    >
                      {t('project.storageBrowse')}
                    </button>
                  </div>
                  <p className="text-10 text-neutral-600">
                    {t('project.storageEffective', { dir: effective })}
                  </p>
                </div>
              );
            })}
            <p className="text-10 leading-relaxed text-neutral-600">
              {t('project.storageNotes')}
            </p>
            <div className="space-y-1.5 border-t border-edge/[0.06] pt-3">
              <label className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-neutral-300">
                  {t('project.hideWindowLabel')}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={hideWindow}
                  onClick={() => setHideWindow((v) => !v)}
                  className={cn(
                    'relative h-5 w-9 shrink-0 rounded-full transition-colors',
                    hideWindow ? 'bg-blue-600' : 'bg-neutral-700',
                  )}
                >
                  <span
                    className={cn(
                      'absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition-transform',
                      hideWindow ? 'translate-x-4' : 'translate-x-0',
                    )}
                  />
                </button>
              </label>
              <p className="text-10 leading-relaxed text-neutral-600">
                {t('project.hideWindowHint')}
              </p>
            </div>
          </>
        )}
      </Dialog>

      {/* 目录选择器（单选语义：确认取第一项） */}
      <DirectoryPickerModal
        open={picking !== null}
        onClose={() => setPicking(null)}
        onConfirm={(paths) => {
          const picked = paths[0];
          if (picking && picked) (picking === 'images' ? setImages : setFiles)(cleanPath(picked));
          setPicking(null);
        }}
      />
    </>
  );
}
