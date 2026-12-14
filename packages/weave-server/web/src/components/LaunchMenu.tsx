import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ExternalLink,
  Globe,
  Monitor,
  Pencil,
  Play,
  Plus,
  Rocket,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useBackPop } from '@/lib/back-pop';
import { menuPos } from '@/lib/font-scale';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { api, type LaunchStateEntry, type ProjectRow, type SandboxCapabilities } from '@/lib/api';
import { ConfirmDialog } from '@/components/ConfirmDialog';

/**
 * 项目卡「启动进程」弹层（2026-12-10 计划 §5）：portal popover（同终端弹层形态）。
 * 一级 = 条目列表；行内 ⌄ 进二级实例视图（进退模式，同 FilePicker——w-72 摆不下
 * 行内展开，<lg 更稳）。进入终端走 onOpenTerminal 链（launch 实例无 sessionId，
 * overlay 面）；行内按钮常显（触屏不可达——§11 硬约束 2）。
 */

export interface LaunchMenuState {
  project: ProjectRow;
  x: number;
  y: number;
  /** 火箭按钮本体：外点收起的豁免项——点在它上面时收起交给按钮自己的
   *  onClick 做开合切换（termMenu 同款：收窄先关后开的竞态）。 */
  anchor: HTMLElement;
}

/** 进入终端的回调（App 侧 openOverlayPane 链；instanceId 即 pane 去重键）。 */
export type OpenLaunchTerminal = (instanceId: string, label: string) => void;

interface LaunchMenuProps {
  menu: LaunchMenuState;
  entries: LaunchStateEntry[];
  failedEntryIds: Set<string>;
  onRefresh: () => void;
  /** run 成功（instanceId + 条目名）后回调：App 开 pane（web 臂）；external 臂只 toast。 */
  onRunLaunched: (instanceId: string, label: string, target: 'web' | 'external') => void;
  /** 实例行「预览」：开实时画面 pane。 */
  onPreview: (instanceId: string, label: string, transport?: 'webrtc' | 'jpeg', source?: 'browser' | 'desktop') => void;
  /** 打开远程预览选择器。 */
  onRemotePreview: () => void;
  onLocalPreview: () => void;
  onClose: () => void;
}

