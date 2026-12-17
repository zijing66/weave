import type { Dispatch, SetStateAction } from 'react';
import type { AccessUrl, TerminalPreset, WebShellChoice } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { zh, type MessageKey } from '@/i18n/dict';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { FieldHint } from '@/components/ui/field-hint';
import { Combobox } from '@/components/ui/combobox';
import { Tooltip } from '@/components/ui/tooltip';
import { SettingsSection } from '@/components/SettingsShared';
import { copyText } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import { Copy, Globe, Power, Terminal, Zap } from 'lucide-react';
import type { DaemonSettingsExt } from './settings-model';

export function ServiceSettingsSection({
  settings,
  setSettings,
  presets,
  webShells,
  platform,
  urls,
  copiedUrl,
  setCopiedUrl,
  show,
  dirty,
}: {
  settings: DaemonSettingsExt | null;
  setSettings: Dispatch<SetStateAction<DaemonSettingsExt | null>>;
  presets: Array<{ id: TerminalPreset; label: string }>;
  webShells: WebShellChoice[];
  platform: string;
  urls: AccessUrl[];
  copiedUrl: string | null;
  setCopiedUrl: (value: string | null) => void;
  show: (tone: 'success' | 'error' | 'info', message: string) => void;
  dirty: boolean;
}) {
  const t = useT();
  const preset = settings?.terminal.preset ?? 'auto';
  const customCommand = settings?.terminal.customCommand ?? '';
  const webShell = settings?.terminal.webShell ?? '';
  const setWebShell = (value: string): void =>
    setSettings((s) => (s ? { ...s, terminal: { ...s.terminal, webShell: value } } : s));
  return (
    <SettingsSection id="service" icon={Terminal} title={t('settings.sectionService')} dirty={dirty}>

      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <Terminal className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.defaultTerminal')}
          <FieldHint>{t('settings.defaultTerminalHint')}</FieldHint>
        </label>
        <Combobox
          className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
          value={preset}
          options={presets.map((p) => {
            // 本地词典优先（中英随 UI 切换），未知 id 回落服务端 label
            const key = `preset.${p.id}` as MessageKey;
            return { value: p.id, label: key in zh ? t(key) : p.label };
          })}
          onChange={(v) =>
            setSettings((s) =>
              s ? { ...s, terminal: { ...s.terminal, preset: v as TerminalPreset } } : s,
            )
          }
        />
      </div>

      {preset === 'web' && (
        <div className="space-y-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('settings.webShell')}
            <FieldHint>{t('settings.webShellHint')}</FieldHint>
          </label>
          <Input
            type="text"
            value={webShell}
            onChange={(e) => setWebShell(e.target.value)}
            placeholder={
              platform === 'win32' ? 'powershell.exe -NoLogo' : '$SHELL（未设置时 bash）'
            }
            className="w-full rounded-lg bg-neutral-800 border border-edge/[0.08] px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          {webShells.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {[{ command: '', label: t('settings.webShellDefault') }, ...webShells].map((s) => {
                const active = webShell === s.command;
                return (
                  <Tooltip key={s.command || '__default'} label={s.command || t('settings.webShellHint')}>
                    <button
                      type="button"
                      onClick={() => setWebShell(s.command)}
                      className={cn(
                        'rounded-lg px-2 py-1 text-11',
                        active
                          ? 'bg-blue-500/20 text-blue-300'
                          : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700',
                      )}
                    >
                      {s.label}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          )}
        </div>
      )}

      {preset === 'custom' && (
        <div className="space-y-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('settings.customCommand')}
            <FieldHint>
              <code className="text-neutral-400">{'{path}'}</code> {t('settings.pathHint')}
              <code className="text-neutral-400"> alacritty -e cd {'{path}'}</code>
            </FieldHint>
          </label>
          <Input
            type="text"
            value={customCommand}
            onChange={(e) =>
              setSettings((s) =>
                s
                  ? { ...s, terminal: { ...s.terminal, customCommand: e.target.value } }
                  : s,
              )
            }
            placeholder="my-terminal --dir {path}"
            className="w-full rounded-lg bg-neutral-800 border border-edge/[0.08] px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
        </div>
      )}

      {/* 终端开窗行为：与终端预设同属终端行为，紧随其后。 */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5">
          <Terminal className="h-3.5 w-3.5 text-neutral-500" />
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('settings.focusOnOpen')}
            <FieldHint>{t('settings.focusOnOpenHint')}</FieldHint>
          </label>
          <span className="ml-auto">
            <Switch
              checked={settings?.terminalFocus?.focusOnOpen ?? true}
              onChange={(v) =>
                setSettings((s) =>
                  s ? { ...s, terminalFocus: { focusOnOpen: v } } : s,
                )
              }
              title={t('settings.focusOnOpen')}
            />
          </span>
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5">
          <Zap className="h-3.5 w-3.5 text-neutral-500" />
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('settings.hooks')}
            <FieldHint>{t('settings.hooksHint')}</FieldHint>
          </label>
          <span className="ml-auto">
            <Switch
              checked={settings?.hooks.enabled ?? true}
              onChange={(v) =>
                setSettings((s) => (s ? { ...s, hooks: { ...s.hooks, enabled: v } } : s))
              }
              title={t('settings.hooks')}
            />
          </span>
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5">
          <Power className="h-3.5 w-3.5 text-neutral-500" />
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('settings.launchOnLogin')}
            <FieldHint>{t('settings.launchOnLoginHint')}</FieldHint>
          </label>
          <span className="ml-auto">
            <Switch
              checked={settings?.startup?.launchOnLogin ?? false}
              onChange={(v) =>
                setSettings((s) => (s ? { ...s, startup: { launchOnLogin: v } } : s))
              }
              title={t('settings.launchOnLogin')}
            />
          </span>
        </div>
      </div>

      {/* 对外访问地址：服务网络面信息（全部 IP × 已开协议），只读展示 + 逐行复制。 */}
      {urls.length > 0 && (
        <div className="space-y-1.5">
          <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
            <Globe className="h-3.5 w-3.5 text-neutral-500" />
            {t('settings.accessUrls')}
            <FieldHint>{t('settings.accessUrlsHint')}</FieldHint>
          </label>
          <ul className="space-y-1">
            {urls.map((u) => (
              <li key={u.url} className="flex items-center gap-1.5">
                <span
                  className={
                    u.protocol === 'https'
                      ? 'rounded bg-emerald-500/15 px-1.5 py-0.5 text-10 font-medium text-emerald-400'
                      : 'rounded bg-edge/[0.06] px-1.5 py-0.5 text-10 font-medium text-neutral-400'
                  }
                >
                  {u.scope === 'lan' ? t('settings.urlLan') : t('settings.urlLocal')} ·{' '}
                  {u.protocol.toUpperCase()}
                </span>
                <code className="min-w-0 flex-1 truncate rounded bg-neutral-950 border border-edge/[0.06] px-2 py-1 text-11 text-neutral-300">
                  {u.url}
                </code>
                <Tooltip label={t('common.copy')}>
                  <button
                    type="button"
                    onClick={() => {
                      void copyText(u.url).then((ok) => {
                        if (!ok) {
                          show('error', t('common.copyFailed'));
                          return;
                        }
                        setCopiedUrl(u.url);
                        window.setTimeout(() => setCopiedUrl(null), 1500);
                      });
                    }}
                    className="shrink-0 rounded p-1 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
                  >
                    {copiedUrl === u.url ? (
                      <span className="text-10 text-emerald-400">✓</span>
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </Tooltip>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SettingsSection>
  );
}
