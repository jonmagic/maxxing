export type SourceLanguage = 'typescript' | 'go';

type SourceProfile = Readonly<{ root: string; extension: string; entry: string }>;

export const sourceProfiles = Object.freeze({
  typescript: Object.freeze({ root: 'implementations/typescript/src/Maxxing/', extension: '.ts', entry: 'main.ts' }),
  go: Object.freeze({ root: 'implementations/go/src/Maxxing/', extension: '.go', entry: 'main.go' }),
} satisfies Record<SourceLanguage, SourceProfile>);

export function isSourcePath(language: SourceLanguage, path: string): boolean {
  const { root, extension } = sourceProfiles[language];
  if (path.length > 256 || !path.startsWith(root) || !path.endsWith(extension)) return false;
  const stem = path.slice(root.length, -extension.length);
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?![\s\S])/.test(stem);
}

export function isSourceGuidePath(language: SourceLanguage, path: string): boolean {
  return path === sourceProfiles[language].root + 'AGENTS.md';
}

export function isEditableSourcePath(language: SourceLanguage, path: string): boolean {
  if (!isSourcePath(language, path)) return false;
  const { root, entry } = sourceProfiles[language];
  const name = path.slice(root.length).toLowerCase();
  return !name.includes('fixture') && (language !== 'typescript' || name !== entry);
}
