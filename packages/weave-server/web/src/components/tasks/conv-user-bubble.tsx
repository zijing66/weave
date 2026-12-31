import { memo, type RefObject } from 'react';
import type React from 'react';
import { FileCode, RotateCcw, Trash2 } from 'lucide-react';
import { API_BASE, api, type UploadFile } from '@/lib/api';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Badge } from '@/components/ui/badge';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { isImageUpload, sizeLabel } from './attach';
import { startDownload, uploadDownloadUrl } from '@/lib/file-download';
import {
  BASH_ECHO_CLASS,
  cmdChipClass,
  commandTokensOf,
  type CmdInfo,
  type CmdSigil,
} from './draft-editor';
import {
  STATUS_BADGE,
  STATUS_KEY,
  imageMarkerSegments,
  isRemotePrompt,
  pipePathSegments,
  type ConvEntry,
} from './conv-model';
import { ConvRowGate } from './conv-row-gate';
import { CheckBox, Collapsible, RawTextButton } from './conv-widgets';
import { HighlightArea } from './conv-highlight';

const EMPTY_PICKED: ReadonlySet<string> = new Set();
const EMPTY_ROW_PROPS: React.HTMLAttributes<HTMLDivElement> = {};
const noRowProps = (): React.HTMLAttributes<HTMLDivElement> => EMPTY_ROW_PROPS;
const noCommandInfo = (_sigil: CmdSigil, _name: string): CmdInfo | undefined => undefined;
const defaultAssetUrl = (a: UploadFile): string => `${API_BASE}/images/${a.id}`;

/** 发送气泡（user）：附件预览/内联图、命令胶囊与回显、markdown/原样/富路径三态、
 *  投递状态徽标与失败/暂停行的重发/删除。只读分享页复用同一实现（省略交互回调）。 */
