import { API_BASE, type UploadFile } from '@/lib/api';
import { cleanRefName } from '@/lib/hook-payload';
import type { PickTarget } from './FilePicker';
import { isImageUpload } from './attach';
import {
  ATTACH_ATTR,
  ATTACH_CHIP_CLASS,
  ATTACH_MEDIA_ATTR,
  ATTACH_NAME_ATTR,
  ATTACH_PATH_ATTR,
  ATTACH_PENDING_ATTR,
  ATTACH_PENDING_CHIP_CLASS,
  CMD_ATTR,
  CMD_SIG_ATTR,
  CMD_SRC_ATTR,
  cmdChipClass,
  PROJECT_ATTR,
  PROJECT_CHIP_CLASS,
  PROJECT_NAME_ATTR,
  REF_ATTR,
  REF_CHIP_CLASS,
  REF_KIND_ATTR,
  REF_LINES_ATTR,
  REF_PATH_ATTR,
  REF_PROJECT_ATTR,
  REF_ROOT_ATTR,
  SESSION_ATTR,
  SESSION_CHIP_CLASS,
  SESSION_NAME_ATTR,
  type CmdSigil,
  type CmdSource,
} from './draft-editor';

const TEXT_NODE = 3;

export interface AttachChipPart {
  a: string;
  p: string;
  n: string;
  m: string;
}

export const buildRefChip = (ref: string, target: PickTarget): HTMLElement => {
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(REF_ATTR, ref);
  chip.setAttribute(REF_PATH_ATTR, target.path);
  chip.setAttribute(REF_KIND_ATTR, target.kind);
  if (target.lines) chip.setAttribute(REF_LINES_ATTR, `${target.lines.start}-${target.lines.end}`);
  if (target.projectId != null) chip.setAttribute(REF_PROJECT_ATTR, String(target.projectId));
  if (target.rootId) chip.setAttribute(REF_ROOT_ATTR, target.rootId);
  chip.className = REF_CHIP_CLASS;
  chip.textContent = ref;
  chip.title = ref;
  return chip;
};

export const buildCmdChip = (name: string, source?: CmdSource, sigil?: CmdSigil): HTMLElement => {
  const sig = sigil ?? '/';
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(CMD_ATTR, name);
  if (source) chip.setAttribute(CMD_SRC_ATTR, source);
  if (sig !== '/') chip.setAttribute(CMD_SIG_ATTR, sig);
  chip.className = cmdChipClass(source);
  chip.textContent = `${sig}${name}`;
  return chip;
};

export const buildSessionChip = (sessionId: string, name: string): HTMLElement => {
  const clean = cleanRefName(name);
  const label = clean || sessionId.slice(0, 8);
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(SESSION_ATTR, sessionId);
  chip.setAttribute(SESSION_NAME_ATTR, clean);
  chip.className = SESSION_CHIP_CLASS;
  chip.textContent = `#${label}`;
  chip.title = label;
  return chip;
};

export const buildProjectChip = (projectId: string, name: string): HTMLElement => {
  const clean = cleanRefName(name);
  const label = clean || `p${projectId}`;
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(PROJECT_ATTR, projectId);
  chip.setAttribute(PROJECT_NAME_ATTR, clean);
  chip.className = PROJECT_CHIP_CLASS;
  chip.textContent = `#${label}`;
  chip.title = label;
  return chip;
};

const truncateName = (name: string): string => (name.length > 12 ? `${name.slice(0, 11)}…` : name);

const fillAttachContent = (chip: HTMLElement, part: { a: string; n: string; m: string }): void => {
  if (isImageUpload({ mediaType: part.m })) {
    const img = document.createElement('img');
    img.src = `${API_BASE}/images/${part.a}`;
    img.alt = part.n;
    img.className = 'h-4 w-4 rounded-sm object-cover';
    img.draggable = false;
    chip.appendChild(img);
  } else {
    const icon = document.createElement('span');
    icon.className = 'font-mono text-9 leading-none';
    icon.textContent = '⌘';
    chip.appendChild(icon);
  }
  const label = document.createElement('span');
  label.className = 'min-w-0 truncate';
  label.textContent = truncateName(part.n);
  chip.appendChild(label);
};

export const buildAttachChip = (part: AttachChipPart): HTMLElement => {
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(ATTACH_ATTR, part.a);
  chip.setAttribute(ATTACH_NAME_ATTR, part.n);
  chip.setAttribute(ATTACH_PATH_ATTR, part.p);
  chip.setAttribute(ATTACH_MEDIA_ATTR, part.m);
  chip.className = ATTACH_CHIP_CLASS;
  chip.title = part.n;
  fillAttachContent(chip, part);
  return chip;
};

export const buildPendingAttachChip = (key: string, name: string): HTMLElement => {
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(ATTACH_PENDING_ATTR, key);
  chip.className = ATTACH_PENDING_CHIP_CLASS;
  chip.title = name;
  const spinner = document.createElement('span');
  spinner.className = 'h-3 w-3 shrink-0 animate-spin rounded-full border border-current border-t-transparent';
  chip.appendChild(spinner);
  const label = document.createElement('span');
  label.className = 'min-w-0 truncate';
  label.textContent = truncateName(name);
  chip.appendChild(label);
  return chip;
};

/** 上传落盘：在占位原位置换正式胶囊；上传期间用户可能紧贴着占位继续打字，
 *  这里按 `chipPad` 重新补齐两侧空白，保证落盘路径与文字之间有空格。 */
