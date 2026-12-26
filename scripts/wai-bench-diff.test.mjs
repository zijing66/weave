import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wai-bench-diff.mjs');

test('wai-bench-diff flags timing and memory regressions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wai-bench-diff-'));
  try {
    const baseline = path.join(dir, 'baseline.json');
    const candidate = path.join(dir, 'candidate.json');
    writeFileSync(
      baseline,
      JSON.stringify({ timings: { firstFullMs: 1000, exploreMs: 50 }, memory: { rssBytes: 100 }, scale: { snapshotStatus: 'ready' } }),
    );
    writeFileSync(
      candidate,
      JSON.stringify({ timings: { firstFullMs: 1200, exploreMs: 120 }, memory: { rssBytes: 130 }, scale: { snapshotStatus: 'ready' } }),
    );
    let failed = false;
    try {
      execFileSync(process.execPath, [script, '--baseline', baseline, '--candidate', candidate, '--percent', '15', '--json'], {
        encoding: 'utf-8',
      });
    } catch (err) {
      failed = true;
      const report = JSON.parse(err.stdout);
      assert.equal(report.ok, false);
      assert.deepEqual(report.failures.map((item) => item.code), ['timing-regression', 'memory-regression']);
    }
    assert.equal(failed, true);
    const advisory = execFileSync(
      process.execPath,
      [script, '--baseline', baseline, '--current', candidate, '--advisory', '--json'],
      { encoding: 'utf-8' },
    );
    const parsed = JSON.parse(advisory);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.ratios.firstFullMs.ratio, 1.2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
