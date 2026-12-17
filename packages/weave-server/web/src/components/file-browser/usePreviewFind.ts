import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { ProjectFileEntry } from '@/lib/api';
import { useDocumentKeydown } from '@/components/picker/use-document-keydown';
import { MARKDOWN_EXT, previewKindOf } from './preview-kind';
import { useCodePreviewFind, type PreviewFindController as BasePreviewFindController } from './useCodePreviewFind';

export interface PreviewFindController extends BasePreviewFindController {
  rawView: boolean;
  setRawView: Dispatch<SetStateAction<boolean>>;
  wrapText: boolean;
  setWrapText: Dispatch<SetStateAction<boolean>>;
}

/** 预览里的查找 / 跳行 / 原始视图开关（CodeMirror 视图引用由共享查找域持有）。 */
export function usePreviewFind(current: ProjectFileEntry | undefined): PreviewFindController {
  const base = useCodePreviewFind();
  /** markdown 原始视图开关（默认渲染视图）：查找/跳行只认原始视图——渲染成
   *  prose 之后 CodeMirror 不在了，高亮与跳转没有落点。换文件重置回预览。 */
  const [rawView, setRawView] = useState(false);
  /** 原始格式预览的自动换行开关（CodeMirror lineWrapping；默认开）。 */
  const [wrapText, setWrapText] = useState(true);

  // 换一条选中：查找条重来；markdown 回到渲染视图
  useEffect(() => {
    base.reset();
    setRawView(false);
  }, [current?.path, base.reset]);

  // 原始格式预览的快捷键：Ctrl+F 查找 / Ctrl+G 跳到行（bar 已开则切到另一格）。
  // 文本文件预览在场上就拦（preventDefault 不给浏览器 find/搜索抢键）——markdown
  // 渲染态 Ctrl+F 顺手切到原始视图并开查找（渲染态没有高亮落点，先回原始才有处找）；
  // 目录/图片/iframe 里没意义，不拦（浏览器默认照走）。
  useDocumentKeydown((e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (!current || current.kind !== 'file') return;
    if (previewKindOf(current.name) !== 'text') return;
    const k = e.key.toLowerCase();
    if (k !== 'f' && k !== 'g') return;
    e.preventDefault();
    e.stopPropagation();
    if (MARKDOWN_EXT.test(current.name) && !rawView) {
      // 渲染态：Ctrl+F = 回原始视图并开查找；Ctrl+G 渲染态没有行号可跳，只吞键
      if (k === 'f') {
        setRawView(true);
        base.setBar('find');
      }
      return;
    }
    base.setBar((b) => (k === 'f' ? (b === 'find' ? null : 'find') : b === 'line' ? null : 'line'));
  });

  return { ...base, rawView, setRawView, wrapText, setWrapText };
}
