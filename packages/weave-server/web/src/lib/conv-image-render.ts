import { parseMarkdown } from './conv-markdown';
import { renderMermaidImage, type MermaidImage } from './mermaid';
import { visualizeSegments, hasVisualizeRef } from '../components/tasks/conv-model';
import { themeAliasCss, themeVarsOf } from './visualization';
import type { Theme } from './theme';
import { drawConversation } from './conv-image-draw';
import { layoutConversation } from './conv-image-layout';
import {
  CODE_PAD,
  FONTS,
  TEXT_MAX,
  type ConvImageEntry,
  type ConvImageOpts,
  type Measure,
} from './conv-image-types';

/**
 * 先把消息里所有 ```mermaid 围栏渲染成位图（按图源去重；渲染失败的一块就不进表，
 * 排版时回落成普通代码块——出图宁可照抄源码，也不留个空框）。画布要的是实际
 * 尺寸，而排版必须**先知道**这块占多高，故必须排在 layout 之前。
 */
export async function prepareDiagrams(
  entries: readonly ConvImageEntry[],
  theme: Theme,
): Promise<Map<string, MermaidImage>> {
  const out = new Map<string, MermaidImage>();
  for (const e of entries) {
    for (const b of parseMarkdown(e.text)) {
      if (b.kind !== 'code' || b.lang !== 'mermaid') continue;
      const code = b.lines.join('\n');
      if (!code.trim() || out.has(code)) continue;
      try {
        out.set(code, await renderMermaidImage(code, theme, TEXT_MAX - CODE_PAD * 2));
      } catch {
        // 图源坏了：这一块按代码块出，不阻断整张图
      }
    }
  }
  return out;
}

/**
 * 渲染块位图：正文里的引用行按序对应这里的位图（`ConvImageEntry.frags`）。
 * fragment 经 materialize 包成完整文档 → foreignObject SVG → Image 解码——
 * canvas 画不了活 iframe，foreignObject 是唯一的「HTML 进位图」通道。
 * 渲染失败的一块不进数组（排版回落占位行），不阻断整张图。
 */
export async function prepareFrags(
  entries: readonly ConvImageEntry[],
  fetchFragment: (path: string) => Promise<string>,
  theme: Theme,
): Promise<MermaidImage[][]> {
  const out: MermaidImage[][] = [];
  for (const e of entries) {
    const frags: MermaidImage[] = [];
    if (hasVisualizeRef(e.text)) {
      for (const seg of visualizeSegments(e.text)) {
        if (seg.kind !== 'viz') continue;
        try {
          const html = await fetchFragment(seg.ref.path);
          frags.push(await renderFragmentImage(html, theme));
        } catch {
          // 取不到/渲不出：这一块按占位行出，不阻断整张图
        }
      }
    }
    out.push(frags);
  }
  return out;
}

/** fragment HTML → PNG data URL（导出 HTML 内联用）：与分享图片同一份光栅化与主题注入，2 倍出图。 */
export async function renderFragmentPng(fragmentHtml: string, theme: Theme): Promise<string> {
  const { img, w, h } = await renderFragmentImage(fragmentHtml, theme);
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d context unavailable');
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/png');
}

/** fragment HTML → 位图（foreignObject SVG 光栅化；宽度压到气泡内宽）。
 *  fragment 契约只认 weave 的语义变量，主题色必须随主题注入到包裹层——不注入时
 *  卡片底色全透明、字色回落到包裹层的默认色。 */
