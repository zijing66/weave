import { Check, ChevronDown, CornerDownLeft, Eraser, Send, TextQuote } from 'lucide-react';
import type { MessagingCapability, PromptLimits } from '@/lib/api';
import type { ActionFeedback, ActionState } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import type { SendKeyMode } from './use-conv-panel-layout';

/** 输入区操作行：引用 / 清空 / 换行靠左，停止组与发送（+ 通道下拉）靠右。 */
export function ConvComposerActions({
  sessionId,
  capability,
  quoteSel,
  onQuote,
  draft,
  onClearDraft,
  onNewline,
  interruptState,
  escCooldown,
  onEscClick,
  ctrlCCooldown,
  onCtrlC,
  onPressEnter,
  fb,
  sendDisabled,
  onSend,
  sendKey,
  setSendKey,
  sendKeyMenu,
  setSendKeyMenu,
  sendCombo,
  newlineCombo,
  promptLimits,
  asking,
  draftLength,
}: {
  sessionId: string;
  capability: MessagingCapability;
  quoteSel: string | null;
  onQuote: () => void;
  draft: string;
  onClearDraft: () => void;
  onNewline: () => void;
  interruptState: ActionState;
  escCooldown: number;
  onEscClick: () => void;
  ctrlCCooldown: number;
  onCtrlC: () => void;
  onPressEnter: () => void;
  fb: ActionFeedback;
  sendDisabled: boolean;
  onSend: () => void;
  sendKey: SendKeyMode;
  setSendKey: (mode: SendKeyMode) => void;
  sendKeyMenu: boolean;
  setSendKeyMenu: (updater: (v: boolean) => boolean) => void;
  sendCombo: string;
  newlineCombo: string;
  promptLimits: PromptLimits | null;
  asking: boolean;
  draftLength: number;
}) {
  const t = useT();
  const pointer = useUiMode().input === 'pointer';
  return (
    <>
      {/* 操作行（输入框下方，桌面与移动统一——2026-12-07 用户裁决）：引用 / 清空 /
          换行靠左，停止组与发送（+ 通道下拉）靠右。换行仍只在窄屏露面（桌面有
          Shift+Enter）；发送组不再 2×2（单独一行放得下，恒横排）。全部走
          ui/Button（不裸写原生 button），高度统一 h-6。 */}
      <div className="flex flex-wrap items-center gap-1.5">
        {/* 引用：气泡区有划选文字时点亮（点它 = 智能格式进输入框）；
            pointerdown 压默认保选区不塌（同换行钮纪律）。无选区置灰。
            Tooltip 提示带空格快捷（操作要领可以留）。 */}
        <Tooltip label={t('tasks.convQuoteHint')} side="top">
          <Button
            type="button"
            aria-label={t('tasks.convQuote')}
            disabled={!quoteSel}
            onPointerDown={(e) => e.preventDefault()}
            onClick={onQuote}
            className="h-6 shrink-0 gap-1 rounded border border-edge/[0.1] bg-transparent px-2 text-10 text-neutral-400 hover:border-blue-500/40 hover:bg-transparent hover:text-blue-300 disabled:opacity-40"
          >
            <TextQuote className="h-3 w-3" />
            {t('tasks.convQuote')}
          </Button>
        </Tooltip>
        {/* 清空输入框：引用钮右边一枚（有草稿才点亮）。draft 镜像只给按钮
            置灰/占位读（真源是 DOM），发送链路同源判据。 */}
        <Button
          type="button"
          aria-label={t('tasks.convClearDraft')}
          disabled={draft === ''}
          onPointerDown={(e) => e.preventDefault()}
          onClick={onClearDraft}
          className="h-6 shrink-0 rounded border border-edge/[0.1] bg-transparent px-2 text-10 text-neutral-400 hover:border-red-500/40 hover:bg-transparent hover:text-red-300 disabled:opacity-40"
        >
          <Eraser className="h-3 w-3" />
          {t('tasks.convClearDraft')}
        </Button>
        {/* 换行：只在窄屏露面（桌面有 Shift+Enter）；触屏没有修饰键这一说。
            图标用文本换入形（CornerDownLeft 与发送箭头同形——键序上它就是
            那记 Enter，同形是事实不是混淆）。`pointerdown` 压掉默认 = 不把
            焦点从输入框抢走（抢了软键盘会收）。 */}
        <Button
          type="button"
          aria-label={t('tasks.msgNewline')}
          onPointerDown={(e) => e.preventDefault()}
          onClick={onNewline}
          className="h-6 shrink-0 rounded border border-edge/[0.1] bg-transparent px-2 text-10 text-neutral-400 hover:border-blue-500/40 hover:bg-transparent hover:text-blue-300"
        >
          <CornerDownLeft className="h-3 w-3" />
          {t('tasks.msgNewline')}
        </Button>
        {/* 停止 / 发送（+ 通道下拉）：靠右（操作行右端）；单行横排——独立
            一行放得下，桌面 2×2 网格退役（2026-12-07 随操作行下移统一）。
            停止与事件链组头同一判据与 fb 键。通道下拉贴着发送键。 */}
        <div
          className="ml-auto flex shrink-0 flex-row items-center gap-1"
        >
          {/* 停止 = 一枚 ESC 键帽：位置恒在（进出会拉动旁边的发送键），尺寸恒方
              （`h-6 w-6`、窄屏 `h-8 w-8`，与发送键和换行键同高）；**恒可点**
              （宿主里 ESC 后面还要接 rewind，这一枚就是那记键），只在点完之后
              冷却几秒——连发会把刚开的那层菜单也退掉。 */}
          <Button
            type="button"
            variant="ghost"
            aria-label={t('tasks.stopTooltip')}
            disabled={escCooldown > 0}
            onClick={onEscClick}
            className="h-6 w-6 shrink-0 rounded border border-edge/[0.1] text-neutral-400 hover:border-red-500/40 hover:bg-transparent hover:text-red-300 disabled:opacity-30 disabled:hover:border-edge/[0.1] disabled:hover:text-neutral-400"
          >
            <FeedbackIcon
              state={interruptState}
              className="h-3 w-3"
              icon={
                <span className="text-9 font-medium tracking-tight max-lg:text-10">
                  {escCooldown > 0 ? escCooldown : 'ESC'}
                </span>
              }
            />
          </Button>
          {/* 硬中断 = 一枚 Ctrl+C 键帽：与 ESC 同格同冷却口径（连发没有意义）。
              不落转录标记，「停没停」判不了，只报送出。 */}
          <Button
            type="button"
            variant="ghost"
            aria-label={t('tasks.ctrlCTooltip')}
            disabled={ctrlCCooldown > 0}
            onClick={onCtrlC}
            className="h-6 shrink-0 rounded border border-edge/[0.1] px-2 text-neutral-400 hover:border-red-500/40 hover:bg-transparent hover:text-red-300 disabled:opacity-30 disabled:hover:border-edge/[0.1] disabled:hover:text-neutral-400"
          >
            <FeedbackIcon
              state={fb.stateOf(`ctrlC:${sessionId}`)}
              className="h-3 w-3"
              icon={
                <span className="text-9 font-medium tracking-tight max-lg:text-10">
                  {ctrlCCooldown > 0 ? ctrlCCooldown : t('tasks.ctrlCKey')}
                </span>
              }
            />
          </Button>
          {/* 手动提交 = 一枚 Enter 键帽：提交宿主输入框里现成的内容（层② 自动
              补打的手动版）。盲打回车提交的是整个输入框——框里若有别的东西会
              一起出去，tooltip 如实说明。 */}
          <Button
            type="button"
            variant="ghost"
            aria-label={t('tasks.enterTooltip')}
            disabled={!capability.prompt || fb.stateOf(`pressEnter:${sessionId}`) === 'loading'}
            onClick={onPressEnter}
            className="h-6 shrink-0 rounded border border-edge/[0.1] px-2 text-neutral-400 hover:border-blue-500/40 hover:bg-transparent hover:text-blue-300 disabled:opacity-30 disabled:hover:border-edge/[0.1] disabled:hover:text-neutral-400"
          >
            <FeedbackIcon
              state={fb.stateOf(`pressEnter:${sessionId}`)}
              className="h-3 w-3"
              icon={
                <span className="text-9 font-medium tracking-tight max-lg:text-10">
                  {t('tasks.enterKey')}
                </span>
              }
            />
          </Button>
          {/* 发送 = split button：主体发送；桌面端贴一枚下拉箭头展开键序菜单
              （发送/换行键序切换，全局偏好 localStorage 记住，placeholder 文案
              跟着走）。移动端只有发送钮本体——换行有专门的键帽，键序无从谈起。 */}
          <div className="flex shrink-0 items-stretch">
            <Tooltip
              label={
                capability.prompt
                  ? undefined
                  : (capability.unsupportedReasons?.prompt ?? t('tasks.msgUnsupported'))
              }
              className="shrink-0"
            >
              <Button
                type="button"
                disabled={sendDisabled}
                aria-label={t('tasks.messagesSend')}
                onClick={onSend}
                className={cn(
                  'h-6 shrink-0 bg-blue-600/80 px-0 text-white hover:bg-blue-500 disabled:opacity-40',
                  pointer ? 'w-6 rounded rounded-r-none' : 'w-10 rounded',
                )}
              >
                <FeedbackIcon
                  state={fb.stateOf(`sendMsg:${sessionId}`)}
                  className="h-3 w-3"
                  icon={<Send className="h-3 w-3" />}
                />
              </Button>
            </Tooltip>
            {pointer && (
              /* flex：这层若是 block，inline-flex 按钮落在文本行盒里，descender
                 会把层撑高 1px——整组随之错位（主钮上浮、与键帽不齐）。 */
              <div className="relative flex">
                <Button
                  type="button"
                  aria-label={t('tasks.msgSendKeyToggle', { combo: sendCombo, other: newlineCombo })}
                  aria-expanded={sendKeyMenu}
                  onClick={() => setSendKeyMenu((v) => !v)}
                  className="h-6 w-4 shrink-0 rounded rounded-l-none border-l border-blue-400/40 bg-blue-600/80 px-0 text-white hover:bg-blue-500"
                >
                  <ChevronDown className={cn('h-2.5 w-2.5', sendKeyMenu)} />
                </Button>
                {sendKeyMenu && (
                  <div
                    data-send-key-menu
                    className="absolute bottom-full right-0 z-30 mb-1 rounded-lg border border-edge/[0.1] bg-neutral-900 py-1 shadow-mac"
                  >
                    {(['ctrl-enter', 'enter'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => {
                          setSendKey(mode);
                          setSendKeyMenu(() => false);
                        }}
                        className={cn(
                          'flex w-full items-center gap-1.5 whitespace-nowrap px-2.5 py-1 text-left text-11',
                          sendKey === mode ? 'text-neutral-100' : 'text-neutral-400 hover:bg-edge/[0.06]',
                        )}
                      >
                        <Check
                          className={cn('h-3 w-3 shrink-0', sendKey === mode ? 'text-blue-400' : 'invisible')}
                        />
                        {mode === 'ctrl-enter'
                          ? t('tasks.sendKeyCtrlEnter')
                          : t('tasks.sendKeyEnter')}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {/* 超阈值不拦，但如实说一声：正文会整块粘贴投递（宿主折叠成 paste 块），
          不是一串逐字击键。按镜像 draft 判，与发送时服务端的判据同为按字数。 */}
      {promptLimits && !asking && draftLength > promptLimits.pasteThreshold && (
        <p className="px-1 text-11 text-neutral-500">{t('tasks.msgWillPaste')}</p>
      )}
    </>
  );
}
