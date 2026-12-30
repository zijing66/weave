import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import type {
  CommandInputModeRow,
  MessagingCapability,
  PromptLimits,
  UploadFile,
} from '@/lib/api';
import type { ActionFeedback, ActionState } from '@/lib/action-feedback';
import type { ComboboxOption } from '@/components/ui/combobox';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { attachedFilesFrom, type StageFiles, type StagedFile } from './attach';
import type { PickTarget } from './FilePicker';
import {
  ATTACH_ATTR,
  REF_ATTR,
  cmdChipClass,
  commandModeClass,
  commandModeOf,
  serializeDraft,
} from './draft-editor';
import type { useDraftEditor } from './use-draft-editor';
import { INPUT_ROW_PX, type SendKeyMode } from './use-conv-panel-layout';
import { ConvComposerControls } from './conv-composer-controls';
import { ConvComposerActions } from './conv-composer-actions';

/** 输入区：控制行（附件/模式/模型/思考强度/上下文）+ contenteditable 编辑器
 *  （`/` 命令菜单、`#` 会话引用、`@` 路径引用胶囊、粘贴/拖放）+ 操作行（引用/
 *  清空/换行/停止/硬中断/回车/发送）。 */
export function ConvComposer({
  sessionId,
  capability,
  promptLimits,
  asking,
  attachKinds,
  staged,
  stageFiles,
  unstage,
  setLightbox,
  setPicker,
  editor,
  inputModes,
  refHints,
  inputRows,
  sendKey,
  setSendKey,
  sendKeyMenu,
  setSendKeyMenu,
  sendCombo,
  newlineCombo,
  submit,
  reconcilePlaced,
  fb,
  modeNames,
  modelNames,
  effortLevels,
  availableEffortLevels,
  currentMode,
  modePending,
  modeTint,
  contextLabel,
  contextPercent,
  modelOptions,
  modelValue,
  applyModel,
  controlsRow,
  applyEffort,
  onModeClick,
  quoteSel,
  onQuote,
  interruptState,
  escCooldown,
  onEscClick,
  ctrlCCooldown,
  onCtrlC,
  onPressEnter,
}: {
  sessionId: string;
  capability: MessagingCapability;
  promptLimits: PromptLimits | null;
  asking: boolean;
  attachKinds: string[];
  staged: StagedFile[];
  stageFiles: StageFiles;
  unstage: (item: StagedFile) => void;
  setLightbox: (file: UploadFile | null) => void;
  setPicker: (picker: { chip: HTMLElement | null; initial?: PickTarget } | null) => void;
  editor: ReturnType<typeof useDraftEditor>;
  inputModes: CommandInputModeRow[];
  refHints: string[];
  inputRows: number;
  sendKey: SendKeyMode;
  setSendKey: (mode: SendKeyMode) => void;
  sendKeyMenu: boolean;
  setSendKeyMenu: Dispatch<SetStateAction<boolean>>;
  sendCombo: string;
  newlineCombo: string;
  submit: () => void;
  reconcilePlaced: (el: HTMLDivElement) => void;
  fb: ActionFeedback;
  modeNames: readonly string[];
  modelNames: readonly string[];
  effortLevels: readonly string[];
  availableEffortLevels: readonly string[];
  currentMode: string | null;
  modePending: string | null;
  modeTint: string | null;
  contextLabel: string | null;
  contextPercent: number | null;
  modelOptions: readonly ComboboxOption[];
  modelValue: string;
  applyModel: (v: string) => void;
  controlsRow: { effort?: string | null; pidAlive?: boolean | null } | undefined;
  applyEffort: (level: string) => void;
  onModeClick: () => void;
  quoteSel: string | null;
  onQuote: () => void;
  interruptState: ActionState;
  escCooldown: number;
  onEscClick: () => void;
  ctrlCCooldown: number;
  onCtrlC: () => void;
  onPressEnter: () => void;
}) {
  const t = useT();
  const {
    draft, draftRef, cmdMenu, setCmdMenu, cmdMatches, insertCommand, insertText, insertNewline,
    maybeOpenPicker, maybeOpenSessionPicker, setDraft, syncCmdMenu, openChip, chipDrag,
    captureAttachAnchor, clearAttachAnchor, currentCaretRange,
  } = editor;
  /** 草稿此刻的命令形态（`!` bash 模式 / `/` 命令）：输入框据此换色——这些形态
   *  宿主自己执行、不当作 prompt 提交，发出去之前就该看得出来（claude 同款）。 */
  const draftMode = useMemo(() => commandModeOf(draft, inputModes), [draft, inputModes]);
  /** `/` 命令菜单容器：键盘高亮项要滚进视野。 */
  const cmdMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    cmdMenuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [cmdMenu?.active, cmdMatches]);
  const sendDisabled =
    !capability.prompt ||
    (!draft.trim() && staged.length === 0) ||
    // 附件还在传：此刻发出去等于把它悄悄丢掉
    staged.some((s) => s.state === 'uploading');
  return (
    /* Composer：无模式选择（服务端恒 prompt 通道全自动）；发送键旁的箭头
       只选**投递通道**（自动 / 强制终端），不是 inject/headless 那套模式。
       层①② 皆无的 harness 才置灰，理由取能力矩阵 unsupportedReasons.prompt。
       会话控制面（执行模式 / 模型）收在输入框正上方的**一条控制行**里——
       两者切换都不留 hook 痕迹（Shift+Tab 一个事件都不发、/model 不落盘），
       故标注是「最后已知」而非此刻。宿主只有「切一档」没有定点设模式，故
       模式做成按钮（点 = Shift+Tab 一档）；模型有 `/model <名>`，做成下拉。
       **图片上传对齐位**：附件钮 + 预览缩略图居左，模式/模型居右（`ml-auto`），
       放不下即折行；别占到输入行与发送键那两格去。 */
    <div
      className={cn(
        // 气泡区自己已有边框，这行不要再画分隔线（窄屏原先靠 border-t 分家，
        // 与边框叠成两条）；间距收到 4px，让输入区和气泡区读作一组
        'mt-1 flex shrink-0 flex-col gap-1.5 max-lg:gap-1',
        asking && 'pointer-events-none opacity-50',
      )}
    >
      {/* 控制行（一条）：图片居左、模式/模型居右，放不下即折行（不做横向滚动）。 */}
      <ConvComposerControls
        sessionId={sessionId}
        capability={capability}
        attachKinds={attachKinds}
        staged={staged}
        stageFiles={stageFiles}
        captureAttachAnchor={captureAttachAnchor}
        unstage={unstage}
        setLightbox={setLightbox}
        setPicker={setPicker}
        fb={fb}
        modeNames={modeNames}
        modelNames={modelNames}
        effortLevels={effortLevels}
        availableEffortLevels={availableEffortLevels}
        currentMode={currentMode}
        modePending={modePending}
        modeTint={modeTint}
        contextLabel={contextLabel}
        contextPercent={contextPercent}
        modelOptions={modelOptions}
        modelValue={modelValue}
        applyModel={applyModel}
        controlsRow={controlsRow}
        applyEffort={applyEffort}
        onModeClick={onModeClick}
      />
      {/* 顶边拖拽手柄：贴在两行之间，负边距吃掉 gap，免得常显多出一条空隙。
          触屏同样可用（pointer capture + touch-none；手柄自身不吃滚动，
          旁边的对话区照常滚）。 */}
      <div className="flex items-end gap-1.5">
        {/* 输入框是 contenteditable 而非 textarea：内联引用胶囊必须是
            `contenteditable=false` 的原子块（退格整枚删、光标进不去），
            textarea 里塞不了元素。高度仍按行数算（顶边可拖），换行靠自己
            插——浏览器 Enter 那套会给出 `<div>`，序列化就不干净了。 */}
        <div className="relative min-w-0 flex-1 max-lg:basis-full">
          {draft === '' && !staged.some((s) => s.state === 'uploading') && (
            /* 触发符提示拼在文案尾部，窄屏一行摆不下 ⇒ 移动端两行封顶换行
               （line-clamp 自带省略号，真机字号/缩放偏大需要第三行时不会
               被半行裁掉——truncate 的 overflow:hidden 是整行隐藏无示警），
               桌面维持单行截断。top = 编辑器内边距位（py-1.5=6px）抬半档。 */
            <span className="pointer-events-none absolute left-2 right-2 top-2.5 truncate text-xs text-neutral-600 max-lg:line-clamp-2 max-lg:whitespace-normal max-lg:break-words">
              {asking
                ? t('tasks.msgBlockedByQuestion')
                : t('tasks.messagesPlaceholder', { send: sendCombo, newline: newlineCombo })}
              {!asking && refHints.length > 0 && (
                /* 比 600 再退半档用透明度而不是 700：浅色下 neutral≥700 已是底色侧（#d4d4d4），当文字色近乎隐形 */
                <span className="text-neutral-600/70"> · {refHints.join(' · ')}</span>
              )}
            </span>
          )}
          {/* `/` 命令提示：候选归 harness 能力面，这里只筛与渲染 */}
          {cmdMenu && cmdMatches.length > 0 && (
            <div
              ref={cmdMenuRef}
              data-cmd-menu
              className="absolute bottom-full left-0 right-0 z-30 mb-1 max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-edge/[0.1] bg-neutral-900 py-1 shadow-mac"
            >
              {cmdMatches.map((c, i) => (
                <button
                  key={c.name}
                  type="button"
                  aria-selected={i === cmdMenu.active}
                  // 用 mousedown 落定：click 之前焦点已经离开 composer，光标就没了
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertCommand(c.name, c.sigil ?? '/');
                  }}
                  className={cn(
                    'flex w-full items-baseline gap-2 px-2 py-1 text-left',
                    i === cmdMenu.active ? 'bg-edge/[0.08]' : 'hover:bg-edge/[0.06]',
                  )}
                >
                  <span className={cmdChipClass(c.source)}>{`${c.sigil ?? '/'}${c.name}`}</span>
                  {c.argsHint && (
                    <span className="shrink-0 font-mono text-10 text-neutral-500">{c.argsHint}</span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-10 text-neutral-500">
                    {c.description}
                  </span>
                  <span className="shrink-0 text-9 text-neutral-600">
                    {t(`tasks.cmdSource_${c.source}` as 'tasks.cmdSource_builtin')}
                  </span>
                </button>
              ))}
            </div>
          )}
          <div
            ref={draftRef}
            role="textbox"
            aria-multiline="true"
            aria-label={t('tasks.messagesPlaceholder')}
            contentEditable={!asking}
            tabIndex={asking ? -1 : undefined}
            suppressContentEditableWarning
            onMouseDown={() => clearAttachAnchor()}
            onPointerDown={chipDrag.onPointerDown}
            onInput={(e) => {
              clearAttachAnchor();
              if (maybeOpenPicker(e.currentTarget, e.nativeEvent as InputEvent)) return;
              if (maybeOpenSessionPicker(e.currentTarget, e.nativeEvent as InputEvent)) return;
              setDraft(serializeDraft(e.currentTarget));
              syncCmdMenu(e.currentTarget);
              reconcilePlaced(e.currentTarget);
            }}
            onClick={(e) => {
              if (chipDrag.consumeDragClick()) return;
              // 点胶囊：引用 = 改这枚引用；附件占位 = 开大图预览
              // （胶囊是原子块，点它不会落光标）
              const target = e.target as HTMLElement | null;
              const chip = target?.closest?.(`[${REF_ATTR}]`);
              if (chip instanceof HTMLElement) {
                openChip(chip);
                return;
              }
              const att = target?.closest?.(`[${ATTACH_ATTR}]`);
              if (att instanceof HTMLElement) {
                const id = att.getAttribute(ATTACH_ATTR) ?? '';
                const upload = staged.find((s) => s.upload?.id === id)?.upload;
                if (upload) setLightbox(upload);
              }
            }}
            onKeyDown={(e) => {
              clearAttachAnchor();
              // 输入法组字中的 Enter 是「确认候选词」，不是发送
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              // `/` 菜单开着时键盘归它：上下选、Enter/Tab 落定、ESC 收起
              if (cmdMenu && cmdMatches.length > 0) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const step = e.key === 'ArrowDown' ? 1 : -1;
                  setCmdMenu((m) =>
                    m ? { ...m, active: (m.active + step + cmdMatches.length) % cmdMatches.length } : m,
                  );
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  const pick = cmdMatches[cmdMenu.active] ?? cmdMatches[0]!;
                  insertCommand(pick.name, pick.sigil ?? '/');
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setCmdMenu(null);
                  return;
                }
              }
              // 发送/换行的键序随全局偏好（发送键旁那枚钮可交换）；Shift+Enter 恒换行
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                (e.ctrlKey || e.metaKey) === (sendKey === 'ctrl-enter')
              ) {
                e.preventDefault();
                submit();
                return;
              }
              if (e.key === 'Enter') {
                e.preventDefault();
                insertText('\n');
              }
            }}
            onCopy={(e) => {
              const el = e.currentTarget;
              const sel = window.getSelection();
              if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
              const range = sel.getRangeAt(0);
              if (!el.contains(range.commonAncestorContainer)) return;
              const tmp = document.createElement('div');
              tmp.appendChild(range.cloneContents());
              e.preventDefault();
              e.clipboardData.setData('text/plain', serializeDraft(tmp));
            }}
            onPaste={(e) => {
              // 只在真取到文件时才压默认：粘贴文字走纯文本
              const files = attachedFilesFrom(e.clipboardData);
              if (files.length > 0) {
                e.preventDefault();
                stageFiles(files, currentCaretRange());
                return;
              }
              // 一律走纯文本：粘进来的 HTML 会把样式和结构一起带进 DOM，
              // 序列化就再也吐不回一句干净的话。文本里的引用表达式认得出
              // 就落成胶囊（那本来就是它发出去时的样子）
              const text = e.clipboardData.getData('text/plain');
              if (text) {
                e.preventDefault();
                editor.insertRichText(text);
              }
            }}
            style={{ height: `calc(${inputRows * INPUT_ROW_PX}px + 0.75rem)` }}
            className={cn(
              'w-full overflow-y-auto overscroll-contain whitespace-pre-wrap break-words rounded border bg-neutral-950 px-2 py-1.5 text-xs leading-4 text-neutral-100 focus:outline-none',
              draftMode
                ? commandModeClass(draftMode)
                : 'border-edge/[0.1] focus:border-blue-500/40',
            )}
          />
          <div
            ref={chipDrag.indicatorRef}
            style={{ display: 'none' }}
            className="pointer-events-none absolute z-20 w-0.5 rounded-full bg-blue-400 shadow-[0_0_0_1px_rgba(59,130,246,0.25)]"
          />
        </div>
      </div>
      <ConvComposerActions
        sessionId={sessionId}
        capability={capability}
        quoteSel={quoteSel}
        onQuote={onQuote}
        draft={draft}
        onClearDraft={() => {
          clearAttachAnchor();
          const el = draftRef.current;
          if (el) el.textContent = '';
          setDraft('');
          setCmdMenu(null);
        }}
        onNewline={insertNewline}
        interruptState={interruptState}
        escCooldown={escCooldown}
        onEscClick={onEscClick}
        ctrlCCooldown={ctrlCCooldown}
        onCtrlC={onCtrlC}
        onPressEnter={onPressEnter}
        fb={fb}
        sendDisabled={sendDisabled}
        onSend={submit}
        sendKey={sendKey}
        setSendKey={setSendKey}
        sendKeyMenu={sendKeyMenu}
        setSendKeyMenu={setSendKeyMenu}
        sendCombo={sendCombo}
        newlineCombo={newlineCombo}
        promptLimits={promptLimits}
        asking={asking}
        draftLength={draft.length}
      />
    </div>
  );
}