async function renderFragmentImage(fragmentHtml: string, theme: Theme): Promise<MermaidImage> {
  const width = TEXT_MAX - CODE_PAD * 2;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="10">` +
    `<foreignObject width="100%" height="100%">` +
    `<div xmlns="http://www.w3.org/1999/xhtml" id="viz-measure-root" style="width:${width}px;"></div>` +
    `</foreignObject></svg>`;
  // 先量高：把 fragment 塞进量高容器，借一次光栅化读 scrollHeight
  const vars = themeAliasCss(theme, themeVarsOf()).replace(/\s+/g, ' ');
  const probeDiv = `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${width}px;font:12px sans-serif;color:var(--foreground);${vars}">${fragmentHtml}</div>`;
  const probeSvg = svg.replace(
    `<div xmlns="http://www.w3.org/1999/xhtml" id="viz-measure-root" style="width:${width}px;"></div>`,
    probeDiv,
  );
  const probeImg = await svgImage(probeSvg);
  const height = Math.max(40, Math.min(probeImg.height || 200, 1600));
  const finalSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<foreignObject width="100%" height="100%">${probeDiv}</foreignObject></svg>`;
  const img = await svgImage(finalSvg);
  return { img, w: width, h: height };
}

/** SVG 字符串 → 解码好的 Image（foreignObject 要求 data URL 同源加载）。 */
function svgImage(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('svg image decode failed'));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
}

const MD_IMAGE_MAX_H = 900;

function rasterImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image decode failed'));
    img.src = src;
  });
}

async function scaledImage(data: string): Promise<MermaidImage | null> {
  try {
    const img = await rasterImage(data);
    const nw = img.naturalWidth || img.width || 1;
    const nh = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, TEXT_MAX / nw, MD_IMAGE_MAX_H / nh);
    return {
      img,
      w: Math.max(1, Math.round(nw * scale)),
      h: Math.max(1, Math.round(nh * scale)),
    };
  } catch {
    return null;
  }
}

/** markdown 图片 data URL → 排版可用的位图（按气泡内宽/高度上限缩放；解码失败跳过）。 */
export async function prepareMarkdownImages(
  entries: readonly ConvImageEntry[],
  dataUrls: ReadonlyMap<string, string>,
): Promise<void> {
  const decoded = new Map<string, MermaidImage>();
  for (const [src, data] of dataUrls) {
    const image = await scaledImage(data);
    if (image) decoded.set(src, image);
  }
  if (decoded.size === 0) return;
  for (const entry of entries) entry.mdImages = decoded;
}

export async function prepareAttachmentImages(
  entries: readonly ConvImageEntry[],
  dataUrls: ReadonlyMap<string, string>,
): Promise<void> {
  const decoded = new Map<string, MermaidImage>();
  for (const [id, data] of dataUrls) {
    const image = await scaledImage(data);
    if (image) decoded.set(id, image);
  }
  for (const entry of entries) {
    const attachments = entry.imageAttachments ?? [];
    if (attachments.length === 0) continue;
    const images = attachments
      .map((a) => decoded.get(a.id))
      .filter((image): image is MermaidImage => image != null);
    if (images.length > 0) entry.attachmentImages = images;
  }
}

export async function renderConversationImage(
  entries: readonly ConvImageEntry[],
  opts: ConvImageOpts,
  fetchFragment?: (path: string) => Promise<string>,
): Promise<Blob> {
  const probe = document.createElement('canvas').getContext('2d');
  if (!probe) throw new Error('canvas 2d context unavailable');
  const measure: Measure = (font, text) => {
    probe.font = FONTS[font];
    return probe.measureText(text).width;
  };
  const diagrams = await prepareDiagrams(entries, opts.theme);
  if (fetchFragment) {
    const fragLists = await prepareFrags(entries, fetchFragment, opts.theme);
    entries.forEach((e, i) => {
      if (fragLists[i]?.length) e.frags = fragLists[i];
    });
  }
  const layout = layoutConversation(measure, entries, opts, diagrams);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(layout.width * layout.scale);
  canvas.height = Math.round(layout.height * layout.scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d context unavailable');
  ctx.scale(layout.scale, layout.scale);
  drawConversation(ctx, layout);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('image encoding failed');
  return blob;
}

export function imageFileName(label: string, at: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const safe = label.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const ts =
    `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}` +
    `-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `${safe || 'conversation'}-${ts}.png`;
}

