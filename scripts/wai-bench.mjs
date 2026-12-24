#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
if (!process.execArgv.includes('tsx')) {
  const result = execFileSync(
    process.execPath,
    ['--import', 'tsx', scriptPath, ...process.argv.slice(2)],
    { stdio: 'inherit', env: process.env },
  );
  process.exit(result ?? 0);
}

function parseArgs(argv) {
  const out = { files: 200, packages: 8, depth: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project') out.project = argv[++i];
    else if (arg === '--out') out.out = argv[++i];
    else if (arg === '--files') out.files = Number(argv[++i]) || out.files;
    else if (arg === '--packages') out.packages = Number(argv[++i]) || out.packages;
    else if (arg === '--keep') out.keep = true;
    else if (arg === '--global-cache') out.globalCache = true;
    else if (arg === '--with-ts-provider') out.withTsProvider = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const { ArchitectureService, DEFAULT_ARCHITECTURE_SETTINGS, ProjectRepository, getDbPath, openDatabase, WEAVE_VERSION } = await import(
  '../packages/weave-server/src/index.ts'
);

function makeFixture(fileCount, packageCount) {
  const root = mkdtempSync(path.join(tmpdir(), 'wai-bench-project-'));
  for (let m = 0; m < packageCount; m += 1) {
    const dir = path.join(root, 'packages', `pkg-${m}`, 'src');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(root, 'packages', `pkg-${m}`, 'package.json'), JSON.stringify({ name: `pkg-${m}`, version: '1.0.0' }));
  }
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'wai-bench-fixture', version: '1.0.0' }));
  for (let i = 0; i < fileCount; i += 1) {
    const m = i % packageCount;
    const prev = i === 0
      ? null
      : m === 0
        ? `../../pkg-${packageCount - 1}/src/file-${i - 1}.js`
        : `./file-${i - 1}.js`;
    const content = `${prev ? `import { f${i - 1} } from '${prev}';\n` : ''}export function f${i}(): number {\n  return ${i};\n}\nexport const x${i} = f${i}();\n`;
    writeFileSync(path.join(root, 'packages', `pkg-${m}`, 'src', `file-${i}.ts`), content);
  }
  return root;
}

const dataDir = mkdtempSync(path.join(tmpdir(), 'wai-bench-data-'));
process.env.WEAVE_DATA_DIR = dataDir;
const projectRoot = args.project ? path.resolve(args.project) : makeFixture(args.files, args.packages);
const settings = {
  ...DEFAULT_ARCHITECTURE_SETTINGS,
  cache: {
    ...DEFAULT_ARCHITECTURE_SETTINGS.cache,
    ...(args.globalCache ? { location: 'global' } : {}),
  },
  providers: {
    ...DEFAULT_ARCHITECTURE_SETTINGS.providers,
    ...(args.withTsProvider
      ? { extraPaths: [path.resolve('packages/weave-provider-typescript')] }
      : {}),
  },
  semanticReview: { ...DEFAULT_ARCHITECTURE_SETTINGS.semanticReview },
  hookContext: { ...DEFAULT_ARCHITECTURE_SETTINGS.hookContext },
  runtimeEvidence: { ...(DEFAULT_ARCHITECTURE_SETTINGS.runtimeEvidence ?? { enabled: false, maxEntries: 1000 }) },
};

const db = openDatabase(getDbPath());
const projects = new ProjectRepository(db);
const projectId = projects.register({
  path: projectRoot,
  name: `wai-bench-${Date.now()}`,
  token: `bench-${Date.now()}`,
  source: 'init',
}).id;
const service = new ArchitectureService({ projects, getSettings: () => settings });

const timed = async (fn) => {
  const started = performance.now();
  const value = await fn();
  return { ms: Math.round(performance.now() - started), value };
};

const report = {
  generatedAt: new Date().toISOString(),
  environment: {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cpus: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    weaveVersion: WEAVE_VERSION,
  },
  corpus: args.project
    ? { kind: 'project', path: projectRoot }
    : { kind: 'synthetic', generator: 'wai-bench-fixture', files: args.files, packages: args.packages, seed: 1 },
  project: args.project ? projectRoot : `temp-fixture:${args.files}files/${args.packages}packages`,
  scale: {},
  timings: {},
  memory: {},
  providerProcess: { maxRssBytes: process.resourceUsage().maxRSS * 1024 },
  notes: [],
};

try {
  const full = await timed(() => service.indexAndWait(projectId, 'full'));
  report.timings.firstFullMs = full.ms;
  report.scale = {
    filesIndexed: full.value.stats.filesIndexed,
    symbols: full.value.stats.symbols,
    edges: full.value.stats.edges,
    snapshotStatus: full.value.status,
  };
  if (full.value.status === 'partial') {
    report.notes.push('snapshot is partial: no semantic Provider in the isolated data dir; builtin-basic fallback');
  }
  report.timings.incrementalNoChangeMs = (await timed(() => service.indexAndWait(projectId, 'incremental'))).ms;
  const touched = path.join(projectRoot, 'packages', 'pkg-0', 'src', 'file-0.ts');
  if (existsSync(touched)) writeFileSync(touched, `${readFileSync(touched, 'utf8')}\nexport const benchTouch = 1;\n`);
  report.timings.incrementalOneFileMs = (await timed(() => service.indexAndWait(projectId, 'incremental'))).ms;

  const queries = [
    ['overviewMs', () => service.queries.overview(projectId, { lazy: false })],
    ['statusMs', () => service.queries.status(projectId, { lazy: false })],
    ['compositionMs', () => service.composition(projectId, { area: 'loc', color: 'knowledge', depth: String(args.depth) })],
    ['dependenciesMs', () => service.dependencies(projectId, { groupBy: 'package', direction: 'both' })],
    ['changeContextMs', () => service.changeContext(projectId, { files: 'packages/pkg-0/src/file-0.ts', budgetChars: '8000' })],
    ['exploreMs', () => service.explore(projectId, { query: 'f1', budgetChars: '8000' })],
    ['impactMs', () => service.impact(projectId, { files: ['packages/pkg-0/src/file-0.ts'] })],
    ['healthMs', () => service.workspaceOps.health(projectId)],
    ['mapMs', () => service.workspaceOps.map(projectId, { limit: '200', depth: '2' })],
    ['compareMs', () => service.workspaceOps.compare(projectId, { a: { workspaceId: 'baseline' }, b: { workspaceId: 'baseline' } })],
    ['mergePreviewMs', () => service.workspaceOps.mergePreview(projectId, { target: { workspaceId: 'baseline' }, source: { workspaceId: 'baseline' } })],
  ];
  for (const [key, fn] of queries) {
    report.timings[key] = (await timed(fn)).ms;
  }
  const cacheDb = path.join(projectRoot, '.weave', 'architecture', 'cache', 'architecture.sqlite');
  report.dbBytes = existsSync(cacheDb) ? statSync(cacheDb).size : null;
  if (report.dbBytes === null) {
    report.dbBytes = null;
    report.notes.push('cache db path not under project cache location');
  }
  const mem = process.memoryUsage();
  report.memory = { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed };
} finally {
  service.close();
  db.close();
  if (!args.project && !args.keep) rmSync(projectRoot, { recursive: true, force: true, maxRetries: 5 });
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
}

const outPath = args.out
  ? path.resolve(args.out)
  : path.join(process.cwd(), `wai-bench-${Date.now()}.json`);
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ outPath, scale: report.scale, timings: report.timings }, null, 2));
