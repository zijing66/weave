import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  HookRuleSchema,
  type HandlerConfig,
  type HookRule,
  type HookRuleFilter,
  type HookRuleOrigin,
  type HookRuleSource,
} from '@weavecode/core';

export interface CreateHookRuleInput {
  name: string;
  enabled?: boolean;
  priority?: number;
  projectId: number | null;
  source: HookRuleSource;
  filter?: HookRuleFilter;
  handler: HandlerConfig;
  timeoutMs?: number;
  record?: boolean;
  origin?: HookRuleOrigin;
  pluginId?: string | null;
}

/**
 * hook_rules 配置表（行级 CRUD，enable/disable 单字段 UPDATE）。
 * JSON 列（source/filter/handler）经 Zod 归一化读出，坏行跳过而非抛错。
 */
export class HookRuleRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(input: CreateHookRuleInput): HookRule {
    const now = new Date().toISOString();
    const rule: HookRule = HookRuleSchema.parse({
      id: randomUUID(),
      name: input.name,
      enabled: input.enabled ?? true,
      priority: input.priority ?? 0,
      projectId: input.projectId,
      source: input.source,
      filter: input.filter ?? {},
      handler: input.handler,
      timeoutMs: input.timeoutMs ?? 10_000,
      record: input.record ?? input.handler.type !== 'log',
      origin: input.origin ?? 'user',
      pluginId: input.pluginId ?? null,
    });
    this.insertRow(rule, now, now);
    return rule;
  }

  /**
   * 插件规则 upsert：id 由加载器稳定生成（`plugin:<id>:<n>`）。
   * 已存在则只覆盖定义字段，**保留用户改过的 enabled**（插件更新不动用户开关）；
   * 不存在则按插件默认值插入。origin/plugin_id 每次同步为本次加载的值。
   */
  upsertPluginRule(rule: HookRule): HookRule {
    const now = new Date().toISOString();
    const existing = this.getById(rule.id);
    if (!existing) {
      this.insertRow(rule, now, now);
      return rule;
    }
    const next = HookRuleSchema.parse({
      ...rule,
      enabled: existing.enabled, // 用户开关优先于插件默认值
    });
    this.db
      .prepare(
        `UPDATE hook_rules SET name = ?, enabled = ?, priority = ?, project_id = ?,
           source = ?, filter = ?, handler = ?, timeout_ms = ?, record = ?,
           origin = ?, plugin_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.name,
        next.enabled ? 1 : 0,
        next.priority,
        next.projectId,
        JSON.stringify(next.source),
        JSON.stringify(next.filter),
        JSON.stringify(next.handler),
        next.timeoutMs,
        next.record ? 1 : 0,
        next.origin,
        next.pluginId,
        now,
        next.id,
      );
    return next;
  }

  /** 批量 upsert 插件规则（单事务：插件加载时一次落库）。 */
  upsertPluginRules(rules: readonly HookRule[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const rule of rules) this.upsertPluginRule(rule);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 删除某插件的全部规则（插件卸载/校验失败回滚）。返回删除数。 */
  removeByPlugin(pluginId: string): number {
    const result = this.db.prepare('DELETE FROM hook_rules WHERE plugin_id = ?').run(pluginId);
    return Number(result.changes);
  }

  listByPlugin(pluginId: string): HookRule[] {
    const rows = this.db
      .prepare('SELECT * FROM hook_rules WHERE plugin_id = ? ORDER BY created_at ASC')
      .all(pluginId);
    return rows.map(toRule).filter((r): r is HookRule => r !== undefined);
  }

  getById(id: string): HookRule | undefined {
    const row = this.db.prepare('SELECT * FROM hook_rules WHERE id = ?').get(id);
    return row ? toRule(row) : undefined;
  }

  /** 全量列出；projectId 过滤时附带全局规则（project_id IS NULL）。 */
  list(projectId?: number): HookRule[] {
    const rows =
      projectId === undefined
        ? this.db.prepare('SELECT * FROM hook_rules ORDER BY priority DESC, created_at ASC').all()
        : this.db
            .prepare(
              'SELECT * FROM hook_rules WHERE project_id IS NULL OR project_id = ? ORDER BY priority DESC, created_at ASC',
            )
            .all(projectId);
    return rows.map(toRule).filter((r): r is HookRule => r !== undefined);
  }

  update(id: string, patch: Partial<CreateHookRuleInput> & { enabled?: boolean }): HookRule | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;
    const next: HookRule = HookRuleSchema.parse({
      ...existing,
      ...patch,
      id, // id 不可变
      projectId: 'projectId' in patch ? patch.projectId : existing.projectId,
    });
    this.db
      .prepare(
        `UPDATE hook_rules SET name = ?, enabled = ?, priority = ?, project_id = ?,
           source = ?, filter = ?, handler = ?, timeout_ms = ?, record = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.name,
        next.enabled ? 1 : 0,
        next.priority,
        next.projectId,
        JSON.stringify(next.source),
        JSON.stringify(next.filter),
        JSON.stringify(next.handler),
        next.timeoutMs,
        next.record ? 1 : 0,
        new Date().toISOString(),
        id,
      );
    return next;
  }

  setEnabled(id: string, enabled: boolean): HookRule | undefined {
    const result = this.db
      .prepare('UPDATE hook_rules SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), id);
    if (Number(result.changes) === 0) return undefined;
    return this.getById(id);
  }

  remove(id: string): boolean {
    const result = this.db.prepare('DELETE FROM hook_rules WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  private insertRow(rule: HookRule, createdAt: string, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO hook_rules (id, name, enabled, priority, project_id, source, filter, handler,
           timeout_ms, record, origin, plugin_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rule.id,
        rule.name,
        rule.enabled ? 1 : 0,
        rule.priority,
        rule.projectId,
        JSON.stringify(rule.source),
        JSON.stringify(rule.filter),
        JSON.stringify(rule.handler),
        rule.timeoutMs,
        rule.record ? 1 : 0,
        rule.origin,
        rule.pluginId,
        createdAt,
        updatedAt,
      );
  }
}

/** 坏行（JSON 损坏/校验失败）返回 undefined，调用方过滤——与 mergeDefaults 白名单精神一致。 */
function toRule(row: Record<string, unknown>): HookRule | undefined {
  try {
    return HookRuleSchema.parse({
      id: String(row.id),
      name: String(row.name),
      enabled: Number(row.enabled) === 1,
      priority: Number(row.priority),
      projectId: row.project_id == null ? null : Number(row.project_id),
      source: JSON.parse(String(row.source)),
      filter: JSON.parse(String(row.filter ?? '{}')),
      handler: JSON.parse(String(row.handler)),
      timeoutMs: Number(row.timeout_ms),
      record: Number(row.record) === 1,
      origin: (row.origin as HookRuleOrigin | undefined) ?? 'user',
      pluginId: row.plugin_id == null ? null : String(row.plugin_id),
    });
  } catch {
    return undefined;
  }
}
