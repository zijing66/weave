import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { access } from 'node:fs/promises';
import type { ConfigFileId, ConfigSurface } from '@weavecode/harness';
import type { Harness } from '@weavecode/core';
import {
  baselineSnapshot,
  LASTSEEN_ID,
  listBackups,
  listProfiles,
  profileKeyOf,
  writeSnapshot,
} from '../../config/profiles.js';
import { readBody } from '../http.js';
import type { WeaveServerDeps } from '../server.js';
import { projectInScope } from '../caller-scope.js';

export const FILE_IDS: readonly ConfigFileId[] = ['user', 'project', 'projectLocal', 'global'];

export interface SurfaceCtx {
  projectPath: string | null;
  /** project/projectLocal 档的快照/备份/基线按它隔离（profileKeyOf）。 */
  projectId: number | null;
  homedir: string;
}

/** 快照存储键：project/projectLocal 档带项目后缀，user/global 原样。 */
export function scopeOf(file: ConfigFileId, ctx: SurfaceCtx): string {
  return profileKeyOf(file, ctx.projectId);
}

export function asFileId(raw: unknown): ConfigFileId | null {
  return typeof raw === 'string' && (FILE_IDS as readonly string[]).includes(raw) ? (raw as ConfigFileId) : null;
}

/** 值对象 → 活文件原文（格式归 harness：claude=JSON，codex=TOML）。 */
export function textOf(surface: ConfigSurface, values: Record<string, unknown>): string {
  return surface.serializeRaw(values);
}

/** 档位 → 实际路径；project 档要项目路径（由 projectId 查库得出，绝不收前端路径）。 */
export function pathFor(
  surface: ConfigSurface,
  file: ConfigFileId,
  ctx: SurfaceCtx,
): string {
  const spec = surface.files(ctx).find((f) => f.id === file);
  return spec ? spec.path(ctx) : '';
}

export async function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readBody(req)) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function exists(target: string): Promise<boolean> {
  if (!target) return false;
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** 一次完整的读：活配置 + 托管键 + 快照/漂移/备份，GET 与各写动作的响应共用。 */
export async function snapshotView(
  root: string,
  harness: Harness,
  surface: ConfigSurface,
  file: ConfigFileId,
  ctx: SurfaceCtx,
): Promise<Record<string, unknown>> {
  const key = scopeOf(file, ctx);
  const target = pathFor(surface, file, ctx);
  const values = await surface.read(file, ctx);
  const liveText = textOf(surface, values);
  const state = await listProfiles(root, harness, key);
  // 漂移基线：活跃快照优先；没有活跃快照（project 档 / 还没建快照）落自动基线，
  // 首次查看立基线——否则这些档位的外部改动永远判不出漂移
  const baseline = await baselineSnapshot(root, harness, key, state);
  if (!baseline) await writeSnapshot(root, harness, key, LASTSEEN_ID, values);
  const baselineText = baseline ? textOf(surface, baseline) : textOf(surface, values);
  return {
    harness,
    file,
    path: target,
    exists: await exists(target),
    values,
    managedKeys: surface.managedKeys(values),
    managedEntries: surface.managedEntries(values),
    profiles: state.profiles,
    activeId: state.activeId,
    liveText,
    activeText: baselineText,
    drifted: baselineText !== liveText,
    backups: await listBackups(root, harness, key),
  };
}

export function resolveTarget(
  deps: WeaveServerDeps,
  file: ConfigFileId,
  projectIdRaw: unknown,
): SurfaceCtx | string {
  let projectPath: string | null = null;
  let projectId: number | null = null;
  if (file === 'project' || file === 'projectLocal') {
    const id = Number(projectIdRaw);
    if (!Number.isInteger(id) || id <= 0) return '需要 projectId';
    const project = deps.projects.getById(id);
    if (!project) return '项目不存在';
    if (!projectInScope(id)) return '项目不在当前调用方范围内';
    projectPath = project.path;
    projectId = id;
  }
  return { projectPath, projectId, homedir: homedir() };
}
