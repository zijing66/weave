import { useState } from 'react';
import { api, type HarnessInstallLatest, type SetupStep } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Tooltip } from '@/components/ui/tooltip';
import { copyText } from '@/lib/clipboard';
import { errorText } from '@/lib/action-feedback';
import { cn } from '@/lib/utils';
import { Copy, ExternalLink } from 'lucide-react';

/** 步一 · 安装：官网链接 + 官方安装命令 + 升级检测（仅提示）与一键安装最新版。 */
export function InstallActions({
  step,
  harness,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const install = step.install;
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [check, setCheck] = useState<HarnessInstallLatest | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  const copy = async (): Promise<void> => {
    if (!install) return;
    const ok = await copyText(install.command);
    if (ok) show('success', t('cfg.setup.copied'));
  };

  const runCheck = async (): Promise<void> => {
    setChecking(true);
    try {
      setCheck(await api.getHarnessInstallLatest(harness));
    } catch (e) {
      show('error', t('cfg.setup.installFailed', { error: errorText(e) }));
    } finally {
      setChecking(false);
    }
  };

  const installLatest = async (): Promise<void> => {
    setInstalling(true);
    setInstallError(null);
    try {
      const r = await api.postHarnessInstall(harness);
      if (r.ok) {
        show('success', t('cfg.setup.installDone', { version: r.version ?? '—' }));
        setCheck(null);
        onDone();
      } else {
        const msg = r.error ?? 'Install failed';
        setInstallError(msg);
        show('error', t('cfg.setup.installFailed', { error: msg }));
      }
    } catch (e) {
      const msg = errorText(e);
      setInstallError(msg);
      show('error', t('cfg.setup.installFailed', { error: msg }));
    } finally {
      setInstalling(false);
    }
  };

  if (!install) return null;
  return (
    <div className="space-y-2">
      <a
        href={install.website}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-11 text-mac-accent hover:underline"
      >
        <ExternalLink className="size-3" />
        <span className="break-all">{install.website}</span>
      </a>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg border border-edge/[0.08] bg-neutral-950/60 px-2.5 py-1.5 font-mono text-11 text-neutral-200">
          {install.command}
        </code>
        <Tooltip label={t('cfg.setup.copy')}>
          <button
            onClick={() => void copy()}
            className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 p-1.5 text-neutral-300 transition-colors hover:bg-neutral-700"
          >
            <Copy className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          disabled={checking || installing}
          onClick={() => void runCheck()}
          className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-11 text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
        >
          {checking ? t('cfg.setup.checking') : t('cfg.setup.checkUpgrade')}
        </button>
        <button
          disabled={installing || checking}
          onClick={() => void installLatest()}
          className="rounded-md bg-mac-accent px-2.5 py-1 text-11 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {installing ? t('cfg.setup.installing') : t('cfg.setup.installLatest')}
        </button>
      </div>
      {check && (
        <p
          className={cn(
            'text-10 leading-relaxed',
            check.updateAvailable ? 'text-amber-400' : 'text-neutral-600',
          )}
        >
          {check.latestVersion == null
            ? t('cfg.setup.latestUnknown')
            : check.updateAvailable
              ? t('cfg.setup.upgradeAvailable', {
                  current: check.currentVersion ?? '—',
                  latest: check.latestVersion,
                })
              : !check.installed
                ? t('cfg.setup.notInstalledLatest', { latest: check.latestVersion })
                : t('cfg.setup.upToDate', { current: check.currentVersion ?? '—' })}
        </p>
      )}
      {installError && <p className="text-10 leading-relaxed text-red-400">{installError}</p>}
      {step.state !== 'ok' && (
        <p className="text-10 leading-relaxed text-neutral-600">{t('cfg.setup.installPendingHint')}</p>
      )}
    </div>
  );
}
