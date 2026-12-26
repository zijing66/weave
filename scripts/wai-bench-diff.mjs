#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = { baseline: null, candidate: null, percent: 15, sigma: 3, json: false, advisory: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--baseline') out.baseline = argv[++i];
    else if (arg === '--candidate' || arg === '--current') out.candidate = argv[++i];
    else if (arg === '--advisory') out.advisory = true;
    else if (arg === '--percent') out.percent = Number(argv[++i]) || out.percent;
    else if (arg === '--sigma') out.sigma = Number(argv[++i]) || out.sigma;
    else if (arg === '--json') out.json = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.baseline || !args.candidate) {
  console.error('usage: node scripts/wai-bench-diff.mjs --baseline <bench.json> --candidate <bench.json> [--percent 15]');
  process.exit(2);
}

const baseline = JSON.parse(readFileSync(path.resolve(args.baseline), 'utf8'));
const candidate = JSON.parse(readFileSync(path.resolve(args.candidate), 'utf8'));
const failures = [];
const ratios = {};
const timingKeys = [
  'firstFullMs',
  'incrementalNoChangeMs',
  'incrementalOneFileMs',
  'statusMs',
  'compositionMs',
  'dependenciesMs',
  'mapMs',
];
for (const key of timingKeys) {
  const b = Number(baseline.timings?.[key]);
  const c = Number(candidate.timings?.[key]);
  if (!Number.isFinite(b) || !Number.isFinite(c) || b <= 0) continue;
  const ratio = c / b;
  ratios[key] = { baselineMs: b, candidateMs: c, ratio: Number(ratio.toFixed(3)) };
  const threshold = 1 + args.percent / 100;
  if (ratio > threshold) {
    failures.push({ code: 'timing-regression', key, ratio: ratios[key].ratio, threshold });
  }
}
const bRss = Number(baseline.memory?.peakRssBytes ?? baseline.memory?.rssBytes ?? 0);
const cRss = Number(candidate.memory?.peakRssBytes ?? candidate.memory?.rssBytes ?? 0);
if (bRss > 0 && cRss > 0) {
  ratios.rssBytes = { baselineBytes: bRss, candidateBytes: cRss, ratio: Number((cRss / bRss).toFixed(3)) };
  if (cRss / bRss > 1 + args.percent / 100) {
    failures.push({ code: 'memory-regression', ratio: ratios.rssBytes.ratio });
  }
}
if (candidate.scale?.snapshotStatus && !['ready', 'partial'].includes(candidate.scale.snapshotStatus)) {
  failures.push({ code: 'invalid-snapshot-status', value: candidate.scale.snapshotStatus });
}
const report = {
  baseline: path.resolve(args.baseline),
  candidate: path.resolve(args.candidate),
  thresholds: { percent: args.percent, sigma: args.sigma },
  ratios,
  failures,
  ok: failures.length === 0,
};
if (args.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`wai-bench-diff: ${report.ok ? 'PASS' : 'FAIL'}`);
  for (const failure of failures) console.log(`  - ${failure.code}: ${JSON.stringify(failure)}`);
}
process.exit(report.ok || args.advisory ? 0 : 1);
