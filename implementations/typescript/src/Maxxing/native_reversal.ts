export type LandedCommitSnapshot = {
  commit: string;
  goalId: string;
  files: ReadonlyArray<{ path: string; beforeBlob: string | null; afterBlob: string | null }>;
};

export type ReversalMatch = { path: string; earlierCommit: string; earlierGoalId: string; restoredBlob: string | null };

export function validateAllowReversalGlobs(globs: readonly string[]): readonly string[] {
  for (const glob of globs) {
    if (typeof glob !== 'string' || glob.trim() === '') throw new Error('allowReversal glob must not be empty');
    if (glob.startsWith('/') || /^[a-zA-Z]:/.test(glob) || glob.includes('\\')) {
      throw new Error(`allowReversal glob must be a relative path: ${glob}`);
    }
    if (glob.split('/').includes('..')) throw new Error(`allowReversal glob must not traverse upward: ${glob}`);
    if (!/[^*/]/.test(glob)) throw new Error(`allowReversal glob is too broad: ${glob}`);
  }
  return globs;
}

function globPattern(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index++;
        if (glob[index + 1] === '/') {
          index++;
          source += '(?:.*/)?';
        } else source += '.*';
      } else source += '[^/]*';
    } else source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

export function detectLandedReversal(
  liveCommits: readonly LandedCommitSnapshot[],
  candidateFiles: ReadonlyMap<string, string | null>,
  options?: { approval?: 'auto' | 'human'; allowReversal?: readonly string[] },
): ReversalMatch | null {
  if (options?.approval === 'human') return null;
  const allowed = options?.allowReversal ? validateAllowReversalGlobs(options.allowReversal).map(globPattern) : [];
  for (const commit of liveCommits) {
    for (const file of commit.files) {
      if (file.beforeBlob === file.afterBlob) continue;
      if (!candidateFiles.has(file.path) || candidateFiles.get(file.path) !== file.beforeBlob) continue;
      if (allowed.some(pattern => pattern.test(file.path))) continue;
      return { path: file.path, earlierCommit: commit.commit, earlierGoalId: commit.goalId, restoredBlob: file.beforeBlob };
    }
  }
  return null;
}
