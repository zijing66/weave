import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type ConfigModelOption, type SetupStep } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { Switch } from '@/components/ui/switch';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { AuthCheckRows } from './AuthCheckRows';
import { GatewayForm } from './GatewayForm';
import { publishModelCandidates } from './model-candidates';

/** 步二 · 登录与网关：两条认证路（官方登录 / 自定义网关）折叠条互切（单选，同
 * 档案折叠条形态——头行带认证态摘要与 switch，展开各自的操作区）。状态行恒在
 * 标题下方（当前生效路 = 官方认证态 / 网关连通+认证态，各一行）。 */
export function AuthGatewayActions({
  step,
  harness,
  projectId,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  projectId: number | null;
  onDone: () => void;
}) {
  const t = useT();
  const auth = step.auth;
  const gw = step.gateway;
  // 展开路（单选）：缺省 = 官方已走网关或网关已配 → 网关；否则官方登录
  const [route, setRoute] = useState<'official' | 'gateway'>(
    (auth?.viaGateway || (gw?.state === 'ok' && !auth?.state)) ? 'gateway' : 'official',
  );
  // 展开路的活检测（连通 / 认证各一行，标题下方）：**不自动跑**——探针要真发网络
  // 请求，展开即跑拖慢打开；结果缓存在浏览器本地（按 harness+target 分键），展开时
  // 直接显示上次缓存，点「重新检测」才真跑一次。
  type CheckResult = { reachable: boolean; authenticated: boolean };
  type CheckState = 'idle' | 'running' | CheckResult;
  const checkCacheKey = (target: 'official' | 'gateway'): string => `weave:authcheck:${harness}:${target}`;
  const readCheckCacheAt = (target: 'official' | 'gateway'): number | null => {
    try {
      const raw = localStorage.getItem(checkCacheKey(target));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { checkedAt?: unknown };
      return typeof parsed.checkedAt === 'number' ? parsed.checkedAt : null;
    } catch {
      return null;
    }
  };
  const [checkState, setCheckState] = useState<{ official: CheckState; gateway: CheckState }>(() => {
    const read = (target: 'official' | 'gateway'): CheckState => {
      try {
        const raw = localStorage.getItem(checkCacheKey(target));
        if (!raw) return 'idle';
        const parsed = JSON.parse(raw) as CheckResult;
        if (typeof parsed.reachable !== 'boolean' || typeof parsed.authenticated !== 'boolean') return 'idle';
        return parsed;
      } catch {
        return 'idle';
      }
    };
    return { official: read('official'), gateway: read('gateway') };
  });
  // 检测完成时刻（随缓存持久化，结果旁展示「检测于 hh:mm:ss」）
  const [checkedAt, setCheckedAt] = useState<{ official: number | null; gateway: number | null }>(() => ({
    official: readCheckCacheAt('official'),
    gateway: readCheckCacheAt('gateway'),
  }));
  const runCheck = useCallback(
    (target: 'official' | 'gateway'): void => {
      const can = target === 'official' ? (auth?.canCheckOfficial ?? false) : (auth?.canCheckGateway ?? false) && (gw?.state === 'ok');
      if (!can) return;
      setCheckState((c) => ({ ...c, [target]: 'running' }));
      api
        .postConfigAuthCheck({ harness, target })
        .then((r) => {
          const stamp = { ...r, checkedAt: Date.now() };
          try {
            localStorage.setItem(checkCacheKey(target), JSON.stringify(stamp));
          } catch {
            // 存不下（隐私模式等）= 只当次会话有效，不拦展示
          }
          setCheckState((c) => ({ ...c, [target]: r }));
          setCheckedAt((c) => ({ ...c, [target]: stamp.checkedAt }));
        })
        .catch(() => {
          setCheckState((c) => ({ ...c, [target]: { reachable: false, authenticated: false } }));
          setCheckedAt((c) => ({ ...c, [target]: Date.now() }));
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [harness, auth?.canCheckOfficial, auth?.canCheckGateway, gw?.state],
  );
  const { show } = useToast();
  const queryClient = useQueryClient();
  const [switchingOfficial, setSwitchingOfficial] = useState(false);
  const [officialModels, setOfficialModels] = useState<ConfigModelOption[] | null>(null);
  const [officialModelsBusy, setOfficialModelsBusy] = useState(false);
  const [officialModelsError, setOfficialModelsError] = useState<string | null>(null);
  const fetchOfficialModels = (): void => {
    if (officialModelsBusy) return;
    setOfficialModelsBusy(true);
    setOfficialModelsError(null);
    api
      .postConfigModels({ harness, file: 'user', projectId, target: 'official' })
      .then((r) => {
        setOfficialModels(r.models);
        publishModelCandidates(queryClient, harness, r.models);
      })
      .catch((e) => {
        setOfficialModels(null);
        setOfficialModelsError(t('cfg.setup.officialModelsFailed', { error: errorText(e) }));
      })
      .finally(() => setOfficialModelsBusy(false));
  };
  if (!auth && !gw) {
    return step.reason ? <p className="text-10 text-neutral-600">{step.reason}</p> : null;
  }
  // 项目视图三分：支持项目级覆盖（claude）/ 网关为全局配置（codex/agy，只读）/ 全局视图。
  const projSupported = projectId != null && gw?.projectFile != null;
  // 当前生效网关：支持覆盖的项目视图 = 项目覆盖优先、回落全局；其余 = 本档网关。
  const effectiveGw = projSupported ? (gw?.current ?? gw?.user?.current ?? null) : (gw?.current ?? null);
  // 当前生效路 = 官方（生效网关缺席：未配置或只存了档案没激活——项目视图按生效口径判，
  // 不按项目档孤证，全局走网关时不再误亮官方开关）
  const officialActive = !effectiveGw;
  // 继承态（仅支持覆盖的项目视图）：项目没覆盖、全局网关在生效 → 网关条打「继承自全局」tag
  const inheritsGlobal = projSupported && gw?.current == null && (gw?.user?.current != null);
  /** 切回官方 = 清网关生效键（reset，只删网关键不动凭据；成功后 onDone 重拉步骤态）。
   * 只在全局视图出现（项目视图的清覆盖走网关区「清除项目覆盖」）。 */
  const switchToOfficial = async (): Promise<void> => {
    setSwitchingOfficial(true);
    try {
      await api.postConfigGateway({ harness, action: 'reset', projectId: null });
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSwitchingOfficial(false);
    }
  };
  return (
    <div className="space-y-1">
      {auth && (
        <div className={cn('rounded-lg border', officialActive ? 'border-emerald-500/40' : route === 'official' ? 'border-edge/[0.14]' : 'border-edge/[0.06]')}>
          <button
            type="button"
            onClick={() => setRoute('official')}
            aria-expanded={route === 'official'}
            className="flex min-w-0 w-full flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-left"
          >
            {route === 'official' ? <ChevronDown className="size-3 shrink-0 text-neutral-600" /> : <ChevronRight className="size-3 shrink-0 text-neutral-600" />}
            <span className="text-11 font-medium text-neutral-200">{t('cfg.setup.authSection')}</span>
            <span
              className={cn(
                'text-10',
                auth.state === 'ok' && !auth.viaGateway ? 'text-emerald-400' : 'text-neutral-600',
              )}
            >
              {auth.state === 'ok'
                ? auth.viaGateway
                  ? t('cfg.setup.authInactiveRoute')
                  : t('cfg.setup.authOk')
                : auth.state === 'pending'
                  ? t('cfg.setup.authPending')
                  : t('cfg.setup.authUnknown')}
            </span>
            {/* 生效标记：哪条路真在生效（官方条/网关条二选一亮绿边，头行再补一枚 tag） */}
            {officialActive && (
              <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-10 text-emerald-300">
                {t('cfg.setup.effectiveTag')}
              </span>
            )}
            {/* 切换开关（与网关档案行同款互斥语义）：开 = 当前走官方；点开 = 清网关键切回官方。
                项目视图 = 展示口径（官方/网关的切换走网关区的清除覆盖/档案激活），只读。 */}
            <Switch
              checked={officialActive}
              disabled={switchingOfficial || projectId != null}
              title={officialActive
                ? t('cfg.setup.authActiveSwitch')
                : projectId != null
                  ? t('cfg.setup.projectViewSwitchHint')
                  : t('cfg.setup.authSwitchTo')}
              onChange={(on) => {
                if (on) void switchToOfficial();
              }}
            />
          </button>
          {route === 'official' && (
            <div className="space-y-1 border-t border-edge/[0.06] px-2 py-2">
              {/* 活检测两行（标题下方）：官方可连通 / 官方已认证——缓存优先，点钮才真跑。
                  登录态摘要已折叠条头行，这里不再重复摆状态行。 */}
              {auth.canCheckOfficial && (
                <AuthCheckRows state={checkState.official} checkedAt={checkedAt.official} onRerun={() => runCheck('official')} />
              )}
              {auth.canFetchOfficialModels && (
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={officialModelsBusy}
                      onClick={fetchOfficialModels}
                      className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                    >
                      {officialModelsBusy ? t('cfg.setup.fetchingModels') : t('cfg.setup.fetchOfficialModels')}
                    </button>
                    {officialModels && (
                      <span className={cn('text-10', officialModels.length > 0 ? 'text-emerald-400' : 'text-neutral-500')}>
                        {officialModels.length > 0
                          ? t('cfg.setup.officialModelsCount', { n: officialModels.length })
                          : t('cfg.setup.officialModelsEmpty')}
                      </span>
                    )}
                  </div>
                  {officialModelsError && <p className="break-words text-10 text-red-400">{officialModelsError}</p>}
                  {officialModels && officialModels.length > 0 && (
                    <div className="flex max-h-36 flex-wrap gap-1 overflow-y-auto">
                      {officialModels.map((m) => (
                        <span
                          key={m.id}
                          title={m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
                          className="max-w-full truncate rounded bg-neutral-800/70 px-1.5 py-0.5 font-mono text-10 text-neutral-300"
                        >
                          {m.id}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {auth.detail && <p className="text-10 text-neutral-600">{auth.detail}</p>}
              {auth.state === 'pending' && auth.loginCommand && (
                <p className="text-10 leading-relaxed text-neutral-600">
                  {t('cfg.setup.loginHintCmd', { command: auth.loginCommand })}
                </p>
              )}
              {auth.state !== 'ok' && auth.reason && (
                <p className="text-10 leading-relaxed text-neutral-600">{auth.reason}</p>
              )}
            </div>
          )}
        </div>
      )}
      {gw && (
        <div className={cn('rounded-lg border', !officialActive ? 'border-emerald-500/40' : route === 'gateway' ? 'border-edge/[0.14]' : 'border-edge/[0.06]')}>
          <button
            type="button"
            onClick={() => setRoute('gateway')}
            aria-expanded={route === 'gateway'}
            className="flex min-w-0 w-full flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-left"
          >
            {route === 'gateway' ? <ChevronDown className="size-3 shrink-0 text-neutral-600" /> : <ChevronRight className="size-3 shrink-0 text-neutral-600" />}
            <span className="text-11 font-medium text-neutral-200">{t('cfg.setup.gatewaySection')}</span>
            <span className={cn('text-10', gw.state === 'ok' ? 'text-emerald-400' : 'text-neutral-600')}>
              {gw.state === 'ok' ? t('cfg.setup.gatewayOk') : t('cfg.setup.gatewayPending')}
            </span>
            {/* 生效标记：哪条路真在生效（官方条/网关条二选一亮绿边，头行再补一枚 tag） */}
            {!officialActive && (
              <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-10 text-emerald-300">
                {t('cfg.setup.effectiveTag')}
              </span>
            )}
            {/* 继承态（支持覆盖的项目视图：项目没覆盖、全局网关在生效） */}
            {inheritsGlobal && (
              <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-10 text-neutral-400">
                {t('cfg.setup.inheritGlobalTag')}
              </span>
            )}
          </button>
          {route === 'gateway' && (
            <div className="space-y-1 border-t border-edge/[0.06] px-2 py-2">
              {/* 活检测两行（标题下方）：网关可连通 / 网关认证通过（能拉模型列表）——
                  前提 = 当前已激活；缓存优先，点钮才真跑 */}
              {auth?.canCheckGateway && gw.state === 'ok' && (
                <AuthCheckRows state={checkState.gateway} checkedAt={checkedAt.gateway} onRerun={() => runCheck('gateway')} />
              )}
              <GatewayForm gateway={gw} harness={harness} projectId={projectId} onDone={onDone} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
