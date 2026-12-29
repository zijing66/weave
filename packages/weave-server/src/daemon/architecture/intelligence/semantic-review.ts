import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ActorRef,
  ArchitectureRule,
  DocRef,
  EvidenceRef,
  ProposalKind,
  SemanticReviewJob,
} from '@weavecode/core';
import type { ArchitectureSemanticReviewSettings } from '../../settings/schema.js';
import { chatCompletion } from '../../ai/chat.js';
import type { KnowledgeService } from '../knowledge/knowledge-service.js';
import { matchesAnyGlob } from '../knowledge/glob.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import { encodeCursor, decodeCursor } from '../persistence/query.js';
import { ArchitectureError } from '../service-errors.js';
import { normalizeRelPaths } from './common.js';

const MAX_QUEUE = 8;
const REDACTED = '«redacted»';
const PROPOSAL_KINDS: ProposalKind[] = ['module', 'contract', 'rule', 'decision-ref', 'exception', 'reword', 'doc-sync'];

export interface SemanticReviewTargets {
  files?: string[];
  moduleIds?: string[];
  ruleIds?: string[];
  diff?: boolean;
}

export interface SemanticReviewManagerDeps {
  db: DatabaseSync;
  cacheDb: DatabaseSync;
  knowledge: KnowledgeService;
  projectId: number;
  projectRoot: string;
  getSettings: () => ArchitectureSemanticReviewSettings;
  getAi: () => { baseUrl: string; model: string };
  getAiKey: () => string | null;
  activeSnapshot: () => SnapshotRow | null;
  emitInvalidate: () => void;
  decisionModel?: {
    ask(input: {
      questions: Record<string, { type: 'noul'; instructions: string }>;
      upstream: string;
    }): Promise<Record<string, number> | null>;
  };
}