function ConvUserBubbleInner({
  entry: m,
  sessionId,
  eager,
  rootRef,
  selecting = false,
  picked = EMPTY_PICKED,
  isOpen,
  toggleOpen,
  rowProps = noRowProps,
  commandInfoOf = noCommandInfo,
  setLightbox,
  fb,
  refreshMessages,
  assetUrl = defaultAssetUrl,
  pathSessionId = sessionId,
  allowDownload = true,
}: {
  entry: ConvEntry;
  sessionId: string;
  eager: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  selecting?: boolean;
  picked?: ReadonlySet<string>;
  isOpen: (key: string) => boolean;
  toggleOpen: (key: string) => void;
  rowProps?: (key: string) => React.HTMLAttributes<HTMLDivElement>;
  commandInfoOf?: (sigil: CmdSigil, name: string) => CmdInfo | undefined;
  setLightbox: (file: UploadFile | null) => void;
  fb?: ActionFeedback;
  refreshMessages?: () => Promise<void>;
  assetUrl?: (file: UploadFile) => string;
  pathSessionId?: string | null;
  /** 只读分享访客面不出下载入口。 */
  allowDownload?: boolean;
}) {
  const t = useT();
  const pipe = m.pipe;
  // 命令 token：开头位全认；句中只认宿主 mention 得起的（能力面 inline）
  const cmdTokens = commandTokensOf(m.text, commandInfoOf);
  // 带图条目按 `[Image #N]` 占位记号把图内联回原位置；被内联的图
  // 不再进预览行（一张图只出现一次），记号比图少时多出来的图与
  // 全部文件行仍归预览行（老消息没有记号 → 图全留预览行）。
  // **web 发的（有投递行）优先按投递行原文的路径位置切段**：宿主
  // 粘贴处理把记号聚到消息开头，会话侧正文已丢位置；投递行存的
  // 用户原文里位置完好（占位胶囊原地展开），按它切才回得去。
  const inlineSegs =
    m.role === 'user' && m.attachments?.some(isImageUpload)
      ? (pipe && pipePathSegments(pipe.text, m.attachments.filter(isImageUpload))) ??
        // 投递行已被回执销账（pipe 没了）且宿主没转记号（注入的路径
        // 文本宿主不转换）：正文本身按路径匹配切段，路径位置内联成图
        // ——气泡不再裸显路径（用户裁决 2026-12-04）。
        pipePathSegments(m.text, m.attachments.filter(isImageUpload)) ??
        imageMarkerSegments(m.text, m.attachments.filter(isImageUpload))
      : null;
  const inlinedIds = new Set<string>();
  for (const s of inlineSegs ?? []) if (s.kind === 'image') inlinedIds.add(s.image.id);
  const previewAtts = (m.attachments ?? []).filter(
    (a) => !isImageUpload(a) || !inlinedIds.has(a.id),
  );
  // 用户气泡同享富预览开关（路径在发送正文里同样常见——上传图路径、
  // 粘贴的报错路径）；只在识别到路径的气泡出图标。命令回显不参与。
  const userBodyText = cmdTokens.some((tok) => 'cmd' in tok) ? null : m.text;
  return (
    <ConvRowGate bodyText={userBodyText} eager={eager} rootRef={rootRef}>
    {({ rowRef, active, richable: userRichable, mode: userMode, setMode: setUserMode }) => (
    <>
    <div
      ref={rowRef}
      data-conv-anchor={m.key}
      {...rowProps(m.key)}
      className={cn(
        // touch-manipulation：同助手气泡，双击开菜单不触发双击缩放
        'weave-conv-row flex touch-manipulation items-end justify-end gap-1',
        selecting && 'select-none',
      )}
    >
      {selecting && <CheckBox on={picked.has(m.key)} className="mr-1.5 mt-1" />}
      {/* 气泡色分两侧：**回复（左）走中性灰、发送（右）走蓝**，一眼分得开。
          送端不再按投递来源分深浅（原先 pipe 深一档、手敲浅一档）：递送行
          送达即删，下一拍同一条就落到「没有 pipe」那一档——新发的那条会比
          历史亮/暗一下，看着像换了一条消息（用户两次报「色差」）。来源
          改由 weave tag / 回执点交代，那两样才是「投递成功与否」。
          会话间来的（别的会话 SendMessage / weave 投递）紫色调——与用户
          手敲的蓝分开（2026-11-28 用户裁决）；bash 回显品红不变。 */}
      <div
        className={cn(
          'min-w-0 max-w-[85%] overflow-x-auto rounded-lg border px-2 py-1.5',
          // bash 命令回显（`!cmd`）：品红——与输入框的 bash 形态同色，
          // 一眼看出这条是宿主本地执行的命令、不是发给模型的 prompt
          m.commandSigil === '!'
            ? BASH_ECHO_CLASS.bubble
            // 定时任务触发的（turnOrigin=scheduled）：琥珀——自动来的
            // prompt 与人发的（蓝）和会话间消息（紫）三色分清（2026-12-05）
            : m.origin === 'scheduled'
              ? 'border-amber-500/40 bg-amber-950'
              : m.fromWeave || isRemotePrompt(m)
                ? 'border-violet-500/40 bg-violet-950'
                : 'border-blue-500/40 bg-blue-900',
          // 被回退的段落：红虚线框 + 保留展示（与回复气泡同口径，不降不透明度）
          m.rewound === true && 'border-dashed border-red-500/70',
        )}
      >
        {/* 时刻与左侧回复气泡同布局：气泡上部、靠屏幕边缘那一侧
            （这里右对齐），weave 来源 tag 与投递状态徽标和它并排 */}
        <div className="mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {m.rewound === true && (
            <span className="shrink-0 rounded bg-red-500/15 px-1 py-px text-10 font-medium text-red-300">
              {t('tasks.convRewound')}
            </span>
          )}
          {m.answer === true && (
            <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">
              {t('tasks.convUserAnswer')}
            </span>
          )}
          {m.fromWeave && (
            <span className="shrink-0 rounded bg-blue-500/15 px-1 py-px text-10 font-medium text-blue-300">
              weave
            </span>
          )}
          {/* 定时任务触发的开轮（转录 turnOrigin 对齐）：琥珀 tag 与气泡同色系 */}
          {m.origin === 'scheduled' && (
            <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-10 font-medium text-amber-300">
              {t('tasks.convScheduled')}
            </span>
          )}
          {/* 不是 weave 发的会话间消息（别的会话用 CC 自己的 SendMessage）：
              挂发送方会话名，与终端里手敲的 prompt 区分开 */}
          {isRemotePrompt(m) && (
            <span className="shrink-0 rounded border border-edge/[0.12] px-1 py-px text-10 text-neutral-400">
              {m.fromName}
            </span>
          )}
          {pipe !== undefined && pipe.status !== 'delivered' && (
            <Badge className={cn('shrink-0', STATUS_BADGE[pipe.status])}>
              {t(STATUS_KEY[pipe.status])}
            </Badge>
          )}
          {pipe?.stalled === true && (
            <span className="shrink-0 text-10 text-amber-400">
              {t('tasks.msgStalled')}
            </span>
          )}
          {pipe?.stale === true && pipe.stalled !== true && (
            <span className="shrink-0 text-10 text-amber-400">
              {t('tasks.msgStale')}
            </span>
          )}
          {/* 蓝底上 600 太暗（深色主题几乎看不见时间）；400 两套主题都读得出来 */}
          <span className="ml-auto shrink-0 text-10 text-neutral-400">
            {formatStamp(m.at)}
          </span>
          {active && (
            <RawTextButton
              active={userMode === 'raw'}
              onToggle={() => setUserMode(userMode === 'raw' ? 'md' : 'raw')}
            />
          )}
          {userRichable && pathSessionId !== null && (
            <Tooltip label={t('tasks.convPathRich')} className="shrink-0">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setUserMode(userMode === 'rich' ? 'md' : 'rich');
                }}
                className={cn(
                  'inline-flex shrink-0 items-center self-center rounded p-px transition-colors',
                  userMode === 'rich' ? 'text-sky-400' : 'text-neutral-500 hover:text-neutral-300',
                )}
              >
                <FileCode className="h-3 w-3" />
              </button>
            </Tooltip>
          )}
        </div>
        {/* 随附文件：图出缩略图（点开大图），其余出可下载的文件行。
            已按记号内联回正文的图不重复摆（见上方 inlineSegs）。 */}
        <HighlightArea>
        {previewAtts.length ? (
          <div className="mb-1 flex flex-wrap items-start gap-1.5">
            {previewAtts.map((a) =>
              isImageUpload(a) ? (
                <Tooltip key={a.id} label={a.name} side="top">
                  <button
                    type="button"
                    onClick={(e) => {
                    if (selecting) return;
                    e.stopPropagation();
                    setLightbox(a);
                  }}
                  className="block h-14 w-14 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                >
                  <img
                    // 走 API_BASE：dev 由 vite 代理剥离 /api，裸 /images 会被 SPA 回退成 index.html
                    src={assetUrl(a)}
                    alt={a.name}
                    className="h-full w-full object-cover"
                    loading="lazy"
                  />
                  </button>
                </Tooltip>
              ) : (
                <Tooltip key={a.id} label={[a.name, sizeLabel(a.size ?? 0)].filter(Boolean).join(' · ')} side="top" className="max-w-full">
                  {allowDownload ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        if (selecting) return;
                        e.stopPropagation();
                        startDownload({ url: uploadDownloadUrl(a.id), name: a.name });
                      }}
                      className="inline-flex max-w-full items-center gap-1 rounded border border-edge/[0.12] bg-neutral-950 px-1.5 py-1 text-10 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300"
                    >
                      <FileCode className="h-3 w-3 shrink-0" />
                      <span className="min-w-0 truncate">{a.name}</span>
                    </button>
                  ) : (
                    <span className="inline-flex max-w-full items-center gap-1 rounded border border-edge/[0.12] bg-neutral-950 px-1.5 py-1 text-10 text-neutral-300">
                      <FileCode className="h-3 w-3 shrink-0" />
                      <span className="min-w-0 truncate">{a.name}</span>
                    </span>
                  )}
                </Tooltip>
              ),
            )}
          </div>
        ) : null}
        {/* 斜杠命令画成胶囊（skill 红 / 官方命令黄，参数照常当文字）；
            其余走 markdown 预览（与左侧回复气泡同渲染器），
            `pre-wrap` 保住段落里的软换行。带图条目按 `[Image #N]`
            占位记号把图内联回去（内联了的不再进预览行）。记号位置
            是宿主给的——恒聚在消息开头（粘贴处理器先插记号后插
            剩余文本，都落在光标点），气泡照实渲染。 */}
        {!active ? (
          <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">{m.text}</p>
        ) : (
          /* 所有发送气泡（正文 / 带图内联 / 命令回显）与左侧回复同规收纳：
             超过六行收成三行 + 底部渐隐，箭头是唯一收/展入口。 */
          <Collapsible
            text={m.text}
            open={isOpen(m.key)}
            onToggle={() => toggleOpen(m.key)}
            disabled={selecting}
          >
            {inlineSegs ? (
              <div className="flex flex-col gap-1 [&_p]:whitespace-pre-wrap">
                {inlineSegs.map((seg, i) =>
                  seg.kind === 'image' ? (
                    <Tooltip key={i} label={seg.image.name} side="top">
                      <button
                        type="button"
                        onClick={(e) => {
                          if (selecting) return;
                          e.stopPropagation();
                          setLightbox(seg.image);
                        }}
                        className="block h-20 w-20 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                      >
                        <img
                          src={assetUrl(seg.image)}
                          alt={seg.image.name}
                          className="h-full w-full object-cover"
                          loading="lazy"
                        />
                      </button>
                    </Tooltip>
                  ) : seg.text.trim() ? (
                    userMode === 'raw' ? (
                      <p key={i} className="whitespace-pre-wrap break-words font-mono text-11 leading-4 text-neutral-300">{seg.text}</p>
                    ) : (
                      <AssistantMarkdown key={i} text={seg.text} pathSessionId={pathSessionId ?? undefined} richPaths={userMode === 'rich'} />
                    )
                  ) : null,
                )}
              </div>
            ) : cmdTokens.some((tok) => 'cmd' in tok) || m.commandOutput ? (
              <div className="flex flex-col gap-1">
                <p className="flex flex-wrap items-baseline whitespace-pre-wrap break-words text-xs leading-relaxed">
                  {cmdTokens.map((tok, i) =>
                    'cmd' in tok ? (
                      <span key={i} className={cmdChipClass(tok.source)}>
                        {`${tok.sigil}${tok.cmd}`}
                      </span>
                    ) : (
                      <span key={i}>{tok.text}</span>
                    ),
                  )}
                </p>
                {/* 内建命令的宿主回显（转录里的 local-command-stdout） */}
                {m.commandOutput && (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-neutral-950/70 px-1.5 py-1 font-mono text-10 leading-4 text-neutral-400">
                    {m.commandOutput}
                  </pre>
                )}
              </div>
            ) : userMode === 'raw' ? (
              <p className="whitespace-pre-wrap break-words font-mono text-11 leading-4 text-neutral-300">{m.text}</p>
            ) : (
              <div className="[&_p]:whitespace-pre-wrap">
                <AssistantMarkdown text={m.text} pathSessionId={pathSessionId ?? undefined} richPaths={userMode === 'rich'} />
              </div>
            )}
          </Collapsible>
        )}
        </HighlightArea>
        {/* 判死落定（会话进程不在）：说人话，别把英文技术串端上来 */}
        {pipe?.reason === 'offline' ? (
          <p className="mt-1 break-words text-11 text-amber-400">
            {t('tasks.msgOffline')}
          </p>
        ) : (
          pipe?.error && (
            <p className="mt-1 break-words text-11 text-red-400">{pipe.error}</p>
          )
        )}
        {/* 多选态里重发/删除不渲染——它们会跟「点气泡即勾选」抢点击。
            这条已经落进对话了，按钮只对「还没成真」的状态有意义（已送达的
            行要删去队列尾巴上删，这里的删除会留一条删不掉的气泡） */}
        {!selecting &&
          fb &&
          pipe &&
          (pipe.status === 'failed' || pipe.status === 'pending' || pipe.stalled === true || pipe.stale === true) && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {(pipe.status === 'failed' || pipe.stalled === true || pipe.stale === true) && (
              <button
                type="button"
                disabled={fb.stateOf(`resend:${pipe.id}`) === 'loading'}
                onClick={() =>
                  void fb.run(
                    `resend:${pipe.id}`,
                    async () => {
                      await api.resendSessionMessage(sessionId, pipe.id);
                      if (refreshMessages) await refreshMessages();
                    },
                    { fail: (e) => t('tasks.msgResendFailed', { error: errorText(e) }) },
                  )
                }
                className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-950/30 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:border-amber-500/50 disabled:opacity-40"
              >
                <FeedbackIcon
                  state={fb.stateOf(`resend:${pipe.id}`)}
                  className="h-3 w-3"
                  icon={<RotateCcw className="h-3 w-3" />}
                />
                {t('tasks.msgResend')}
              </button>
            )}
            {/* 删除：这条从对话里彻底消失（是暂停闸成因时一并解闸并续排空；
                还在队列里的 pending 行则是取消发送） */}
            <button
              type="button"
              disabled={fb.stateOf(`dismiss:${pipe.id}`) === 'loading'}
              onClick={() =>
                void fb.run(
                  `dismiss:${pipe.id}`,
                  async () => {
                    await api.dismissSessionMessage(sessionId, pipe.id);
                    if (refreshMessages) await refreshMessages();
                  },
                  { fail: (e) => t('tasks.msgDismissFailed', { error: errorText(e) }) },
                )
              }
              className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200 disabled:opacity-40"
            >
              <FeedbackIcon
                state={fb.stateOf(`dismiss:${pipe.id}`)}
                className="h-3 w-3"
                icon={<Trash2 className="h-3 w-3" />}
              />
              {t('tasks.msgDismiss')}
            </button>
          </div>
        )}
      </div>
    </div>
    </>
    )}
    </ConvRowGate>
  );
}

export const ConvUserBubble = memo(
  ConvUserBubbleInner,
  (a, b) =>
    a.entry === b.entry &&
    a.sessionId === b.sessionId &&
    a.eager === b.eager &&
    a.rootRef === b.rootRef &&
    a.selecting === b.selecting &&
    (!a.selecting || (a.picked?.has(a.entry.key) ?? false) === (b.picked?.has(b.entry.key) ?? false)) &&
    a.toggleOpen === b.toggleOpen &&
    a.rowProps === b.rowProps &&
    a.commandInfoOf === b.commandInfoOf &&
    a.setLightbox === b.setLightbox &&
    a.fb === b.fb &&
    a.refreshMessages === b.refreshMessages &&
    a.assetUrl === b.assetUrl &&
    a.allowDownload === b.allowDownload &&
    a.pathSessionId === b.pathSessionId &&
    a.isOpen(a.entry.key) === b.isOpen(b.entry.key),
);
