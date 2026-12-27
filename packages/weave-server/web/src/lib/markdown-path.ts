export interface DocLinkTarget {
  path: string;
  query: string;
  hash: string;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 把 Markdown 文档里的相对引用（图片、链接）按该文档所在目录解析成文件路径。
 * 外链（http/https/data/mailto/…）、锚点、协议相对 URL 返回 null；空路径返回 null。
 * `root='project'` 时以项目根为 `/` 且不允许 `..` 逃出项目根；`root='absolute'`
 * 保留盘符 / POSIX 根 / `~`，用于按会话路径定基的富预览。
 */
export function resolveDocRelative(
  docPath: string,
  href: string,
  opts: { root?: 'project' | 'absolute' } = {},
): DocLinkTarget | null {
  const root = opts.root ?? 'project';
  const raw = href.trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) return null;
  let rest = raw;
  let hash = '';
  const hi = rest.indexOf('#');
  if (hi >= 0) {
    hash = rest.slice(hi);
    rest = rest.slice(0, hi);
  }
  let query = '';
  const qi = rest.indexOf('?');
  if (qi >= 0) {
    query = rest.slice(qi);
    rest = rest.slice(0, qi);
  }
  if (!rest) return null;
  const target = safeDecode(rest).replace(/\\/g, '/');
  if (!target) return null;

  const doc = docPath.replace(/\\/g, '/');
  const docWin = doc.match(/^([a-zA-Z]:)\/(.*)$/);
  const docPosix = doc.startsWith('/');
  const docHome = doc === '~' || doc.startsWith('~/');
  let prefix: string | null = null;
  let base: string[] = [];
  if (docWin) {
    prefix = docWin[1]!;
    const parts = docWin[2]!.split('/');
    base = parts.slice(0, -1);
  } else if (docPosix) {
    prefix = '/';
    base = doc.slice(1).split('/').slice(0, -1);
  } else if (docHome) {
    prefix = '~';
    const restDoc = doc === '~' ? '' : doc.slice(2);
    base = restDoc ? restDoc.split('/').slice(0, -1) : [];
  } else {
    base = doc.split('/').slice(0, -1);
  }

  let targetSegs: string[];
  if (/^[a-zA-Z]:\//.test(target)) {
    if (root === 'project') return null;
    const m = target.match(/^([a-zA-Z]:)\/(.*)$/)!;
    prefix = m[1]!;
    base = [];
    targetSegs = m[2]!.split('/');
  } else if (target.startsWith('/')) {
    if (root === 'project') {
      prefix = null;
      base = [];
    } else {
      prefix = '/';
      base = [];
    }
    targetSegs = target.slice(1).split('/');
  } else if (target === '~' || target.startsWith('~/')) {
    if (root === 'project') return null;
    prefix = '~';
    base = [];
    targetSegs = (target === '~' ? '' : target.slice(2)).split('/');
  } else {
    targetSegs = target.split('/');
  }

  const out = [...base];
  for (const seg of targetSegs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      else if (root === 'project') return null;
      else if (prefix === '/' || prefix === '~' || prefix) continue;
      else out.push('..');
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0 && prefix === null) return null;
  let path: string;
  if (prefix === '/') path = '/' + out.join('/');
  else if (prefix === '~') path = out.length > 0 ? '~/' + out.join('/') : '~';
  else if (prefix) path = `${prefix}/${out.join('/')}`;
  else path = out.join('/');
  return { path, query, hash };
}
