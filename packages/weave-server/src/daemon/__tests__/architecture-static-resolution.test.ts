import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildArchitectureSnapshot } from '../architecture/index/pipeline.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { DEFAULT_ARCHITECTURE_SETTINGS } from '../settings/schema.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

let savedDataDir: string | undefined;
let isolatedDataDir: string | undefined;

beforeEach(() => {
  savedDataDir = process.env.WEAVE_DATA_DIR;
  isolatedDataDir = mkdtempSync(path.join(tmpdir(), 'wai-static-res-data-'));
  process.env.WEAVE_DATA_DIR = isolatedDataDir;
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.WEAVE_DATA_DIR;
  else process.env.WEAVE_DATA_DIR = savedDataDir;
  if (isolatedDataDir) rmSync(isolatedDataDir, { recursive: true, force: true, maxRetries: 5 });
  isolatedDataDir = undefined;
});

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

describe('static cross-file resolution facts', () => {
  it('resolves imported module symbols without language branches in server', { timeout: 45_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-static-res-project-'));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), 'wai-static-res-cache-'));
    try {
      write(root, 'go.mod', 'module example.com/demo\n\ngo 1.22\n');
      write(root, 'internal/util/util.go', 'package util\n\nfunc Helper() int { return 1 }\n');
      write(
        root,
        'internal/app/app.go',
        'package app\n\nimport (\n  "fmt"\n  "example.com/demo/internal/util"\n  u2 "example.com/demo/internal/util"\n)\n\nfunc Run() int {\n  fmt.Println(1)\n  util.Helper()\n  u2.Helper()\n  missing.Call()\n  return 0\n}\n',
      );

      write(root, 'Cargo.toml', '[package]\nname = "demo-crate"\nversion = "0.1.0"\n');
      write(root, 'src/lib.rs', 'pub mod util;\n');
      write(root, 'src/util.rs', 'pub fn helper() -> i32 { 1 }\npub struct Box2;\nimpl Box2 { pub fn make() -> Box2 { Box2 } }\n');
      write(
        root,
        'src/use.rs',
        'use crate::util::helper as h;\nuse crate::util::Box2;\nuse demo_crate::util;\npub fn run() { h(); Box2::make(); util::helper(); }\npub fn run_local() { let b = Box2; b.make(); }\n',
      );

      write(root, 'py/util.py', 'class Box:\n    def run(self):\n        return 1\nclass BaseBox:\n    def inherited(self):\n        return 1\nclass ChildBox(BaseBox):\n    pass\n');
      write(
        root,
        'py/app.py',
        'from .util import Box, ChildBox\ndef use_box():\n    b = Box()\n    return b.run()\ndef use_inherited():\n    c = ChildBox()\n    return c.inherited()\ndef scope_one():\n    b = Box()\n    return b.run()\ndef scope_two():\n    b = ChildBox()\n    return b.run()\n',
      );

      write(root, 'src/com/foo/Util.java', 'package com.foo;\npublic class Util {\n  public static int helper() { return 1; }\n}\n');
      write(root, 'src/com/foo/Base.java', 'package com.foo;\npublic class Base {\n  public void act() { }\n}\n');
      write(root, 'src/com/foo/Child.java', 'package com.foo;\npublic class Child extends Base {\n}\n');
      write(
        root,
        'src/com/foo/App.java',
        'package com.foo;\nimport com.foo.Util;\nimport com.foo.Child;\nimport static com.foo.Util.helper;\npublic class App {\n  public Util make() { return new Util(); }\n  public int run() { return helper(); }\n  public void runChild() { Child c = new Child(); c.act(); }\n}\n',
      );

      write(root, 'src/Demo/Services/Helper.cs', 'namespace Demo.Services {\n  public class Helper {\n    public static int Do() { return 1; }\n    public int Run() { return 2; }\n  }\n}\n');
      write(root, 'src/Demo/Services/Base.cs', 'namespace Demo.Services {\n  public class Base {\n    public void Act() { }\n  }\n}\n');
      write(root, 'src/Demo/Services/Child.cs', 'namespace Demo.Services {\n  public class Child : Base {\n  }\n}\n');
      write(
        root,
        'src/Demo/Services/App.cs',
        'using Demo.Services;\nnamespace Demo.Services {\n  public class App {\n    public int Run() { var h = new Helper(); return Helper.Do() + h.Run(); }\n    public int RunChild() { var c = new Child(); return c.Act(); }\n  }\n}\n',
      );

      write(root, 'src/util.h', '#ifndef UTIL_H_\n#define UTIL_H_\nint helper(void);\n#endif\n');
      write(root, 'src/util.c', '#include "util.h"\nint helper(void) { return 1; }\n');
      write(root, 'src/app.c', '#include "util.h"\nint run(void) { return helper(); }\n');
      write(root, 'src/util.cpp', '#include "util.h"\nnamespace util { int helper() { return 1; } }\n');
      write(root, 'src/app.cpp', '#include "util.h"\nint run() { return util::helper(); }\n');
      write(root, 'include/answer.h', '#ifndef ANSWER_H_\n#define ANSWER_H_\nnamespace util { int answer(); }\n#endif\n');
      write(root, 'include/answer.cpp', '#include "answer.h"\nnamespace util { int answer() { return 1; } }\n');
      write(root, 'src/app2.cpp', '#include <answer.h>\nint run2() { return util::answer(); }\n');
      write(
        root,
        'compile_commands.json',
        JSON.stringify([
          {
            directory: '.',
            file: 'src/app2.cpp',
            arguments: ['clang++', '-Iinclude', '-c', 'src/app2.cpp'],
          },
        ]),
      );

      const opened = openArchitectureDatabase(path.join(cacheRoot, 'architecture.sqlite'));
      try {
        const settings = {
          ...DEFAULT_ARCHITECTURE_SETTINGS,
          providers: {
            ...DEFAULT_ARCHITECTURE_SETTINGS.providers,
            extraPaths: [
              'python',
              'go',
              'rust',
              'java',
              'csharp',
              'c',
              'cpp',
            ].map((lang) => path.join(repoRoot, `packages/weave-provider-tree-sitter-${lang}`)),
          },
        };
        const result = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'full',
        });
        const calls = (filePath: string) =>
          opened.db
            .prepare(
              `SELECT e.to_ref, e.resolution_status, e.confidence, ts.file_path AS to_file
                 FROM edges e
                 JOIN symbols s ON s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.from_symbol_key
                 LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
                WHERE e.snapshot_id = ? AND s.file_path = ? AND e.relation IN ('calls', 'instantiates')`,
            )
            .all(result.snapshotId, filePath) as Array<{
            to_ref: string | null;
            resolution_status: string;
            confidence: number;
            to_file: string | null;
          }>;

        const goCalls = calls('internal/app/app.go');
        expect(goCalls.find((e) => e.to_ref === 'util.Helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'internal/util/util.go',
        });
        expect(goCalls.find((e) => e.to_ref === 'u2.Helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'internal/util/util.go',
        });
        expect(goCalls.find((e) => e.to_ref === 'fmt.Println')?.resolution_status).toBe('unresolved');
        expect(goCalls.find((e) => e.to_ref === 'missing.Call')?.resolution_status).toBe('unresolved');

        const rustCalls = calls('src/use.rs');
        expect(rustCalls.find((e) => e.to_ref === 'h')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.rs',
        });
        expect(rustCalls.find((e) => e.to_ref === 'Box2::make')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.rs',
        });
        expect(rustCalls.find((e) => e.to_ref === 'util::helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.rs',
        });
        expect(rustCalls.find((e) => e.to_ref === 'b.make')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.rs',
        });

        const pythonCalls = calls('py/app.py');
        expect(pythonCalls.find((e) => e.to_ref === 'b.run' && e.resolution_status === 'partially-resolved')).toMatchObject({
          to_file: 'py/util.py',
        });
        expect(pythonCalls.some((e) => e.to_ref === 'b.run' && e.resolution_status === 'unresolved')).toBe(true);
        expect(pythonCalls.find((e) => e.to_ref === 'c.inherited')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'py/util.py',
        });

        const javaCalls = calls('src/com/foo/App.java');
        expect(javaCalls.find((e) => e.to_ref === 'helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/com/foo/Util.java',
        });
        expect(javaCalls.find((e) => e.to_ref === 'Util')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/com/foo/Util.java',
        });
        expect(javaCalls.find((e) => e.to_ref === 'c.act')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/com/foo/Base.java',
        });

        const csharpCalls = calls('src/Demo/Services/App.cs');
        expect(csharpCalls.find((e) => e.to_ref === 'Helper.Do')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/Demo/Services/Helper.cs',
        });
        expect(csharpCalls.find((e) => e.to_ref === 'h.Run')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/Demo/Services/Helper.cs',
        });
        expect(csharpCalls.find((e) => e.to_ref === 'c.Act')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/Demo/Services/Base.cs',
        });

        const cCalls = calls('src/app.c');
        expect(cCalls.find((e) => e.to_ref === 'helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.c',
        });

        const cppCalls = calls('src/app.cpp');
        expect(cppCalls.find((e) => e.to_ref === 'util::helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.cpp',
        });
        const cppAngleCalls = calls('src/app2.cpp');
        expect(cppAngleCalls.find((e) => e.to_ref === 'util::answer')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'include/answer.cpp',
        });
      } finally {
        opened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
