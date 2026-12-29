import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type DaemonSettings,
  type DaemonSettingsBundle,
} from '@/lib/api';
import { fetchAiModels } from '@/lib/ai';
import { useI18n } from '@/i18n/I18nProvider';
import { registerInvalidator } from '@/lib/sse';
import { useActionFeedback } from '@/lib/action-feedback';
import type { GlobalDirtySections } from './global-settings-model';

interface ModelsParams {
  baseUrl?: string;
  apiKey?: string;
}

/** 全局功能设置草稿：daemon 设置/宠物/模型候选查询与统一草稿保存。 */
export function useGlobalSettings({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { setLocale } = useI18n();
  const queryClient = useQueryClient();
  const fb = useActionFeedback();
  const settingsQuery = useQuery({
    queryKey: ['daemon-settings'],
    queryFn: () => api.getDaemonSettings(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const petsQuery = useQuery({
    queryKey: ['pets'],
    queryFn: () => api.listPets(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const [settings, setSettings] = useState<DaemonSettings | null>(null);
  const [baseline, setBaseline] = useState<DaemonSettings | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [decisionKeyInput, setDecisionKeyInput] = useState('');
  const [baselineAiKey, setBaselineAiKey] = useState('');
  const [baselineDecisionKey, setBaselineDecisionKey] = useState('');
  const [processInjectBuiltins, setProcessInjectBuiltins] = useState<DaemonSettingsBundle['processInjectBuiltins']>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [modelsParams, setModelsParams] = useState<ModelsParams | null>(null);
  const modelsQuery = useQuery({
    queryKey: ['ai-models', modelsParams?.baseUrl ?? '', modelsParams?.apiKey ?? ''],
    queryFn: () => fetchAiModels(modelsParams ?? {}),
    enabled: modelsParams !== null,
    staleTime: Infinity,
    retry: false,
  });
  const models = modelsQuery.data?.models ?? [];
  const pets = petsQuery.data ?? [];

  // 服务端设置数据到达/刷新 → 重建草稿与基线（写路径自身在 handleSave 里刷新）。
  useEffect(() => {
    if (!open || !settingsQuery.data) return;
    const s = settingsQuery.data.settings;
    setSettings(s);
    setBaseline(JSON.parse(JSON.stringify(s)) as DaemonSettings);
    setApiKeyInput(s.ai?.apiKey ?? '');
    setDecisionKeyInput(s.decision?.apiKey ?? '');
    setBaselineAiKey(s.ai?.apiKey ?? '');
    setBaselineDecisionKey(s.decision?.apiKey ?? '');
    setProcessInjectBuiltins(settingsQuery.data.processInjectBuiltins ?? []);
    setError(null);
  }, [open, settingsQuery.data]);

  useEffect(() => {
    if (!open) return;
    return registerInvalidator('settings', () => {
      void queryClient.invalidateQueries({ queryKey: ['daemon-settings'] });
    });
  }, [open, queryClient]);

  const savedConfigured = Boolean(settings?.ai?.baseUrl && settings?.ai?.apiKeySet);
  const typedBaseUrl = settings?.ai?.baseUrl?.trim() ?? '';
  const typedKey = apiKeyInput.trim();
  useEffect(() => {
    if (!open || savedConfigured) return;
    if (typedBaseUrl === '' || typedKey === '') return;
    const timer = setTimeout(() => {
      setModelsParams({ baseUrl: typedBaseUrl, apiKey: typedKey });
    }, 700);
    return () => clearTimeout(timer);
  }, [open, savedConfigured, typedBaseUrl, typedKey]);

  const fetchModels = useCallback(
    async (opts?: { baseUrl?: string; apiKey?: string }): Promise<void> => {
      const params: ModelsParams = {
        ...(opts?.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        ...(opts?.apiKey ? { apiKey: opts.apiKey } : {}),
      };
      const key = ['ai-models', params.baseUrl ?? '', params.apiKey ?? ''] as const;
      await queryClient.fetchQuery({
        queryKey: key,
        queryFn: () => fetchAiModels(params),
        staleTime: 0,
      });
      setModelsParams(params);
    },
    [queryClient],
  );

  const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const dirtySections = new Set<GlobalDirtySections>();
  if (settings && baseline) {
    if (!eq(settings.processInject, baseline.processInject)) dirtySections.add('processInject');
    if (!eq(settings.preview, baseline.preview)) dirtySections.add('preview');
    if (!eq(settings.sessions, baseline.sessions)) dirtySections.add('sessions');
    if (!eq(settings.pet, baseline.pet)) dirtySections.add('pet');
    if (!eq(settings.federation, baseline.federation)) dirtySections.add('federation');
    if (
      !eq(settings.ai, baseline.ai) ||
      !eq(settings.decision, baseline.decision) ||
      apiKeyInput !== baselineAiKey ||
      decisionKeyInput !== baselineDecisionKey
    ) {
      dirtySections.add('ai');
    }
    if (!eq(settings.htmlExport, baseline.htmlExport)) dirtySections.add('export');
    if (!eq(settings.architecture, baseline.architecture)) dirtySections.add('architecture');
    if (!eq(settings.artifacts, baseline.artifacts)) dirtySections.add('artifacts');
  }
  const anyDirty = dirtySections.size > 0;
  const displayError = error ?? (settingsQuery.error ? String(settingsQuery.error) : null);

  const handleSave = useCallback(async (): Promise<void> => {
    if (!settings) return;
    setSaving(true);
    setError(null);
    try {
      const payload: Partial<DaemonSettings> = {
        preview: settings.preview,
        sessions: settings.sessions,
        processInject: settings.processInject,
        pet: settings.pet,
        federation: settings.federation,
        htmlExport: settings.htmlExport,
        architecture: settings.architecture,
        artifacts: settings.artifacts,
        ...(settings.ai
          ? {
              ai: {
                baseUrl: settings.ai.baseUrl,
                model: settings.ai.model,
                apiKey: apiKeyInput,
              },
            }
          : {}),
        ...(settings.decision
          ? {
              decision: {
                baseUrl: settings.decision.baseUrl,
                model: settings.decision.model,
                apiKey: decisionKeyInput,
              },
            }
          : {}),
      };
      const saved = await api.putDaemonSettings(payload);
      setSettings(saved);
      setBaseline(JSON.parse(JSON.stringify(saved)) as DaemonSettings);
      setApiKeyInput(saved.ai?.apiKey ?? '');
      setDecisionKeyInput(saved.decision?.apiKey ?? '');
      setBaselineAiKey(saved.ai?.apiKey ?? '');
      setBaselineDecisionKey(saved.decision?.apiKey ?? '');
      queryClient.setQueryData<DaemonSettingsBundle>(['daemon-settings'], (prev) =>
        prev ? { ...prev, settings: saved } : prev,
      );
      setLocale(saved.locale);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [settings, apiKeyInput, decisionKeyInput, queryClient, setLocale, onClose]);

  return {
    settings,
    setSettings,
    apiKeyInput,
    setApiKeyInput,
    decisionKeyInput,
    setDecisionKeyInput,
    processInjectBuiltins,
    models,
    pets,
    error,
    displayError,
    saving,
    dirtySections,
    anyDirty,
    fb,
    fetchModels,
    handleSave,
  };
}
