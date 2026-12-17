/** 文件条目路径所在的目录：文件取其父目录，目录本身即目录。 */
export function dirOfPath(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

/** 上一级目录；已在根返回空串。 */
export function parentDirOf(dir: string): string {
  if (dir === '') return '';
  const slash = dir.lastIndexOf('/');
  return slash >= 0 ? dir.slice(0, slash) : '';
}

/** 回到某一级时「刚离开的那一层」的路径（返回后聚焦它）；只认真正的祖先。 */
export function parentFocusPath(dir: string, target: string): string | null {
  if (!dir || dir === target) return null;
  const rest = target ? (dir.startsWith(`${target}/`) ? dir.slice(target.length + 1) : '') : dir;
  if (!rest) return null;
  const seg = rest.includes('/') ? rest.slice(0, rest.indexOf('/')) : rest;
  return target ? `${target}/${seg}` : seg;
}
