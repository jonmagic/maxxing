import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectStatus, type TargetRun } from './status.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const usage = 'Usage: node dashboard/server.ts [--host ADDRESS] [--port NUMBER] [--base /PATH] [--once] [--target BARE_REPO STATE MANIFEST]...';
const policy = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'";

function option(args: string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined) throw new Error(usage);
  return value;
}

function send(response: ServerResponse, code: number, type: string, body: string | Buffer): void {
  response.writeHead(code, {
    'content-type': type, 'cache-control': 'no-store', 'content-security-policy': policy,
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  });
  response.end(body);
}

// One snapshot serves every viewer for a second, so open tabs cannot multiply Git reads.
let cached: { time: number; body: Promise<string> } | undefined;

function snapshot(): Promise<string> {
  const now = Date.now();
  if (!cached || now - cached.time >= 1000) {
    cached = { time: now, body: collectStatus(repo, targets).then(status => JSON.stringify(status)) };
  }
  return cached.body;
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
if (args.includes('--once')) {
  console.log(JSON.stringify(await collectStatus(repo, targets), null, 2));
} else {
  const host = option(args, '--host', '127.0.0.1');
  const port = Number(option(args, '--port', '6299'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(usage);
  // A reverse proxy may mount the dashboard under a path, with or without stripping it.
  const base = option(args, '--base', '').replace(/\/+$/, '');
  if (!/^(?:\/[A-Za-z0-9._-]+)*$/.test(base)) throw new Error(usage);
  const page = (await readFile(join(here, 'index.html'), 'utf8')).replace('src="/app.js"', `src="${base}/app.js"`);
  // The browser runs the same TypeScript source with its types erased.
  const script = stripTypeScriptTypes(await readFile(join(here, 'app.ts'), 'utf8'), { mode: 'strip' });

  createServer((request, response) => {
    let path = (request.url ?? '/').split('?')[0];
    if (base !== '' && (path === base || path.startsWith(`${base}/`))) path = path.slice(base.length) || '/';
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      send(response, 405, 'text/plain; charset=utf-8', 'Read only\n');
    } else if (path === '/') {
      send(response, 200, 'text/html; charset=utf-8', page);
    } else if (path === '/app.js') {
      send(response, 200, 'text/javascript; charset=utf-8', script);
    } else if (path === '/status.json') {
      snapshot().then(body => send(response, 200, 'application/json; charset=utf-8', body), () => {
        send(response, 500, 'application/json; charset=utf-8', '{"error":"Status is unavailable"}');
      });
    } else {
      send(response, 404, 'text/plain; charset=utf-8', 'Not found\n');
    }
  }).listen(port, host, () => {
    console.log(`Maxxing dashboard for ${repo} on http://${host}:${port}${base}/`);
  });
}
