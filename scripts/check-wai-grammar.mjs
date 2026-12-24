#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadProviderPackage, ProviderRpcClient } from './wai-provider-rpc.mjs';

const SAMPLE_BY_LANGUAGE = {
  python: 'x = 1\n',
  go: 'package main\n\nfunc main() {}\n',
  typescript: 'export const x: number = 1;\n',
  javascript: 'export const x = 1;\n',
  java: 'class A {}\n',
  csharp: 'class A {}\n',
  rust: 'fn main() {}\n',
  c: 'int main() { return 0; }\n',
  cpp: 'int main() { return 0; }\n',
  ruby: 'x = 1\n',
  php: '<?php $x = 1;\n',
  swift: 'let x = 1\n',
  kotlin: 'val x = 1\n',
  lua: 'local x = 1\n',
  dart: 'int x = 1;\n',
  'objective-c': 'int main() { return 0; }\n',
  objc: 'int main() { return 0; }\n',
  bash: 'x=1\n',
};

function parseArgs(argv) {
  const out = { repeats: 20, largeBytes: 1_048_576, budgetMs: 10_000, json: false, sample: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--provider') out.provider = argv[++i];
    else if (arg === '--repeats') out.repeats = Number(argv[++i]) || out.repeats;
    else if (arg === '--large-bytes') out.largeBytes = Number(argv[++i]) || out.largeBytes;
    else if (arg === '--budget-ms') out.budgetMs = Number(argv[++i]) || out.budgetMs;
    else if (arg === '--sample') out.sample = argv[++i];
    else if (arg === '--json') out.json = true;
  }
  return out;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkManifest(loaded) {
  const { dir, pkg, manifest } = loaded;
  const failures = [];
  if (!manifest.license && !pkg.license) failures.push('license-missing');
  const license = manifest.license ?? pkg.license;
  const allowedLicenses = /^(MIT|BSD-[23]-Clause|Apache-2\.0|ISC|Unlicense|0BSD|MPL-2\.0)$/i;
  if (license && !allowedLicenses.test(String(license))) failures.push(`license-not-allowed:${license}`);
  const grammar = manifest.grammar;
  if (!grammar || typeof grammar.id !== 'string') failures.push('grammar-metadata-missing');
  if (grammar?.sha256) {
    const grammarDir = path.join(dir, 'grammar');
    let matched = false;
    if (existsSync(grammarDir)) {
      for (const name of readdirSync(grammarDir)) {
        if (!name.endsWith('.wasm')) continue;
        try {
          if (sha256(readFileSync(path.join(grammarDir, name))) === grammar.sha256) matched = true;
        } catch {
          /* ignore */
        }
      }
    }
    const td = path.join(dir, 'node_modules', 'tree-sitter-wasms', 'out');
    const tdCandidate = path.join(td, `tree-sitter-${grammar.id}.wasm`);
    if (!matched && existsSync(tdCandidate)) {
      try {
        if (sha256(readFileSync(tdCandidate)) === grammar.sha256) matched = true;
      } catch {
        /* ignore */
      }
    }
    if (!matched) failures.push('grammar-sha256-mismatch-or-missing');
  }
  const scripts = pkg.scripts ?? {};
  for (const key of ['preinstall', 'install', 'postinstall']) {
    if (scripts[key]) failures.push(`install-script-declared:${key}`);
  }
  return failures;
}

function shapeHash(result) {
  const files = Array.isArray(result?.files) ? result.files : [];
  return sha256(
    JSON.stringify(
      files.map((file) => ({
        file: file.file,
        status: file.status,
        symbols: (file.symbols ?? []).map((s) => [s.kind, s.name, s.qualifiedName, s.span?.startLine, s.span?.startColumn]),
        edges: (file.edges ?? []).map((e) => [e.relation, e.to?.ref ?? '', e.to?.file ?? '', e.resolution]),
      })),
    ),
  );
}

const args = parseArgs(process.argv.slice(2));
if (!args.provider) {
  console.error('usage: node scripts/check-wai-grammar.mjs --provider <provider-package-dir> [--sample <file>] [--json]');
  process.exit(2);
}

const loaded = loadProviderPackage(args.provider);
const language = String(loaded.manifest.languages?.[0] ?? 'unknown').toLowerCase();
const ext = String(loaded.manifest.extensions?.[0] ?? '.txt');
const root = mkdtempSync(path.join(tmpdir(), 'wai-grammar-health-'));
const report = {
  providerId: loaded.manifest.id,
  language,
  grammar: loaded.manifest.grammar ?? null,
  checks: {},
  ok: false,
};

try {
  const failures = checkManifest(loaded);
  if (failures.length > 0) report.checks.manifest = { ok: false, failures };
  else report.checks.manifest = { ok: true };

  const sampleContent = args.sample
    ? readFileSync(path.resolve(args.sample), 'utf8')
    : SAMPLE_BY_LANGUAGE[language] ?? '';
  if (!sampleContent) {
    failures.push('no-sample-for-language');
    report.checks.sample = { ok: false, error: 'no-sample-for-language' };
  } else {
    const sampleFile = `sample${ext}`;
    writeFileSync(path.join(root, sampleFile), sampleContent);
    const client = new ProviderRpcClient(loaded);
    const started = Date.now();
    try {
      await client.start(root);
      const sampleWorkspace = [{ path: sampleFile, contentHash: sha256(sampleContent), sizeBytes: Buffer.byteLength(sampleContent) }];
      await client.openWorkspace({
        workspaceId: 'baseline',
        root,
        files: sampleWorkspace,
        workspaceSetHash: sha256(JSON.stringify(sampleWorkspace)),
        reset: true,
      });
      let expected = null;
      let consistent = true;
      let statusOk = true;
      for (let i = 0; i < args.repeats; i += 1) {
        const result = await client.analyze({
          workspaceId: 'baseline',
          mode: 'syntax',
          files: [{ path: sampleFile, contentHash: sha256(sampleContent) }],
        });
        const file = result.files?.[0];
        if (!file || (file.status !== 'ok' && file.status !== 'partial')) statusOk = false;
        const shape = shapeHash(result);
        if (expected === null) expected = shape;
        else if (shape !== expected) consistent = false;
      }
      report.checks.parseRepeat = {
        ok: consistent && statusOk,
        repeats: args.repeats,
        elapsedMs: Date.now() - started,
        shapeHash: expected,
      };
      if (!consistent) failures.push('non-deterministic-tree');
      if (!statusOk) failures.push('sample-parse-failed');
      const elapsed = Date.now() - started;
      if (elapsed > args.budgetMs) {
        failures.push('budget-exceeded');
        report.checks.budget = { ok: false, elapsedMs: elapsed, budgetMs: args.budgetMs };
      } else {
        report.checks.budget = { ok: true, elapsedMs: elapsed, budgetMs: args.budgetMs };
      }
      if (args.largeBytes >= 1_048_576) {
        const line =
          language === 'python'
            ? 'x = 1\n'
            : language === 'ruby' || language === 'bash'
              ? '# x\n'
              : language === 'lua'
                ? '-- x\n'
                : language === 'go'
                  ? '// x\n'
                  : language === 'kotlin'
                    ? 'val x = 1\n'
                    : language === 'swift'
                      ? 'let x = 1\n'
                      : language === 'dart'
                        ? 'int x = 1;\n'
                        : '// x\n';
        const large = line.repeat(Math.floor(args.largeBytes / line.length));
        const largeFile = `large${ext}`;
        writeFileSync(path.join(root, largeFile), large);
        const largeStarted = Date.now();
        try {
          const largeWorkspace = [{ path: largeFile, contentHash: sha256(large), sizeBytes: Buffer.byteLength(large) }];
          await client.openWorkspace({
            workspaceId: 'baseline',
            root,
            files: largeWorkspace,
            workspaceSetHash: sha256(JSON.stringify(largeWorkspace)),
            reset: true,
          });
          const result = await client.analyze({
            workspaceId: 'baseline',
            mode: 'syntax',
            files: [{ path: largeFile, contentHash: sha256(large) }],
          });
          const file = result.files?.[0];
          const ok = Boolean(file) && Date.now() - largeStarted <= args.budgetMs;
          report.checks.largeFile = { ok, elapsedMs: Date.now() - largeStarted, status: file?.status ?? null };
          if (!ok) failures.push('large-file-budget-exceeded');
        } catch (err) {
          report.checks.largeFile = { ok: false, error: err instanceof Error ? err.message : String(err) };
          failures.push('large-file-parse-failed');
        }
      }
      await client.stop();
      report.checks.cleanExit = { ok: client.proc === null };
    } catch (err) {
      failures.push(`provider-run-failed:${err instanceof Error ? err.message : String(err)}`);
      report.checks.provider = { ok: false, error: err instanceof Error ? err.message : String(err), stderr: client.stderr };
      await client.stop();
    }
  }
  report.failures = failures;
  report.ok = failures.length === 0;
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

if (args.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`${report.providerId}: ${report.ok ? 'PASS' : 'FAIL'}`);
  if (report.failures?.length) console.log(`failures: ${report.failures.join(', ')}`);
}
process.exit(report.ok ? 0 : 1);