export const replacePendingAttachChip = (pending: HTMLElement, upload: UploadFile): HTMLElement => {
  const chip = buildAttachChip({
    a: upload.id,
    p: upload.path ?? '',
    n: upload.name,
    m: upload.mediaType,
  });
  const range = document.createRange();
  range.setStartBefore(pending);
  range.collapse(true);
  pending.remove();
  const [lead, trail] = chipPad(range);
  const frag = document.createDocumentFragment();
  lead.forEach((n) => frag.appendChild(n));
  frag.appendChild(chip);
  trail.forEach((n) => frag.appendChild(n));
  range.insertNode(frag);
  return chip;
};

const CHIP_ATTRS_EDGE = [
  REF_ATTR,
  CMD_ATTR,
  ATTACH_ATTR,
  ATTACH_PENDING_ATTR,
  SESSION_ATTR,
  PROJECT_ATTR,
];

export const isChipEdge = (node: Node | null): boolean =>
  node?.nodeType === 1 &&
  CHIP_ATTRS_EDGE.some((a) => (node as HTMLElement).getAttribute(a) != null);

const isTrailingBr = (node: Node | null): boolean =>
  node?.nodeType === 1 && (node as HTMLElement).tagName === 'BR' && node.parentNode?.lastChild === node;

const edgeChar = (node: Node | null, fromEnd: boolean): string => {
  if (!node) return '';
  if (node.nodeType === TEXT_NODE) {
    const v = node.nodeValue ?? '';
    if (!v) return '';
    return fromEnd ? v[v.length - 1]! : v[0]!;
  }
  if (node.nodeType !== 1) return '';
  const el = node as HTMLElement;
  if (el.tagName === 'BR') return '\n';
  if (isChipEdge(el)) return 'x';
  const kids = Array.from(el.childNodes);
  if (fromEnd) {
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const c = edgeChar(kids[i]!, true);
      if (c !== '') return c;
    }
  } else {
    for (const kid of kids) {
      if (isTrailingBr(kid)) continue;
      const c = edgeChar(kid, false);
      if (c !== '') return c;
    }
  }
  return '';
};

export const neighborChar = (range: Range | null, dir: 'prev' | 'next'): string => {
  if (!range) return '';
  const c = range.startContainer;
  const off = range.startOffset;
  if (c.nodeType === TEXT_NODE) {
    const v = c.nodeValue ?? '';
    if (dir === 'prev') {
      if (off > 0) return v[off - 1] ?? '';
      let sib = c.previousSibling;
      while (sib) {
        const ch = edgeChar(sib, true);
        if (ch !== '') return ch;
        sib = sib.previousSibling;
      }
      return '';
    }
    if (off < v.length) return v[off] ?? '';
    let sib = c.nextSibling;
    while (sib) {
      if (!isTrailingBr(sib)) {
        const ch = edgeChar(sib, false);
        if (ch !== '') return ch;
      }
      sib = sib.nextSibling;
    }
    return '';
  }
  const kids = c.childNodes;
  if (dir === 'prev') {
    for (let i = Math.min(off, kids.length) - 1; i >= 0; i -= 1) {
      const ch = edgeChar(kids[i]!, true);
      if (ch !== '') return ch;
    }
    return '';
  }
  for (let i = Math.max(0, off); i < kids.length; i += 1) {
    const kid = kids[i]!;
    if (isTrailingBr(kid)) continue;
    const ch = edgeChar(kid, false);
    if (ch !== '') return ch;
  }
  return '';
};

export const chipPad = (range: Range | null): [Node[], Node[]] => {
  const prev = neighborChar(range, 'prev');
  const next = neighborChar(range, 'next');
  const lead = prev !== '' && !/\s/.test(prev);
  const trail = next === '' || !/\s/.test(next);
  return [lead ? [document.createTextNode(' ')] : [], trail ? [document.createTextNode(' ')] : []];
};

export const tailGlued = (el: HTMLDivElement): boolean => {
  const last = el.lastChild;
  if (last == null) return false;
  return last.nodeType === TEXT_NODE
    ? !/\s$/.test(last.nodeValue ?? '')
    : (last as HTMLElement).tagName !== 'BR';
};

const isLineBoundary = (node: ChildNode | null): boolean => {
  if (!node) return true;
  if (node.nodeType !== 1) return false;
  const tag = (node as HTMLElement).tagName;
  return tag === 'BR' || tag === 'DIV' || tag === 'P' || tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE';
};

/** 移走胶囊后收尾两侧空白：两边都有空格时只留前侧那一个，行首/行尾的孤立
 *  占位空格直接摘掉，避免源位置留下双空格或悬空空格。 */
export const cleanupChipSeam = (prev: ChildNode | null, next: ChildNode | null): void => {
  const pText = prev?.nodeType === TEXT_NODE ? (prev as Text) : null;
  const nText = next?.nodeType === TEXT_NODE ? (next as Text) : null;
  if (!pText && !nText) return;
  const pv = pText?.nodeValue ?? '';
  const nv = nText?.nodeValue ?? '';
  const pOnlySpace = pText != null && /^\s+$/.test(pv);
  const nOnlySpace = nText != null && /^\s+$/.test(nv);
  if (pText && nText && /\s$/.test(pv) && /^\s/.test(nv)) {
    const rest = nv.replace(/^\s+/, '');
    if (rest === '') nText.remove();
    else nText.nodeValue = rest;
  }
  if (pText?.isConnected && pOnlySpace && (isLineBoundary(pText.previousSibling) || isLineBoundary(pText.nextSibling))) {
    pText.remove();
  }
  if (nText?.isConnected && nOnlySpace && (isLineBoundary(nText.previousSibling) || isLineBoundary(nText.nextSibling))) {
    nText.remove();
  }
};

export const removeChipWithPad = (chip: HTMLElement): void => {
  const prev = chip.previousSibling;
  const next = chip.nextSibling;
  chip.remove();
  cleanupChipSeam(prev, next);
};
