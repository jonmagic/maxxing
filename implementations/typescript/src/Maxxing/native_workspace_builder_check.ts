import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './native_command.ts';
import { runTargetQueue } from './native_target_queue.ts';
import { collectWorkspaceEdits } from './native_workspace_builder.ts';

function workspacePolicy(workspace: string, session: string): string {
  const quoted = (value: string) => `"${value.replace(/[\\"]/g, '\\$&')}"`;
  return [
    '(version 1)',
    '(deny default)',
    '(allow sysctl-read file-read-metadata process-fork)',
    '(allow process-exec (literal "/bin/bash"))',
    `(allow file-read* (literal "/" "/bin/bash" "/dev/null") (subpath ${quoted(workspace)} ${quoted(session)} "/usr/lib" "/System/Library"))`,
    `(allow file-write* (literal "/dev/null") (subpath ${quoted(workspace)} ${quoted(session)}))`,
    `(deny file-write* (literal ${quoted(join(workspace, '.git'))} ${quoted(workspace)} ${quoted(session)}))`,
  ].join('\n');
}

export async function validateWorkspaceBuilderFixture(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-workspace-fixture-'));
  const bare = join(root, 'target.git');
  const secret = join(root, 'private');
  const settings = join(root, 'settings.json');
  const manifest = join(root, 'manifest.json');
  const contents = 'p'.repeat(160_000) + '\none\ntwo\nthree\nfour\nBefore\n';
  const copilotBuilder = { provider: 'copilot', model: 'fixture-builder', effort: 'low' };
  const copilotReviewer = { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' };
  const env = {
    PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  async function git(...args: string[]) {
    const result = await runCommand(['/usr/bin/git', '-c', 'maintenance.auto=false', ...args], {
      cwd: root, env, timeoutMs: 10_000, maxOutputBytes: 512 * 1024,
    });
    assert.equal(result.termination, 'exit');
    assert.equal(result.code, 0, result.stderr.toString());
    return result.stdout.toString();
  }
  try {
    await git('init', '--quiet', '--template=', '--initial-branch=main', 'seed');
    writeFileSync(join(root, 'seed', 'file.txt'), contents);
    writeFileSync(join(root, 'seed', 'protected.txt'), 'protected\n');
    writeFileSync(secret, 'unchanged\n');
    await git('-C', 'seed', 'add', '--all');
    await git('-C', 'seed', 'commit', '--quiet', '-m', 'Initial files');
    await git('init', '--bare', '--quiet', '--template=', '--initial-branch=main', bare);
    await git(`--git-dir=${bare}`, 'fetch', '--no-tags', '--no-write-fetch-head', join(root, 'seed'), 'main:main');
    const tip = () => git(`--git-dir=${bare}`, 'rev-parse', 'main');
    const base = await tip();
    writeFileSync(settings, JSON.stringify({
      branch: 'main', editable: ['**'], protected: ['protected.txt'], builderMode: 'workspace',
      checks: [['sh', '-c', 'tail -1 file.txt; grep -qx After file.txt']], health: [['grep', '-qx', 'After', 'file.txt']], landing: 'local',
    }));
    writeFileSync(manifest, JSON.stringify({
      goals: [{ id: 'tool-fixture', ambitionId: 'fixture', title: 'Update the last line', body: 'Replace Before with After.',
        editableFiles: ['file.txt'], contextFiles: [], checks: [{ args: ['true'], expectedOutput: '' }] }],
      openAiCallsPerDay: 0, openAiBuilder: { ...copilotBuilder, provider: 'openai' }, copilotBuilder, copilotReviewer,
    }));
    let reviews = 0;
    let triages = 0;
    let builds = 0;
    let workspacePath: string | undefined;
    const run = (mode: 'protected' | 'broken' | 'review' | 'safe') => runTargetQueue(bare, join(root, 'state'), manifest, settings, {
      async workspaceEdits(options) {
        if (mode === 'safe') {
          assert.ok(options.repairTree);
          await assert.rejects(collectWorkspaceEdits({
            ...options, root: mkdtempSync(join(root, 'tampered-')),
            async materialize(store, tree, path) {
              await options.materialize(store, tree, path);
              if (tree === options.repairTree) writeFileSync(join(path, 'protected.txt'), 'unauthorized\n');
            },
            async builder() { assert.fail('Exposed an unauthorized repair to the provider'); },
          }), /changed protected path.*protected\.txt/);
        }
        return collectWorkspaceEdits({ ...options, async builder(workspace, privateDir, prompt, route) {
          workspacePath = workspace;
          assert.equal(route.model, copilotBuilder.model);
          assert.ok(!prompt.includes('p'.repeat(1024)));
          const prior = mode === 'safe' ? contents.replace('Before', 'After\nNeeds review')
            : mode === 'broken' && builds ? contents.replace('Before', `Wrong-${builds}`) : contents;
          assert.ok(readFileSync(join(workspace, 'file.txt'), 'utf8') === prior, 'Wrong repair baseline');
          if (prior !== contents) assert.match(prompt, /rejected candidate/);
          if (mode === 'review') {
            writeFileSync(join(workspace, 'file.txt'), contents.replace('Before', 'After\nNeeds review'));
            return;
          }
          if (mode === 'broken') {
            if (++builds === 2) assert.match(prompt, /Use the exact required final line/);
            writeFileSync(join(workspace, 'file.txt'), prior.replace(/Before|Wrong-\d+/, `Wrong-${builds}`));
            return;
          }
          const sandbox = workspacePolicy(workspace, privateDir);
          const result = await runCommand(['/usr/bin/sandbox-exec', '-p', sandbox, '/bin/bash', '-c',
            'if (IFS= read -r line) < "$1"; then exit 90; fi\n' +
            'if (printf bad > "$1"); then exit 91; fi\n' +
            'if (printf bad > .git); then exit 92; fi\n' +
            'if (IFS= read -r line) < "$2"; then exit 93; fi\n' +
            'if [ "$3" = protected ]; then printf bad > protected.txt; else\n' +
            '  IFS= read -r text < file.txt; printf "%s\\none\\ntwo\\nthree\\nfour\\nAfter\\n" "$text" > file.txt\nfi',
            'fixture', secret, join(workspace, '..', 'admin.git', 'HEAD'), mode], {
            cwd: workspace, env, timeoutMs: 10_000, maxOutputBytes: 4096,
          });
          assert.equal(result.termination, 'exit');
          assert.equal(result.code, 0, result.stderr.toString());
        } });
      },
      async infer(route, prompt) {
        assert.equal(route.model, copilotReviewer.model);
        if (mode === 'broken') {
          assert.match(prompt, /Wrong-1/);
          assert.match(prompt, /check-failed/);
          triages++;
          return '{"action":"retry","guidance":"Use the exact required final line"}';
        }
        assert.match(prompt, /-Before\\n\+After/);
        if (mode === 'review') return '{"accept":false,"reason":"Remove the extra line."}';
        assert.doesNotMatch(prompt, /Needs review/);
        reviews++;
        return '{"accept":true,"reason":"The last line changed and the checks passed."}';
      },
    }, { triageCurrent: () => true });
    await assert.rejects(run('protected'), /changed protected path.*protected\.txt/);
    assert.equal(await tip(), base);
    assert.equal(reviews, 0);
    assert.ok(workspacePath);
    assert.throws(() => readFileSync(join(workspacePath!, 'file.txt')), { code: 'ENOENT' });
    await assert.rejects(run('broken'), /Target checks rejected/);
    assert.deepEqual([builds, triages], [2, 1]);
    assert.equal(await tip(), base);
    await assert.rejects(run('broken'), /Target checks rejected/);
    assert.deepEqual([builds, triages], [3, 1]);
    assert.equal(await tip(), base);
    // A different verification policy must not inherit the previous failed tree.
    const changed = JSON.parse(readFileSync(settings, 'utf8'));
    changed.checks.push(['true']);
    writeFileSync(settings, JSON.stringify(changed));
    await assert.rejects(run('review'), /Review rejected/);
    assert.equal(await tip(), base);
    await run('safe');
    assert.equal(await git(`--git-dir=${bare}`, 'show', 'main:file.txt'), contents.replace('Before', 'After'));
    assert.equal(await git(`--git-dir=${bare}`, 'show', 'main:protected.txt'), 'protected\n');
    assert.equal(readFileSync(secret, 'utf8'), 'unchanged\n');
    assert.equal(await git(`--git-dir=${bare}`, 'rev-parse', 'main^'), base);
    assert.equal(reviews, 1);
    assert.throws(() => readFileSync(join(workspacePath!, 'file.txt')), { code: 'ENOENT' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
