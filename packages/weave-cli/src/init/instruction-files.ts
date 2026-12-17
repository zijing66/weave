import path from 'node:path';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import {
  HARNESS_INSTRUCTION_COMPONENT,
  HARNESS_INSTRUCTION_FILES,
  HARNESS_LOCAL_INSTRUCTION_FILES,
  type Harness,
} from '@weavecode/core';
import {
  generateClaudeMd,
  generateClaudeMdSection,
  mergeClaudeMd,
  type ClaudeMdTemplate,
} from './claudemd-gen.js';
import { t } from '../i18n/index.js';

/**
 * Step 8 的落盘策略（local-first，细节见 executor.ts Step 8 注释）：
 *
 * - append 语义（claude）：托管块恒写本机文件（与共享指令文件叠加生效，项目
 *   共享文件零污染）。
 * - override 语义（codex / antigravity）：同读共享指令文件、override 语义同构——
 *   同一份块一次写入服务多者。根目录已有共享指令文件（真文件或 symlink）→ 块
 *   并入它（同目录 override 会压掉共享文件，见 codex-rs agents_md.rs）；没有 →
 *   写本机 override（走 exclude）。
 *
 * 两条路径都幂等：块已在则原位替换，不在则尾部追加，块外内容逐字节保留；
 * 并入结果与现文件逐字节相同时不写盘（重跑 init 不抖 mtime）。
 */

export interface InstructionFilesInput {
  selected: readonly Harness[];
  components: { claudeMd: boolean; agentsMd: boolean };
  template: ClaudeMdTemplate;
  projectName: string;
}

export interface InstructionFilesResult {
  created: string[];
  merged: string[];
  /** i18n 已渲染的提示行（fresh local / 并入共享文件）。 */
  notes: string[];
}

async function mergeInto(
  file: string,
  input: InstructionFilesInput,
): Promise<'created' | 'merged' | 'unchanged'> {
  const section = generateClaudeMdSection(input);
  const existing = await readFile(file, 'utf-8').catch(() => null);
  if (existing === null) {
    await writeFile(file, generateClaudeMd(input), 'utf-8');
    return 'created';
  }
  const next = mergeClaudeMd(existing, section);
  if (next === existing) return 'unchanged';
  await writeFile(file, next, 'utf-8');
  return 'merged';
}

export async function writeInstructionFiles(
  dir: string,
  input: InstructionFilesInput,
): Promise<InstructionFilesResult> {
  const created: string[] = [];
  const merged: string[] = [];
  const notes: string[] = [];

  const active = input.selected.filter((h) => input.components[HARNESS_INSTRUCTION_COMPONENT[h]]);
  const groups = new Map<string, Harness[]>();
  for (const h of active) {
    const localFile = HARNESS_LOCAL_INSTRUCTION_FILES[h].file;
    groups.set(localFile, [...(groups.get(localFile) ?? []), h]);
  }

  for (const [localFile, harnesses] of groups) {
    const semantics = HARNESS_LOCAL_INSTRUCTION_FILES[harnesses[0]!].semantics;
    if (semantics === 'append') {
      const file = path.join(dir, localFile);
      const outcome = await mergeInto(file, input);
      (outcome === 'created' ? created : merged).push(file);
      if (outcome === 'created') {
        notes.push(t('init.instruction.localCreated', { file: localFile }));
      }
      continue;
    }

    const sharedFile = HARNESS_INSTRUCTION_FILES[harnesses[0]!][0];
    const sharedPath = path.join(dir, sharedFile);
    const overridePath = path.join(dir, localFile);
    const st = await lstat(sharedPath).catch(() => null);
    const shareWithAgents = st !== null && (st.isFile() || st.isSymbolicLink());
    const file = shareWithAgents ? sharedPath : overridePath;
    const outcome = await mergeInto(file, input);
    if (outcome !== 'unchanged') {
      (outcome === 'created' ? created : merged).push(file);
      if (shareWithAgents) {
        notes.push(t('init.instruction.agentsMerged', { file: sharedFile }));
      } else if (outcome === 'created') {
        notes.push(t('init.instruction.localCreated', { file: localFile }));
      }
    }
  }

  return { created, merged, notes };
}
