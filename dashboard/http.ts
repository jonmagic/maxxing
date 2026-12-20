import { randomBytes } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { actionKind, applyAction, newToken, tokenMatches } from './actions.ts';
import type { Controls } from './actions.ts';
import { collectDetail, collectStatus, targetIds } from './status.ts';
import { collectPortfolio, type Portfolio } from './portfolio.ts';
import type { Status, TargetRun } from './status.ts';

export type DashboardOptions = {
  portfolio?: string; viewerHost?: string; repo: string; targets: readonly TargetRun[]; base: string; page: string; script: string;
  controls: Controls; host: string;
};
export type Dashboard = { server: Server; serverId: string; close(): void };

const policy = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'";
const bodyCap = 8 * 1024;
const clientCap = 32;
const pollMs = 5000;
const keepaliveMs = 15000;
const debounceMs = 250;
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);

function headers(type: string): Record<string, string> {
  return {
    'content-type': type, 'cache-control': 'no-store', 'content-security-policy': policy,
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  };
}

function send(response: ServerResponse, code: number, type: string, body: string | Buffer): void {
  response.writeHead(code, headers(type));
  response.end(body);
}

function json(response: ServerResponse, code: number, body: unknown): void {
  send(response, code, 'application/json; charset=utf-8', JSON.stringify(body));
}

function hostname(header: string | undefined): string {
  const value = (header ?? '').toLowerCase();
  return value.startsWith('[') ? value.slice(0, value.indexOf(']') + 1) : value.split(':')[0];
}

