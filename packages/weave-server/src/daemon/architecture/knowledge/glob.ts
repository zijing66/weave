const REGEX_CACHE = new Map<string, RegExp>();
const MAX_REGEX_CACHE = 20_000;

export function globToRegExp(glob: string): RegExp {
  const cached = REGEX_CACHE.get(glob);
  if (cached) return cached;
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  const regex = new RegExp(`${out}$`);
  if (REGEX_CACHE.size < MAX_REGEX_CACHE) REGEX_CACHE.set(glob, regex);
  return regex;
}

export function matchesGlob(file: string, glob: string): boolean {
  return globToRegExp(glob).test(file.replace(/\\/g, '/'));
}

export function matchesAnyGlob(file: string, globs: readonly string[] | undefined): boolean {
  if (!globs || globs.length === 0) return false;
  return globs.some((g) => matchesGlob(file, g));
}

export function excludedByGlobs(file: string, globs: readonly string[] | undefined): boolean {
  return matchesAnyGlob(file, globs);
}
