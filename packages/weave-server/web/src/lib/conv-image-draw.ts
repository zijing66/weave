import {
  BLOCK_HEADER_H,
  BUBBLE_PAD,
  BUBBLE_SKIN,
  CODE_PAD,
  FONTS,
  META_LH,
  PAGE,
  QUOTE_BAR,
  SMALL_LH,
  TABLE_PAD,
  TEXT,
  type BoxBlock,
  type ConvImageLayout,
  type ConvImageLine,
  type ConvImageSpan,
  type Palette,
} from './conv-image-types';

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawSpan(
  ctx: CanvasRenderingContext2D,
  s: ConvImageSpan,
  x: number,
  y: number,
  lh: number,
): void {
  ctx.font = FONTS[s.font];
  if (s.bg || s.border) {
    roundRect(ctx, x - 2, y - 1, s.w + 4, lh - 4, 3);
    if (s.bg) {
      ctx.fillStyle = s.bg;
      ctx.fill();
    }
    if (s.border) {
      ctx.save();
      ctx.lineWidth = 1;
      ctx.strokeStyle = s.border;
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.fillStyle = s.fg;
  ctx.fillText(s.text, x, y);
  if (s.underline || s.strike) {
    ctx.strokeStyle = s.fg;
    ctx.beginPath();
    const ly = s.underline ? y + lh - 4 : y + lh / 2 + 1;
    ctx.moveTo(x, ly);
    ctx.lineTo(x + s.w, ly);
    ctx.stroke();
  }
}

function drawLines(
  ctx: CanvasRenderingContext2D,
  lines: readonly ConvImageLine[],
  x0: number,
  y0: number,
): void {
  let y = y0;
  for (const line of lines) {
    y += line.gap;
    if (line.marker) {
      ctx.font = FONTS[line.marker.font];
      ctx.fillStyle = line.marker.fg;
      ctx.fillText(line.marker.text, x0 + line.indent, y);
    }
    let x = x0 + line.indent + (line.marker?.w ?? 0);
    for (const s of line.spans) {
      drawSpan(ctx, s, x, y, line.lh);
      x += s.w;
    }
    y += line.lh;
  }
}

export function drawConversation(ctx: CanvasRenderingContext2D, layout: ConvImageLayout): void {
  const pal = TEXT[layout.theme];
  if (!layout.bare) {
    ctx.fillStyle = PAGE[layout.theme];
    ctx.fillRect(0, 0, layout.width, layout.height);
  }
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.lineWidth = 1;
  for (const b of layout.bubbles) {
    const skin = BUBBLE_SKIN[layout.theme][b.variant];
    // bare 画布贴合气泡：描边内缩半像素，免得圆角框线被画布边缘裁掉一半
    const inset = layout.bare ? 0.5 : 0;
    roundRect(ctx, b.x + inset, b.y + inset, b.w - inset * 2, b.h - inset * 2, 8);
    ctx.fillStyle = skin.fill;
    ctx.fill();
    ctx.strokeStyle = skin.stroke;
    ctx.stroke();
    const x0 = b.x + BUBBLE_PAD;
    const innerW = b.w - BUBBLE_PAD * 2;
    let mx = x0;
    for (const s of b.meta.left) {
      drawSpan(ctx, s, mx, b.y + BUBBLE_PAD, META_LH);
      mx += s.w;
    }
    mx = x0 + innerW - b.meta.right.reduce((n, s) => n + s.w, 0);
    for (const s of b.meta.right) {
      drawSpan(ctx, s, mx, b.y + BUBBLE_PAD, META_LH);
      mx += s.w;
    }
    const y0 = b.y + BUBBLE_PAD + b.metaH;
    for (const blk of b.blocks) {
      const by = y0 + blk.y;
      if (blk.kind === 'rule') {
        ctx.strokeStyle = pal.tableBorder;
        ctx.beginPath();
        ctx.moveTo(x0, by + 0.5);
        ctx.lineTo(x0 + innerW, by + 0.5);
        ctx.stroke();
        continue;
      }
      if (blk.kind === 'flow') {
        drawLines(ctx, blk.lines, x0, by);
        continue;
      }
      if (blk.kind === 'box') {
        if (blk.header) {
          drawBlock(ctx, x0, by, blk, pal);
          continue;
        }
        if (blk.fill || blk.border) {
          roundRect(ctx, x0, by, blk.w, blk.h, 4);
          if (blk.fill) {
            ctx.fillStyle = blk.fill;
            ctx.fill();
          }
          if (blk.border) {
            ctx.strokeStyle = blk.border;
            ctx.stroke();
          }
        }
        if (blk.leftBar) {
          ctx.fillStyle = blk.leftBar;
          ctx.fillRect(x0, by, QUOTE_BAR, blk.h);
        }
        if (blk.image) {
          ctx.save();
          roundRect(ctx, x0, by, blk.w, blk.h, 4);
          ctx.clip();
          ctx.drawImage(blk.image.img, x0 + blk.pad, by + blk.pad, blk.image.w, blk.image.h);
          ctx.restore();
          continue;
        }
        drawLines(ctx, blk.lines, x0, by + blk.pad);
        continue;
      }
      let ry = by;
      for (const row of blk.rows) {
        if (row.head) {
          ctx.fillStyle = pal.tableHeadBg;
          ctx.fillRect(x0, ry, blk.w, row.h);
        }
        let cellX = x0;
        row.cells.forEach((lines, i) => {
          lines.forEach((l, k) =>
            drawLines(ctx, [{ ...l, indent: TABLE_PAD, gap: 0 }], cellX, ry + TABLE_PAD + k * SMALL_LH),
          );
          cellX += blk.colW[i] ?? 0;
        });
        ctx.strokeStyle = pal.tableBorder;
        ctx.beginPath();
        ctx.moveTo(x0, ry + 0.5);
        ctx.lineTo(x0 + blk.w, ry + 0.5);
        ctx.moveTo(x0, ry + row.h + 0.5);
        ctx.lineTo(x0 + blk.w, ry + row.h + 0.5);
        ctx.stroke();
        ry += row.h;
      }
      let cx = x0;
      ctx.strokeStyle = pal.tableBorder;
      for (const cw of blk.colW) {
        ctx.beginPath();
        ctx.moveTo(cx + 0.5, by);
        ctx.lineTo(cx + 0.5, by + blk.h);
        ctx.stroke();
        cx += cw;
      }
      ctx.beginPath();
      ctx.moveTo(cx + 0.5, by);
      ctx.lineTo(cx + 0.5, by + blk.h);
      ctx.stroke();
    }
  }
}

/**
 * 嵌入块（渲染块 / mermaid 图）：与面板里的块同款——投影 + 纵向渐变的卡片壳，
 * 顶上一条蓝色渐变标题栏（顶部内高光、压在内容上的投影），位图画在标题栏下方。
 */
function drawBlock(ctx: CanvasRenderingContext2D, x: number, y: number, blk: BoxBlock, pal: Palette): void {
  const radius = 8;
  ctx.save();
  ctx.shadowColor = pal.blockShadow;
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 3;
  const frame = ctx.createLinearGradient(0, y, 0, y + blk.h);
  frame.addColorStop(0, pal.blockFrameFrom);
  frame.addColorStop(1, pal.blockFrameTo);
  roundRect(ctx, x, y, blk.w, blk.h, radius);
  ctx.fillStyle = frame;
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = pal.blockBorder;
  roundRect(ctx, x, y, blk.w, blk.h, radius);
  ctx.stroke();

  ctx.save();
  roundRect(ctx, x, y, blk.w, blk.h, radius);
  ctx.clip();
  const head = ctx.createLinearGradient(0, y, 0, y + BLOCK_HEADER_H);
  head.addColorStop(0, pal.blockHeaderFrom);
  head.addColorStop(1, pal.blockHeaderTo);
  ctx.fillStyle = head;
  ctx.fillRect(x, y, blk.w, BLOCK_HEADER_H);
  ctx.fillStyle = 'rgba(255,255,255,0.10)';
  ctx.fillRect(x, y, blk.w, 1);
  ctx.fillStyle = pal.blockBorder;
  ctx.fillRect(x, y + BLOCK_HEADER_H - 1, blk.w, 1);
  ctx.fillStyle = 'rgba(0,0,0,0.20)';
  ctx.fillRect(x, y + BLOCK_HEADER_H, blk.w, 2);
  ctx.restore();

  // 标题文字超宽裁掉（与面板里 truncate 同义）
  ctx.save();
  ctx.beginPath();
  ctx.rect(x + CODE_PAD, y, blk.w - CODE_PAD * 2, BLOCK_HEADER_H);
  ctx.clip();
  ctx.fillStyle = pal.blockHeaderText;
  ctx.font = FONTS.mono;
  ctx.fillText(blk.header?.label ?? '', x + CODE_PAD, y + Math.round((BLOCK_HEADER_H - SMALL_LH) / 2));
  ctx.restore();

  if (blk.image) {
    ctx.drawImage(blk.image.img, x + blk.pad, y + BLOCK_HEADER_H + blk.pad, blk.image.w, blk.image.h);
  }
}