export function LaunchMenu({ menu, entries, failedEntryIds, onRefresh, onRunLaunched, onPreview, onRemotePreview, onLocalPreview, onClose }: LaunchMenuProps) {
  const t = useT();
  // 二级视图：展开哪个条目的实例账（null = 一级列表）。
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<LaunchStateEntry | 'new' | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LaunchStateEntry | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const expanded = entries.find((e) => e.entry.id === expandedId) ?? null;
  const panelRef = useRef<HTMLDivElement | null>(null);

  useBackPop(!editing && !deleteTarget, () => {
    if (expanded) setExpandedId(null);
    else onClose();
    return true;
  });

  // 点外面 / Esc / 滚动都收（termMenu 同款）——编辑器 / 删除确认开着时只消费
  // 不收（编辑器全屏遮罩有自己的确认流；确认框后面的 pointerdown 不收父菜单，
  // 要收由编辑器遮罩的 requestClose 一并结算）。
  useEffect(() => {
    if (!editing && !deleteTarget) {
      const close = (e: Event): void => {
        if (e instanceof KeyboardEvent) {
          if (e.key === 'Escape') onClose();
          return;
        }
        const target = e.target as Node;
        if (panelRef.current?.contains(target) || menu.anchor.contains(target)) return;
        onClose();
      };
      window.addEventListener('pointerdown', close, true);
      window.addEventListener('scroll', close, { capture: true, passive: true });
      window.addEventListener('keydown', close);
      return () => {
        window.removeEventListener('pointerdown', close, true);
        window.removeEventListener('scroll', close, true);
        window.removeEventListener('keydown', close);
      };
    }
  }, [editing, deleteTarget, onClose, menu.anchor]);

  const run = (state: LaunchStateEntry, overrides: { target?: 'web' | 'external' } = {}): void => {
    if (busyId) return;
    setBusyId(state.entry.id);
    api
      .launchRun(menu.project.id, state.entry.id, overrides)
      .then((r) => {
        onRunLaunched(r.instanceId, state.entry.name, r.target);
        onRefresh();
      })
      .catch(() => {})
      .finally(() => setBusyId(null));
  };

  const stop = (instanceId: string): void => {
    api.launchStop(menu.project.id, instanceId).then(onRefresh).catch(() => {});
  };

  const remove = (state: LaunchStateEntry): void => {
    setBusyId(state.entry.id);
    api
      .launchRemove(menu.project.id, state.entry.id)
      .then(() => {
        onRefresh();
        setDeleteTarget(null);
      })
      .catch(() => {})
      .finally(() => setBusyId(null));
  };

  return (
    <>
      {createPortal(
        <div
          ref={panelRef}
          style={menuPos(menu.x, menu.y, 288, 320)}
          className="fixed z-50 flex max-h-[70vh] w-72 flex-col rounded-lg border border-edge/[0.08] bg-neutral-900 shadow-mac p-1"
        >
          <div className="flex items-center gap-1.5 px-2 pb-1 pt-0.5">
            {expanded ? (
              <button
                type="button"
                aria-label={t('launch.back')}
                onClick={() => setExpandedId(null)}
                className="rounded p-0.5 text-neutral-400 hover:bg-edge/[0.06] hover:text-neutral-200"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
            ) : (
              <Rocket className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
            )}
            <p className="min-w-0 flex-1 truncate text-10 text-neutral-500">
              {expanded ? expanded.entry.name : menu.project.name}
            </p>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={onClose}
              className="rounded p-0.5 text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {expanded ? (
            <InstanceList state={expanded} onEnterTerminal={onRunLaunched} onStop={stop} onPreview={onPreview} />
          ) : (
            <>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {entries.length === 0 && (
                  <p className="px-2 py-3 text-11 text-neutral-500">{t('launch.noEntries')}</p>
                )}
                <ul className="space-y-1 pb-1">
                  {entries.map((state) => (
                    <EntryRow
                      key={state.entry.id}
                      state={state}
                      failed={failedEntryIds.has(state.entry.id)}
                      busy={busyId === state.entry.id}
                      onRun={() => run(state)}
                      onExpand={() => setExpandedId(state.entry.id)}
                      onEdit={() => setEditing(state)}
                      onDelete={() => setDeleteTarget(state)}
                    />
                  ))}
                </ul>
              </div>
              <div className="mt-1 flex shrink-0 gap-1.5">
                <button
                  type="button"
                  onClick={() => setEditing('new')}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-dashed border-edge/[0.16] px-2.5 py-2 text-xs text-neutral-300 transition-colors hover:border-edge/[0.3] hover:bg-edge/[0.06] hover:text-neutral-100"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t('launch.addEntry')}
                </button>
                <button
                  type="button"
                  onClick={onLocalPreview}
                  className="flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-edge/[0.16] px-2.5 py-2 text-xs text-neutral-300 transition-colors hover:border-edge/[0.3] hover:bg-edge/[0.06] hover:text-neutral-100"
                >
                  <Monitor className="h-3.5 w-3.5" />
                  {t('preview.localTitle')}
                </button>
                <button
                  type="button"
                  onClick={onRemotePreview}
                  className="flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-edge/[0.16] px-2.5 py-2 text-xs text-neutral-300 transition-colors hover:border-edge/[0.3] hover:bg-edge/[0.06] hover:text-neutral-100"
                >
                  <Globe className="h-3.5 w-3.5" />
                  {t('preview.remote')}
                </button>
              </div>
            </>
          )}
        </div>,
        document.body,
      )}
      {editing && (
        <LaunchEntryEditor
          projectId={menu.project.id}
          base={editing === 'new' ? null : editing.entry}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            onRefresh();
          }}
        />
      )}
      {deleteTarget && (
        <ConfirmDialog
          open
          title={t('launch.deleteTitle', { name: deleteTarget.entry.name })}
          message={t('launch.deleteMessage')}
          confirmLabel={t('common.delete')}
          onConfirm={() => remove(deleteTarget)}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </>
  );
}

/** 条目级状态点：idle 灰 / starting 蓝 / running 绿脉动 / failed 红。 */
function entryTone(state: LaunchStateEntry): { live: number; tone: string } {
  const live = state.live.length;
  if (live > 0) {
    const anyStarting = state.live.some((r) => r.status !== 'running');
    return {
      live,
      tone: anyStarting
        ? 'bg-blue-400'
        : 'bg-emerald-400 animate-pulse',
    };
  }
  return { live: 0, tone: 'bg-neutral-600' };
}

