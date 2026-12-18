import { useState } from 'react';
import { Input } from '@/components/ui/input';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import type { AssetAgent, SegmentKey, StatuslineColor } from '@/lib/api';
import { buildPreviewItems } from '@/lib/statusline-preview';
import { useStatuslineVocabulary } from '@/lib/statusline-vocabulary';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { FieldHint } from '@/components/ui/field-hint';
import { NumberStepper } from '@/components/ui/number-stepper';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentBadge } from '@/components/AgentBadge';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { ColorPicker, GlyphPicker } from './statusline/StatuslinePickers';
import { PowerlineRow } from './statusline/PowerlineRow';
import { CapsuleRow } from './statusline/StatuslineCapsules';
import { SegmentModal } from './statusline/SegmentModal';
import { useStatuslineConfig } from './statusline/use-statusline-config';
import {
  ALIGNS,
  DEFAULT_END_CAP,
  DEFAULT_JOIN,
  DEFAULT_START_CAP,
  END_CAP_PRESETS,
  JOIN_PRESETS,
  START_CAP_PRESETS,
} from './statusline/statusline-model';

export { PowerlineRow } from './statusline/PowerlineRow';

export function StatuslinePanel({
  projectId,
  initialTab = 'project',
  harness,
}: {
  projectId: number;
  /** Which config this panel edits: the project's own, or the global template.
   * Fixed at mount — the Level-1 nav (project vs global pseudo-project) already
   * owns this choice and remounts the panel via key, so no in-panel switch. */
  initialTab?: 'project' | 'global';
  /** Whose statusline this panel edits (the resource tab that mounted it). */
  harness?: AssetAgent;
}) {
  const t = useT();
  const vocabulary = useStatuslineVocabulary();
  const {
    isGlobal,
    config,
    statusError,
    saveState,
    error,
    resetArmed,
    confirmSwitch,
    setConfirmSwitch,
    restoreFactory,
    persist,
    adoptGlobal,
    update,
    patch,
    addRow,
    removeRow,
    placeKeyInLine,
    switchKeyInLine,
    unplaceFromLine,
    handleDragEnd,
    lastDragEnd,
  } = useStatuslineConfig({ projectId, initialTab, harness });
  // Which capsule's edit modal is open (key === null means "adding").
  const [editing, setEditing] = useState<{ line: number; key: SegmentKey | null } | null>(null);
  // Whole-panel collapse — the header row toggles the entire statusline config block.
  const [open, setOpen] = useState(true);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
  );

  if (!config || !vocabulary) {
    return (
      <p className="text-xs text-neutral-500">
        {error ?? (statusError ? String(statusError) : t('common.loading'))}
      </p>
    );
  }

  const editable = isGlobal || config.source === 'custom';

  // Mirrors the generator's logoItem: always present, version stamped on.
  const logo = {
    text: `${config.logoText} v${vocabulary.version}`,
    fg: config.logoColor,
    bold: true,
    bg: null as StatuslineColor | null,
    merge: false,
  };

  return (
    <Card className={cn('flex flex-col', open && 'h-[600px] overflow-hidden')}>
      <CardHeader className="shrink-0 items-center">
        <Tooltip label={open ? t('common.collapse') : t('common.expand')} side="top">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="flex items-center gap-2 text-left"
          >
            {open ? (
              <ChevronDown className="h-4 w-4 text-neutral-500" />
            ) : (
              <ChevronRight className="h-4 w-4 text-neutral-500" />
            )}
            <CardTitle>{t('statusline.title')}</CardTitle>
            {harness && <AgentBadge agent={harness} />}
            <Tooltip label={t('statusline.tuiHint')}>
              <span className="rounded-full bg-emerald-900/40 px-1.5 py-0.5 text-10 text-emerald-300">
                {t('statusline.tuiBadge')}
              </span>
            </Tooltip>
          </button>
        </Tooltip>
        <div className="ml-auto flex items-center gap-2 text-xs">
          <span className="rounded-full bg-neutral-800 px-2 py-0.5 text-neutral-400">
            {isGlobal ? t('statusline.scopeGlobal') : t('statusline.scopeProject')}
          </span>
          {isGlobal && (
            <Tooltip label={t('statusline.resetHint')} side="top">
              <button
                onClick={() => void restoreFactory()}
                className={cn(
                  'rounded px-2 py-1 transition-colors',
                  resetArmed
                    ? 'bg-red-900/60 text-red-200 ring-1 ring-red-500/60'
                    : 'bg-neutral-800 text-neutral-400 hover:bg-neutral-700 hover:text-neutral-200',
                )}
              >
                {resetArmed ? t('statusline.resetConfirm') : t('statusline.reset')}
              </button>
            </Tooltip>
          )}
          <button
            onClick={() => void persist()}
            disabled={saveState === 'saving'}
            className={cn(
              'rounded px-2 py-1 disabled:opacity-40',
              saveState === 'saved'
                ? 'bg-emerald-900/40 text-emerald-300'
                : saveState === 'error'
                  ? 'bg-red-900/40 text-red-300'
                  : 'bg-blue-900/40 text-blue-300',
            )}
          >
            {saveState === 'saving'
              ? t('common.saving')
              : saveState === 'saved'
                ? t('statusline.saved')
                : saveState === 'error'
                  ? t('statusline.retry')
                  : t('common.save')}
          </button>
        </div>
      </CardHeader>
      {open && (
      <>
        {/* The preview is pinned under the header; everything below it
            scrolls inside the card's fixed height. */}
        <div className="shrink-0 border-b border-edge/[0.06] p-3">
          {/* live preview — one block per row, powerline blocks when enabled */}
          <div className="nerd-font rounded-md bg-neutral-950 border border-edge/[0.06] px-3 py-2 text-xs text-neutral-300 whitespace-pre overflow-x-auto">
            {config.lines.map((row, i) => {
              const items = buildPreviewItems(config, row, vocabulary);
              if (i === 0 && logo) items.unshift(logo);
              return (
                <div key={i}>
                  {i > 0 && <div className="text-neutral-600">────────────────────────────</div>}
                  {items.length ? (
                    <PowerlineRow items={items} config={config} />
                  ) : (
                    <span className="text-neutral-600">{t('statusline.emptyRow')}</span>
                  )}
                </div>
              );
            })}
            <span className="text-neutral-600 text-10">{t('statusline.preview')}</span>
          </div>
        </div>
        <CardContent className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {error && <p className="text-red-400 text-xs">{error}</p>}

          {/* source status row (project view only — global view edits the template directly) */}
          {!isGlobal && (
            <div className="flex items-center gap-2 rounded-md border border-edge/[0.06] bg-neutral-900/60 px-2 py-1.5 text-xs">
              {config.source === 'global' ? (
                <>
                  <span className="rounded-full bg-blue-900/50 px-2 py-0.5 text-blue-300">
                    {t('statusline.followingGlobal')}
                  </span>
                  <span className="text-neutral-600">{t('statusline.editsDisabled')}</span>
                  <button
                    onClick={adoptGlobal}
                    className="ml-auto shrink-0 rounded bg-blue-900/40 px-2 py-0.5 text-blue-300 hover:bg-blue-900/60"
                  >
                    {t('statusline.customizeLocally')}
                  </button>
                </>
              ) : (
                <>
                  <span className="rounded-full bg-amber-900/50 px-2 py-0.5 text-amber-300">
                    {t('statusline.localCustom')}
                  </span>
                  <span className="text-neutral-600">{t('statusline.ownConfig')}</span>
                  <Tooltip label={t('statusline.followHint')} className="ml-auto shrink-0">
                    <button
                      onClick={() => {
                        if (confirmSwitch !== 'follow') {
                          setConfirmSwitch('follow');
                          return;
                        }
                        setConfirmSwitch(null);
                        patch({ source: 'global' });
                      }}
                      className={cn(
                        'shrink-0 rounded px-2 py-0.5 transition-colors',
                        confirmSwitch === 'follow'
                          ? 'bg-red-900/60 text-red-200 ring-1 ring-red-500/60'
                          : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700',
                      )}
                    >
                      {confirmSwitch === 'follow' ? t('statusline.followConfirm') : t('statusline.follow')}
                    </button>
                  </Tooltip>
                  <Tooltip label={t('statusline.syncHint')}>
                    <button
                      onClick={() => {
                        if (confirmSwitch !== 'sync') {
                          setConfirmSwitch('sync');
                          return;
                        }
                        setConfirmSwitch(null);
                        adoptGlobal();
                      }}
                      className={cn(
                        'shrink-0 rounded px-2 py-0.5 transition-colors',
                        confirmSwitch === 'sync'
                          ? 'bg-red-900/60 text-red-200 ring-1 ring-red-500/60'
                          : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700',
                      )}
                    >
                      {confirmSwitch === 'sync' ? t('statusline.syncConfirm') : t('statusline.sync')}
                    </button>
                  </Tooltip>
                </>
              )}
            </div>
          )}

          {/* align + powerline + logo + refresh */}
          <div className="flex items-center gap-2 text-xs text-neutral-400 flex-wrap">
            <span className="w-12">{t('statusline.alignLabel')}</span>
            {ALIGNS.map((a) => (
              <button
                key={a.key}
                onClick={() => patch({ align: a.key })}
                disabled={!editable}
                className={cn(
                  'rounded px-2 py-0.5 disabled:opacity-30',
                  config.align === a.key ? 'bg-neutral-800 text-neutral-100' : 'text-neutral-400 hover:text-neutral-200',
                )}
              >
                {t(a.labelKey)}
              </button>
            ))}
            <span className="text-neutral-600">|</span>
            <label className="flex items-center gap-1.5">
              {t('statusline.refresh')}
              <NumberStepper
                value={config.refreshInterval}
                min={1}
                disabled={!editable}
                onChange={(v) => patch({ refreshInterval: v })}
                title={t('statusline.refresh')}
              />
              <span className="text-neutral-600">s</span>
              <span className="text-neutral-600 text-10">{t('statusline.refreshNote')}</span>
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs text-neutral-400">
            <input
              type="checkbox"
              checked={config.powerline.enabled}
              disabled={!editable}
              onChange={(e) =>
                patch({ powerline: { ...config.powerline, enabled: e.target.checked } })
              }
            />
            {t('statusline.powerlineStyle')}
            <FieldHint>{t('statusline.powerlineHint')}</FieldHint>
          </label>

          {/* powerline glyphs — Nerd-Font separator between blocks and row caps */}
          {config.powerline.enabled && (
            <div className="flex items-center gap-4 text-xs text-neutral-400 flex-wrap pl-6">
              <GlyphPicker
                label={t('statusline.glyphSeparator')}
                value={config.powerline.separator}
                fallback={DEFAULT_JOIN}
                presets={JOIN_PRESETS}
                editable={editable}
                onChange={(v) =>
                  patch({ powerline: { ...config.powerline, separator: v } })
                }
              />
              <GlyphPicker
                label={t('statusline.glyphStartCap')}
                value={config.powerline.startCap}
                fallback={DEFAULT_START_CAP}
                presets={START_CAP_PRESETS}
                editable={editable}
                allowNone
                onChange={(v) => patch({ powerline: { ...config.powerline, startCap: v } })}
              />
              <GlyphPicker
                label={t('statusline.glyphEndCap')}
                value={config.powerline.endCap}
                fallback={DEFAULT_END_CAP}
                presets={END_CAP_PRESETS}
                editable={editable}
                allowNone
                onChange={(v) => patch({ powerline: { ...config.powerline, endCap: v } })}
              />
              <FieldHint>{t('statusline.nerdFontHint')}</FieldHint>
            </div>
          )}
          <label className="flex items-center gap-2 text-xs text-neutral-400">
            {t('statusline.logo')}
            <FieldHint>{t('statusline.logoHint')}</FieldHint>
            {/* The badge is fixed (text and visibility are not user settings);
                only its colour below is configurable. */}
            <span className="rounded bg-neutral-900 px-2 py-0.5 font-mono text-neutral-300">
              {config.logoText} v{vocabulary.version}
            </span>
            <div className="flex gap-1">
              <ColorPicker
                value={config.logoColor}
                editable={editable}
                onChange={(c) => patch({ logoColor: c })}
              />
            </div>
          </label>

          <label className="flex items-center gap-2 text-xs text-neutral-400">
            {t('statusline.separator')}
            <FieldHint>{t('statusline.separatorHint')}</FieldHint>
            <Input
              value={config.separator}
              disabled={!editable}
              onChange={(e) => patch({ separator: e.target.value })}
              className="nerd-font bg-neutral-900 rounded px-2 py-0.5 w-20 disabled:opacity-40"
            />
          </label>

          {/* bar + label separator — global, because a statusline reads as one design */}
          <div className="flex items-center gap-3 text-xs text-neutral-400">
            <label className="flex items-center gap-2">
              {t('statusline.bar')}
              <NumberStepper
                value={config.bar.cells}
                min={1}
                max={40}
                disabled={!editable}
                onChange={(v) => patch({ bar: { ...config.bar, cells: v } })}
                title={t('statusline.barCellsHint')}
              />
            </label>
            <label className="flex items-center gap-2">
              {t('statusline.fill')}
              <Input
                value={config.bar.fill}
                disabled={!editable}
                onChange={(e) => patch({ bar: { ...config.bar, fill: e.target.value } })}
                className="bg-neutral-900 rounded px-2 py-0.5 font-mono w-10 text-center disabled:opacity-40"
              />
            </label>
            <label className="flex items-center gap-2">
              {t('statusline.emptyChar')}
              <Input
                value={config.bar.empty}
                disabled={!editable}
                onChange={(e) => patch({ bar: { ...config.bar, empty: e.target.value } })}
                className="bg-neutral-900 rounded px-2 py-0.5 font-mono w-10 text-center disabled:opacity-40"
              />
            </label>
            <label className="flex items-center gap-2">
              {t('statusline.labelSep')}
              <Tooltip label={t('statusline.labelSepHint')}>
                <Input
                  value={config.labelSeparator}
                  disabled={!editable}
                  onChange={(e) => patch({ labelSeparator: e.target.value })}
                  className="bg-neutral-900 rounded px-2 py-0.5 font-mono w-14 disabled:opacity-40"
                />
              </Tooltip>
            </label>
          </div>

          {/* lines — preview-styled capsules; click to edit, drag within/across
              rows, + pill appends a block (type tags in the modal pick/move it) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-11 text-neutral-500 uppercase tracking-wide">
                {t('statusline.lines')}
              </p>
              <button
                onClick={addRow}
                disabled={!editable}
                className="text-11 rounded bg-neutral-800 px-2 py-0.5 text-neutral-300 hover:bg-neutral-700 disabled:opacity-30"
              >
                {t('statusline.addRow')}
              </button>
            </div>
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
              {config.lines.map((row, li) => (
                <CapsuleRow
                  key={li}
                  li={li}
                  row={row}
                  linesLen={config.lines.length}
                  editable={editable}
                  config={config}
                  lastDragEnd={lastDragEnd}
                  onRemoveRow={removeRow}
                  onOpen={(line, key) => setEditing({ line, key })}
                  onAdd={(line) => setEditing({ line, key: null })}
                />
              ))}
            </DndContext>
            {editing && (
              <SegmentModal
                editing={editing}
                config={config}
                placedIn={(k) => config.lines.findIndex((r) => r.includes(k))}
                onPick={(k) => {
                  if (editing.key === null) {
                    placeKeyInLine(editing.line, k);
                  } else if (editing.key !== k) {
                    switchKeyInLine(editing.line, editing.key, k);
                  }
                  setEditing({ line: editing.line, key: k });
                }}
                onPatch={update}
                onUnplace={() => {
                  if (editing.key) unplaceFromLine(editing.line, editing.key);
                  setEditing(null);
                }}
                onClose={() => setEditing(null)}
              />
            )}
          </div>
        </CardContent>
      </>
      )}
    </Card>
  );
}
