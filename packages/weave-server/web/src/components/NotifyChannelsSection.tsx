import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Loader2, Pencil, Plus, Send, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { api, NOTIFY_GUIDE_URL, type NotifyChannelConfig, type NotifyChannelKind, type NotifyChannelRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { FieldHint } from '@/components/ui/field-hint';
import { Combobox } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/tooltip';
import { errorText } from '@/lib/action-feedback';
import type { MessageKey } from '@/i18n/dict';

/**
 * 外发提醒通道（企微/飞书/钉钉/邮件/微信转发）：会话空闲或等待回答时，
 * 除浏览器三腿外推送到这里登记的全部启用通道。凭据随通道配置落库
 * （与编排 webhook 节点 secret 同口径），管理面回显以便重验。
 */

const KINDS: NotifyChannelKind[] = ['wecom', 'feishu', 'dingtalk', 'email', 'feishu-app', 'dingtalk-app'];

/** 通用发送类型词表（与服务端 NotifySendType 同源；顺序即展示序）。 */
const SEND_TYPES = ['text', 'markdown', 'image', 'file', 'link', 'card'] as const;
type SendType = (typeof SEND_TYPES)[number];
/** 平台实际支持的类型（与服务端 CHANNEL_TYPE_SUPPORT 同源；不支持的不出开关）。 */
const KIND_SUPPORTED: Record<NotifyChannelKind, readonly SendType[]> = {
  wecom: ['text', 'markdown', 'image', 'file', 'link', 'card'],
  feishu: ['text', 'markdown', 'card'],
  dingtalk: ['text', 'markdown', 'link', 'card'],
  email: ['text', 'markdown', 'image', 'file', 'link', 'card'],
  'feishu-app': ['text', 'markdown', 'image', 'file', 'link', 'card'],
  'dingtalk-app': ['text', 'markdown', 'image', 'file', 'link', 'card'],
};

const KIND_KEY: Record<NotifyChannelKind, MessageKey> = {
  wecom: 'settings.notifyKindWecom',
  feishu: 'settings.notifyKindFeishu',
  dingtalk: 'settings.notifyKindDingtalk',
  email: 'settings.notifyKindEmail',
  'feishu-app': 'settings.notifyKindFeishuApp',
  'dingtalk-app': 'settings.notifyKindDingtalkApp',
};

/** 应用通道：目标群按项目/会话级指定，通道本身只存认证。 */
const APP_KINDS: readonly NotifyChannelKind[] = ['feishu-app', 'dingtalk-app'];

interface Draft {
  id?: string;
  kind: NotifyChannelKind;
  name: string;
  config: NotifyChannelConfig;
}

const emptyDraft = (): Draft => ({ kind: 'wecom', name: '', config: {} });

function needs(kind: NotifyChannelKind): Array<keyof NotifyChannelConfig> {
  switch (kind) {
    case 'email':
      return ['host', 'port', 'secure', 'user', 'pass', 'from', 'to', 'allowedToDomain'];
    case 'feishu-app':
      return ['appId', 'appSecret'];
    case 'dingtalk-app':
      return ['appId', 'appSecret', 'robotCode'];
    default:
      return ['url', 'secret'];
  }
}

const FIELD_LABEL: Record<string, MessageKey> = {
  url: 'settings.notifyUrl',
  secret: 'settings.notifySecret', // privacy-scan: ignore（i18n key，不是凭据）
  host: 'settings.notifyHost',
  port: 'settings.notifyPort',
  secure: 'settings.notifySecure',
  user: 'settings.notifyUser',
  pass: 'settings.notifyPass',
  from: 'settings.notifyFrom',
  to: 'settings.notifyTo',
  appId: 'settings.notifyAppId',
  appSecret: 'settings.notifyAppSecret', // privacy-scan: ignore（i18n key，不是凭据）
  robotCode: 'settings.notifyRobotCode',
  allowedToDomain: 'settings.notifyAllowedToDomain',
};

const FIELD_PLACEHOLDER: Partial<Record<keyof NotifyChannelConfig, MessageKey>> = {
  secret: 'settings.notifySecretOptional', // privacy-scan: ignore（i18n key，不是凭据）
  allowedToDomain: 'settings.notifyAllowedToDomainOptional',
};

const GUIDE_KEY: Record<NotifyChannelKind, MessageKey> = {
  wecom: 'settings.notifyGuideWecom',
  feishu: 'settings.notifyGuideFeishu',
  dingtalk: 'settings.notifyGuideDingtalk',
  email: 'settings.notifyGuideEmail',
  'feishu-app': 'settings.notifyGuideFeishuApp',
  'dingtalk-app': 'settings.notifyGuideDingtalkApp',
};

export function NotifyChannelsSection() {
  const t = useT();
  const { show } = useToast();
  const [channels, setChannels] = useState<NotifyChannelRow[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<NotifyChannelRow | null>(null);
  const [testing, setTesting] = useState<{ channel: NotifyChannelRow; type: SendType; target: string; path: string } | null>(null);

  const load = useCallback(() => {
    api
      .listNotifyChannels()
      .then((r) => setChannels(r.channels))
      .catch((err) => {
        setChannels([]);
        show('error', errorText(err));
      });
  }, [show]);

  useEffect(load, [load]);

  const save = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) {
      show('error', t('settings.notifyNameRequired'));
      return;
    }
    setBusy(true);
    try {
      if (draft.id) {
        await api.updateNotifyChannel(draft.id, {
          kind: draft.kind,
          name,
          config: draft.config,
        });
      } else {
        await api.createNotifyChannel({ kind: draft.kind, name, config: draft.config });
      }
      setDraft(null);
      load();
    } catch (err) {
      show('error', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const runTest = async () => {
    if (!testing) return;
    const app = APP_KINDS.includes(testing.channel.kind);
    const media = testing.type === 'image' || testing.type === 'file';
    if (app && !testing.target.trim()) {
      show('error', t('settings.notifyTestTargetRequired'));
      return;
    }
    if (media && !testing.path.trim()) {
      show('error', t('settings.notifyTestPathRequired'));
      return;
    }
    try {
      const { result } = await api.testNotifyChannel(testing.channel.id, {
        type: testing.type,
        ...(app ? { target: testing.target.trim() } : {}),
        ...(media ? { attachments: [testing.path.trim()] } : {}),
      });
      if (result.ok) show('success', t('settings.notifyTestOk'));
      else show('error', `${t('settings.notifyTestFail')}: ${result.error ?? result.status}`);
    } catch (err) {
      show('error', errorText(err));
    }
  };

  const toggle = async (channel: NotifyChannelRow, enabled: boolean) => {
    setChannels((list) => list?.map((c) => (c.id === channel.id ? { ...c, enabled } : c)) ?? list);
    try {
      await api.updateNotifyChannel(channel.id, { enabled });
    } catch (err) {
      show('error', errorText(err));
      load();
    }
  };

  const remove = async () => {
    if (!removing) return;
    try {
      await api.deleteNotifyChannel(removing.id);
      setRemoving(null);
      load();
    } catch (err) {
      show('error', errorText(err));
    }
  };

  return (
    <div className="space-y-1.5">
      <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
        {t('settings.notifyChannels')}
        <FieldHint>{t('settings.notifyChannelsHint')}</FieldHint>
      </label>

      {channels !== null && channels.length === 0 && !draft && (
        <p className="text-11 text-neutral-500">{t('settings.notifyChannelsEmpty')}</p>
      )}

      {channels && channels.length > 0 && (
        <ul className="space-y-1">
          {channels.map((c) => (
            <li key={c.id} className="rounded-md border border-edge/[0.06] bg-neutral-900/60 px-2 py-1">
              <div className="flex items-center gap-2">
                <span className="rounded bg-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400">
                  {KIND_KEY[c.kind] ? t(KIND_KEY[c.kind]) : c.kind}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">{c.name}</span>
                <Switch checked={c.enabled} onChange={(v) => void toggle(c, v)} title={t('settings.notifyEnabled')} />
                <Tooltip label={t('settings.notifyTest')}>
                <button
                  type="button"
                  onClick={() =>
                    setTesting((cur) =>
                      cur?.channel.id === c.id ? null : { channel: c, type: 'text', target: '', path: '' },
                    )
                  }
                  className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
                </Tooltip>
                <Tooltip label={t('common.edit')}>
                <button
                  type="button"
                  onClick={() =>
                    setDraft({ id: c.id, kind: c.kind, name: c.name, config: { ...c.config } })
                  }
                  className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                </Tooltip>
                <Tooltip label={t('common.delete')}>
                <button
                  type="button"
                  onClick={() => setRemoving(c)}
                  className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-red-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
                </Tooltip>
              </div>
              {testing?.channel.id === c.id && (
                <div className="mt-1.5 flex flex-wrap items-end gap-1.5 border-t border-edge/[0.06] pt-1.5">
                  <label className="flex flex-col gap-1 text-10 text-neutral-500">
                    {t('settings.notifyTestType')}
                    <Combobox
                      value={testing.type}
                      onChange={(v) =>
                        setTesting((cur) => (cur ? { ...cur, type: v as SendType } : cur))
                      }
                      options={(KIND_SUPPORTED[c.kind] ?? ['text']).map((type) => ({
                        value: type,
                        label: t(`settings.notifyType${type[0]!.toUpperCase()}${type.slice(1)}` as MessageKey),
                      }))}
                    />
                  </label>
                  {(testing.type === 'image' || testing.type === 'file') && (
                    <label className="flex min-w-40 flex-1 flex-col gap-1 text-10 text-neutral-500">
                      {t('settings.notifyTestPath')}
                      <Input
                        value={testing.path}
                        onChange={(e) =>
                          setTesting((cur) => (cur ? { ...cur, path: e.target.value } : cur))
                        }
                        placeholder={t('settings.notifyTestPathPlaceholder')}
                      />
                    </label>
                  )}
                  {APP_KINDS.includes(c.kind) && (
                    <label className="flex min-w-40 flex-1 flex-col gap-1 text-10 text-neutral-500">
                      {t('settings.notifyTestTarget')}
                      <Input
                        value={testing.target}
                        onChange={(e) =>
                          setTesting((cur) => (cur ? { ...cur, target: e.target.value } : cur))
                        }
                        placeholder={t('settings.notifyTestTargetPlaceholder')}
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    onClick={() => void runTest()}
                    className="rounded-md bg-mac-accent/20 px-2 py-1 text-11 text-mac-accent hover:bg-mac-accent/30"
                  >
                    {t('settings.notifyTest')}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {!draft && (
        <button
          type="button"
          onClick={() => setDraft(emptyDraft())}
          className="inline-flex items-center gap-1 rounded-md border border-edge/[0.08] px-2 py-1 text-11 text-neutral-300 hover:bg-neutral-800"
        >
          <Plus className="h-3 w-3" />
          {t('settings.notifyAdd')}
        </button>
      )}

      {draft && (
        <div className="space-y-2 rounded-md border border-edge/[0.08] bg-neutral-900/60 p-2">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-11 text-neutral-400">
              {t('settings.notifyKind')}
              <Combobox
                value={draft.kind}
                onChange={(v) =>
                  setDraft((d) => (d ? { ...d, kind: v as NotifyChannelKind, config: {} } : d))
                }
                options={KINDS.map((k) => ({ value: k, label: t(KIND_KEY[k]) }))}
              />
              <a
                href={NOTIFY_GUIDE_URL[draft.kind]}
                target="_blank"
                rel="noreferrer"
                className="mb-0.5 inline-flex items-center gap-1 text-11 text-blue-300 hover:underline"
              >
                {t('settings.notifyGuide')}
                <ExternalLink className="h-3 w-3" />
              </a>
            </label>
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-11 text-neutral-400">
              {t('settings.notifyName')}
              <Input
                value={draft.name}
                onChange={(e) => setDraft((d) => (d ? { ...d, name: e.target.value } : d))}
                placeholder={t('settings.notifyName')}
              />
            </label>
          </div>

          <p className="text-11 text-neutral-500">{t(GUIDE_KEY[draft.kind])}</p>

          {/* 通用发送的类型开关（管理决策）：缺省 text+markdown；image/file 默认关。
              平台不支持的类型不出开关。 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-11 text-neutral-400">{t('settings.notifyAllowedTypes')}</span>
            {KIND_SUPPORTED[draft.kind].map((type) => {
              const selected = draft.config.allowedTypes ?? ['text', 'markdown'];
              const on = selected.includes(type);
              return (
                <button
                  key={type}
                  type="button"
                  onClick={() =>
                    setDraft((d) => {
                      if (!d) return d;
                      const cur = d.config.allowedTypes ?? ['text', 'markdown'];
                      const next = on ? cur.filter((v) => v !== type) : [...cur, type];
                      return { ...d, config: { ...d.config, allowedTypes: next } };
                    })
                  }
                  className={cn(
                    'rounded-full border px-2 py-0.5 text-10 transition-colors',
                    on
                      ? 'border-blue-400/50 bg-blue-500/10 text-neutral-100'
                      : 'border-edge/[0.10] text-neutral-500 hover:border-edge/[0.20]',
                  )}
                >
                  {t(`settings.notifyType${type[0]!.toUpperCase()}${type.slice(1)}` as MessageKey)}
                </button>
              );
            })}
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            {needs(draft.kind).map((field) => (
              <label key={field} className="flex flex-col gap-1 text-11 text-neutral-400">
                {t(FIELD_LABEL[field] ?? 'settings.notifyName')}
                {field === 'secure' ? (
                  <span className="flex h-[26px] items-center">
                    <Switch
                      checked={draft.config.secure ?? true}
                      onChange={(v) =>
                        setDraft((d) => (d ? { ...d, config: { ...d.config, secure: v } } : d))
                      }
                    />
                  </span>
                ) : (
                  <Input
                    type={field === 'port' ? 'number' : 'text'}
                    autoComplete={field === 'pass' ? 'one-time-code' : 'off'}
                    spellCheck={false}
                    {...(field === 'pass' ? { 'data-1p-ignore': true, 'data-lpignore': 'true', 'data-bwignore': true } : {})}
                    className={field === 'pass' ? 'masked-input' : undefined}
                    value={String(draft.config[field] ?? '')}
                    onChange={(e) =>
                      setDraft((d) =>
                        d
                          ? {
                              ...d,
                              config: {
                                ...d.config,
                                [field]: field === 'port' ? Number(e.target.value) : e.target.value,
                              },
                            }
                          : d,
                      )
                    }
                    placeholder={
                      FIELD_PLACEHOLDER[field] ? t(FIELD_PLACEHOLDER[field]!) : undefined
                    }
                  />
                )}
              </label>
            ))}
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setDraft(null)}
              className="rounded-md px-2 py-1 text-11 text-neutral-400 hover:bg-neutral-800"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void save()}
              className="inline-flex items-center gap-1 rounded-md bg-mac-accent/20 px-2 py-1 text-11 text-mac-accent hover:bg-mac-accent/30 disabled:opacity-50"
            >
              {busy && <Loader2 className="h-3 w-3 animate-spin" />}
              {t('common.save')}
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={removing !== null}
        title={t('settings.notifyDelete')}
        message={t('settings.notifyDeleteConfirm')}
        confirmLabel={t('common.delete')}
        onConfirm={() => void remove()}
        onClose={() => setRemoving(null)}
      />
    </div>
  );
}
