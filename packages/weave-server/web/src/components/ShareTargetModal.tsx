import { useEffect, useMemo, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import type { ProjectRow, SessionRow } from '@/lib/api';
import { useToast } from '@/components/Toast';
import { Dialog } from '@/components/ui/dialog';
import { SessionShuttlePicker } from '@/components/tasks/SessionShuttlePicker';
import type { SessionStatus } from '@/components/tasks/session-status';
import {
  deleteShareTarget,
  readShareTarget,
  shareTargetErrorFromLocation,
  shareTargetIdFromLocation,
  type ShareTargetPayload,
} from '@/lib/share-target';

function activeShareSessions(sessions: SessionRow[] | null, projects: ProjectRow[]): SessionRow[] {
  const activeProjects = new Set(
    projects.filter((p) => !p.hidden && !p.archivedAt).map((p) => p.id),
  );
  return (sessions ?? []).filter(
    (s) => s.projectId != null && activeProjects.has(s.projectId),
  );
}

/**
 * 系统分享目标落地页：从 Cache 读 Service Worker 暂存的分享文件，弹出会话
 * 选择器；选定后把文件交给该会话输入框，关闭则丢弃本次分享。
 */
export function ShareTargetModal({
  sessions,
  projects,
  statuses,
  onPick,
  onClose,
}: {
  sessions: SessionRow[] | null;
  projects: ProjectRow[];
  statuses: ReadonlyMap<string, SessionStatus>;
  onPick: (sessionId: string, files: File[], shareId: string) => boolean;
  onClose: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const id = shareTargetIdFromLocation();
  const errorCode = shareTargetErrorFromLocation();
  const [payload, setPayload] = useState<ShareTargetPayload | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'empty' | 'error'>(
    id ? 'loading' : errorCode ? 'error' : 'empty',
  );

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    void readShareTarget(id)
      .then((next) => {
        if (cancelled) return;
        if (!next || next.files.length === 0) {
          setState('empty');
          return;
        }
        if (next.missing > 0) show('error', t('shareTarget.missingFiles', { count: next.missing }));
        setPayload(next);
        setState('ready');
      })
      .catch(() => {
        if (!cancelled) setState('empty');
      });
    return () => {
      cancelled = true;
    };
  }, [id, show, t]);

  const activeSessions = useMemo(
    () => activeShareSessions(sessions, projects),
    [sessions, projects],
  );

  const discard = (): void => {
    if (id) void deleteShareTarget(id);
  };
  const close = (): void => {
    discard();
    onClose();
  };

  if (state === 'loading' || (state === 'ready' && sessions === null)) {
    return (
      <Dialog open onClose={close} title={t('shareTarget.title')} zIndex={60}>
        <p className="text-xs text-neutral-400">{t('shareTarget.loading')}</p>
      </Dialog>
    );
  }

  if (state === 'error' || state === 'empty' || !payload) {
    const errorKey =
      errorCode === 'too-many'
        ? 'shareTarget.tooMany'
        : errorCode === 'too-large'
          ? 'shareTarget.tooLarge'
          : errorCode === 'sw'
            ? 'shareTarget.swNotReady'
            : 'shareTarget.failed';
    return (
      <Dialog
        open
        onClose={close}
        title={t('shareTarget.title')}
        zIndex={60}
        footer={
          <button
            type="button"
            onClick={close}
            className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.close')}
          </button>
        }
      >
        <p className="text-xs text-neutral-400">
          {t(state === 'error' ? errorKey : 'shareTarget.empty')}
        </p>
      </Dialog>
    );
  }

  return (
    <SessionShuttlePicker
      title={t('shareTarget.titleWithCount', { count: payload.files.length })}
      sessions={activeSessions}
      projects={projects}
      statuses={statuses}
      currentProjectId={null}
      allowMultiPick={false}
      onPick={(sessionId) => {
        onPick(sessionId, payload.files, payload.id);
      }}
      onClose={close}
    />
  );
}

/** 桌面端「打开方式」落地：文件由 launchQueue 读好，选会话后走同一份暂存管线。 */
export function OpenFileModal({
  files,
  sessions,
  projects,
  statuses,
  onPick,
  onClose,
}: {
  files: File[];
  sessions: SessionRow[] | null;
  projects: ProjectRow[];
  statuses: ReadonlyMap<string, SessionStatus>;
  onPick: (sessionId: string, files: File[]) => boolean;
  onClose: () => void;
}) {
  const t = useT();
  const activeSessions = useMemo(
    () => activeShareSessions(sessions, projects),
    [sessions, projects],
  );
  if (sessions === null) {
    return (
      <Dialog open onClose={onClose} title={t('openFile.title')} zIndex={60}>
        <p className="text-xs text-neutral-400">{t('shareTarget.loading')}</p>
      </Dialog>
    );
  }
  return (
    <SessionShuttlePicker
      title={t('openFile.titleWithCount', { count: files.length })}
      sessions={activeSessions}
      projects={projects}
      statuses={statuses}
      currentProjectId={null}
      allowMultiPick={false}
      onPick={(sessionId) => {
        onPick(sessionId, files);
      }}
      onClose={onClose}
    />
  );
}
