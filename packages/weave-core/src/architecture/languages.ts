export const LANGUAGE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  typescript: ['.ts', '.tsx', '.mts', '.cts'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs'],
  python: ['.py', '.pyi'],
  go: ['.go'],
  java: ['.java'],
  csharp: ['.cs'],
  rust: ['.rs'],
  c: ['.c', '.h'],
  cpp: ['.cc', '.cpp', '.cxx', '.hh', '.hpp', '.hxx'],
  json: ['.json'],
  ruby: ['.rb', '.rake', '.gemspec', '.ru'],
  php: ['.php', '.phtml'],
  kotlin: ['.kt', '.kts'],
  swift: ['.swift'],
  lua: ['.lua'],
  dart: ['.dart'],
  'objective-c': ['.m', '.mm'],
  bash: ['.sh', '.bash'],
  markdown: ['.md', '.mdx'],
};

export function languageForExtension(extension: string): string | null {
  const ext = extension.toLowerCase();
  for (const [language, extensions] of Object.entries(LANGUAGE_EXTENSIONS)) {
    if (extensions.includes(ext)) return language;
  }
  return null;
}

export function extensionsForLanguage(language: string): readonly string[] {
  return LANGUAGE_EXTENSIONS[language.toLowerCase()] ?? [];
}

export const RECOMMENDED_PROVIDER_PACKAGE: Readonly<Record<string, string>> = {
  typescript: '@weavecode/weave-provider-typescript',
  javascript: '@weavecode/weave-provider-typescript',
  python: '@weavecode/weave-provider-tree-sitter-python',
  go: '@weavecode/weave-provider-tree-sitter-go',
  java: '@weavecode/weave-provider-tree-sitter-java',
  csharp: '@weavecode/weave-provider-tree-sitter-csharp',
  rust: '@weavecode/weave-provider-tree-sitter-rust',
  c: '@weavecode/weave-provider-tree-sitter-c',
  cpp: '@weavecode/weave-provider-tree-sitter-cpp',
  ruby: '@weavecode/weave-provider-tree-sitter-ruby',
  php: '@weavecode/weave-provider-tree-sitter-php',
  kotlin: '@weavecode/weave-provider-tree-sitter-kotlin',
  swift: '@weavecode/weave-provider-tree-sitter-swift',
  dart: '@weavecode/weave-provider-tree-sitter-dart',
  'objective-c': '@weavecode/weave-provider-tree-sitter-objc',
  bash: '@weavecode/weave-provider-tree-sitter-bash',
};

export function providerInstallCommandForLanguage(language: string): string | undefined {
  const pkg = RECOMMENDED_PROVIDER_PACKAGE[language.toLowerCase()];
  return pkg ? `weave arch providers install ${pkg}` : undefined;
}

export function mergeLanguageExtensions(
  manifestMappings: readonly Readonly<Record<string, readonly string[]>>[],
  defaultMappings: Readonly<Record<string, readonly string[]>> = LANGUAGE_EXTENSIONS,
): Map<string, string> {
  const merged = new Map<string, string>();
  for (const [language, extensions] of Object.entries(defaultMappings)) {
    for (const ext of extensions) merged.set(ext.toLowerCase(), language.toLowerCase());
  }
  for (const mapping of manifestMappings) {
    for (const [language, extensions] of Object.entries(mapping)) {
      for (const ext of extensions) merged.set(ext.toLowerCase(), language.toLowerCase());
    }
  }
  return merged;
}
