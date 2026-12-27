#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
if (!process.execArgv.includes('tsx')) {
  const result = execFileSync(process.execPath, ['--import', 'tsx', scriptPath, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: process.env,
  });
  process.exit(result ?? 0);
}

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;

const { buildArchitectureSnapshot } = await import('../packages/weave-server/src/daemon/architecture/index/pipeline.ts');
const { openArchitectureDatabase } = await import('../packages/weave-server/src/daemon/architecture/persistence/database.ts');
const { DEFAULT_ARCHITECTURE_SETTINGS } = await import('../packages/weave-server/src/daemon/settings/schema.ts');

const repoRoot = path.resolve(path.dirname(scriptPath), '..');
const root = mkdtempSync(path.join(tmpdir(), 'wai-static-eval-project-'));
const cacheRoot = mkdtempSync(path.join(tmpdir(), 'wai-static-eval-cache-'));
const savedDataDir = process.env.WEAVE_DATA_DIR;
process.env.WEAVE_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'wai-static-eval-data-'));

function write(rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

const expectedPositives = [
  { from: 'internal/app/app.go', toRef: 'util.Helper', toFile: 'internal/util/util.go' },
  { from: 'internal/app/app.go', toRef: 'u2.Helper', toFile: 'internal/util/util.go' },
  { from: 'py/app.py', toRef: 'Box', toFile: 'py/util.py' },
  { from: 'py/app.py', toRef: 'ChildBox', toFile: 'py/util.py' },
  { from: 'py/app.py', toRef: 'b.run', toFile: 'py/util.py' },
  { from: 'py/app.py', toRef: 'c.inherited', toFile: 'py/util.py' },
  { from: 'src/use.rs', toRef: 'h', toFile: 'src/util.rs' },
  { from: 'src/use.rs', toRef: 'Box2::make', toFile: 'src/util.rs' },
  { from: 'src/use.rs', toRef: 'util::helper', toFile: 'src/util.rs' },
  { from: 'src/use.rs', toRef: 'b.make', toFile: 'src/util.rs' },
  { from: 'src/com/foo/App.java', toRef: 'helper', toFile: 'src/com/foo/Util.java' },
  { from: 'src/com/foo/App.java', toRef: 'Util', toFile: 'src/com/foo/Util.java' },
  { from: 'src/com/foo/App.java', toRef: 'Child', toFile: 'src/com/foo/Child.java' },
  { from: 'src/com/foo/App.java', toRef: 'c.act', toFile: 'src/com/foo/Base.java' },
  { from: 'src/Demo/Services/App.cs', toRef: 'Helper', toFile: 'src/Demo/Services/Helper.cs' },
  { from: 'src/Demo/Services/App.cs', toRef: 'Helper.Do', toFile: 'src/Demo/Services/Helper.cs' },
  { from: 'src/Demo/Services/App.cs', toRef: 'h.Run', toFile: 'src/Demo/Services/Helper.cs' },
  { from: 'src/Demo/Services/App.cs', toRef: 'Child', toFile: 'src/Demo/Services/Child.cs' },
  { from: 'src/Demo/Services/App.cs', toRef: 'c.Act', toFile: 'src/Demo/Services/Base.cs' },
  { from: 'src/app.c', toRef: 'helper', toFile: 'src/util.c' },
  { from: 'src/app.cpp', toRef: 'util::helper', toFile: 'src/util.cpp' },
  { from: 'src/app2.cpp', toRef: 'util::answer', toFile: 'include/answer.cpp' },
];
const expectedNegatives = [
  { from: 'internal/app/app.go', toRef: 'fmt.Println' },
  { from: 'internal/app/app.go', toRef: 'missing.Call' },
  { from: 'py/app.py', toRef: 'missing_call' },
];

write('go.mod', 'module example.com/demo\n\ngo 1.22\n');
write('internal/util/util.go', 'package util\n\nfunc Helper() int { return 1 }\n');
write(
  'internal/app/app.go',
  'package app\n\nimport (\n  "fmt"\n  "example.com/demo/internal/util"\n  u2 "example.com/demo/internal/util"\n)\n\nfunc Run() int {\n  fmt.Println(1)\n  util.Helper()\n  u2.Helper()\n  missing.Call()\n  return 0\n}\n',
);
write('Cargo.toml', '[package]\nname = "demo-crate"\nversion = "0.1.0"\n');
write('src/lib.rs', 'pub mod util;\n');
write('src/util.rs', 'pub fn helper() -> i32 { 1 }\npub struct Box2;\nimpl Box2 { pub fn make() -> Box2 { Box2 } }\n');
write(
  'src/use.rs',
  'use crate::util::helper as h;\nuse crate::util::Box2;\nuse demo_crate::util;\npub fn run() { h(); Box2::make(); util::helper(); }\npub fn run_local() { let b = Box2; b.make(); }\n',
);
write('py/util.py', 'class Box:\n    def run(self):\n        return 1\nclass BaseBox:\n    def inherited(self):\n        return 1\nclass ChildBox(BaseBox):\n    pass\n');
write(
  'py/app.py',
  'from .util import Box, ChildBox\ndef use_box():\n    b = Box()\n    return b.run()\ndef use_inherited():\n    c = ChildBox()\n    return c.inherited()\ndef scope_one():\n    b = Box()\n    return b.run()\ndef scope_two():\n    b = ChildBox()\n    return b.run()\ndef use_missing():\n    return missing_call()\n',
);
write('src/com/foo/Util.java', 'package com.foo;\npublic class Util {\n  public static int helper() { return 1; }\n}\n');
write('src/com/foo/Base.java', 'package com.foo;\npublic class Base {\n  public void act() { }\n}\n');
write('src/com/foo/Child.java', 'package com.foo;\npublic class Child extends Base {\n}\n');
write(
  'src/com/foo/App.java',
  'package com.foo;\nimport com.foo.Util;\nimport com.foo.Child;\nimport static com.foo.Util.helper;\npublic class App {\n  public Util make() { return new Util(); }\n  public int run() { return helper(); }\n  public void runChild() { Child c = new Child(); c.act(); }\n}\n',
);
write('src/Demo/Services/Helper.cs', 'namespace Demo.Services {\n  public class Helper {\n    public static int Do() { return 1; }\n    public int Run() { return 2; }\n  }\n}\n');
write('src/Demo/Services/Base.cs', 'namespace Demo.Services {\n  public class Base {\n    public void Act() { }\n  }\n}\n');
write('src/Demo/Services/Child.cs', 'namespace Demo.Services {\n  public class Child : Base {\n  }\n}\n');
write(
  'src/Demo/Services/App.cs',
  'using Demo.Services;\nnamespace Demo.Services {\n  public class App {\n    public int Run() { var h = new Helper(); return Helper.Do() + h.Run(); }\n    public int RunChild() { var c = new Child(); return c.Act(); }\n  }\n}\n',
);
write('src/util.h', '#ifndef UTIL_H_\n#define UTIL_H_\nint helper(void);\n#endif\n');
write('src/util.c', '#include "util.h"\nint helper(void) { return 1; }\n');
write('src/app.c', '#include "util.h"\nint run(void) { return helper(); }\n');
write('src/util.cpp', '#include "util.h"\nnamespace util { int helper() { return 1; } }\n');
write('src/app.cpp', '#include "util.h"\nint run() { return util::helper(); }\n');
write('include/answer.h', '#ifndef ANSWER_H_\n#define ANSWER_H_\nnamespace util { int answer(); }\n#endif\n');
write('include/answer.cpp', '#include "answer.h"\nnamespace util { int answer() { return 1; } }\n');
write('src/app2.cpp', '#include <answer.h>\nint run2() { return util::answer(); }\n');
write(
  'compile_commands.json',
  JSON.stringify([
    {
      directory: '.',
      file: 'src/app2.cpp',
      arguments: ['clang++', '-Iinclude', '-c', 'src/app2.cpp'],
    },
  ]),
);

const settings = {
  ...DEFAULT_ARCHITECTURE_SETTINGS,
  providers: {
    ...DEFAULT_ARCHITECTURE_SETTINGS.providers,
    extraPaths: ['python', 'go', 'rust', 'java', 'csharp', 'c', 'cpp'].map((lang) =>
      path.join(repoRoot, `packages/weave-provider-tree-sitter-${lang}`),
    ),
  },
};

const opened = openArchitectureDatabase(path.join(cacheRoot, 'architecture.sqlite'));
let report;
try {
  const fullStarted = performance.now();
  const full = await buildArchitectureSnapshot(opened.db, {
    projectId: 1,
    projectRoot: root,
    settings,
    mode: 'full',
  });
  const fullMs = Math.round(performance.now() - fullStarted);

  write('internal/util/util.go', 'package util\n\n// incremental touch\nfunc Helper() int { return 1 }\n');
  const incrementalStarted = performance.now();
  const incremental = await buildArchitectureSnapshot(opened.db, {
    projectId: 1,
    projectRoot: root,
    settings,
    mode: 'incremental',
  });
  const incrementalMs = Math.round(performance.now() - incrementalStarted);

  const dataSnapshotId =
    opened.db
      .prepare('SELECT COALESCE(storage_snapshot_id, snapshot_id) AS id FROM index_snapshots WHERE snapshot_id = ?')
      .get(incremental.snapshotId)?.id ?? incremental.snapshotId;
  const rows = opened.db
    .prepare(
      `SELECT fs.file_path AS from_file, e.relation, e.to_ref, e.resolution_status, ts.file_path AS to_file
         FROM edges e
         JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
         LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
        WHERE e.snapshot_id = ? AND e.relation IN ('calls', 'instantiates')`,
    )
    .all(dataSnapshotId);
  const key = (row) => `${row.from_file}\u0000${row.to_ref}\u0000${row.to_file}`;
  const resolvedRows = rows.filter((row) => row.resolution_status === 'partially-resolved' && row.to_file);
  const resolvedKeys = new Set(resolvedRows.map(key));
  const expectedKeys = new Set(expectedPositives.map((item) => key({ from_file: item.from, to_ref: item.toRef, to_file: item.toFile })));
  const truePositives = [...expectedKeys].filter((item) => resolvedKeys.has(item)).length;
  const falseNegatives = expectedKeys.size - truePositives;
  const falsePositiveKeys = [...resolvedKeys].filter((item) => !expectedKeys.has(item));
  const falsePositives = falsePositiveKeys.length;
  const unresolvedNegatives = expectedNegatives.filter((item) => {
    const match = rows.find((row) => row.from_file === item.from && row.to_ref === item.toRef);
    return !match || match.resolution_status === 'unresolved';
  }).length;
  report = {
    generatedAt: new Date().toISOString(),
    environment: { platform: process.platform, arch: process.arch, node: process.version, cpus: os.cpus().length },
    corpus: { files: full.stats.filesIndexed, languages: 7, expectedPositives: expectedKeys.size, expectedNegatives: expectedNegatives.length },
    truth: {
      truePositives,
      falseNegatives,
      falsePositives,
      precision: truePositives / Math.max(1, truePositives + falsePositives),
      recall: truePositives / Math.max(1, truePositives + falseNegatives),
      unresolvedNegativesMatched: unresolvedNegatives,
      falsePositiveSamples: falsePositiveKeys.slice(0, 10).map((item) => {
        const [fromFile, toRef, toFile] = item.split(' ');
        return { from: fromFile, toRef, toFile };
      }),
    },
    coverage: {
      callEdges: rows.length,
      partiallyResolved: resolvedRows.length,
      unresolved: rows.filter((row) => row.resolution_status === 'unresolved').length,
      resolvedRate: resolvedRows.length / Math.max(1, rows.length),
    },
    timings: {
      fullMs,
      incrementalMs,
      filesParsedIncremental: incremental.stats.filesParsed,
      filesReusedIncremental: incremental.stats.filesReused,
    },
  };
  console.log(JSON.stringify(report, null, 2));
  if (outPath) writeFileSync(path.resolve(outPath), `${JSON.stringify(report, null, 2)}\n`);
} finally {
  opened.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 5 });
  if (savedDataDir === undefined) delete process.env.WEAVE_DATA_DIR;
  else process.env.WEAVE_DATA_DIR = savedDataDir;
}
