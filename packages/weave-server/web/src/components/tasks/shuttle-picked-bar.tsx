import { X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import type { ShuttlePickedProject, ShuttlePickedSession } from './session-shuttle-model';

/** 已选条：所有已选项逐枚成胶囊（项目蓝 / 会话紫同行色），悬停浮现移除 X。 */
export function ShuttlePickedBar({
  pickedProjects,
  picked,
  onRemoveProject,
  onRemoveSession,
}: {
  pickedProjects: readonly ShuttlePickedProject[];
  picked: readonly ShuttlePickedSession[];
  onRemoveProject: (projectId: number) => void;
  onRemoveSession: (sessionId: string) => void;
}) {
  const t = useT();
  if (pickedProjects.length === 0 && picked.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-edge/[0.06] px-3 py-1.5">
      {pickedProjects.map((p) => (
        <span
          key={`p${p.projectId}`}
          className="group flex items-center gap-1 rounded-full border border-cyan-400/40 bg-cyan-500/15 py-0.5 pl-2 pr-1 text-10 text-cyan-200"
        >
          <span className="max-w-40 truncate">{p.name}</span>
          <button
            type="button"
            aria-label={t('tasks.sessionPickerRemove')}
            onClick={() => onRemoveProject(p.projectId)}
            className="hover-reveal rounded-full text-cyan-300/60 opacity-0 transition-opacity group-hover:opacity-100 hover:text-cyan-100"
          >
            <X className="h-2.5 w-2.5" strokeWidth={3} />
          </button>
        </span>
      ))}
      {picked.map((p) => (
        <span
          key={p.sessionId}
          className="group flex items-center gap-1 rounded-full border border-violet-400/40 bg-violet-500/15 py-0.5 pl-2 pr-1 text-10 text-violet-200"
        >
          <span className="max-w-40 truncate" title={p.project ? `${p.project} · ${p.name}` : p.name}>{p.name}</span>
          <button
            type="button"
            aria-label={t('tasks.sessionPickerRemove')}
            onClick={() => onRemoveSession(p.sessionId)}
            className="hover-reveal rounded-full text-violet-300/60 opacity-0 transition-opacity group-hover:opacity-100 hover:text-violet-100"
          >
            <X className="h-2.5 w-2.5" strokeWidth={3} />
          </button>
        </span>
      ))}
    </div>
  );
}
