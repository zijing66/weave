import type { RefObject } from 'react';
import { Check, Folder, Globe } from 'lucide-react';
import type { FederatedPeerBucket } from './federation-buckets';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import {
  shuttleFocusBar,
  shuttleRowClass,
  type ShuttleGroup,
  type ShuttlePickedProject,
} from './session-shuttle-model';

/** 左栏：项目桶 + 联邦 peer 段（桌面两栏的左栏；窄屏项目屏）。 */
export function ShuttleProjectList({
  listRef,
  groups,
  federatedPeers,
  projIdx,
  peerIdx,
  focusCol,
  isDesktop,
  pickedProjects,
  superagentTitle,
  canPickProject,
  onMouseMove,
  onHoverProject,
  onPickProject,
  onDoublePickProject,
  onHoverPeer,
  onPickPeer,
  onToggleProjectPicked,
}: {
  listRef: RefObject<HTMLUListElement | null>;
  groups: readonly ShuttleGroup[];
  federatedPeers?: ReadonlyArray<FederatedPeerBucket>;
  projIdx: number;
  peerIdx: number | null;
  focusCol: 'projects' | 'sessions';
  isDesktop: boolean;
  pickedProjects: readonly ShuttlePickedProject[];
  superagentTitle?: boolean;
  canPickProject: boolean;
  onMouseMove: () => void;
  onHoverProject: (i: number) => void;
  onPickProject: (i: number) => void;
  onDoublePickProject: (i: number) => void;
  onHoverPeer: (pi: number) => void;
  onPickPeer: (pi: number) => void;
  onToggleProjectPicked: (group: ShuttleGroup, i: number) => void;
}) {
  const t = useT();
  return (
    <ul
      ref={listRef}
      role="listbox"
      aria-label={t('orch.filterProject')}
      onMouseMove={onMouseMove}
      className={cn(
        'shrink-0 overflow-y-auto overscroll-contain py-1',
        isDesktop ? 'w-44 border-r border-edge/[0.06]' : 'min-h-0 w-full',
      )}
    >
      {groups.map((g, i) => {
        const projPicked = pickedProjects.some((p) => p.projectId === g.projectId);
        return (
          <li key={g.projectId ?? 'none'} className="relative">
            <button
              type="button"
              role="option"
              aria-selected={i === projIdx}
              onMouseEnter={() => onHoverProject(i)}
              onClick={() => onPickProject(i)}
              onDoubleClick={() => onDoublePickProject(i)}
              className={cn(
                'flex w-full items-center gap-1.5 py-1 pl-2.5 pr-2.5 text-left text-xs transition-colors',
                i === projIdx
                  ? shuttleRowClass(focusCol === 'projects', 'project')
                  : 'text-neutral-300 hover:bg-edge/[0.04]',
              )}
            >
              {i === projIdx && focusCol === 'projects' && (
                <span
                  aria-hidden
                  className={cn('absolute inset-y-0 left-0 w-[3px] rounded-full', shuttleFocusBar('project'))}
                />
              )}
              <Folder className="h-3.5 w-3.5 shrink-0 text-cyan-300/80" />
              <span className="min-w-0 flex-1 truncate">{g.name}</span>
              <span className="shrink-0 text-10 tabular-nums text-neutral-600">{g.rows.length}</span>
              {/* checkbox 勾选（2026-11-15 用户裁决：移动端点不到 Space，勾选
                  手势统一成 checkbox——点行其余部分行为不变（下钻），多选键序
                  （Space/Enter 整批落定）照旧。2026-11-16 用户裁决：只有
                  superagent 会话能勾项目（其他项目的会话只选会话）——总闸 =
                  superagentTitle（发起引用的会话属谁），不按项目行分流。 */}
              {superagentTitle && canPickProject && g.projectId != null && (
                <span
                  role="checkbox"
                  aria-checked={projPicked}
                  aria-label={t('tasks.sessionPickerCheck')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleProjectPicked(g, i);
                  }}
                  className={cn(
                    'shrink-0 rounded-[3px] border p-px transition-colors',
                    projPicked
                      ? 'border-cyan-400 bg-cyan-500/80 text-white'
                      : 'border-neutral-600 text-transparent hover:border-cyan-400/70',
                  )}
                >
                  <Check className="h-2.5 w-2.5" strokeWidth={3.5} />
                </span>
              )}
            </button>
          </li>
        );
      })}
      {/* 联邦 peer 段：分隔行 + 每 peer 一行（下钻看对端会话；离线灰置）。 */}
      {(federatedPeers?.length ?? 0) > 0 && (
        <li aria-hidden className="px-2.5 pb-0.5 pt-2 text-10 uppercase tracking-wide text-neutral-600">
          {t('tasks.sessionPickerFederated')}
        </li>
      )}
      {(federatedPeers ?? []).map((p, pi) => (
        <li key={p.peerId} className="relative">
          <button
            type="button"
            role="option"
            aria-selected={peerIdx === pi}
            onMouseEnter={() => onHoverPeer(pi)}
            onClick={() => onPickPeer(pi)}
            className={cn(
              'flex w-full items-center gap-1.5 py-1 pl-2.5 pr-2.5 text-left text-xs transition-colors',
              peerIdx === pi
                ? shuttleRowClass(focusCol === 'projects', 'project')
                : 'text-neutral-300 hover:bg-edge/[0.04]',
              !p.online && 'opacity-60',
            )}
          >
            {peerIdx === pi && focusCol === 'projects' && (
              <span
                aria-hidden
                className={cn('absolute inset-y-0 left-0 w-[3px] rounded-full', shuttleFocusBar('project'))}
              />
            )}
            <Globe className={cn('h-3.5 w-3.5 shrink-0', p.online ? 'text-cyan-300/80' : 'text-neutral-600')} />
            <span className="min-w-0 flex-1 truncate">{p.peerName}</span>
            <span className="shrink-0 text-10 tabular-nums text-neutral-600">{p.sessions.length}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
