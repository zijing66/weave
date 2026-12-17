import type { Harness } from '@weavecode/core/harness';
import type { EnableOverride } from '@weavecode/core/tool';
import type { AssetScope, PluginRow, ToolkitPack } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { Package, Power, Trash2 } from 'lucide-react';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import type { ActionFeedback } from '@/lib/action-feedback';
import {
  KIND_KEY,
  KIND_STYLES,
  NEXT_STATE,
  PROV_KEY,
  STATE_LABEL,
  packRowKey,
} from './toolkit-model';

/** 单个工具包行：徽标 + 卸载 + 启停（user 档 CC 包走覆写循环，其余走整包开关）。 */
export function ToolkitPackRow({
  pack: p,
  pluginRows,
  scope,
  fb,
  rowBusy,
  onToggle,
  onCycleUserEnable,
  onUninstall,
}: {
  pack: ToolkitPack;
  pluginRows: PluginRow[];
  scope: AssetScope;
  fb: ActionFeedback;
  rowBusy: (pack: ToolkitPack) => boolean;
  onToggle: (pack: ToolkitPack, enabled: boolean) => Promise<void>;
  onCycleUserEnable: (pack: ToolkitPack, next: EnableOverride, harness: Harness) => Promise<void>;
  onUninstall: (pack: ToolkitPack) => Promise<void>;
}) {
  const t = useT();
  const isBusy = rowBusy(p);
  // user 视图（全局配置区）的 CC 落地包（行带注册键）：改走 user 档安装 +
  // user 档启停覆写（拍板 7-5/7-6）；表面/weave 包无插件安装档语义，维持原管线。
  const userManaged = scope === 'user' && !!p.key;
  const userHarness = userManaged
    ? p.targets.find((h) =>
        pluginRows.some((r) => r.harness === h && r.key === p.key && r.scope === 'user'),
      ) ?? p.targets[0]
    : undefined;
  const userRow = userHarness
    ? pluginRows.find(
        (r) => r.harness === userHarness && r.key === p.key && r.scope === 'user',
      )
    : undefined;
  const userState: EnableOverride = userRow?.enable ?? 'inherit';
  const active = userManaged ? (userRow?.effective ?? false) : p.enabled;
  const key = packRowKey(p);
  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-md border border-edge/[0.06] bg-edge/[0.015] px-2 py-1.5"
    >
      <Package
        className={cn('h-3.5 w-3.5 shrink-0', active ? 'text-emerald-400' : 'text-neutral-600')}
      />
      {/* 名称即注册键（name@marketplace，@后 = 所属市场 = 插件 namespace）——
          身份只此一处，不再另排 id / 键徽标造成三重重复。 */}
      <Tooltip
        label={
          p.key
            ? t('toolkit.keyTip', { scopes: p.scopes?.join('+') || t('toolkit.scopesNone') })
            : undefined
        }
        className="min-w-0 max-w-full"
      >
        <span className="block truncate text-xs font-medium text-neutral-200">
          {p.key ?? p.name}
        </span>
      </Tooltip>
      {p.id !== p.name && (
        <span className="shrink-0 font-mono text-10 text-neutral-500">{p.id}</span>
      )}
      <Badge className={cn('shrink-0', KIND_STYLES[p.kind])}>{t(KIND_KEY[p.kind])}</Badge>
      <Badge
        className={cn(
          'shrink-0',
          p.provenance === 'builtin'
            ? 'bg-amber-900/40 text-amber-300'
            : 'bg-neutral-800 text-neutral-300',
        )}
      >
        {t(PROV_KEY[p.provenance])}
      </Badge>
      {/* 安装落点（与外置行同构的 scope 列）：CC 落地包 = user 档全局安装、
          项目启用；表面/weave 包 = 本项目落盘。 */}
      <Badge className="shrink-0 bg-neutral-800/60 text-neutral-400">
        {t(p.key ? 'skillGrid.scopeUser' : 'skillGrid.scopeProject')}
      </Badge>
      <span className="shrink-0 text-10 text-neutral-600">v{p.version}</span>
      <span className="shrink-0 text-10 text-neutral-600">
        {t('toolkit.targets', { targets: p.targets.join('+') })}
      </span>
      {p.weave && (
        <span className="shrink-0 text-10 text-neutral-600">
          {t('toolkit.weaveRules', { n: p.weave.ruleCount })}
        </span>
      )}
      {p.description && (
        <span className="min-w-0 truncate text-11 text-neutral-500" title={p.description}>
          {p.description}
        </span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        <Tooltip label={t('toolkit.uninstallTip')}>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void onUninstall(p)}
            className="rounded p-1 text-neutral-500 hover:bg-red-950/40 hover:text-red-300 disabled:opacity-40 [&_svg]:pointer-events-none"
          >
            <FeedbackIcon
              state={fb.stateOf(key)}
              className="h-3.5 w-3.5"
              icon={<Trash2 className="h-3.5 w-3.5" />}
            />
          </button>
        </Tooltip>
        {userManaged ? (
          <Tooltip
            label={t('toolkit.enableTip', { state: t(STATE_LABEL[userState]) })}
          >
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                if (!userHarness) return;
                void onCycleUserEnable(p, NEXT_STATE[userState], userHarness);
              }}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-10 font-medium disabled:cursor-not-allowed [&_svg]:pointer-events-none',
                userState === 'on'
                  ? 'bg-emerald-900/40 text-emerald-300 hover:bg-emerald-900/60'
                  : 'bg-neutral-800 text-neutral-500 hover:bg-neutral-700',
              )}
            >
              <FeedbackIcon
                state={fb.stateOf(key)}
                className="h-3 w-3"
                icon={<Power className="h-3 w-3" />}
              />
              {t(STATE_LABEL[userState])}
            </button>
          </Tooltip>
        ) : (
          // 启停控件统一为 Power 循环胶囊（与 user 视图 CC 包、McpGrid 同款）——
          // Switch 只留给 hooks 规则面，资源管理一行一个控法。
          <Tooltip label={t('toolkit.toggleTip')}>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void onToggle(p, !p.enabled)}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-10 font-medium disabled:cursor-not-allowed [&_svg]:pointer-events-none',
                p.enabled
                  ? 'bg-emerald-900/40 text-emerald-300 hover:bg-emerald-900/60'
                  : 'bg-neutral-800 text-neutral-500 hover:bg-neutral-700',
              )}
            >
              <FeedbackIcon
                state={fb.stateOf(key)}
                className="h-3 w-3"
                icon={<Power className="h-3 w-3" />}
              />
              {p.enabled ? t('toolkit.enableOn') : t('toolkit.enableOff')}
            </button>
          </Tooltip>
        )}
      </span>
    </div>
  );
}
