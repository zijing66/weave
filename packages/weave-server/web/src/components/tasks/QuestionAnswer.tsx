import { useState } from 'react';
import { X } from 'lucide-react';
import type { AnswerPick, PendingQuestion, PendingQuestionEntry } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { previewPickOf } from './question-answer/core';
import { usePanelSize } from './question-answer/use-panel-size';
import { PreviewQuestion } from './question-answer/PreviewQuestion';
import { ChoiceQuestion } from './question-answer/ChoiceQuestion';
import { AnswerFooter } from './question-answer/AnswerFooter';

export { previewPickOf } from './question-answer/core';

/**
 * 阻塞问答作答弹窗：会话被 AskUserQuestion / 计划确认 / 权限确认挂起时的远程
 * 作答面。选项行 = 终端模态框的数字键（web 只传下标与文本，键序由服务端按
 * harness 规格拼装并白名单校验）；问题/选项文案保留原文——弹窗里显示的就是
 * 终端里那个模态框将发生的事。
 *
 * 三种形态都由面自己决定：
 * - **表单形态**（`questions ≥ 2 || 任一问多选`，宿主模态框就是多 tab + 收尾屏）：
 *   逐问单选/多选，底部按收尾屏的选项（宿主原文「Submit answers」「Cancel」）
 *   一次性提交整 call。
 * - **单击即答**（单问单选，宿主自己也按数字即提交）：点行立即作答。
 * - **预览形态**（`previewMode`，宿主换的左右分栏）：左选项 / 右预览 + `Notes:` 行，
 *   点选项只挪高亮（右栏随之切换，描述在这一形态里宿主不渲染、这里也不渲染），
 *   提交走收尾屏或底部的发送键。备注行是宿主 `n` 那行——填了备注才随选项一起发，
 *   只填备注不选选项也合法（宿主自己答成 `(notes only)`）。
 *
 * 弹窗尺寸：形态各有缺省（预览形态宽得多），桌面可拖右下角调整、按形态各记一份；
 * `<lg` 整屏单列（拖角不出现，移动端没有拖窗口这回事）。
 */
