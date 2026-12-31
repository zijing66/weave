import { useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { CornerDownLeft, Pencil, RotateCcw, Trash2 } from 'lucide-react';
import { api, type SessionMessageRow, type UploadFile } from '@/lib/api';
import { subscribeHook } from '@/lib/sse';
import { discardUpload, uploadFileWithProgress } from '@/lib/upload';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { Tooltip } from '@/components/ui/tooltip';
import { ATTACH_ATTR, serializeDraft } from './draft-editor';
import { removeChipWithPad } from './draft-chips';
import {
  ATTACH_MAX_COUNT,
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
  IMAGE_TYPES,
  isImageFile,
  type StageFiles,
  type StagedFile,
} from './attach';
import { removableOf } from './conv-model';
import type { TFunc } from '@/i18n/t';

/**
 * 附件暂存 + 发送队列域：选文件三入口（选择器/粘贴/拖放）的类型与上限把关、
 * 上传进度、撤格；发送（层② 终端击键）、出队编辑、队列行操作（重发/取回/删除）。
 * staged 状态与在飞上传的取消把手归 hook 自持。
 */
export function useConvQueue(deps: {
  sessionId: string;
  /** 附件面收哪些类型（能力面；daemon 未升级缺席 = 不收）。 */
  attachKinds: string[];
  /** prompt 长度策略（服务端下发；未就绪 null = 不预检）。 */
  promptLimits: { maxChars: number; pasteThreshold: number } | null;
  /** 附件暂存（主组件持有：草稿快照与 queue 两域共用）。 */
  staged: StagedFile[];
  setStaged: Dispatch<SetStateAction<StagedFile[]>>;
  /** 草稿 DOM 与镜像（发送/出队要读写）。 */
  draftRef: RefObject<HTMLDivElement | null>;
  setDraft: (text: string) => void;
  setDraftText: (text: string) => void;
  /** 选文件当下在原位置摆「上传中」占位胶囊（上传完成原地换正式胶囊）。 */
  insertPendingAttach: (key: string, name: string, anchor?: Range | null) => Range | null;
  /** 上传落盘：原地替换占位胶囊；占位已被删返回 false（按取消处理）。 */
  completeAttachChip: (key: string, upload: UploadFile) => boolean;
  removePendingAttach: (key: string) => void;
  /** 自己发的必然要看一眼：发送成功把贴底意图置回。 */
  stick: MutableRefObject<boolean>;
  fb: ActionFeedback;
  t: TFunc;
  show: (kind: 'success' | 'error' | 'info', msg: string) => void;
  refreshMessages: () => Promise<void>;
  /** 在途视图的落点（乐观反显：发送那一拍就插一行本地 pending，服务端数据回来覆盖）。 */
  setMessages: Dispatch<SetStateAction<SessionMessageRow[] | null>>;
  /** 队尾那条还没送出去的（出队按钮只给它）。 */
  newestQueuedId: string | undefined;
}) {
  const { sessionId, attachKinds, promptLimits, staged, setStaged, draftRef, setDraft, setDraftText, insertPendingAttach, completeAttachChip, removePendingAttach, stick, fb, t, show, refreshMessages, setMessages, newestQueuedId } = deps;

  // 引用拉起：服务端真判死才发这一帧（拉最长 15s），把本会话最后一条本地乐观行
  // 改显「拉起会话中」——不必干等 POST 返回，也不会在目标活着时误报。
  useEffect(
    () =>
      subscribeHook(
        (f) => {
          if (f.kind !== 'message.opening' || f.sessionId !== sessionId) return;
          setMessages((prev) => {
            if (!prev?.length) return prev;
            let idx = -1;
            for (let i = 0; i < prev.length; i += 1) {
              const m = prev[i]!;
              if (m.id.startsWith('local:') && m.status === 'pending') {
                idx = i;
                break;
              }
            }
            if (idx < 0) return prev;
            const next = prev.slice();
            next[idx] = { ...next[idx]!, status: 'opening' };
            return next;
          });
        },
        ['message.opening'],
      ),
    [sessionId, setMessages],
  );
  /** 在飞上传的取消把手（按 staged 本地键索引）。 */
  const uploadAborters = useRef(new Map<string, AbortController>());
  /** staged 本地键的自增尾号（同名同大小的两个文件各占一格）。 */
  const stagedSeq = useRef(0);
  /** 发送串行链（按会话）：前一条 POST 返回前，后一条已在本地排队，依次发出不丢。 */
  const sendChains = useRef(new Map<string, Promise<void>>());
  const sendSeq = useRef(0);

/** 选文件（文件选择器 / 粘贴 / 拖放三个入口共用）：类型与大小就地挡，
 *  上传进度画在自己的图标上，失败也挂在那一格（不弹窗、不吞）。占位胶囊在
 *  选文件当下就摆进正文——之后继续打字不会把上传完成的附件插错位置。 */
const stageFiles: StageFiles = (files, placement): void => {
  const list = Array.from(files);
  if (list.length === 0) return;
  const kinds = attachKinds;
  // 上限按「本次已收 + 现有」算：`setStaged` 的 updater 是下一拍才跑的，
  // 靠它回填一个 accepted 标志会读到旧值（连选多个时全被拒或全被收）
  let room = Math.max(0, ATTACH_MAX_COUNT - staged.length);
  let anchor: Range | null | undefined = placement;
  for (const f of list) {
    const image = isImageFile(f);
    if (image ? !kinds.includes('image') : !kinds.includes('file')) {
      show('error', t('tasks.msgAttachUnsupported'));
      continue;
    }
    if (image && !IMAGE_TYPES.includes(f.type)) {
      show('error', t('tasks.msgImageBadType'));
      continue;
    }
    if (image ? f.size > IMAGE_MAX_BYTES : f.size > FILE_MAX_BYTES) {
      show('error', t(image ? 'tasks.msgImageTooLarge' : 'tasks.msgAttachTooLarge'));
      continue;
    }
    if (room <= 0) {
      show('error', t('tasks.msgAttachTooMany'));
      continue;
    }
    room--;
    const key = `${f.name}:${f.size}:${f.lastModified}:${++stagedSeq.current}`;
    const name = f.name || 'file';
    const after = insertPendingAttach(key, name, anchor);
    if (after) anchor = after;
    setStaged((s) => [
      ...s,
      {
        key,
        name,
        mediaType: f.type || 'application/octet-stream',
        size: f.size,
        progress: 0,
        state: 'uploading',
        file: f,
      },
    ]);
    const ctl = new AbortController();
    uploadAborters.current.set(key, ctl);
    const patch = (next: Partial<StagedFile>): void =>
      setStaged((s) => s.map((x) => (x.key === key ? { ...x, ...next } : x)));
    void uploadFileWithProgress(f, (ratio) => patch({ progress: ratio }), { signal: ctl.signal })
      .then((upload) => {
        if (ctl.signal.aborted) {
          void api.removeUploads([upload.id]).catch(() => undefined);
          return;
        }
        if (!completeAttachChip(key, upload)) {
          void api.removeUploads([upload.id]).catch(() => undefined);
          setStaged((s) => s.filter((x) => x.key !== key));
          return;
        }
        patch({ state: 'done', progress: 1, upload });
      })
      .catch((e: unknown) => {
        if (e instanceof DOMException && e.name === 'AbortError') {
          setStaged((s) => s.filter((x) => x.key !== key));
          return;
        }
        removePendingAttach(key);
        patch({ state: 'error', error: errorText(e) });
      })
      .finally(() => uploadAborters.current.delete(key));
  }
};

/** 从附件条上撤掉一格（上传中的连临时件一起丢）。正文里已摆的占位胶囊一并摘掉
 *  ——占位与暂存格是同一条附件的两个面（1:1），删任一头两头同消。摘胶囊走
 *  外科手术（只删那枚节点 + 镜像同步），不走 setDraftText 整段重写——那会把
 *  其余胶囊打回纯文本，1:1 对账下引发连锁撤格。 */
const unstage = (item: StagedFile): void => {
  uploadAborters.current.get(item.key)?.abort();
  if (item.state === 'uploading' && item.file) discardUpload(item.file);
  if (!item.upload) removePendingAttach(item.key);
  if (item.upload) {
    const el = draftRef.current;
    const chip = el?.querySelector(`[${ATTACH_ATTR}="${CSS.escape(item.upload.id)}"]`);
    if (el && chip instanceof HTMLElement) {
      removeChipWithPad(chip);
      setDraft(serializeDraft(el));
    }
  }
  setStaged((s) => s.filter((x) => x.key !== item.key));
};

const send = (): void => {
  // 从 DOM 现序列化：镜像可能落后一拍，而这一份是要真发出去的。
  // `#` 会话胶囊在这里展开成 `#<会话名>` 收件人标注——发送仍是本会话的一次
  // 普通 prompt，由模型自己整理内容并调宿主 SendMessage（weave 不代投）。
  const text = serializeDraft(draftRef.current).trim();
  const doneStaged = staged.filter((s) => s.state === 'done' && s.upload);
  const files = doneStaged.map((s) => s.upload!);
  if (!text && files.length === 0) return;
  // 上传中不发：此刻发出去等于把还在传的附件悄悄丢掉（按钮已置灰，这里闸住
  // 回车路径；error 格不算在传——没传上的附件本来就不该拖住正文）。
  if (staged.some((s) => s.state === 'uploading')) {
    show('error', t('tasks.msgAttachUploading'));
    return;
  }
  // 硬顶预检：不发请求、不建乐观行，草稿与附件原样留着（拆小或改引用文件再发）
  if (promptLimits && text.length > promptLimits.maxChars) {
    show('error', t('tasks.msgTooLong', { max: String(promptLimits.maxChars) }));
    return;
  }
  // 超长软提示（2026-11-25 用户裁决）：几 KB 以上正文建议走文件附件——层② 分块
  // 投递能到（逐 512 字节枪），但几十 KB 级投递要近十秒、气泡里也难读；不拦，
  // 只提醒一次，发了照样发。
  if (promptLimits && text.length > promptLimits.pasteThreshold * 5) {
    show('info', t('tasks.msgHugeHint'));
  }
  setDraftText('');
  setStaged((s) => s.filter((x) => x.state !== 'done' || !x.upload));
  stick.current = true; // 自己发的必然要看一眼，不因正翻历史而沉在底下
  const sentAt = new Date().toISOString();
  const localId = `local:${Date.now()}:${++sendSeq.current}`;
  const restore = (): void => {
    // 发送失败：草稿与附件原样放回输入框，不让用户重打一遍（offline 不抛——
    // 那趟已落成 failed 行、重发按钮在行上）；飞行途中敲下的字垫在后面。
    const cur = serializeDraft(draftRef.current);
    setDraftText(cur.trim() ? `${text}\n${cur}` : text);
    setStaged((s) => [...s, ...doneStaged]);
  };
  // 乐观反显：真正投递要 1–2s（终端击键），没有这一行的话输入框清了、对话里却
  // 什么都没有；服务端那一版回来（refreshMessages 全量替换）就顶掉这条本地行。
  let knownServerIds = new Set<string>();
  setMessages((prev) => {
    knownServerIds = new Set(
      (prev ?? []).filter((m) => !m.id.startsWith('local:')).map((m) => m.id),
    );
    return [
      ...(prev ?? []),
      {
        id: localId,
        sessionId,
        text,
        mode: 'prompt',
        oneWay: true,
        channel: 'prompt',
        status: 'pending',
        output: null,
        error: null,
        at: sentAt,
        ...(files.length > 0 ? { attachments: files } : {}),
      },
    ];
  });
  const attachmentKey = (ids: readonly string[]): string => [...ids].sort().join(',');
  const wantAttachments = attachmentKey(files.map((f) => f.id));
  const matchingServerRow = (
    rows: readonly SessionMessageRow[],
  ): SessionMessageRow | null => {
    const wantAt = Date.parse(sentAt);
    let best: { row: SessionMessageRow; gap: number } | null = null;
    for (const r of rows) {
      if (r.id.startsWith('local:') || knownServerIds.has(r.id)) continue;
      if (r.text !== text) continue;
      if (attachmentKey((r.attachments ?? []).map((a) => a.id)) !== wantAttachments) continue;
      const at = Date.parse(r.at);
      const gap =
        Number.isFinite(at) && Number.isFinite(wantAt) ? Math.abs(at - wantAt) : Infinity;
      if (gap > 10 * 60_000) continue;
      if (!best || gap < best.gap) best = { row: r, gap };
    }
    return best?.row ?? null;
  };
  const request = async (): Promise<void> => {
    try {
      const res = await api.sendSessionMessage(sessionId, {
        text,
        ...(files.length > 0 ? { attachments: files.map((i) => i.id) } : {}),
        // 手动面恒走层② 终端击键：直投/中继在宿主眼里都是「另一个会话发的」、
        // 且不带发送方，对方会话可能答给一个随机同伴——人工对话要的是用户权威
        forceTerminal: true,
        sentAt,
      });
      // 目标会话判死 → 后端当场落 failed（reason=offline）：行会说清，但发送
      // 这个手势本身也要有回音（「发了没反应」正是用户撞过的坑）。
      if (res.message?.reason === 'offline') show('error', t('tasks.msgOfflineToast'));
      // 唯一身份落定：本地行的 `local:` id 就地换成服务端 messageId——此后它就是
      // 那条真实投递行的本地镜像，全量刷新直接按 id 覆盖，不再靠文案/时间窗匹配
      // （两钟有差时匹配不上，乐观行滞留成第二条「排队中」，2026-11-07 实测）。
      // `at` 一并对齐服务端钟，后续认领/排序不再夹着两个时源。**只换身份不洗状态**：
      // 其余字段（status/attachments/…）原样展开保留，「排队中」徽章等本地呈现
      // 平滑过渡到服务端行（POST 返回时该行必已在 listVisible 的 promptbox ∪
      // memory 里——层② delivering / 队列 pending / failed 三分支全覆盖），
      // message.acknowledged 帧的就地标回执也从这拍起按真 id 命中。
      const serverId = res.message?.id ?? res.messageId;
      const serverAt = res.message?.at;
      if (serverId) {
        setMessages((prev) =>
          (prev ?? []).map((m) =>
            m.id === localId ? { ...m, id: serverId, ...(serverAt ? { at: serverAt } : {}) } : m,
          ),
        );
      }
    } catch (e) {
      const name = (e as { name?: unknown } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        // 请求超时/中断只说明客户端没等到回包：服务端可能已经收下并落盘（拉起会话
        // 或排队投递耗时超过 30s）。先向服务端核对一次；查到即认领该行，不回退输入框。
        let accepted: SessionMessageRow | null = null;
        try {
          accepted = matchingServerRow(await api.listSessionMessages(sessionId));
        } catch {
          /* 核对失败按未确认处理 */
        }
        if (accepted) {
          const row = accepted;
          setMessages((prev) => (prev ?? []).map((m) => (m.id === localId ? row : m)));
          await refreshMessages();
          return;
        }
        // 尚未看到服务端行 = 请求可能仍在拉起/投递中：保留乐观行等既有 SSE
        // message.* 帧失效刷新认领，不回退输入框；服务端明确拒绝（HTTP 错误）
        // 走下面的回退分支。
        await refreshMessages();
        return;
      }
      setMessages((prev) => (prev ?? []).filter((m) => m.id !== localId));
      restore();
      show('error', t('tasks.msgSendFailed', { error: errorText(e) }));
      return;
    }
    await refreshMessages();
  };
  const prev = sendChains.current.get(sessionId) ?? Promise.resolve();
  const next = prev.then(request, request);
  sendChains.current.set(sessionId, next);
  const cleanup = (): void => {
    if (sendChains.current.get(sessionId) === next) sendChains.current.delete(sessionId);
  };
  void next.then(cleanup, cleanup);
  void fb.run(
    `sendMsg:${sessionId}`,
    async () => {
      await next;
    },
    { fail: (e) => t('tasks.msgSendFailed', { error: errorText(e) }) },
  );
};

/** 出队编辑：从队列里取回队尾那条（最新未发送），放回输入框改完再发。 */
const dequeue = (row: SessionMessageRow): void => {
  void fb.run(
    `dequeue:${row.id}`,
    async () => {
      await api.dismissSessionMessage(sessionId, row.id);
      const cur = serializeDraft(draftRef.current);
      setDraftText(cur.trim() ? `${cur}\n${row.text}` : row.text);
      setStaged((s) =>
        [
          ...s,
          ...(row.attachments ?? []).map((u) => ({
            key: `q:${u.id}`,
            name: u.name,
            mediaType: u.mediaType,
            size: u.size ?? 0,
            progress: 1,
            state: 'done' as const,
            upload: u,
          })),
        ].slice(0, ATTACH_MAX_COUNT),
      );
      await refreshMessages();
    },
    { fail: (e) => t('tasks.msgDequeueFailed', { error: errorText(e) }) },
  );
};

/** 队列每行右侧的操作（常显、纯图标，不占正文宽度）：补回车 / 重发 / 取回编辑 / 删除。 */
const queueActions = (m: SessionMessageRow) => (
  <>
    {/* 已发出（层② 终端）却没回执 = 文本多半已贴进输入框、只欠那记被吞掉的回车：
        补一记 Enter（提交的是整个输入框，与重发的「只补回车」同一语义）。
        delivering 超 10s 也给：正常贴正文几秒内完成，仍「投递中」多半是正文
        已贴完、CR 被吞而行状态没刷新（SSE 断流/页面刷新中断了在飞请求）——
        此时补键与 delivered 未回执同语义；刚发出的 delivering 不给（正文
        可能还在分块贴，半截提交）。 */}
    {((m.status === 'delivered' && m.acked !== true && m.via === 'terminal') ||
      (m.status === 'delivering' && m.via === 'terminal' && Date.now() - Date.parse(m.at) > 10_000)) && (
      <Tooltip label={t('tasks.msgEnterHint')}>
      <button
        type="button"
        aria-label={t('tasks.msgEnter')}
        disabled={fb.stateOf(`enter:${m.id}`) === 'loading'}
        onClick={() =>
          void fb.run(
            `enter:${m.id}`,
            async () => {
              await api.pressSessionEnter(sessionId);
              await refreshMessages();
            },
            { fail: (err) => t('tasks.msgEnterFailed', { error: errorText(err) }) },
          )
        }
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-blue-500/30 bg-blue-500/10 text-blue-300 transition-colors hover:border-blue-500/50 disabled:opacity-40"
      >
        <FeedbackIcon
          state={fb.stateOf(`enter:${m.id}`)}
          className="h-3 w-3"
          icon={<CornerDownLeft className="h-3 w-3" />}
        />
      </button>
      </Tooltip>
    )}
    {(m.status === 'failed' || m.stalled === true || m.stale === true) && (
      <Tooltip label={t('tasks.msgResend')}>
      <button
        type="button"
        aria-label={t('tasks.msgResend')}
        disabled={fb.stateOf(`resend:${m.id}`) === 'loading'}
        onClick={() =>
          void fb.run(
            `resend:${m.id}`,
            async () => {
              await api.resendSessionMessage(sessionId, m.id);
              await refreshMessages();
            },
            { fail: (err) => t('tasks.msgResendFailed', { error: errorText(err) }) },
          )
        }
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-amber-500/30 bg-amber-950/30 text-amber-300 transition-colors hover:border-amber-500/50 disabled:opacity-40"
      >
        <FeedbackIcon
          state={fb.stateOf(`resend:${m.id}`)}
          className="h-3 w-3"
          icon={<RotateCcw className="h-3 w-3" />}
        />
      </button>
      </Tooltip>
    )}
    {/* 队尾那条（最新还没送出去的）取回输入框改完再发——已送出去的行没有「改」这回事 */}
    {m.id === newestQueuedId && (
      <Tooltip label={t('tasks.outboxDequeueHint')}>
      <button
        type="button"
        aria-label={t('tasks.outboxDequeue')}
        disabled={fb.stateOf(`dequeue:${m.id}`) === 'loading'}
        onClick={() => dequeue(m)}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-blue-500/30 bg-blue-500/10 text-blue-300 transition-colors hover:border-blue-500/50 disabled:opacity-40"
      >
        <FeedbackIcon
          state={fb.stateOf(`dequeue:${m.id}`)}
          className="h-3 w-3"
          icon={<Pencil className="h-3 w-3" />}
        />
      </button>
      </Tooltip>
    )}
    {removableOf(m) && (
      <Tooltip
        label={t(
          m.status === 'pending'
            ? 'tasks.msgDismissQueuedHint'
            : m.status === 'delivering'
              ? 'tasks.msgDismissInflightHint'
              : 'tasks.msgDismissHint',
        )}
      >
      <button
        type="button"
        aria-label={t('tasks.msgDismiss')}
        disabled={fb.stateOf(`dismiss:${m.id}`) === 'loading'}
        onClick={() =>
          void fb.run(
            `dismiss:${m.id}`,
            async () => {
              await api.dismissSessionMessage(sessionId, m.id);
              await refreshMessages();
            },
            { fail: (err) => t('tasks.msgDismissFailed', { error: errorText(err) }) },
          )
        }
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-edge/[0.12] text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200 disabled:opacity-40"
      >
        <FeedbackIcon
          state={fb.stateOf(`dismiss:${m.id}`)}
          className="h-3 w-3"
          icon={<Trash2 className="h-3 w-3" />}
        />
      </button>
      </Tooltip>
    )}
  </>
);
  return { stageFiles, unstage, send, dequeue, queueActions };
}
