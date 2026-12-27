#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** SPDX 表达式求值：OR 任一分支允许即放行，AND 全部分支都允许才放行。 */
export function licenseCategory(expression) {
  const exact = ALLOWED_LICENSES.get(expression);
  if (exact) return exact;

  const tokens = [];
  for (let i = 0; i < expression.length; ) {
    if (/\s/.test(expression[i])) {
      i++;
      continue;
    }
    if (expression[i] === '(' || expression[i] === ')') {
      tokens.push(expression[i++]);
      continue;
    }
    let j = i;
    while (j < expression.length && !/[\s()]/.test(expression[j])) j++;
    const word = expression.slice(i, j);
    tokens.push(word === 'AND' || word === 'OR' ? word : `id:${word}`);
    i = j;
  }

  let pos = 0;
  const parseAtom = () => {
    const token = tokens[pos];
    if (token === '(') {
      pos++;
      const category = parseOr();
      if (tokens[pos] !== ')') return null;
      pos++;
      return category;
    }
    if (typeof token === 'string' && token.startsWith('id:')) {
      pos++;
      return ALLOWED_LICENSES.get(token.slice(3)) ?? null;
    }
    return null;
  };
  const parseAnd = () => {
    let category = parseAtom();
    while (tokens[pos] === 'AND') {
      pos++;
      const right = parseAtom();
      category = category === null || right === null ? null : category === right ? category : `${category}+${right}`;
    }
    return category;
  };
  const parseOr = () => {
    let category = parseAnd();
    while (tokens[pos] === 'OR') {
      pos++;
      const right = parseAnd();
      if (category === null) category = right;
    }
    return category;
  };

  const category = parseOr();
  return pos === tokens.length ? category : null;
}

function main() {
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
      const category = licenseCategory(license);
      const allowed = Boolean(category) || Boolean(exception);
      counts[license] = (counts[license] ?? 0) + 1;
      entries.push({
        name,
        versions,
        license,
        category: allowed ? (exception ? 'reviewed-exception' : category) : 'violation',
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
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