export function QuestionAnswer({
  label,
  entry,
  busy,
  onAnswer,
  onClose,
}: {
  /** 会话显示名（标题回退 id 短前缀）。 */
  label: string;
  /** 待答面（questions 随刷新更新；空 questions 的条目不会进来）。 */
  entry: PendingQuestionEntry;
  /** 整 call 作答在途（按钮转 loading，防连点重复键序）。 */
  busy: boolean;
  onAnswer: (answers: AnswerPick[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  /** 表单形态下每问的勾选下标（键 = 问题键）。 */
  const [picks, setPicks] = useState<Record<string, number[]>>({});
  /** 自定义输入行的草稿（键 = 问题键）。 */
  const [texts, setTexts] = useState<Record<string, string>>({});
  /** 预览形态右栏展示的选项下标（悬停/点选过的；缺省 = 选中项或第一项）。 */
  const [previewed, setPreviewed] = useState<Record<string, number>>({});

  // 收尾屏不是「第 n 个问题」，是整 call 的落定动作——单独渲染成底部按钮。
  const submitStep = entry.questions.find((q) => q.submit) ?? null;
  const questions = entry.questions.filter((q) => q !== submitStep);
  const anyPreview = questions.some((q) => q.previewMode);
  /** 一问的预览形态且整 call 只有它：右栏就该吃掉弹窗余下的高度（可拖高才不白拖）。 */
  const soloPreview = questions.length === 1 && questions[0]!.previewMode === true;

  const sizeMode: 'plain' | 'preview' = anyPreview ? 'preview' : 'plain';
  const { panelRef, size, onGripDown, onGripMove, onGripUp } = usePanelSize(sizeMode);

  const toggle = (q: PendingQuestion, i: number): void => {
    if (busy) return;
    setPicks((prev) => {
      const sel = prev[q.key] ?? [];
      // 单选数字在宿主里自带推进，故选中即替换；多选只勾选、不推进。
      if (!q.multiSelect) return { ...prev, [q.key]: [i] };
      return { ...prev, [q.key]: sel.includes(i) ? sel.filter((x) => x !== i) : [...sel, i] };
    });
  };
  /** 输入行：点进去/打字即选中（幂等，不 toggle——多选里焦点进来不该反选掉）。 */
  const select = (q: PendingQuestion, i: number): void => {
    if (busy || !submitStep || (picks[q.key] ?? []).includes(i)) return;
    setPicks((prev) => ({
      ...prev,
      [q.key]: q.multiSelect ? [...(prev[q.key] ?? []), i] : [i],
    }));
  };
  const setText = (key: string, value: string): void => {
    setTexts((prev) => ({ ...prev, [key]: value }));
  };
  const setPreview = (q: PendingQuestion, i: number): void => {
    setPreviewed((p) => ({ ...p, [q.key]: i }));
  };

  /** 预览形态的一问作答 = 高亮选项（+ 填了备注才带上备注行）；只填备注也合法。 */
  const previewPick = (q: PendingQuestion): number[] | null =>
    previewPickOf(q.options, picks[q.key] ?? [], texts[q.key] ?? '');
  const pickOf = (q: PendingQuestion): number[] =>
    q.previewMode ? (previewPick(q) ?? []) : (picks[q.key] ?? []);

  /** 已作答的问（未作答的由服务端补 Tab 走过去）。 */
  const answered = (): AnswerPick[] =>
    questions
      .filter((q) => (q.previewMode ? previewPick(q) !== null : (picks[q.key] ?? []).length > 0))
      .map((q) => ({ questionKey: q.key, options: pickOf(q), text: texts[q.key] }));
  /** 未答完：无选项的 OPAQUE 面没有可答的行，不算未答。 */
  const unanswered = submitStep
    ? questions.filter((q) => {
        if (q.options.length === 0) return false;
        if (q.previewMode) return previewPick(q) === null;
        const sel = picks[q.key] ?? [];
        if (sel.length === 0) return true;
        const input = q.options.findIndex((o) => o.input);
        return input >= 0 && sel.includes(input) && !(texts[q.key] ?? '').trim();
      })
    : [];
  /** 作答：`answers` 里同键后者覆盖前者（服务端按问题键取），故追加的 pick 生效。 */
  const answer = (questionKey: string, options: number[], text?: string): void => {
    if (busy) return;
    onAnswer([...answered(), { questionKey, options, text }]);
  };

  // z-60：作答入口在对话窗（SessionMessages，同为 fixed z-50 的门户）里也有一枚，
  // 弹窗必须压过它——同为 50 时门户按挂载先后定胜负，先开作答再开对话窗就会倒置。
  return (
    <Overlay
      open
      onClose={onClose}
      zIndex={60}
      containerClassName="inset-0 flex items-center justify-center p-4"
      backdrop="bg-black/50"
    >
      <div
        ref={panelRef}
        style={isDesktop ? { width: size.w, height: size.h || undefined } : undefined}
        className={cn(
          'relative flex w-full flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-900 p-3 shadow-mac',
          // <lg 整屏单列（触屏没有拖窗口这回事）；桌面缺省宽 448 / 预览形态 880，高度可拖
          // max-h-full：zoom 下视口单位被二次放大（见 index.css #root 注），父容器
          // inset-0+p-4 的百分比可靠
          isDesktop ? 'max-h-full' : 'h-[90%]',
        )}
      >
        <div className="flex items-center justify-between gap-2 pb-2">
          <p className="min-w-0 truncate text-xs font-medium text-neutral-200">
            {t('tasks.answerPickerTitle')} · {label}
          </p>
          <Tooltip label={t('tasks.messagesClose')}>
            <button
              type="button"
              aria-label={t('tasks.messagesClose')}
              onClick={onClose}
              className="rounded p-0.5 text-neutral-500 hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
        <p className="pb-2 text-11 leading-relaxed text-neutral-500">
          {anyPreview ? t('tasks.answerPickerHintPreview') : t('tasks.answerPickerHint')}
        </p>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
          {questions.map((q) => {
            const sel = picks[q.key] ?? [];
            const draft = texts[q.key] ?? '';
            const previewIdx = previewed[q.key] ?? sel[0] ?? 0;
            return (
              <div
                key={q.key}
                className={cn(
                  'rounded-lg border border-edge/[0.06] bg-edge/[0.02] p-2.5',
                  soloPreview && 'flex min-h-0 flex-1 flex-col',
                )}
              >
                {q.header && (
                  <span className="mb-1 inline-block rounded bg-blue-500/15 px-1.5 py-0.5 text-10 font-medium text-blue-300">
                    {q.header}
                  </span>
                )}
                <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-neutral-200">
                  {q.question}
                </p>
                {/* 预览形态：左选项 / 右预览 + 备注行（宿主那一形态的真实布局） */}
                {q.previewMode && (
                  <PreviewQuestion
                    q={q}
                    sel={sel}
                    draft={draft}
                    previewIdx={previewIdx}
                    busy={busy}
                    hasSubmitStep={submitStep !== null}
                    soloPreview={soloPreview}
                    onToggle={toggle}
                    onPreview={setPreview}
                    onText={setText}
                    onAnswer={answer}
                  />
                )}
                {/* 旧形态：无选项（OPAQUE 兜底）＝看得见阻塞、没有远程作答 */}
                {!q.previewMode && q.options.length > 0 && (
                  <ChoiceQuestion
                    q={q}
                    sel={sel}
                    draft={draft}
                    busy={busy}
                    hasSubmitStep={submitStep !== null}
                    onToggle={toggle}
                    onSelect={select}
                    onText={setText}
                    onAnswer={answer}
                  />
                )}
              </div>
            );
          })}
        </div>
        {/* 收尾屏（宿主原文按钮：提交答案 / 取消）——不是问题 tab，是整 call 的动作。 */}
        {submitStep && (
          <AnswerFooter
            submitStep={submitStep}
            unansweredCount={unanswered.length}
            busy={busy}
            onAnswer={answer}
          />
        )}
        {/* 拖角调大小（桌面专属：触屏整屏，没有拖窗口这回事） */}
        {isDesktop && (
          <Tooltip label={t('app.resizeDialog')} className="absolute bottom-0 right-0">
            <div
              role="separator"
              aria-label={t('app.resizeDialog')}
              onPointerDown={onGripDown}
              onPointerMove={onGripMove}
              onPointerUp={onGripUp}
              onPointerCancel={onGripUp}
              onClick={(e) => e.stopPropagation()}
              className="h-4 w-4 cursor-nwse-resize touch-none"
            >
              <span className="pointer-events-none absolute bottom-1 right-1 h-2 w-2 rounded-br border-b border-r border-edge/20" />
            </div>
          </Tooltip>
        )}
      </div>
    </Overlay>
  );
}
