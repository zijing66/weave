import { useRef } from 'react';
import { FileCode, Image as ImageIcon, Loader2, Paperclip, RotateCcw } from 'lucide-react';
import type { MessagingCapability, UploadFile } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { EnumSlider } from '@/components/ui/enum-slider';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import type { PickTarget } from './FilePicker';
import {
  ATTACH_MAX_COUNT,
  IMAGE_TYPES,
  StagedRow,
  StagedTile,
  isImageUpload,
  type StageFiles,
  type StagedFile,
} from './attach';

/** 输入区控制行：附件钮（图片/文件/引用文件）+ 暂存预览 + 模式/模型/思考强度/
 *  上下文占用（最后已知）。 */
export function ConvComposerControls({
  sessionId,
  capability,
  attachKinds,
  staged,
  stageFiles,
  captureAttachAnchor,
  unstage,
  setLightbox,
  setPicker,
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
}: {
  sessionId: string;
  capability: MessagingCapability;
  attachKinds: string[];
  staged: StagedFile[];
  stageFiles: StageFiles;
  captureAttachAnchor: () => void;
  unstage: (item: StagedFile) => void;
  setLightbox: (file: UploadFile | null) => void;
  setPicker: (picker: { chip: HTMLElement | null; initial?: PickTarget } | null) => void;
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
}) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  /** 图片选择器（移动端 `accept` 收窄成相册；文件选择器不带 accept 才能选任意类型）。 */
  const imageFileRef = useRef<HTMLInputElement>(null);
  const fileUploading = staged.some((s) => !isImageUpload(s) && s.state === 'uploading');
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {/* 附件钮（图片/文件两枚）+ 两个预览区（图片区 / 文件区各自一段，
          <lg 各占一行、lg 起同行自适应折行）。粘贴/拖放也走同一份 staged
          ——三条入口，一份状态；文件格不预览，只摆图标 + 上传进度。 */}
      {/* 不挂 flex-1：`flex: 1 1 0%` 的基准是 0，换行判定时它永远「放得下」→
          右组从不折行，左组被压到 0 宽、里面的附件钮溢出去盖在模式/模型上。
          让左组按内容占位，放不下时父级的 flex-wrap 才会把右组挪到下一行。 */}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-lg:contents">
        {/* 图片选择器：`accept` 收窄成相册（移动端相册直开）；文件选择器
            显式 accept 星斜杠星——部分安卓内核（微信 X5 等）对不带 accept
            的输入框只给「图片/相机」，写了才会弹系统文件管理器（任意类型）。 */}
        <input
          ref={imageFileRef}
          type="file"
          accept={IMAGE_TYPES.join(',')}
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) stageFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={fileRef}
          type="file"
          accept="*/*"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) stageFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <Tooltip
          label={
            attachKinds.includes('image')
              ? undefined
              : (capability.unsupportedReasons?.prompt ?? t('tasks.msgAttachUnsupported'))
          }
          className="shrink-0"
        >
          <button
            type="button"
            disabled={!attachKinds.includes('image') || staged.length >= ATTACH_MAX_COUNT}
            aria-label={t('tasks.msgAttachImage')}
            onMouseDown={(e) => {
              e.preventDefault();
              captureAttachAnchor();
            }}
            onClick={() => imageFileRef.current?.click()}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
          >
            <ImageIcon className="h-3 w-3" />
            <span className="max-lg:hidden">{t('tasks.msgAttachImage')}</span>
          </button>
        </Tooltip>
        <Tooltip
          label={
            attachKinds.includes('file')
              ? undefined
              : (capability.unsupportedReasons?.prompt ?? t('tasks.msgAttachUnsupported'))
          }
          className="shrink-0"
        >
          <button
            type="button"
            disabled={!attachKinds.includes('file') || staged.length >= ATTACH_MAX_COUNT || fileUploading}
            aria-label={t('tasks.msgAttachFile')}
            onMouseDown={(e) => {
              e.preventDefault();
              captureAttachAnchor();
            }}
            onClick={() => fileRef.current?.click()}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
          >
            {fileUploading ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Paperclip className="h-3 w-3" />
            )}
            <span className="max-lg:hidden">{t('tasks.msgAttachFile')}</span>
          </button>
        </Tooltip>
        {/* 引用文件（@ 路径引用选择器）：与上传是两扇门——它插的是项目内
            文件的引用胶囊，不占附件格。 */}
        <Tooltip
          label={
            capability.pathRefs
              ? undefined
              : (capability.unsupportedReasons?.pathRefs ?? t('tasks.fileUnsupported'))
          }
          className="shrink-0"
        >
          <button
            type="button"
            disabled={!capability.pathRefs}
            aria-label={t('tasks.fileAttach')}
            onClick={() => setPicker({ chip: null })}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
          >
            <FileCode className="h-3 w-3" />
            <span className="max-lg:hidden">{t('tasks.fileAttach')}</span>
          </button>
        </Tooltip>
        {/* 两个预览区：<lg 各占一行（basis-full），lg 起同行自适应折行。
            没有暂存件时整块不渲染——空的 `basis-full` 照样占满一行，
            会把右侧「模式/模型」挤到下一行去（移动端每多一行都是从气泡区挤的）。 */}
        {staged.length > 0 && (
          <div className="flex min-w-0 basis-full flex-wrap items-center gap-1.5 lg:basis-auto">
            <StagedRow label={t('tasks.msgAttachImage')} items={staged.filter(isImageUpload)}>
              {staged
                .filter(isImageUpload)
                .map((item) => (
                  <StagedTile
                    key={item.key}
                    item={item}
                    onOpen={setLightbox}
                    onRemove={() => unstage(item)}
                    removeLabel={t('tasks.msgAttachRemove')}
                  />
                ))}
            </StagedRow>
            <StagedRow label={t('tasks.msgAttachFile')} items={staged.filter((s) => !isImageUpload(s))}>
              {staged
                .filter((s) => !isImageUpload(s))
                .map((item) => (
                  <StagedTile
                    key={item.key}
                    item={item}
                    onOpen={setLightbox}
                    onRemove={() => unstage(item)}
                    removeLabel={t('tasks.msgAttachRemove')}
                  />
                ))}
            </StagedRow>
          </div>
        )}
      </div>
      {(modeNames.length > 0 ||
        modelNames.length > 0 ||
        modelValue !== '' ||
        effortLevels.length > 0 ||
        contextLabel !== null) && (
        <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 max-lg:contents">
          {modeNames.length > 0 && (
            <button
              type="button"
              aria-label={t('tasks.modeCycle')}
              onClick={onModeClick}
              className="inline-flex min-w-0 shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 transition-colors hover:border-blue-500/40"
            >
              <FeedbackIcon
                state={fb.stateOf(`cycleMode:${sessionId}`)}
                className="h-3 w-3 text-neutral-500"
                icon={<RotateCcw className="h-3 w-3" />}
              />
              <span className="shrink-0 text-10 text-neutral-500">
                {t('tasks.modeLabel')}
              </span>
              <Tooltip
                label={
                  modePending !== null
                    ? t('tasks.modeSwitching')
                    : (currentMode ?? t('tasks.modeLastKnown'))
                }
                className="min-w-0"
              >
                <span
                  style={{ color: modeTint ?? undefined }}
                  className={cn(
                    'block truncate font-mono text-11 max-lg:max-w-[6rem]',
                    !modeTint && 'text-neutral-400',
                  )}
                >
                  {modePending !== null
                    ? t('tasks.modeSwitching')
                    : (currentMode ?? t('tasks.modeUnknown'))}
                </span>
              </Tooltip>
            </button>
          )}
          {(modelNames.length > 0 || modelValue !== '') && (
            <div className="flex min-w-0 items-center gap-1">
              <span className="shrink-0 text-10 text-neutral-500">
                {t('tasks.modelLabel')}
              </span>
              <div className="relative min-w-0">
                <Combobox
                  value={modelValue}
                  onChange={(v) => {
                    if (v) applyModel(v);
                  }}
                  title={t('tasks.modelLastKnown')}
                  placeholder={t('tasks.modelUnknown')}
                  align="end"
                  creatable={modelNames.length === 0}
                  className="max-w-[12rem] rounded border border-edge/[0.1] bg-neutral-950 py-0.5 font-mono text-11 max-lg:max-w-[7rem]"
                  options={[
                    ...modelOptions,
                    // 认不出别名的真名（别名表缺配）也得能显示成选中
                    ...(modelValue && !modelOptions.some((o) => o.value === modelValue)
                      ? [{ value: modelValue }]
                      : []),
                  ]}
                />
              </div>
            </div>
          )}
          {effortLevels.length > 0 && (
            <div className="flex min-w-0 items-center gap-1">
              <span className="shrink-0 text-10 text-neutral-500">
                {t('tasks.effortLabel')}
              </span>
              <EnumSlider
                levels={effortLevels}
                available={availableEffortLevels}
                value={controlsRow?.effort ?? null}
                disabled={controlsRow?.pidAlive === false}
                title={t('tasks.effortLastKnown')}
                onCommit={applyEffort}
              />
            </div>
          )}
          {contextLabel !== null && (
            <Tooltip label={t('tasks.contextLastKnown')} className="shrink-0 max-lg:ml-auto">
              <span className="flex shrink-0 items-center gap-1.5 font-mono text-11 text-neutral-400">
              {contextLabel}
              {/* 迷你进度条：同一读数按窗口档位折成的百分比（200k/1M 两档） */}
              <span className="h-1 w-10 overflow-hidden rounded-full bg-neutral-800">
                <span
                  className={`block h-full rounded-full ${
                    (contextPercent ?? 0) >= 80
                      ? 'bg-red-500/80'
                      : (contextPercent ?? 0) >= 60
                        ? 'bg-amber-500/80'
                        : 'bg-emerald-500/70'
                  }`}
                  style={{ width: `${Math.max(2, contextPercent ?? 0)}%` }}
                />
              </span>
            </span>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
}
