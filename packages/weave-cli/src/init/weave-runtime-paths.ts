export const WEAVE_RUNTIME_EXCLUDES = [
  '.weave/token',
  '.weave/config.yaml',
  '.weave/config.json',
  '.weave/installed.json',
  '.weave/launch.json',
  '.weave/scaffold-version',
  '.weave/role.json',
  '.weave/kit-registry.json',
  '.weave/statusline.json',
  '.weave/preview.json',
  '.weave/dispatch-state.json',
  '.weave/previews/',
  '.weave/tmp/',
  '.weave/toolkit/',
  '.weave/backup/',
  '.weave/worktrees/',
  '.weave/plugins/',
  '.weave/.gitignore',
  '.weave/architecture/cache/',
  '.weave/cache/',
] as const;

export const WEAVE_ARCHITECTURE_KNOWLEDGE_PREFIX = '.weave/architecture/';

export const WEAVE_LEGACY_GITIGNORE_HEADER = '# weave — generated; do not commit';

export const WEAVE_ARCHITECTURE_GITIGNORE = `# weave arch generated; do not commit cache artifacts
cache/
*.sqlite
*.sqlite-*
`;

export const LEGACY_WEAVE_GITIGNORE = `${WEAVE_LEGACY_GITIGNORE_HEADER}
*
!.gitignore
`;

export const MIGRATED_WEAVE_GITIGNORE = `${WEAVE_LEGACY_GITIGNORE_HEADER}
*
!.gitignore
!plugins/
!plugins/**
!architecture/
!architecture/**
`;

export function isKnownWeaveGitignore(content: string): boolean {
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== WEAVE_LEGACY_GITIGNORE_HEADER) return false;
  const allowed = new Set([
    '*',
    '!.gitignore',
    '!plugins/',
    '!plugins/**',
    '!architecture/',
    '!architecture/**',
  ]);
  if (!lines.includes('*') || !lines.includes('!.gitignore')) return false;
  return lines.slice(1).every((line) => line.startsWith('#') || allowed.has(line));
}