function EntryRow({
  state,
  failed,
  busy,
  onRun,
  onExpand,
  onEdit,
  onDelete,
}: {
  state: LaunchStateEntry;
  failed: boolean;
  busy: boolean;
  onRun: () => void;
  onExpand: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const { live, tone } = useMemo(() => entryTone(state), [state]);
  return (
    <li>
      <div className="rounded-lg border border-edge/[0.08] bg-edge/[0.02] px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', tone, failed && 'bg-red-400')} />
          <button type="button" onClick={onExpand} className="min-w-0 flex-1 text-left">
            <span className="block truncate text-xs text-neutral-200">{state.entry.name}</span>
            <span className="block truncate text-10 text-neutral-500">{state.entry.command}</span>
          </button>
          {live > 0 && (
            <span className="shrink-0 rounded bg-emerald-900/40 px-1 text-10 text-emerald-300">{live}</span>
          )}
          {state.entry.autostart && (
            <span className="shrink-0 rounded bg-amber-900/40 px-1 text-10 text-amber-300" title={t('launch.autostartBadge')}>
              A
            </span>
          )}
        </div>
        <div className="mt-1 flex items-center gap-1">
          <QuickButton tooltip={t('launch.run')} disabled={busy} onClick={onRun}>
            {busy ? (
              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border border-neutral-400 border-t-transparent" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
          </QuickButton>
          <QuickButton tooltip={t('common.edit')} onClick={onEdit}>
            <Pencil className="h-3.5 w-3.5" />
          </QuickButton>
          <span className="flex-1" />
          <QuickButton danger tooltip={t('common.delete')} onClick={onDelete}>
            <Trash2 className="h-3.5 w-3.5" />
          </QuickButton>
        </div>
      </div>
    </li>
  );
}

function InstanceList({
  state,
  onEnterTerminal,
  onStop,
  onPreview,
}: {
  state: LaunchStateEntry;
  onEnterTerminal: (instanceId: string, label: string, target: 'web' | 'external') => void;
  onStop: (instanceId: string) => void;
  onPreview: (instanceId: string, label: string, transport?: 'webrtc' | 'jpeg', source?: 'browser' | 'desktop') => void;
}) {
  const t = useT();
  if (state.history.length === 0) {
    return <p className="px-2 py-3 text-11 text-neutral-500">{t('launch.noInstances')}</p>;
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <ul className="space-y-1 pb-1">
        {state.history.map((inst, idx) => {
          const live = inst.status === 'running' || inst.status === 'starting' || inst.status === 'created';
          const external = inst.status === 'launched';
          return (
            <li key={inst.id}>
              <div className="rounded-lg border border-edge/[0.08] bg-edge/[0.02] px-2 py-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      live ? 'animate-pulse bg-emerald-400' : external ? 'bg-sky-400' : 'bg-neutral-600',
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
                    #{idx + 1} · {inst.id}
                  </span>
                  <span className="shrink-0 text-10 text-neutral-500">
                    {external
                      ? t('launch.statusLaunched')
                      : live
                        ? t('launch.statusRunning')
                        : inst.status === 'exited'
                          ? t('launch.statusExited', { code: inst.exitCode ?? 0 })
                          : inst.status}
                  </span>
                </div>
                {inst.errorMessage && (
                  <p className="mt-0.5 truncate text-10 text-red-300">{inst.errorMessage}</p>
                )}
                <div className="mt-1 flex items-center gap-1">
                  {external ? (
                    <QuickButton tooltip={t('launch.openExternal')} onClick={() => onEnterTerminal(inst.id, `#${idx + 1}`, 'external')}>
                      <ExternalLink className="h-3.5 w-3.5" />
                    </QuickButton>
                  ) : (
                    <QuickButton
                      tooltip={live ? t('launch.enterTerminal') : t('launch.viewExit')}
                      onClick={() => onEnterTerminal(inst.id, `#${idx + 1}`, 'web')}
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </QuickButton>
                  )}
                  {live && (
                    <QuickButton
                      tooltip={
                        inst.preview.available
                          ? t('launch.preview')
                          : inst.preview.reason === 'no-process'
                            ? t('launch.previewNoProcess')
                            : inst.preview.reason === 'no-browser'
                              ? t('launch.previewNoBrowser')
                              : t('launch.previewNoWindowCapture')
                      }
                      disabled={!inst.preview.available}
                      onClick={() => onPreview(inst.id, `#${idx + 1}`, inst.preview.transport, inst.preview.source)}
                    >
                      <Monitor className="h-3.5 w-3.5" />
                    </QuickButton>
                  )}
                  <span className="flex-1" />
                  {live && (
                    <QuickButton danger tooltip={t('launch.stop')} onClick={() => onStop(inst.id)}>
                      <Square className="h-3.5 w-3.5" />
                    </QuickButton>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** strict 数值表单初值（编辑器用 GiB / % 全机两个友好单位；存盘换算回字节/万分比）。 */
function memOf(base: LaunchStateEntry['entry'] | null): string {
  return base?.sandboxLimits?.memoryBytes
    ? String(Math.round((base.sandboxLimits.memoryBytes / (1024 ** 3)) * 10) / 10)
    : '1';
}

function cpuOf(base: LaunchStateEntry['entry'] | null): string {
  return base?.sandboxLimits?.cpuRate ? String(base.sandboxLimits.cpuRate / 100) : '25';
}

export function LaunchEntryEditor({
  projectId,
  base,
  onClose,
  onSaved,
}: {
  projectId: number;
  base: LaunchStateEntry['entry'] | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(base?.name ?? '');
  const [command, setCommand] = useState(base?.command ?? '');
  const [cwd, setCwd] = useState(base?.cwd ?? '.');
  const [target, setTarget] = useState<'web' | 'external'>(base?.target ?? 'web');
  const [autostart, setAutostart] = useState(base?.autostart ?? false);
  const [sandbox, setSandbox] = useState<'none' | 'light' | 'strict'>(base?.sandbox ?? 'none');
  const [previewUrl, setPreviewUrl] = useState(base?.previewUrl ?? '');
  // strict 数值（编辑器用 GiB / % 全机两个友好单位；存盘换算回字节 / 万分比）
  const [memGiB, setMemGiB] = useState(memOf(base));
  const [cpuPercent, setCpuPercent] = useState(cpuOf(base));
  const [sandboxCaps, setSandboxCaps] = useState<SandboxCapabilities | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = name.trim() !== '' && command.trim() !== '';
  const [closeConfirm, setCloseConfirm] = useState(false);
  const requestClose = (): void => {
    if (!busy) setCloseConfirm(true);
  };
  const editorRef = useRef<HTMLDivElement | null>(null);
  useBackPop(!closeConfirm, () => {
    requestClose();
    return false;
  });
  useEffect(() => {
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // 下拉列表优先消费 Esc；关闭确认显示时只取消确认，不丢表单。
      if (editorRef.current?.querySelector('[aria-haspopup="listbox"][aria-expanded="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (closeConfirm) setCloseConfirm(false);
      else if (!busy) setCloseConfirm(true);
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [busy, closeConfirm]);

  useEffect(() => {
    let alive = true;
    api
      .launchSandboxCapabilities(projectId)
      .then((caps) => {
        if (alive) setSandboxCaps(caps);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectId]);

  // 探测不可用的档照常列出（hint 摆原因、选中不落）——原生 select 的 disabled
  // option 同义，用户看得到「这档为什么点不了」。
  const targetOptions: ComboboxOption[] = [
    { value: 'web', label: t('launch.targetWeb') },
    { value: 'external', label: t('launch.targetExternal') },
  ];
  const sandboxOptions: ComboboxOption[] = [
    { value: 'none', label: t('launch.sandboxNone') },
    ...(sandboxCaps == null || sandboxCaps.light
      ? [{ value: 'light', label: t('launch.sandboxLight') }]
      : [{ value: 'light', label: t('launch.sandboxLight'), hint: sandboxCaps.reasons.light ?? '' }]),
    ...(sandboxCaps == null || sandboxCaps.strict
      ? [{ value: 'strict', label: t('launch.sandboxStrict') }]
      : [{ value: 'strict', label: t('launch.sandboxStrict'), hint: sandboxCaps.reasons.strict ?? '' }]),
  ];

  const save = (): void => {
    if (!valid || busy) return;
    setBusy(true);
    const mem = Number.parseFloat(memGiB);
    const cpu = Number.parseFloat(cpuPercent);
    const body = {
      name: name.trim(),
      command: command.trim(),
      cwd: cwd.trim() || '.',
      target,
      autostart: target === 'web' && autostart,
      sandbox,
      previewUrl: previewUrl.trim(),
      ...(sandbox === 'strict'
        ? {
            sandboxLimits: {
              ...(Number.isFinite(mem) && mem > 0 ? { memoryBytes: Math.round(mem * 1024 ** 3) } : {}),
              ...(Number.isFinite(cpu) && cpu > 0 ? { cpuRate: Math.round(cpu * 100) } : {}),
            },
          }
        : {}),
    };
    const call = base ? api.launchUpdate(projectId, base.id, body) : api.launchCreate(projectId, body);
    call.then(onSaved).catch(() => {}).finally(() => setBusy(false));
  };

  // portal 到 body：左栏容器带 zoom/transform，原地渲染的 fixed 会被劫持成相对该容器定位
  return createPortal(
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onPointerDown={(e) => e.target === e.currentTarget && requestClose()}>
        <div ref={editorRef} className="w-full max-w-sm rounded-xl border border-edge/[0.1] bg-neutral-900 p-4 shadow-mac">
          <p className="mb-3 text-sm font-medium text-neutral-100">
            {base ? t('launch.editTitle', { name: base.name }) : t('launch.newTitle')}
          </p>
          <div className="space-y-2.5">
            <label className="block">
              <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldName')}</span>
              <Input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full bg-neutral-800 px-2.5 py-1.5"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldCommand')}</span>
              <Input
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="pnpm dev"
                className="w-full bg-neutral-800 px-2.5 py-1.5 font-mono"
              />
            </label>
            <div className="flex gap-2">
              <label className="block flex-1">
                <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldTarget')}</span>
                <Combobox
                  value={target}
                  onChange={(v) => setTarget(v as 'web' | 'external')}
                  options={targetOptions}
                  className="w-full bg-neutral-800"
                  align="end"
                />
              </label>
              <label className="block flex-1">
                <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldSandbox')}</span>
                <Combobox
                  value={sandbox}
                  onChange={(v) => {
                    if (v === 'light' && sandboxCaps != null && !sandboxCaps.light) return;
                    if (v === 'strict' && sandboxCaps != null && !sandboxCaps.strict) return;
                    setSandbox(v as 'none' | 'light' | 'strict');
                  }}
                  options={sandboxOptions}
                  className="w-full bg-neutral-800"
                  align="end"
                />
              </label>
            </div>
            <label className="block">
              <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldCwd')}</span>
              <Input
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                className="w-full bg-neutral-800 px-2.5 py-1.5 font-mono"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldPreviewUrl')}</span>
              <Input
                value={previewUrl}
                onChange={(e) => setPreviewUrl(e.target.value)}
                placeholder="http://127.0.0.1:7333"
                className="w-full bg-neutral-800 px-2.5 py-1.5 font-mono"
              />
            </label>
            {sandbox === 'strict' && (
              <div className="flex gap-2">
                <label className="block flex-1">
                  <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldMemCap')}</span>
                  <div className="flex items-center gap-1">
                    <Input
                      value={memGiB}
                      onChange={(e) => setMemGiB(e.target.value)}
                      inputMode="decimal"
                      className="w-full bg-neutral-800 px-2 py-1.5"
                    />
                    <span className="shrink-0 text-10 text-neutral-500">GiB</span>
                  </div>
                </label>
                <label className="block flex-1">
                  <span className="mb-1 block text-11 text-neutral-400">{t('launch.fieldCpuCap')}</span>
                  <div className="flex items-center gap-1">
                    <Input
                      value={cpuPercent}
                      onChange={(e) => setCpuPercent(e.target.value)}
                      inputMode="decimal"
                      className="w-full bg-neutral-800 px-2 py-1.5"
                    />
                    <span className="shrink-0 text-10 text-neutral-500">%</span>
                  </div>
                </label>
              </div>
            )}
            <label className={cn('flex items-center gap-2', target === 'external' && 'opacity-50')}>
              <Switch
                checked={autostart && target === 'web'}
                disabled={target === 'external'}
                onChange={setAutostart}
              />
              <span className="text-11 text-neutral-300">
                {t('launch.fieldAutostart')}
                {target === 'external' && <span className="ml-1 text-neutral-500">({t('launch.autostartExternalHint')})</span>}
              </span>
            </label>
            <p className="text-10 text-neutral-500">{t('launch.sandboxHint')}</p>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={requestClose}
              className="rounded-lg px-3 py-1.5 text-xs text-neutral-300 hover:bg-edge/[0.06]"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={!valid || busy}
              onClick={save}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white transition-colors hover:bg-blue-500 disabled:opacity-50"
            >
              {t('common.save')}
            </button>
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={closeConfirm}
        title={t('launch.closeDirtyTitle')}
        message={t('launch.closeDirtyMessage')}
        confirmLabel={t('launch.closeDirtyDiscard')}
        onConfirm={() => {
          setCloseConfirm(false);
          onClose();
        }}
        onClose={() => setCloseConfirm(false)}
      />
    </>,
    document.body,
  );
}

/** 行内图标按钮（ProjectList 的 QuickButton 同形；不跨文件导出避免改动既有结构）。 */
function QuickButton({
  tooltip,
  onClick,
  danger,
  disabled,
  children,
}: {
  tooltip: string;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  danger?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip label={tooltip}>
      <button
        type="button"
        aria-label={tooltip}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onClick(e);
        }}
        className={cn(
          'pointer-events-auto [&_svg]:pointer-events-none inline-flex h-5 w-5 items-center justify-center rounded border border-edge/[0.08] bg-edge/[0.02] transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08]',
          danger
            ? 'text-red-400 hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-300'
            : 'text-neutral-400 hover:text-neutral-100',
          disabled && 'cursor-not-allowed opacity-60',
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}
