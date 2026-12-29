import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type AccessUrl,
  type DaemonSettings,
  type DaemonSettingsBundle,
  type TerminalPreset,
  type WebShellChoice,
} from '@/lib/api';
import { useI18n } from '@/i18n/I18nProvider';
import { registerInvalidator } from '@/lib/sse';
import {
  previewFontScale,
  savedFontScale,
  setFontScale,
  useFontScale,
} from '@/lib/font-scale';
import type { DaemonSettingsExt } from './settings-model';

/** 系统设置草稿：daemon 设置查询（TanStack Query）、脏段判定与保存。 */
export function useSettingsForm({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { setLocale } = useI18n();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: ['daemon-settings'],
    queryFn: () => api.getDaemonSettings(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const [settings, setSettings] = useState<DaemonSettingsExt | null>(null);
  const [baseline, setBaseline] = useState<DaemonSettingsExt | null>(null);
  const [presets, setPresets] = useState<Array<{ id: TerminalPreset; label: string }>>([]);
  const [webShells, setWebShells] = useState<WebShellChoice[]>([]);
  const [platform, setPlatform] = useState('');
  /** 对外访问地址（服务端派生，只读展示面）。 */
  const [urls, setUrls] = useState<AccessUrl[]>([]);
  /** 「关于」展示面：daemon 版本与仓库主页（GET /settings 随行下发）。 */
  const [version, setVersion] = useState<string | null>(null);
  const [repoUrl, setRepoUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** 逐行复制 URL 的反馈（1.5s ✓，折叠条同款惯例）。 */
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const scale = useFontScale();
  const savedScale = savedFontScale();
  const [scaleDraft, setScaleDraftState] = useState(scale);
  const setScaleDraft = useCallback((value: number): void => {
    setScaleDraftState(value);
    previewFontScale(value);
  }, []);

  // 服务端设置数据到达/刷新 → 重建草稿与基线（写路径自身在 handleSave 里刷新）。
  useEffect(() => {
    if (!open || !settingsQuery.data) return;
    const s = settingsQuery.data.settings as DaemonSettingsExt;
    setSettings(s);
    setBaseline(JSON.parse(JSON.stringify(s)) as DaemonSettingsExt);
    setPresets(settingsQuery.data.presets);
    setWebShells(settingsQuery.data.webShells ?? []);
    setPlatform(settingsQuery.data.platform);
    setUrls(settingsQuery.data.urls ?? []);
    setVersion(settingsQuery.data.version ?? null);
    setRepoUrl(settingsQuery.data.repoUrl ?? null);
    setError(null);
  }, [open, settingsQuery.data]);

  // 打开设置时草稿对齐已保存值；关闭/卸载未保存时把预览回退。
  useEffect(() => {
    if (!open) {
      setScaleDraftState(savedFontScale());
      previewFontScale(savedFontScale());
      return;
    }
    setScaleDraftState(savedFontScale());
    previewFontScale(savedFontScale());
    return () => previewFontScale(savedFontScale());
  }, [open]);

  // 设置被别处写（另一个页签保存）→ 服务端推 invalidate('settings')；只在弹窗
  // 打开时重拉，关着不用管。写路径自身的刷新在 handleSave 里，不必等这一枪。
  useEffect(() => {
    if (!open) return;
    return registerInvalidator('settings', () => {
      void queryClient.invalidateQueries({ queryKey: ['daemon-settings'] });
    });
  }, [open, queryClient]);

  const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const dirtySections = new Set<string>();
  if (settings && baseline) {
    if (settings.locale !== baseline.locale || scaleDraft !== savedScale) dirtySections.add('general');
    if (
      !eq(settings.terminal, baseline.terminal) ||
      !eq(settings.terminalFocus, baseline.terminalFocus) ||
      !eq(settings.hooks, baseline.hooks) ||
      !eq(settings.startup, baseline.startup)
    ) {
      dirtySections.add('service');
    }
    if (!eq(settings.events, baseline.events)) dirtySections.add('data');
    if (!eq(settings.backup, baseline.backup)) dirtySections.add('backup');
  }
  const anyDirty = dirtySections.size > 0;
  const displayError = error ?? (settingsQuery.error ? String(settingsQuery.error) : null);

  const handleSave = useCallback(async (): Promise<void> => {
    if (!settings) return;
    setSaving(true);
    setError(null);
    try {
      const payload: Partial<DaemonSettings> = {
        locale: settings.locale,
        terminal: settings.terminal,
        terminalFocus: settings.terminalFocus,
        hooks: settings.hooks,
        startup: settings.startup,
        events: settings.events,
        backup: settings.backup,
      };
      const saved = await api.putDaemonSettings(payload);
      const savedExt = saved as DaemonSettingsExt;
      setSettings(savedExt);
      setBaseline(JSON.parse(JSON.stringify(savedExt)) as DaemonSettingsExt);
      if (scaleDraft !== savedFontScale()) setFontScale(scaleDraft);
      setLocale(saved.locale);
      queryClient.setQueryData<DaemonSettingsBundle>(['daemon-settings'], (prev) =>
        prev ? { ...prev, settings: saved } : prev,
      );
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [settings, scaleDraft, setLocale, queryClient, onClose]);

  return {
    settings,
    setSettings,
    presets,
    webShells,
    platform,
    urls,
    version,
    repoUrl,
    error,
    displayError,
    saving,
    copiedUrl,
    setCopiedUrl,
    scale,
    scaleDraft,
    setScaleDraft,
    dirtySections,
    anyDirty,
    handleSave,
  };
}