// A moving target is whatever changes between two snapshots, so ignore the clock and load.
function fingerprint(status: Status | Portfolio): string {
  return JSON.stringify(status, (key, value) => key === 'time' || key === 'generatedAt' || key === 'load' || key === 'serverId' ? 0 : value);
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > bodyCap) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createDashboard(options: DashboardOptions): Dashboard {
  const { repo, targets, base, page, script, controls } = options;
  if (options.portfolio && (controls.pause || controls.task || targets.length || options.host !== '127.0.0.1')) throw new Error('Invalid portfolio configuration');
  const serverId = randomBytes(8).toString('hex');
  const steering = controls.pause || controls.task;
  // Never logged or written anywhere except the page served to a local viewer.
  const token = steering ? newToken() : '';
  const ids = targetIds(targets);
  const bound = options.host.toLowerCase();

  // A page loaded through a rebinding attack or an unknown proxy name must not receive the token.
  const localViewer = (host: string | undefined) => loopback.has(hostname(host)) || (bound !== '0.0.0.0' && bound !== '::' && hostname(host) === bound);

  let cached: { time: number; body: Promise<Status | Portfolio> } | undefined;
  function snapshot(): Promise<Status | Portfolio> {
    const now = Date.now();
    if (!cached || now - cached.time >= 1000) cached = { time: now, body: options.portfolio ? collectPortfolio(options.portfolio) : collectStatus(repo, targets) };
    return cached.body;
  }

  const clients = new Set<ServerResponse>();
  let watchers: FSWatcher[] = [];
  let poll: NodeJS.Timeout | undefined;
  let keepalive: NodeJS.Timeout | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let last = '';
  let lastCollected = 0;

  function emit(response: ServerResponse, event: string, data: unknown): void {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  async function publish(force = false): Promise<void> {
    if (clients.size === 0) return;
    const status = await snapshot().catch(() => undefined);
    // A beat says the stream is healthy and when the data was last collected, so an unchanged status is not mistaken for a dead stream or stale sources.
    if (!status) {
      for (const client of clients) emit(client, 'beat', { serverId, sent: Date.now(), time: lastCollected });
      return;
    }
    lastCollected = status.time;
    const print = fingerprint(status);
    if (!force && print === last) {
      for (const client of clients) emit(client, 'beat', { serverId, sent: Date.now(), time: status.time });
      return;
    }
    last = print;
    for (const client of clients) emit(client, 'snapshot', { ...status, serverId });
  }

  function changed(): void {
    clearTimeout(debounce);
    debounce = setTimeout(() => void publish(), debounceMs);
  }

  function startWatching(): void {
    const paths = targets.flatMap(target => [
      target.state, ...['escalations', 'approvals', 'dismissed', 'retry-requests'].map(name => join(target.state, name)),
      join(target.store, 'refs', 'heads'),
    ]);
    watchers = paths.flatMap(path => {
      try {
        const watcher = watch(path, { persistent: false }, changed);
        watcher.on('error', () => undefined);
        return [watcher];
      } catch {
        return [];
      }
    });
    poll = setInterval(() => { cached = undefined; void publish(); }, pollMs);
    keepalive = setInterval(() => { for (const client of clients) client.write(': keepalive\n\n'); }, keepaliveMs);
  }

  function stopWatching(): void {
    for (const watcher of watchers) watcher.close();
    watchers = [];
    clearInterval(poll);
    clearInterval(keepalive);
    clearTimeout(debounce);
  }

  function events(request: IncomingMessage, response: ServerResponse): void {
    if (clients.size >= clientCap) {
      json(response, 503, { error: 'Too many viewers' });
      return;
    }
    response.writeHead(200, { ...headers('text/event-stream; charset=utf-8'), connection: 'keep-alive', 'x-accel-buffering': 'no' });
    response.write('retry: 3000\n');
    emit(response, 'hello', { serverId });
    if (clients.size === 0) startWatching();
    clients.add(response);
    request.on('close', () => {
      clients.delete(response);
      if (clients.size === 0) stopWatching();
    });
    snapshot().then(status => emit(response, 'snapshot', { ...status, serverId }), () => undefined);
  }

  async function action(request: IncomingMessage, response: ServerResponse, name: string): Promise<void> {
    const kind = actionKind(name);
    if (!steering) return json(response, 403, { error: 'Read only' });
    if (!kind) return json(response, 404, { error: 'Unknown action' });
    if (!controls[kind]) return json(response, 403, { error: 'This action is disabled' });
    const origin = request.headers.origin;
    if (!localViewer(request.headers.host) || (origin !== undefined && hostname(new URL(origin).host) !== hostname(request.headers.host))) {
      return json(response, 403, { error: 'Forbidden' });
    }
    const given = request.headers['x-maxxing-token'];
    if (!tokenMatches(token, typeof given === 'string' ? given : undefined)) return json(response, 403, { error: 'Forbidden' });
    if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) return json(response, 415, { error: 'Send JSON' });
    const raw = await readBody(request);
    if (raw === undefined) return json(response, 413, { error: 'Request is too large' });
    let input: unknown;
    try { input = JSON.parse(raw); } catch { return json(response, 400, { error: 'Invalid JSON' }); }
    // Decide against the files as they are now, not a cached view.
    const current = await collectStatus(repo, targets).catch(() => undefined);
    if (!current) return json(response, 500, { error: 'Status is unavailable' });
    const result = await applyAction(name, input, controls, targets, current).catch(() => ({ code: 500, body: { error: 'Action failed' } }));
    if (result.code === 200) {
      cached = undefined;
      void publish();
    }
    json(response, result.code, result.body);
  }

  function pageFor(request: IncomingMessage): string {
    if (!steering || !localViewer(request.headers.host)) return page;
    const enabled = [controls.pause ? 'pause' : '', controls.task ? 'task' : ''].filter(Boolean).join(',');
    return page.replace('</head>', `<meta name="maxxing-token" content="${token}">\n<meta name="maxxing-controls" content="${enabled}">\n</head>`);
  }

  const server = createServer((request, response) => {
    if (options.portfolio && !localViewer(request.headers.host) &&
        (!options.viewerHost || hostname(request.headers.host) !== options.viewerHost)) {
      return send(response, 403, 'text/plain; charset=utf-8', 'Forbidden\n');
    }
    const url = new URL(request.url ?? '/', 'http://dashboard.invalid');
    let path = url.pathname;
    if (base !== '' && (path === base || path.startsWith(`${base}/`))) path = path.slice(base.length) || '/';
    if (request.method === 'POST' && path.startsWith('/api/actions/')) {
      action(request, response, path.slice('/api/actions/'.length)).catch(() => {
        if (!response.headersSent) json(response, 500, { error: 'Action failed' });
      });
    } else if (request.method !== 'GET' && request.method !== 'HEAD') {
      send(response, 405, 'text/plain; charset=utf-8', 'Read only\n');
    } else if (path === '/') {
      send(response, 200, 'text/html; charset=utf-8', pageFor(request));
    } else if (path === '/app.js') {
      send(response, 200, 'text/javascript; charset=utf-8', script);
    } else if (path === '/status.json') {
      snapshot().then(status => json(response, 200, { ...status, serverId }), () => json(response, 500, { error: 'Status is unavailable' }));
    } else if (path === '/events' && request.method === 'GET') {
      events(request, response);
    } else if (path === '/api/detail' && !options.portfolio) {
      const target = url.searchParams.get('target') ?? '';
      const goal = url.searchParams.get('goal') ?? '';
      if (!ids.includes(target) || goal === '') return json(response, 400, { error: 'Unknown target or goal' });
      snapshot().then(status => 'runs' in status ? collectDetail(targets, status, target, goal) : undefined).then(
        detail => detail ? json(response, 200, detail) : json(response, 404, { error: 'Unknown goal' }),
        () => json(response, 500, { error: 'Detail is unavailable' }));
    } else {
      send(response, 404, 'text/plain; charset=utf-8', 'Not found\n');
    }
  });

  return {
    server, serverId,
    close() {
      stopWatching();
      for (const client of clients) client.end();
      clients.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
