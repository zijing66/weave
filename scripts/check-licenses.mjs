#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const ALLOWED_LICENSES = new Map([
  ['0BSD', 'permissive'],
  ['MIT', 'permissive'],
  ['MIT-0', 'permissive'],
  ['ISC', 'permissive'],
  ['Apache-2.0', 'permissive'],
  ['BSD-2-Clause', 'permissive'],
  ['BSD-3-Clause', 'permissive'],
  ['BlueOak-1.0.0', 'permissive'],
  ['CC-BY-4.0', 'data-attribution'],
  ['Unlicense', 'permissive'],
  ['Python-2.0', 'permissive'],
  ['MPL-2.0', 'weak-copyleft'],
  ['MPL 2.0', 'weak-copyleft'],
  ['(MPL-2.0 OR Apache-2.0)', 'permissive-or-weak-copyleft'],
  ['EPL-2.0', 'weak-copyleft'],
]);

const REVIEWED_EXCEPTIONS = new Map([
  ['khroma', 'MIT (license file present; package.json license field is empty)'],
]);

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outPath = outIndex >= 0 ? path.resolve(args[outIndex + 1] ?? '') : null;

let raw;
try {
  raw = execFileSync('pnpm', ['licenses', 'list', '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
} catch (err) {
  console.error(`license check failed: unable to run pnpm licenses list: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

let byLicense;
try {
  byLicense = JSON.parse(raw);
} catch (err) {
  console.error(`license check failed: invalid pnpm licenses JSON: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const violations = [];
const entries = [];
const counts = {};
for (const [license, packages] of Object.entries(byLicense)) {
  for (const pkg of Array.isArray(packages) ? packages : []) {
    const name = String(pkg.name ?? '');
    const versions = Array.isArray(pkg.versions) ? pkg.versions : [];
    const exception = REVIEWED_EXCEPTIONS.get(name);
    const allowed = ALLOWED_LICENSES.has(license) || Boolean(exception);
    counts[license] = (counts[license] ?? 0) + 1;
    entries.push({
      name,
      versions,
      license,
      category: allowed ? (exception ? 'reviewed-exception' : ALLOWED_LICENSES.get(license)) : 'violation',
      ...(exception ? { note: exception } : {}),
    });
    if (!allowed) violations.push({ name, versions, license });
  }
}

if (outPath) {
  const report = {
    generatedAt: new Date().toISOString(),
    policy: {
      allowed: Object.fromEntries([...ALLOWED_LICENSES.entries()]),
      reviewedExceptions: Object.fromEntries([...REVIEWED_EXCEPTIONS.entries()]),
    },
    counts,
    entries: entries.sort((a, b) => a.name.localeCompare(b.name) || a.license.localeCompare(b.license)),
    violations,
  };
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

if (violations.length > 0) {
  console.error(`license check failed: ${violations.length} package(s) with disallowed/unknown license`);
  for (const v of violations) console.error(`- ${v.name}@${v.versions.join(',')} (${v.license})`);
  process.exit(1);
}

console.log(
  JSON.stringify(
    {
      ok: true,
      packages: entries.length,
      licenses: counts,
      exceptions: [...REVIEWED_EXCEPTIONS.keys()],
      ...(outPath ? { report: outPath } : {}),
    },
    null,
    2,
  ),
);
