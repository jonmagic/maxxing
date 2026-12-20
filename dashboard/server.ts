import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDashboard } from './http.ts';
import { collectStatus } from './status.ts';
import type { TargetRun } from './status.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const usage = 'Usage: node dashboard/server.ts [--host ADDRESS] [--port NUMBER] [--base /PATH] [--once] [--portfolio ROOT [--viewer-host HOST]] [--allow-pause-resume] [--allow-task-actions] [--target BARE_REPO STATE MANIFEST]...';

function option(args: string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined) throw new Error(usage);
  return value;
}

const args: string[] = [];
const targets: TargetRun[] = [];
const flags = process.argv.slice(2);
for (let i = 0; i < flags.length; i++) {
  if (flags[i] === '--target') {
    const [store, state, manifest] = flags.slice(i + 1, i + 4);
    if ([store, state, manifest].some(value => !value || value.startsWith('--'))) throw new Error(usage);
    targets.push({ store: resolve(store), state: resolve(state), manifest: resolve(manifest) });
    i += 3;
  } else {
    args.push(flags[i]);
  }
}
const portfolio = args.includes('--portfolio') ? resolve(option(args, '--portfolio', '')) : undefined;
const viewerHost = args.includes('--viewer-host') ? option(args, '--viewer-host', '').toLowerCase() : undefined;
if (viewerHost !== undefined && (!portfolio || !/^[a-z0-9.-]+$/.test(viewerHost))) throw new Error(usage);
if (portfolio && (targets.length || args.includes('--allow-pause-resume') || args.includes('--allow-task-actions') ||
    option(args, '--host', '127.0.0.1') !== '127.0.0.1')) throw new Error('Portfolio mode requires read-only loopback and no --target');
if (args.includes('--once')) {
  console.log(JSON.stringify(portfolio ? await (await import('./portfolio.ts')).collectPortfolio(portfolio) : await collectStatus(repo, targets), null, 2));
} else {
  const host = option(args, '--host', '127.0.0.1');
  const port = Number(option(args, '--port', '6299'));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(usage);
  // A reverse proxy may mount the dashboard under a path, with or without stripping it.
  const base = option(args, '--base', '').replace(/\/+$/, '');
  if (!/^(?:\/[A-Za-z0-9._-]+)*$/.test(base)) throw new Error(usage);
  const page = (await readFile(join(here, portfolio ? 'machine.html' : 'index.html'), 'utf8')).replace('src="/app.js"', `src="${base}/app.js"`);
  // The browser runs the same TypeScript source with its types erased.
  const script = stripTypeScriptTypes(await readFile(join(here, portfolio ? 'machine.ts' : 'app.ts'), 'utf8'), { mode: 'strip' });
  const controls = { pause: args.includes('--allow-pause-resume'), task: args.includes('--allow-task-actions') };

  const dashboard = createDashboard({ repo, targets, base, page, script, controls, host, portfolio, viewerHost });
  dashboard.server.listen(port, host, () => {
    const address = dashboard.server.address();
    const bound = typeof address === 'object' && address ? address.port : port;
    const mode = controls.pause || controls.task
      ? `steering enabled (${[controls.pause ? 'pause-resume' : '', controls.task ? 'task-actions' : ''].filter(Boolean).join(', ')})`
      : 'read only';
    console.log(`Maxxing dashboard for ${repo} on http://${host}:${bound}${base}/ (${mode})`);
  });
}
