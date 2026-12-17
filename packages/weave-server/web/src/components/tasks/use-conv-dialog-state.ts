import { useState } from 'react';
import type { UploadFile } from '@/lib/api';
import type { PickTarget } from './FilePicker';

/** 对话面板的弹窗/浮层开关账：会话级弹窗（旁路/扩展日志/事件链/分享/回退/
 *  改动汇总/用量）、文件与引用选择器、大图、全屏与两枚确认框。 */
export function useConvDialogState() {
  const [sideOpen, setSideOpen] = useState(false);
  const [extExecOpen, setExtExecOpen] = useState(false);
  const [paneChainOpen, setPaneChainOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [rewindOpen, setRewindOpen] = useState(false);
  const [paneAnswerOpen, setPaneAnswerOpen] = useState(false);
  const [editsOpen, setEditsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [editsRange, setEditsRange] = useState<{ since: string | null; until: string | null }>({
    since: null,
    until: null,
  });
  const [usageRange, setUsageRange] = useState<{ since: string | null; until: string | null } | null>(null);
  const [picker, setPicker] = useState<{ chip: HTMLElement | null; initial?: PickTarget } | null>(null);
  const [lightbox, setLightbox] = useState<UploadFile | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmMode, setConfirmMode] = useState(false);
  return {
    sideOpen, setSideOpen,
    extExecOpen, setExtExecOpen,
    paneChainOpen, setPaneChainOpen,
    shareOpen, setShareOpen,
    rewindOpen, setRewindOpen,
    paneAnswerOpen, setPaneAnswerOpen,
    editsOpen, setEditsOpen,
    usageOpen, setUsageOpen,
    editsRange, setEditsRange,
    usageRange, setUsageRange,
    picker, setPicker,
    lightbox, setLightbox,
    fullscreen, setFullscreen,
    confirming, setConfirming,
    confirmMode, setConfirmMode,
  };
}
