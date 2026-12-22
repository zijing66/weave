interface Version {
  parts: [number, number, number];
  prerelease: string[];
}

function parseVersion(raw: string): Version | null {
  const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    parts: [Number(m[1]), Number(m[2]), Number(m[3])],
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i]! - b.parts[i]!;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null && nx !== ny) return nx - ny;
    if (nx !== null && ny === null) return -1;
    if (nx === null && ny !== null) return 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function satisfiesComparator(version: Version, comparator: string): boolean {
  const raw = comparator.trim();
  if (!raw || raw === '*' || raw === 'x' || raw === 'X') return true;
  const m = raw.match(/^(>=|<=|>|<|=|\^|~)?\s*(.+)$/);
  if (!m) return false;
  const op = m[1] ?? '=';
  const target = parseVersion(m[2]!.trim());
  if (!target) return false;
  if (op === '=') return compareVersions(version, target) === 0;
  if (op === '>') return compareVersions(version, target) > 0;
  if (op === '>=') return compareVersions(version, target) >= 0;
  if (op === '<') return compareVersions(version, target) < 0;
  if (op === '<=') return compareVersions(version, target) <= 0;
  if (op === '^') {
    if (compareVersions(version, target) < 0) return false;
    const [major, minor] = target.parts;
    let upper: [number, number, number];
    if (major > 0) upper = [major + 1, 0, 0];
    else if (minor > 0) upper = [0, minor + 1, 0];
    else upper = [0, 0, target.parts[2] + 1];
    return compareVersions(version, { parts: upper, prerelease: [] }) < 0;
  }
  if (op === '~') {
    if (compareVersions(version, target) < 0) return false;
    const upper: [number, number, number] = [target.parts[0], target.parts[1] + 1, 0];
    return compareVersions(version, { parts: upper, prerelease: [] }) < 0;
  }
  return false;
}

export function isValidSemver(raw: string): boolean {
  return parseVersion(raw) !== null;
}

export function satisfiesRange(rawVersion: string, rawRange: string): boolean {
  const version = parseVersion(rawVersion);
  if (!version) return false;
  const clauses = rawRange
    .split('||')
    .map((part) => part.trim())
    .filter(Boolean);
  if (clauses.length === 0) return false;
  return clauses.some((clause) =>
    clause
      .split(/\s+/)
      .filter(Boolean)
      .every((comparator) => satisfiesComparator(version, comparator)),
  );
}
