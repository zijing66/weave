import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness, HookRule } from '@weavecode/core';
import { getDataDir, getHooksDir } from '../db/paths.js';
import type { ProjectRow, ProjectRepository } from '../repositories/projects.js';
import { liveVisualRefOf, type VisualRef } from './visualizations.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { MirrorSessionContext } from '../daemon/session-context.js';
import type { HookRuleRegistry } from './registry.js';
import type { HookEventBus } from './bus.js';
import { projectLabel } from './match.js';

/**
 * hook 文件化管道的 daemon 侧落点（`<dataDir>/hooks/`）：
 * - `inbox/<shard>.jsonl`  hook → daemon 事件采集（hook-handler.cjs 只追加）
 * - `mirror/<shard>.json`  daemon → hook 注入计划（本模块原子重写）
 * - `outbox/<shard>.jsonl` daemon → hook 顺延注入（消费侧追加、hook 消费即删行）
 *
 * 目录名/shard 算法/文档形是跨端契约：生成脚本无依赖不能 import，helpers-gen.ts
 * 以字面量保持同步。
 */

export const MIRROR_VERSION = 1;
export const OUTBOX_MAX_LINES = 200;

/** shard = 项目 token 的哈希前缀：纯分片键，不含语义；行内自带 token 解析项目。 */
export function hookShardId(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

export function hooksRoot(dataDir?: string): string {
  return getHooksDir(dataDir);
}

export function mirrorPathOf(hooksDir: string, shardId: string): string {
  return join(hooksDir, 'mirror', `${shardId}.json`);
}

export function outboxPathOf(hooksDir: string, shardId: string): string {
  return join(hooksDir, 'outbox', `${shardId}.jsonl`);
}

/** mirror 规则条目（hook 本地匹配所需的投影；数组序 = 匹配序 = priority 降序）。 */
export interface MirrorRule {
  id: string;
  name: string;
  /**
   * 归属 harness（'any' = 各 harness 都该吃）。同一项目的各 harness 共读一份
   * 镜像，故必须逐条盖章、由生成脚本按自己的 harness 过滤——不能在这一侧按某个
   * harness 剪枝。
   */
  harness: Harness | 'any';
  events: string[];
  tools: string[] | null;
  globs: string[] | null;
  template: string;
}

export interface HookMirrorDoc {
  version: number;
  /** {project} 模板变量（项目根 basename，与 dispatcher 的 projectLabel 同源）。 */
  project: string;
  pendingTitles: Record<string, string>;
  rules: MirrorRule[];
  /**
   * 会话 → 活跃渲染块引用（weave 内建续投）：hook-handler 在 UserPromptSubmit
   * 把这行原样追加进 additionalContext，模型忘写时面板不会消失。字段可缺席
   * （老 mirror），缺席 = 不续投。
   */
  visualizations?: Record<string, VisualRef>;
  /** 会话 → 跨项目元信息快照（只放可用项目；键 = 真实 sessionId）。 */
  sessionContexts?: Record<string, MirrorSessionContext>;
}

/**
 * 项目 → hook 本地注入计划。只投影 inject 规则（manual/webhook/log/plugin 的
 * 动作都在消费侧）；crossProjectOnly 需要全项目表参与判定、hook 无法本地裁决
 * → 不投影，其注入走 outbox 顺延。
 */
export function buildMirrorDoc(
  project: ProjectRow,
  rules: HookRule[],
  pendingTitles: Record<string, string>,
  visualizations: Record<string, VisualRef> = {},
  sessionContexts: Record<string, MirrorSessionContext> = {},
): HookMirrorDoc {
  const mirrored: MirrorRule[] = [];
  for (const rule of [...rules].sort((a, b) => b.priority - a.priority)) {
    if (rule.source.kind !== 'hook-event') continue;
    if (rule.handler.type !== 'inject') continue;
    if (!rule.enabled) continue;
    if (rule.projectId !== null && rule.projectId !== project.id) continue;
    if (rule.filter.crossProjectOnly) continue;
    mirrored.push({
      id: rule.id,
      name: rule.name,
      harness: rule.source.harness,
      events: [rule.source.event],
      tools: rule.filter.toolNames?.length ? [...rule.filter.toolNames] : null,
      globs: rule.filter.pathGlobs?.length ? [...rule.filter.pathGlobs] : null,
      template: rule.handler.template,
    });
  }
  return {
    version: MIRROR_VERSION,
    project: projectLabel(project.path),
    pendingTitles,
    rules: mirrored,
    visualizations,
    ...(Object.keys(sessionContexts).length > 0 ? { sessionContexts } : {}),
  };
}

export interface MirrorWriterDeps {
  /** 覆盖 dataDir（测试注入）；缺省 getDataDir()。 */
  dataDir?: string;
  projects: Pick<ProjectRepository, 'list' | 'getById'>;
  rules: Pick<HookRuleRegistry, 'list'>;
  sessions: Pick<SessionRepository, 'mirrorRows' | 'getBySessionId'>;
  sessionContexts?: { mirrorContextsForHost(hostProjectId: number): Record<string, MirrorSessionContext> };
}

/**
 * 把注入计划镜像到 `<dataDir>/hooks/mirror/<shard>.json`（tmp + rename 原子换）。
 * 同步点：规则变更（registry.onChange → syncAll）、会话标题变更（bus
 * session.renamed / PATCH rename → syncProject）。写失败吞掉——mirror 缺失只损失
 * 注入，采集不受影响（hook 对缺失/坏 mirror 按空计划处理）。
 */
export class MirrorWriter {
  private readonly dataDir: string;

  constructor(private readonly deps: MirrorWriterDeps) {
    this.dataDir = deps.dataDir ?? getDataDir();
  }

  syncAll(): void {
    // list() 只含活跃项目——归档项目的镜像不重写（归档时已焚毁）。
    for (const project of this.deps.projects.list()) {
      this.syncProject(project.id);
    }
  }

  syncProject(projectId: number): boolean {
    const project = this.deps.projects.getById(projectId);
    if (!project || project.archivedAt) return false; // 归档项目不喂镜像（文件已随归档焚毁）
    const pendingTitles: Record<string, string> = {};
    const visualizations: Record<string, VisualRef> = {};
    for (const session of this.deps.sessions.mirrorRows(projectId)) {
      if (session.pendingTitle) pendingTitles[session.sessionId] = session.pendingTitle;
      // 我只回填「最近一轮真的展示过、文件还在」的块；粘性由 Stop 入库写入
      // visual_ref 维持（无引用的 Stop 不覆盖旧值）。
      const ref = session.visualRef ? liveVisualRefOf(session.visualRef) : null;
      if (ref) visualizations[session.sessionId] = ref;
    }
    const sessionContexts = this.deps.sessionContexts?.mirrorContextsForHost(project.id) ?? {};
    return this.write(
      project.token,
      buildMirrorDoc(project, this.deps.rules.list(), pendingTitles, visualizations, sessionContexts),
    );
  }

  write(token: string, doc: HookMirrorDoc): boolean {
    try {
      const target = mirrorPathOf(hooksRoot(this.dataDir), hookShardId(token));
      mkdirSync(join(hooksRoot(this.dataDir), 'mirror'), { recursive: true });
      const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      const text = JSON.stringify(doc);
      writeFileSync(tmp, text);
      renameSync(tmp, target);
      const readBack = readFileSync(target, 'utf-8');
      if (readBack !== text) throw new Error('mirror read-back mismatch');
      return true;
    } catch {
      // mirror 写失败 = 注入降级，采集不受影响；调用方据返回值记 mirrorError
      return false;
    }
  }

  /** bus 订阅：session.renamed（改名挂起/采纳/交付落定）→ 该会话所属项目的 mirror 重同步。 */
  attachToBus(bus: Pick<HookEventBus, 'subscribe'>): void {
    bus.subscribe((message) => {
      if (message.kind !== 'session.renamed' || !message.sessionId) return;
      const session = this.deps.sessions.getBySessionId(message.sessionId);
      if (session?.projectId != null) this.syncProject(session.projectId);
    });
  }
}

export interface OutboxEntry {
  sessionId: string;
  text: string;
  /** 同会话同 key 只保留最新一条（last-write-wins，如 MCP App model context）。 */
  key?: string;
}

/**
 * inbox 追加（daemon 侧）：旧版 hook-handler 的 POST /hooks 兼容口把报告转投
 * 这里，与新版 hook 走同一条采集管道。行形 `{v, token, report}` 是跨端契约。
 */
export function appendInbox(hooksDir: string, token: string, report: unknown): void {
  const dir = join(hooksDir, 'inbox');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 行内带 per-project token（旁路凭据，§3）：hooks 目录账面 0600 口径
  writeFileSync(
    join(dir, `${hookShardId(token)}.jsonl`),
    JSON.stringify({ v: 1, token, report }) + '\n',
    { flag: 'a', mode: 0o600 },
  );
}

function rewriteOutbox(
  hooksDir: string,
  token: string,
  mutate: (lines: string[]) => string[],
): void {
  try {
    const file = outboxPathOf(hooksDir, hookShardId(token));
    mkdirSync(join(hooksDir, 'outbox'), { recursive: true });
    let lines: string[] = [];
    try {
      lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
    } catch {
      lines = [];
    }
    const next = mutate(lines).slice(-OUTBOX_MAX_LINES);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, next.length ? next.join('\n') + '\n' : '', { mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600); // Windows rename 可能丢写时 mode，落定后补一记
  } catch {
    // outbox 写失败只损失一次顺延注入
  }
}

function outboxKeyMatches(line: string, sessionId: string, key: string): boolean {
  try {
    const value = JSON.parse(line) as { sessionId?: unknown; key?: unknown };
    return value.sessionId === sessionId && value.key === key;
  } catch {
    return false;
  }
}

/**
 * 顺延注入追加（消费侧：dispatcher 产出的 plugin / 未镜像规则注入，交给同一
 * 会话的下一次 hook 事件带进会话）。有界：超过行上限丢最旧；带 key 的条目会先
 * 替换同会话同 key 的旧条目（last-write-wins）。
 */
export function appendOutbox(hooksDir: string, token: string, entries: OutboxEntry[]): void {
  if (entries.length === 0) return;
  rewriteOutbox(hooksDir, token, (lines) => {
    let next = [...lines];
    for (const entry of entries) {
      if (entry.key) {
        next = next.filter((line) => !outboxKeyMatches(line, entry.sessionId, entry.key!));
      }
      next.push(JSON.stringify({ ...entry, at: new Date().toISOString() }));
    }
    return next;
  });
}

/** 清掉某会话该 key 的待注入上下文（如 MCP App 清空 model context）。 */
export function removeOutboxKey(
  hooksDir: string,
  token: string,
  sessionId: string,
  key: string,
): void {
  rewriteOutbox(hooksDir, token, (lines) =>
    lines.filter((line) => !outboxKeyMatches(line, sessionId, key)),
  );
}
