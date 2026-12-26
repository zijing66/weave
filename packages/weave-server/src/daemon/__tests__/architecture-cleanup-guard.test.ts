import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ANALYSIS_LEVELS,
  EDGE_RELATIONS,
  IDENTITY_QUALITIES,
  PROVIDER_RELATION_NAMES,
  languageForExtension,
  mergeLanguageExtensions,
} from '@weavecode/core';
import { edgeResolutionDefaults, validateProviderFileResult } from '../architecture/providers/normalizer.js';
import { ARCHITECTURE_SCHEMA_VERSION } from '../architecture/persistence/schema.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { ProviderScheduler } from '../architecture/providers/provider-scheduler.js';

describe('architecture cleanup guard', () => {
  it('keeps provider relation names derived from the single edge relation table', () => {
    expect(PROVIDER_RELATION_NAMES).toEqual(EDGE_RELATIONS);
    expect(EDGE_RELATIONS).toContain('instantiates');
    expect(EDGE_RELATIONS).toContain('loads-dynamically');
  });

  it('uses the core edge relation table in provider result normalization', () => {
    const normalizerSource = readFileSync(
      path.resolve(import.meta.dirname, '..', 'architecture', 'providers', 'normalizer.ts'),
      'utf-8',
    );
    const hostSource = readFileSync(
      path.resolve(import.meta.dirname, '..', 'architecture', 'providers', 'provider-host.ts'),
      'utf-8',
    );
    expect(normalizerSource).toContain('new Set<string>(EDGE_RELATIONS)');
    expect(normalizerSource).not.toContain("new Set([\n  'imports',");
    expect(hostSource).toContain("from './normalizer.js'");
  });

  it('downgrades cross-file resolved edges from a syntax provider and reports dropped records', () => {
    const result = validateProviderFileResult(
      {
        file: 'a.ts',
        contentHash: 'h',
        status: 'ok',
        symbols: [],
        edges: [
          {
            relation: 'calls',
            from: { file: 'a.ts', symbolKey: 'a' },
            to: { file: 'b.ts', symbolKey: 'b' },
            resolution: 'resolved',
            evidence: { file: 'a.ts', line: 1 },
          },
          {
            relation: 'not-a-relation',
            from: { file: 'a.ts' },
            to: {},
            resolution: 'resolved',
            evidence: { file: 'a.ts', line: 2 },
          },
        ],
      },
      'a.ts',
      'h',
      { analysisLevel: 'syntax', origin: 'ast' },
    );
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0]!.resolution).toBe('unresolved');
    expect(result.status).toBe('partial');
    expect(result.diagnostics?.some((d) => d.message.includes('downgraded'))).toBe(true);
    expect(result.diagnostics?.some((d) => d.message.includes('dropped'))).toBe(true);
  });

  it('keeps schema CHECKs aligned with the core enum tables and migrates v7 to v10', () => {
    const schemaSource = readFileSync(
      path.resolve(import.meta.dirname, '..', 'architecture', 'persistence', 'schema.ts'),
      'utf-8',
    );
    for (const relation of EDGE_RELATIONS) {
      expect(schemaSource).toContain(`'${relation}'`);
    }
    for (const quality of IDENTITY_QUALITIES) {
      expect(schemaSource).toContain(`'${quality}'`);
    }
    for (const level of ANALYSIS_LEVELS) {
      expect(schemaSource).toContain(`'${level}'`);
    }
    expect(ARCHITECTURE_SCHEMA_VERSION).toBe(11);

    const dir = mkdtempSync(path.join(tmpdir(), 'wai-schema-v7-'));
    try {
      const dbPath = path.join(dir, 'architecture.sqlite');
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE index_snapshots (
          snapshot_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id INTEGER NOT NULL,
          manifest_hash TEXT NOT NULL, provider_set_hash TEXT NOT NULL, config_hash TEXT NOT NULL,
          index_version INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE symbols (
          snapshot_id TEXT NOT NULL, stable_symbol_key TEXT NOT NULL, provider_symbol_id TEXT,
          file_path TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT, kind TEXT NOT NULL,
          signature TEXT, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL,
          end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, analysis_level TEXT NOT NULL,
          resolution_status TEXT NOT NULL, identity_quality TEXT NOT NULL DEFAULT 'syntax-location-v1',
          PRIMARY KEY (snapshot_id, stable_symbol_key)
        );
        CREATE TABLE analysis_cache (
          cache_key TEXT PRIMARY KEY, content_hash TEXT NOT NULL, provider_id TEXT NOT NULL,
          provider_version TEXT NOT NULL, config_hash TEXT NOT NULL, language TEXT NOT NULL,
          payload_json TEXT NOT NULL, payload_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL
        );
        PRAGMA user_version = 7;
      `);
      raw.close();
      const opened = openArchitectureDatabase(dbPath);
      try {
        const version = opened.db.prepare('PRAGMA user_version').get() as { user_version: number };
        expect(version.user_version).toBe(11);
        const columns = opened.db.prepare('PRAGMA table_info(symbols)').all() as Array<{ name: string }>;
        expect(columns.map((c) => c.name)).toEqual(
          expect.arrayContaining(['parent_symbol_key', 'exported', 'metadata_json']),
        );
        const snapshotColumns = opened.db.prepare('PRAGMA table_info(index_snapshots)').all() as Array<{ name: string }>;
        expect(snapshotColumns.map((c) => c.name)).toContain('storage_snapshot_id');
        const tables = opened.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>;
        expect(tables.map((t) => t.name)).toEqual(
          expect.arrayContaining(['symbol_sources', 'edge_evidence', 'unresolved_refs', 'definition_deltas', 'symbols_fts']),
        );
      } finally {
        opened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('removes hardcoded language routing and centralizes edge defaults outside the snapshot store', () => {
    const discoverSource = readFileSync(
      path.resolve(import.meta.dirname, '..', 'architecture', 'index', 'discover.ts'),
      'utf-8',
    );
    expect(discoverSource).not.toContain('LANGUAGE_BY_EXT');
    expect(discoverSource).toContain('languageForExtension');
    const storeSource = readFileSync(
      path.resolve(import.meta.dirname, '..', 'architecture', 'persistence', 'snapshot-store.ts'),
      'utf-8',
    );
    expect(storeSource).toContain('edgeResolutionDefaults');
    expect(storeSource).not.toContain('? 0.9');
    const pipelineSource = readFileSync(
      path.resolve(import.meta.dirname, '..', 'architecture', 'index', 'pipeline.ts'),
      'utf-8',
    );
    expect(pipelineSource).toContain('writer.enqueue');
    expect(pipelineSource).toContain('providerPool');
    expect(pipelineSource).not.toContain('failedProviders');
    expect(pipelineSource).toContain('writeDefinitionDeltas');
    expect(pipelineSource).toContain('invalidatedConsumers');
    expect(storeSource).toContain('insertUnresolved');
    const manifestMappings = mergeLanguageExtensions([
      { typescript: ['.tsx'], python: ['.py'] },
    ]);
    expect(manifestMappings.get('.tsx')).toBe('typescript');
    expect(manifestMappings.get('.py')).toBe('python');
    expect(languageForExtension('.go')).toBe('go');
    expect(languageForExtension('.unknown-ext')).toBeNull();
  });

  it('separates resolution status and confidence defaults from the raw resolution', () => {
    expect(edgeResolutionDefaults('resolved')).toEqual({ resolutionStatus: 'resolved', confidence: 1 });
    expect(edgeResolutionDefaults('external')).toEqual({ resolutionStatus: 'unresolved', confidence: 0.9 });
    expect(edgeResolutionDefaults('inferred')).toEqual({ resolutionStatus: 'partially-resolved', confidence: 0.4 });
    expect(edgeResolutionDefaults('unresolved', 'ambiguous', 0.2)).toEqual({
      resolutionStatus: 'ambiguous',
      confidence: 0.2,
    });
  });

  it('schedules provider work by lane/priority with bounded concurrency', async () => {
    const scheduler = new ProviderScheduler({ maxConcurrent: 2, defaultProviderMaxConcurrent: 1 });
    const order: string[] = [];
    let releaseFirst!: () => void;
    const first = scheduler.run(
      () =>
        new Promise<void>((resolve) => {
          order.push('first');
          releaseFirst = () => {
            order.push('first-done');
            resolve();
          };
        }),
      { providerId: 'p1' },
    );
    const blockedSameProvider = scheduler.run(async () => {
      order.push('p1-second');
    }, { providerId: 'p1' });
    const background = scheduler.run(async () => {
      order.push('background');
    }, { providerId: 'p2', lane: 'background' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(['first', 'background']);
    releaseFirst();
    await first;
    await Promise.all([blockedSameProvider, background]);
    expect(order.indexOf('first-done')).toBeLessThan(order.indexOf('p1-second'));
    expect(order).toContain('background');
  });
});