interface JobRow {
  job_id: string;
  project_id: number;
  workspace_id: string | null;
  snapshot_id: string | null;
  status: SemanticReviewJob['status'];
  targets_json: string;
  cache_key: string;
  model: string | null;
  prompt_version: string;
  actor_json: string | null;
  input_chars: number;
  file_count: number;
  budget_json: string | null;
  force_refresh: number;
  source_snippets_sent: number;
  cache_hit: number;
  prefilter_json: string | null;
  proposal_ids_json: string | null;
  usage_json: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function clipError(text: string): string {
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

export function redactSemanticText(text: string, projectRoot?: string): string {
  let out = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`);
  out = out.replace(
    /\b(api[_-]?key|token|secret|password|passwd|authorization)\b\s*[:=]\s*["']?[^\s"',;]+["']?/gi,
    (_m, key: string) => `${key}=${REDACTED}`,
  );
  out = out.replace(/(?<![A-Za-z0-9])[A-Fa-f0-9]{32,}(?![A-Za-z0-9])/g, REDACTED);
  out = out.replace(/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/])/g, REDACTED);
  if (projectRoot) {
    for (const variant of [projectRoot, projectRoot.replace(/\\/g, '/')]) {
      if (variant) out = out.split(variant).join('.');
    }
  }
  return out;
}

function isSensitivePath(file: string): boolean {
  const lower = file.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  return (
    base.startsWith('.env') ||
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.startsWith('id_rsa') ||
    base === 'auth.json' ||
    lower.startsWith('local/') ||
    lower.includes('/local/') ||
    /token|secret|password|credential/.test(base)
  );
}

function extractJson(content: string): unknown {
  const trimmed = content.trim();
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return JSON.parse(fence ? fence[1]! : trimmed);
}

interface PreparedProposal {
  kind: ProposalKind;
  title: string;
  summary: string;
  targetRef: string | null;
  proposedValue: Record<string, unknown>;
  rationale: string;
  evidenceRefs: EvidenceRef[];
  docRefs: DocRef[];
}

function normalizeProposal(raw: unknown): PreparedProposal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 240) : '';
  if (!title) return null;
  const kindRaw = typeof obj.kind === 'string' ? obj.kind : 'doc-sync';
  const kind = PROPOSAL_KINDS.includes(kindRaw as ProposalKind) ? (kindRaw as ProposalKind) : 'doc-sync';
  const summary = typeof obj.summary === 'string' ? obj.summary.slice(0, 2000) : '';
  const rationale = typeof obj.rationale === 'string' ? obj.rationale.slice(0, 4000) : '';
  const targetRef = typeof obj.targetRef === 'string' ? obj.targetRef.slice(0, 300) : null;
  const proposedValue =
    obj.proposedValue && typeof obj.proposedValue === 'object' && !Array.isArray(obj.proposedValue)
      ? (obj.proposedValue as Record<string, unknown>)
      : {};
  const evidenceRefs: EvidenceRef[] = Array.isArray(obj.evidenceRefs)
    ? obj.evidenceRefs
        .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && typeof (e as { key?: unknown }).key === 'string')
        .map((e) => ({
          key: String(e.key),
          source: typeof e.source === 'string' ? e.source : 'inferred',
          ...(e.location && typeof e.location === 'object' ? { location: e.location as EvidenceRef['location'] } : {}),
        }))
        .slice(0, 20)
    : [];
  const docRefs: DocRef[] = Array.isArray(obj.docRefs)
    ? obj.docRefs
        .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object' && typeof (d as { file?: unknown }).file === 'string')
        .map((d) => ({
          file: String(d.file),
          ...(typeof d.section === 'string' ? { section: d.section } : {}),
          ...(typeof d.quote === 'string' ? { quote: d.quote } : {}),
          ...(typeof d.line === 'number' ? { line: d.line } : {}),
        }))
        .slice(0, 10)
    : [];
  return { kind, title, summary, targetRef, proposedValue, rationale, evidenceRefs, docRefs };
}

export class SemanticReviewManager {
  private readonly running = new Map<string, AbortController>();
  private activeJobId: string | null = null;
  private closed = false;

  constructor(private readonly deps: SemanticReviewManagerDeps) {}

  private rowToJob(row: JobRow): SemanticReviewJob & { budget?: { truncated: boolean } } {
    const budget = parseJson<{ truncated?: boolean } | null>(row.budget_json, null);
    return {
      id: row.job_id,
      status: row.status,
      targets: parseJson<SemanticReviewTargets>(row.targets_json, {}),
      model: row.model,
      promptVersion: row.prompt_version,
      snapshotId: row.snapshot_id,
      actor: parseJson<{ authType: ActorRef['authType']; at: string } | null>(row.actor_json, null),
      inputChars: Number(row.input_chars ?? 0),
      fileCount: Number(row.file_count ?? 0),
      sourceSnippetsSent: Boolean(row.source_snippets_sent),
      cacheHit: Boolean(row.cache_hit),
      prefilter: parseJson<Record<string, unknown> | null>(row.prefilter_json, null),
      proposalIds: parseJson<string[]>(row.proposal_ids_json, []),
      usage: parseJson<Record<string, unknown> | null>(row.usage_json, null),
      error: row.error,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      ...(budget ? { budget: { truncated: Boolean(budget.truncated) } } : {}),
    };
  }

  private getRow(jobId: string): JobRow | null {
    const row = this.deps.db
      .prepare('SELECT * FROM semantic_review_jobs WHERE job_id = ? AND project_id = ?')
      .get(jobId, this.deps.projectId);
    return row ? (row as unknown as JobRow) : null;
  }

  private getJob(jobId: string): SemanticReviewJob {
    const row = this.getRow(jobId);
    if (!row) throw new ArchitectureError('job-not-found', 404, 'Semantic review job not found');
    return this.rowToJob(row);
  }

  recoverOnBoot(): number {
    const now = nowIso();
    const res = this.deps.db
      .prepare(
        `UPDATE semantic_review_jobs SET status = 'failed', error = 'restart-interrupted', finished_at = ?
         WHERE project_id = ? AND status = 'running'`,
      )
      .run(now, this.deps.projectId);
    return Number(res.changes);
  }

  private availability(): {
    settings: ArchitectureSemanticReviewSettings;
    ai: { baseUrl: string; model: string };
    key: string;
  } {
    const settings = this.deps.getSettings();
    const ai = this.deps.getAi();
    const key = this.deps.getAiKey();
    if (!settings.enabled || !ai.baseUrl || !ai.model || !key) {
      throw new ArchitectureError('semantic-review-unavailable', 409, 'Semantic review is not configured');
    }
    return { settings, ai, key };
  }

  async enqueue(
    raw: { targets?: unknown; forceRefresh?: unknown },
    actor: { authType: ActorRef['authType']; at: string },
  ): Promise<{ jobId: string; status: 'queued' }> {
    const { settings, ai } = this.availability();
    const snapshot = this.deps.activeSnapshot();
    if (!snapshot) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const rawTargets =
      raw.targets && typeof raw.targets === 'object' && !Array.isArray(raw.targets)
        ? (raw.targets as Record<string, unknown>)
        : {};
    const targets: SemanticReviewTargets = {};
    if (rawTargets.files !== undefined) {
      if (!Array.isArray(rawTargets.files)) throw new ArchitectureError('invalid-input', 400, 'targets.files must be an array');
      targets.files = normalizeRelPaths(rawTargets.files);
    }
    for (const key of ['moduleIds', 'ruleIds'] as const) {
      if (rawTargets[key] !== undefined) {
        if (!Array.isArray(rawTargets[key])) throw new ArchitectureError('invalid-input', 400, `targets.${key} must be an array`);
        targets[key] = (rawTargets[key] as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '');
      }
    }
    if (rawTargets.diff === true) targets.diff = true;

    const active = this.deps.db
      .prepare("SELECT COUNT(*) AS n FROM semantic_review_jobs WHERE project_id = ? AND status IN ('queued','running')")
      .get(this.deps.projectId) as { n?: number };
    if (Number(active?.n ?? 0) >= MAX_QUEUE) {
      throw new ArchitectureError('semantic-review-budget-exceeded', 429, 'Semantic review queue is full');
    }
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    const recent = this.deps.db
      .prepare('SELECT COUNT(*) AS n FROM semantic_review_jobs WHERE project_id = ? AND created_at >= ?')
      .get(this.deps.projectId, hourAgo) as { n?: number };
    if (Number(recent?.n ?? 0) >= settings.maxRunsPerHour) {
      throw new ArchitectureError('semantic-review-budget-exceeded', 429, 'Semantic review hourly budget exceeded');
    }

    const files = await this.selectTargetFiles(snapshot.snapshot_id, targets, settings);
    targets.files = files;
    const targetSetHash = sha256([...files].sort().join('\n'));
    const cacheKey = sha256(
      [
        snapshot.snapshot_id,
        'baseline',
        settings.promptVersion,
        ai.model,
        targetSetHash,
        [...(targets.ruleIds ?? [])].sort().join(','),
        settings.sendSourceSnippets ? '1' : '0',
      ].join('|'),
    );
    const jobId = `sr_${randomUUID()}`;
    this.deps.db
      .prepare(
        `INSERT INTO semantic_review_jobs
           (job_id, project_id, workspace_id, snapshot_id, status, targets_json, cache_key, model, prompt_version,
            actor_json, force_refresh, source_snippets_sent, created_at)
         VALUES (?, ?, 'baseline', ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        this.deps.projectId,
        snapshot.snapshot_id,
        JSON.stringify(targets),
        cacheKey,
        ai.model,
        settings.promptVersion,
        JSON.stringify(actor),
        raw.forceRefresh === true ? 1 : 0,
        settings.sendSourceSnippets ? 1 : 0,
        nowIso(),
      );
    this.deps.emitInvalidate();
    this.kick();
    return { jobId, status: 'queued' };
  }

  private async selectTargetFiles(
    snapshotId: string,
    targets: SemanticReviewTargets,
    settings: ArchitectureSemanticReviewSettings,
  ): Promise<string[]> {
    const present = new Set(
      (
        this.deps.db
          .prepare("SELECT file_path FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'")
          .all(snapshotId) as Array<{ file_path: string }>
      ).map((r) => r.file_path),
    );
    let selected: string[];
    if (targets.files && targets.files.length > 0) {
      selected = targets.files.filter((f) => present.has(f));
    } else if (targets.moduleIds && targets.moduleIds.length > 0) {
      const modules = (await this.deps.knowledge.listModules('approved')).items.filter((m) =>
        targets.moduleIds!.includes(m.id),
      );
      selected = [...present].filter((file) =>
        modules.some((m) => matchesAnyGlob(file, m.includedPaths) && !matchesAnyGlob(file, m.excludedPaths)),
      );
    } else {
      selected = [...present];
    }
    return selected.sort().slice(0, Math.max(1, settings.maxFilesPerRun));
  }

  listJobs(raw: { limit?: number; cursor?: string | null } = {}): {
    jobs: SemanticReviewJob[];
    nextCursor: string | null;
  } {
    const limit = Math.max(1, Math.min(Number(raw.limit ?? 50) || 50, 200));
    const cursor = decodeCursor(raw.cursor ?? null);
    const offset = cursor && typeof cursor.o === 'number' && cursor.o >= 0 ? Math.floor(cursor.o) : 0;
    const rows = this.deps.db
      .prepare(
        `SELECT * FROM semantic_review_jobs WHERE project_id = ?
         ORDER BY created_at DESC, job_id DESC LIMIT ? OFFSET ?`,
      )
      .all(this.deps.projectId, limit + 1, offset) as unknown as JobRow[];
    const page = rows.slice(0, limit);
    return {
      jobs: page.map((row) => this.rowToJob(row)),
      nextCursor: rows.length > limit ? encodeCursor({ o: offset + limit }) : null,
    };
  }

  cancelJob(jobId: string): { job: SemanticReviewJob } {
    const row = this.getRow(jobId);
    if (!row) throw new ArchitectureError('job-not-found', 404, 'Semantic review job not found');
    if (row.status !== 'queued' && row.status !== 'running') return { job: this.rowToJob(row) };
    this.deps.db
      .prepare(
        "UPDATE semantic_review_jobs SET status = 'cancelled', finished_at = ? WHERE job_id = ? AND status IN ('queued','running')",
      )
      .run(nowIso(), jobId);
    this.running.get(jobId)?.abort();
    this.deps.emitInvalidate();
    return { job: this.getJob(jobId) };
  }

  getJobStatus(jobId: string): { job: SemanticReviewJob } {
    return { job: this.getJob(jobId) };
  }

  private kick(): void {
    if (this.closed || this.activeJobId) return;
    const next = this.deps.db
      .prepare(
        `SELECT * FROM semantic_review_jobs WHERE project_id = ? AND status = 'queued'
         ORDER BY created_at ASC, job_id ASC LIMIT 1`,
      )
      .get(this.deps.projectId) as unknown as JobRow | undefined;
    if (!next) return;
    this.activeJobId = next.job_id;
    void this.process(next.job_id)
      .catch(() => undefined)
      .finally(() => {
        this.running.delete(next.job_id);
        this.activeJobId = null;
        if (!this.closed) this.kick();
      });
  }

  private async process(jobId: string): Promise<void> {
    const row = this.getRow(jobId);
    if (!row || row.status !== 'queued') return;
    const settings = this.deps.getSettings();
    const ai = this.deps.getAi();
    const apiKey = this.deps.getAiKey();
    const started = this.deps.db
      .prepare("UPDATE semantic_review_jobs SET status = 'running', started_at = ? WHERE job_id = ? AND status = 'queued'")
      .run(nowIso(), jobId);
    if (Number(started.changes) === 0) return;
    this.deps.emitInvalidate();
    const controller = new AbortController();
    this.running.set(jobId, controller);
    try {
      if (!apiKey || !ai.baseUrl || !ai.model) {
        throw new ArchitectureError('semantic-review-unavailable', 409, 'Semantic review is not configured');
      }
      const targets = parseJson<SemanticReviewTargets>(row.targets_json, {});
      const cached = row.force_refresh ? null : this.readCache(row.cache_key, settings.cacheTtlMs);
      if (cached) {
        const now = nowIso();
        this.deps.db
          .prepare(
            `UPDATE semantic_review_jobs
             SET status = 'succeeded', cache_hit = 1, proposal_ids_json = ?, finished_at = ?
             WHERE job_id = ? AND status = 'running'`,
          )
          .run(JSON.stringify(cached.proposalIds), now, jobId);
        this.deps.cacheDb
          .prepare('UPDATE analysis_cache SET last_used_at = ? WHERE cache_key = ?')
          .run(now, row.cache_key);
        this.deps.emitInvalidate();
        return;
      }
      let prefilter: Record<string, unknown> | null = null;
      if (this.deps.decisionModel && targets.files && targets.files.length > 0) {
        try {
          const answers = await this.deps.decisionModel.ask({
            questions: {
              boundary: {
                type: 'noul',
                instructions:
                  'Does this planned change touch module boundaries, public contracts, or introduce responsibility drift? Answer yes with probability.',
              },
            },
            upstream: `files: ${targets.files.join(', ')}; modules: ${(targets.moduleIds ?? []).join(', ')}; rules: ${(targets.ruleIds ?? []).join(', ')}`,
          });
          const p = answers?.boundary;
          if (typeof p === 'number' && Number.isFinite(p)) {
            prefilter = p <= 0.3 ? { decision: 'skipped-by-prefilter', p } : { decision: 'proceed', p };
          }
        } catch {
          prefilter = null;
        }
      }
      if (prefilter?.decision === 'skipped-by-prefilter') {
        this.deps.db
          .prepare(
            `UPDATE semantic_review_jobs
             SET status = 'succeeded', prefilter_json = ?, finished_at = ?, file_count = ?, budget_json = ?
             WHERE job_id = ? AND status = 'running'`,
          )
          .run(JSON.stringify(prefilter), nowIso(), targets.files?.length ?? 0, JSON.stringify({ truncated: false }), jobId);
        this.deps.emitInvalidate();
        return;
      }
      const prepared = await this.buildPrompt(row.snapshot_id, targets, settings, ai.model);
      if (controller.signal.aborted) return;
      this.deps.db
        .prepare(
          `UPDATE semantic_review_jobs
           SET input_chars = ?, file_count = ?, budget_json = ?, source_snippets_sent = ?
           WHERE job_id = ? AND status = 'running'`,
        )
        .run(
          prepared.inputChars,
          prepared.fileCount,
          JSON.stringify({ truncated: prepared.truncated }),
          settings.sendSourceSnippets ? 1 : 0,
          jobId,
        );
      const result = await chatCompletion({
        baseUrl: ai.baseUrl,
        apiKey,
        model: ai.model,
        messages: prepared.messages,
        signal: controller.signal,
        timeoutMs: settings.timeoutMs,
      });
      if (controller.signal.aborted) return;
      if (!result.ok) {
        this.finishFailed(jobId, clipError(redactSemanticText(`${result.code}: ${result.error}`, this.deps.projectRoot)));
        return;
      }
      let parsed: unknown;
      try {
        parsed = extractJson(result.content);
      } catch {
        this.finishFailed(jobId, 'invalid-json-response');
        return;
      }
      const rawProposals = Array.isArray((parsed as { proposals?: unknown } | null)?.proposals)
        ? (parsed as { proposals: unknown[] }).proposals
        : null;
      if (!rawProposals) {
        this.finishFailed(jobId, 'invalid-model-response');
        return;
      }
      const active = this.deps.activeSnapshot();
      if (!active || active.snapshot_id !== row.snapshot_id) {
        this.finishFailed(jobId, 'snapshot-stale');
        return;
      }
      const validEvidenceIds = new Set(
        (
          this.deps.db
            .prepare('SELECT evidence_id FROM evidence WHERE snapshot_id = ?')
            .all(row.snapshot_id ?? '') as Array<{ evidence_id: string }>
        ).map((r) => r.evidence_id),
      );
      const proposalIds: string[] = [];
      const actor = parseJson<{ authType: ActorRef['authType']; at: string } | null>(row.actor_json, null) ?? {
        authType: 'system' as const,
        at: nowIso(),
      };
      for (const raw of rawProposals.slice(0, 20)) {
        const proposal = normalizeProposal(raw);
        if (!proposal) continue;
        const unresolved: string[] = [];
        proposal.evidenceRefs = proposal.evidenceRefs.filter((ref) => {
          if (validEvidenceIds.has(ref.key)) return true;
          unresolved.push(ref.key);
          return false;
        });
        if (unresolved.length > 0) {
          proposal.rationale = `${proposal.rationale}\n[unresolved-evidence: ${unresolved.join(', ')}]`.trim();
        }
        try {
          const created = await this.deps.knowledge.createProposal({
            ...proposal,
            source: 'ai-review',
            model: ai.model,
            promptVersion: settings.promptVersion,
            snapshotId: row.snapshot_id ?? undefined,
            actor: { authType: actor.authType, projectId: this.deps.projectId, at: nowIso() },
          });
          proposalIds.push(created.proposal.id);
        } catch {
          // one malformed proposal must not fail the job
        }
      }
      this.deps.db
        .prepare(
          `UPDATE semantic_review_jobs
           SET status = 'succeeded', proposal_ids_json = ?, usage_json = ?, prefilter_json = ?, finished_at = ?
           WHERE job_id = ? AND status = 'running'`,
        )
        .run(
          JSON.stringify(proposalIds),
          result.usage ? JSON.stringify(result.usage) : null,
          prefilter ? JSON.stringify(prefilter) : null,
          nowIso(),
          jobId,
        );
      this.writeCache(row.cache_key, row, proposalIds);
      this.deps.emitInvalidate();
    } catch (err) {
      if (controller.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      this.finishFailed(jobId, clipError(redactSemanticText(message, this.deps.projectRoot)));
    }
  }

  private finishFailed(jobId: string, error: string): void {
    this.deps.db
      .prepare("UPDATE semantic_review_jobs SET status = 'failed', error = ?, finished_at = ? WHERE job_id = ? AND status = 'running'")
      .run(error, nowIso(), jobId);
    this.deps.emitInvalidate();
  }

  private readCache(cacheKey: string, ttlMs: number): { proposalIds: string[] } | null {
    const row = this.deps.cacheDb
      .prepare('SELECT payload_json, created_at FROM analysis_cache WHERE cache_key = ?')
      .get(cacheKey) as { payload_json?: string; created_at?: string } | undefined;
    if (!row?.payload_json) return null;
    const created = Date.parse(row.created_at ?? '');
    if (!Number.isFinite(created) || Date.now() - created > ttlMs) return null;
    const parsed = parseJson<{ proposalIds?: unknown }>(row.payload_json, {});
    return Array.isArray(parsed.proposalIds)
      ? { proposalIds: parsed.proposalIds.filter((x): x is string => typeof x === 'string') }
      : null;
  }

  private writeCache(cacheKey: string, row: JobRow, proposalIds: string[]): void {
    const now = nowIso();
    const contentHash = sha256(row.snapshot_id ?? '');
    const configHash = sha256(row.prompt_version);
    const payload = JSON.stringify({ proposalIds, evidenceRefs: [] });
    try {
      this.deps.cacheDb
        .prepare(
          `INSERT INTO analysis_cache
             (cache_key, content_hash, provider_id, provider_version, config_hash, language, payload_json, payload_bytes, created_at, last_used_at)
           VALUES (?, ?, 'semantic-review', ?, ?, 'llm', ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json,
             payload_bytes = excluded.payload_bytes, created_at = excluded.created_at, last_used_at = excluded.last_used_at`,
        )
        .run(cacheKey, contentHash, row.prompt_version, configHash, payload, Buffer.byteLength(payload, 'utf8'), now, now);
    } catch {
      /* cache is best-effort */
    }
  }

  private async buildPrompt(
    snapshotId: string | null,
    targets: SemanticReviewTargets,
    settings: ArchitectureSemanticReviewSettings,
    model: string,
  ): Promise<{
    messages: Array<{ role: string; content: string }>;
    inputChars: number;
    fileCount: number;
    truncated: boolean;
  }> {
    if (!snapshotId) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const modules = (await this.deps.knowledge.listModules('approved')).items;
    const rules = (await this.deps.knowledge.listRules({ status: 'approved' })).items;
    const selectedRules = targets.ruleIds?.length
      ? rules.filter((r: ArchitectureRule) => targets.ruleIds!.includes(r.id))
      : rules;
    const files = targets.files ?? [];
    const symbols = files.length
      ? (this.deps.db
          .prepare(
            `SELECT file_path, name, qualified_name, kind, signature, analysis_level
             FROM symbols WHERE snapshot_id = ? AND file_path IN (${files.map(() => '?').join(',')})
             ORDER BY file_path ASC, start_line ASC LIMIT 500`,
          )
          .all(snapshotId, ...files) as Array<{
          file_path: string;
          name: string;
          qualified_name: string | null;
          kind: string;
          signature: string | null;
          analysis_level: string;
        }>)
      : [];
    const context: Record<string, unknown> = {
      model,
      workspaceId: 'baseline',
      snapshotId,
      targets,
      modules: modules.map((m) => ({
        id: m.id,
        name: m.name,
        description: m.description,
        responsibility: m.responsibility,
        includedPaths: m.includedPaths,
        docRefs: m.docRefs,
      })),
      rules: selectedRules.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        mode: r.mode,
        severity: r.severity,
        condition: r.condition,
        docRefs: r.docRefs,
      })),
      files,
      symbols: symbols.map((s) => ({
        file: s.file_path,
        name: s.name,
        qualifiedName: s.qualified_name,
        kind: s.kind,
        signature: s.signature,
        analysisLevel: s.analysis_level,
      })),
    };
    const redactValue = (_key: string, value: unknown): unknown =>
      typeof value === 'string' ? redactSemanticText(value, this.deps.projectRoot) : value;
    let contextJson = JSON.stringify(context, redactValue);
    let truncated = false;
    if (contextJson.length > settings.maxCharsPerRun) {
      truncated = true;
      const keepContext = { ...context, symbols: [], files: files.slice(0, Math.max(1, settings.maxFilesPerRun)) };
      contextJson = JSON.stringify(keepContext, redactValue).slice(0, settings.maxCharsPerRun);
      if (!contextJson.endsWith('}')) {
        contextJson = JSON.stringify({
          model,
          snapshotId,
          targets: { files: targets.files, moduleIds: targets.moduleIds, ruleIds: targets.ruleIds },
          modules: context.modules,
          rules: context.rules,
          truncated: true,
        }, redactValue).slice(0, settings.maxCharsPerRun);
      }
    }
    let snippetsText = '';
    if (settings.sendSourceSnippets) {
      const chunks: string[] = [];
      for (const file of files) {
        if (isSensitivePath(file)) continue;
        try {
          const content = await readFile(path.resolve(this.deps.projectRoot, file), 'utf8');
          chunks.push(`--- ${file} ---\n${redactSemanticText(content.slice(0, Math.max(0, settings.maxCharsPerFile)), this.deps.projectRoot)}`);
        } catch {
          /* unreadable file is skipped */
        }
      }
      snippetsText = chunks.join('\n\n');
      const remaining = Math.max(0, settings.maxCharsPerRun - contextJson.length);
      if (snippetsText.length > remaining) {
        snippetsText = snippetsText.slice(0, remaining);
        truncated = true;
      }
    }
    let userContent = `Architecture context (JSON):\n${contextJson}`;
    if (snippetsText) userContent += `\n\nRedacted source snippets:\n${snippetsText}`;
    if (userContent.length > settings.maxCharsPerRun) {
      userContent = userContent.slice(0, settings.maxCharsPerRun);
      truncated = true;
    }
    const system =
      'You are a read-only architecture reviewer. Suggest improvements only; never approve your own suggestions. ' +
      'Return strict JSON: {"proposals":[{"kind":"module|contract|rule|decision-ref|exception|reword|doc-sync",' +
      '"title":"...","summary":"...","targetRef":null,"proposedValue":{},"rationale":"...","evidenceRefs":[{"key":"..."}],"docRefs":[]}]}. ' +
      'Only cite evidence keys and docRefs present in the context. If unsure, omit the proposal.';
    return {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userContent },
      ],
      inputChars: userContent.length,
      fileCount: files.length,
      truncated,
    };
  }

  setDecisionModel(model: SemanticReviewManagerDeps['decisionModel']): void {
    this.deps.decisionModel = model;
  }

  close(): void {
    this.closed = true;
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
  }
}
