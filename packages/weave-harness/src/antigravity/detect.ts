import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Detector } from '../driver.js';

const MARKERS = ['.agents'] as const;

function present(dir: string): boolean {
  return MARKERS.some((m) => existsSync(path.join(dir, m)));
}

/**
 * Antigravity Detector，markers：`.agents/`（hooks/skills/rules 的工作区目录）。
 * 不认 `AGENTS.md`——它与 codex 的 marker 撞名，对任何 weave 项目假阳性；agy
 * 独有的落盘面只在 `.agents/`。
 */
export const ANTIGRAVITY_DETECTOR: Detector = {
  markers: MARKERS,
  present,
  detect: (dir) => ({ harness: 'antigravity', present: present(dir) }),
};
