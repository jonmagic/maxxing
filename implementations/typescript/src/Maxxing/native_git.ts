import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { runCommand } from './native_command.ts';
import type { CommandResult } from './native_command.ts';
import { EngineFailure, classifyFailure, isCounted } from './native_failures.ts';
import { activeContracts, keys, landingContract, landingIdentity, rollbackBlobs, trailerMatch, trailerValue, type HistoryCommit, type Trailers } from './native_git_history.ts';
import { isEditableSourcePath, isSourceGuidePath, isSourcePath, sourceProfiles } from './native_profile.ts';
import type { SourceLanguage } from './native_profile.ts';

export const executable = '/Library/Developer/CommandLineTools/usr/bin/git';
const ref = 'refs/heads/main';
const sourceRoots = (['typescript', 'go'] as const).map(language => {
  const { root } = sourceProfiles[language];
  return { language, root, components: root.slice(0, -1).split('/') };
});
const cap = 8 * 1024 * 1024;
const aggregate = 4 * cap;
type Format = Readonly<{ name: 'sha1' | 'sha256'; hex: 40 | 64; raw: 20 | 32 }>;
const sha1: Format = { name: 'sha1', hex: 40, raw: 20 };
const sha256: Format = { name: 'sha256', hex: 64, raw: 32 };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const trailerArgs = ['interpret-trailers', '--parse', '--no-divider'] as const;
export type Edit = Readonly<{ path: string; content: Buffer | null }>;
type Mode = '40000' | '100644' | '100755' | '120000';
type Entry = { mode: Mode; id: string };
type Kind = 'blob' | 'tree' | 'commit';
type StorageKind = 'directory' | 'file';
type StorageStat = Pick<BigIntStats, 'uid' | 'mode' | 'nlink' | 'isDirectory' | 'isFile'>;
type Invoke = (args: readonly string[], input?: Buffer) => Promise<CommandResult>;
type FileStamp = StorageStat & Pick<BigIntStats, 'dev' | 'ino' | 'gid' | 'size' | 'mtimeNs' | 'ctimeNs'>;

export type GitIO = Readonly<{
  runCommand: typeof runCommand;
  owner: () => bigint;
  realpath: (path: string) => string;
  stat: (path: string) => FileStamp;
  fstat: (fd: number) => FileStamp;
  exists: (path: string) => boolean;
  openSync: (path: string, flags: number | 'wx', mode?: number) => number;
  closeSync: (fd: number) => void;
  readSync: (fd: number, bytes: Buffer, offset: number, length: number, position: null) => number;
  writeFileSync: (fd: number, bytes: Buffer) => void;
  unlinkSync: (path: string) => void;
  openDirectory: (path: string) => { readSync(): { name: string } | null; closeSync(): void };
}>;

export const gitIO: GitIO = {
  runCommand, owner: () => BigInt(process.getuid!()), realpath: realpathSync.native,
  stat: path => lstatSync(path, { bigint: true }),
  fstat: fd => fstatSync(fd, { bigint: true }),
  exists: path => !!lstatSync(path, { throwIfNoEntry: false }),
  openSync, closeSync, readSync, writeFileSync, unlinkSync,
  openDirectory: path => opendirSync(path, { encoding: 'latin1' }),
};

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(`Native Git: ${detail}`);
}

const hex = (s: string, n: number) => s.length === n && !/[^0-9a-f]/.test(s);
const fold = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase());

const zeroId = (f: Format) => '0'.repeat(f.hex);

function oid(s: string, f: Format = sha1): string {
  check(typeof s === 'string' && hex(s, f.hex) && s !== zeroId(f), `invalid ${f.name} object ID`);
  return s;
}

function answer(bytes: Buffer, f: Format = sha1): string {
  check(bytes.length === f.hex + 1 && bytes[f.hex] === 10, 'invalid object ID response');
  return oid(bytes.subarray(0, f.hex).toString('latin1'), f);
}

function digest(kind: Kind, body: Buffer, f: Format = sha1): string {
  return createHash(f.name).update(`${kind} ${body.length}\0`).update(body).digest('hex');
}

function authenticate(kind: Kind, id: string, body: Buffer, f: Format = sha1): Buffer {
  check(digest(kind, body, f) === oid(id, f), `${kind} object hash mismatch`);
  return body;
}

function checkPath(path: string, mode: Mode, source = true): void {
  check(!/[^\x20-\x7e]/.test(path), 'non-ASCII tree path');
  const parts = path.split('/');
  check(parts.length <= 64 && parts.every(p => p && p !== '.' && p !== '..' && fold(p) !== '.git'), 'invalid tree path');
  if (!source) return;
  for (const { language, root, components } of sourceRoots) {
    for (let i = 0; i < Math.min(parts.length, components.length); i++) {
      const actual = parts[i];
      const expected = components[i];
      if (fold(actual) !== fold(expected)) break;
      check(actual === expected && (parts.length !== i + 1 || mode === '40000'), 'aliased or non-tree source root');
    }
    if (path.startsWith(root)) {
      check(mode !== '40000' && mode !== '120000' && (isSourcePath(language, path) || isSourceGuidePath(language, path)), `invalid ${language} source entry`);
    }
  }
}

function editPath(language: SourceLanguage, path: string): void {
  check(isEditableSourcePath(language, path), 'protected or out-of-scope edit path');
}

type ObjectBudget = { remaining: number };

function chargeBytes(budget: ObjectBudget, count: number): void {
  check(count <= budget.remaining, 'tree object-byte budget exceeded');
  budget.remaining -= count;
}

async function treeEntries(root: string, git: ReadGit, budget: ObjectBudget = { remaining: aggregate }, source = true, f: Format = sha1): Promise<Map<string, Entry>> {
  const paths = new Map<string, Entry>();
  const spellings = new Set<string>();
  let trees = 1;
  let pathBytes = 0;
  type Directory = { id: string; directory: string; baseBytes: number };
  let pending: Directory[] = [{ id: oid(root, f), directory: '', baseBytes: 0 }];
  function visit(bytes: Buffer, { directory, baseBytes }: Directory, depth: number): void {
    let previous: Buffer | undefined;
    for (let start = 0; start < bytes.length;) {
      check(depth < 64 && paths.size < 50000, 'tree entry limit');
      const space = bytes.indexOf(32, start);
      check(space === start + 5 || space === start + 6, 'invalid tree mode framing');
      const mode = bytes.subarray(start, space).toString('latin1');
      check(mode === '40000' || mode === '100644' || mode === '100755' || mode === '120000', 'unsupported tree entry');
      const end = bytes.indexOf(0, space + 1);
      const length = end - space - 1;
      check(length > 0 && length <= 255 && end + 1 + f.raw <= bytes.length, 'invalid or truncated tree record');
      const component = bytes.subarray(space + 1, end);
      check(!component.includes(47), 'slash in tree component');
      const order = mode === '40000' ? Buffer.concat([component, Buffer.from('/')]) : component;
      check(!previous || previous.compare(order) < 0, 'unordered or duplicate tree entry');
      previous = order;
      const fullLength = baseBytes + length;
      check(fullLength <= 4096 && (pathBytes += fullLength) <= aggregate, 'tree path byte limit');
      const path = directory + utf8.decode(component);
      checkPath(path, mode, source);
      const name = fold(path);
      check(!spellings.has(name), 'case collision');
      spellings.add(name);
      const child = oid(bytes.subarray(end + 1, end + 1 + f.raw).toString('hex'), f);
      paths.set(path, { mode, id: child });
      start = end + 1 + f.raw;
      if (mode === '40000') {
        check(++trees <= 4096, 'tree traversal limit');
        pending.push({ id: child, directory: path + '/', baseBytes: fullLength + 1 });
      }
    }
  }
  // Authenticate one depth at a time. Count every occurrence, even when
  // several directories reference the same object.
  for (let depth = 0; pending.length; depth++) {
    const level = pending;
    pending = [];
    let index = 0;
    await readObjects('tree', level.map(entry => entry.id), git, budget,
      bytes => visit(bytes, level[index++], depth), f);
  }
  // Preserve Git's depth-first order for callers. Paths are printable ASCII.
  const key = ([path, entry]: [string, Entry]) => entry.mode === '40000' ? path + '/' : path;
  return new Map([...paths].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function capture(result: CommandResult, maximum: number, operation: string): Buffer {
  check(result.termination === 'exit' && result.code === 0 && result.signal === null && result.stderr.length === 0 && result.stdout.length < maximum, `git ${operation} failed (${result.termination}/${result.code}/${result.signal}; ${result.stdout.length} stdout bytes, ${result.stderr.length} stderr bytes)`);
  return result.stdout;
}

type ReadGit = (args: readonly string[], stdin?: Buffer) => Promise<Buffer>;

async function verifyTreeLeaves(entries: ReadonlyMap<string, Entry>, git: ReadGit, budget: ObjectBudget, f: Format = sha1): Promise<void> {
  const unique = new Set<string>();
  for (const { mode, id } of entries.values()) if (mode !== '40000') unique.add(oid(id, f));
  await readObjects('blob', [...unique], git, budget, () => {}, f);
}

async function readObjects(kind: 'tree' | 'blob', ids: string[], git: ReadGit, budget: ObjectBudget,
  accept: (bytes: Buffer) => void, f: Format): Promise<void> {
  async function single(id: string) {
    const body = await git(['cat-file', kind, id]);
    check(body.length < cap, kind + ' byte limit');
    chargeBytes(budget, body.length);
    accept(authenticate(kind, id, body, f));
  }
  if (ids.length <= 2) {
    for (const id of ids) await single(id);
    return;
  }

  // The tree entry limit bounds this query to 50,000 object IDs. Size the
  // batches before reading bodies so framing never weakens the command cap.
  const request = (group: string[]) => Buffer.from(group.join('\n') + '\n');
  const sizes = await git(['cat-file', '--batch-check'], request(ids));
  const pending: { id: string; header: Buffer; size: number }[] = [];
  let bytes = 0;
  async function flush() {
    if (!pending.length) return;
    const data = await git(['cat-file', '--batch'], request(pending.map(item => item.id)));
    check(data.length === bytes, 'invalid batch length');
    let at = 0;
    for (const { id, header, size } of pending) {
      check(data.subarray(at, at + header.length).equals(header), 'invalid batch header');
      at += header.length;
      accept(authenticate(kind, id, data.subarray(at, at + size), f));
      at += size;
      check(data[at++] === 10, 'invalid batch delimiter');
    }
    pending.length = 0;
    bytes = 0;
  }

  let offset = 0;
  for (const id of ids) {
    const end = sizes.indexOf(10, offset);
    const prefix = id + ' ' + kind + ' ';
    check(end > offset + prefix.length && end - offset <= prefix.length + String(cap).length, 'invalid batch size response');
    const header = sizes.subarray(offset, end + 1);
    const size = Number(header.toString('latin1', prefix.length, header.length - 1));
    check(Number.isSafeInteger(size) && size >= 0 && size < cap &&
      header.equals(Buffer.from(prefix + size + '\n')), 'invalid batch object metadata');
    offset = end + 1;
    const framed = header.length + size + 1;
    if (bytes + framed >= cap) await flush();
    // An individually legal object may not fit together with its own header.
    if (framed >= cap) await single(id);
    else {
      chargeBytes(budget, size);
      pending.push({ id, header, size });
      bytes += framed;
    }
  }
  check(offset === sizes.length, 'trailing batch metadata');
  await flush();
}

async function parseTrailers(invoke: Invoke, message: Buffer, expected: Trailers): Promise<boolean> {
  return trailerMatch(capture(await invoke(trailerArgs, message), cap, trailerArgs[0]), expected);
}

function commitBody(bytes: Buffer, f: Format = sha1) {
  const end = bytes.indexOf('\n\n');
  check(end > 0 && end <= 65536 && !bytes.includes(0), 'invalid commit body');
  const lines = bytes.subarray(0, end).toString('latin1').split('\n');
  check(lines[0].startsWith('tree '), 'missing commit tree');
  const tree = oid(lines[0].slice(5), f);
  const parents: string[] = [];
  let i = 1;
  while (lines[i]?.startsWith('parent ')) {
    check(parents.length < 64, 'too many commit parents');
    parents.push(oid(lines[i++].slice(7), f));
  }
  check(lines[i]?.startsWith('author ') && lines[i + 1]?.startsWith('committer '), 'invalid commit identities');
  check(!lines.slice(i + 2).some(line => /^(?:tree|parent|author|committer) /.test(line)), 'duplicate commit header');
  return { tree, parents, message: bytes.subarray(end + 2) };
}

function patchArgs(before: string, after: string): string[] {
  return ['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--no-commit-id', '--src-prefix=a/', '--dst-prefix=b/', '--diff-algorithm=myers', before, after, '--'];
}

const legacyOkay = (kind: 'absent' | 'directory' | 'other', count: number) => kind === 'absent' || (kind === 'directory' && count === 0);
const packName = (name: string, f: Format = sha1) => !/\s/.test(name) && new RegExp(`^pack-[0-9a-f]{${f.hex}}\\.(?:pack|idx|rev)$`).test(name);
const bucketName = (name: string) => name === 'info' || name === 'pack' || hex(name, 2);
const memberName = (bucket: string, name: string, f: Format = sha1) => bucket === 'pack' ? packName(name, f) : hex(bucket, 2) && hex(name, f.hex - 2);

function safeType(stat: StorageStat, kind: StorageKind, owner: bigint): boolean {
  return stat.uid === owner && (stat.mode & 0o7022n) === 0n &&
    (kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
}

function stamp(s: FileStamp): string {
  return [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

function exact(path: string, kind: StorageKind, io: GitIO): FileStamp {
  const stat = io.stat(path);
  check(safeType(stat, kind, io.owner()) && io.realpath(path) === path, `unsafe ${kind}: ${path}`);
  return stat;
}

function smallFile(path: string, max: number, io: GitIO): Buffer {
  const before = exact(path, 'file', io);
  check(before.size <= BigInt(max), `oversized file: ${path}`);
  const fd = io.openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const unchanged = () => stamp(before) === stamp(io.fstat(fd));
    check(unchanged(), `changed file: ${path}`);
    const bytes = Buffer.alloc(max + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = io.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    check(length === Number(before.size) && unchanged() && stamp(before) === stamp(exact(path, 'file', io)), `changed file: ${path}`);
    return bytes.subarray(0, length);
  } finally {
    io.closeSync(fd);
  }
}

// On the first scan the configuration is still untrusted. Accept either
// supported width, then enforce the parsed format on the closing scan.
function inspect(store: string, io: GitIO, f?: Format) {
  const seen: { path: string; kind: StorageKind; value: string }[] = [];
  function observe(path: string, kind: StorageKind): void {
    check(seen.length < 100000, 'storage entry limit');
    seen.push({ path, kind, value: stamp(exact(path, kind, io)) });
  }
  function walk(path: string, visit: (name: string, child: string) => void): void {
    observe(path, 'directory');
    const directory = io.openDirectory(path);
    try {
      let count = 0;
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        check(++count <= 100000 && entry.name.length > 0 && !/[^\x21-\x7e]/.test(entry.name), 'invalid storage entry');
        visit(entry.name, join(path, entry.name));
      }
    } finally {
      directory.closeSync();
    }
  }
  const root = new Set<string>();
  let tip = '';
  walk(store, (name, path) => {
    root.add(name);
    switch (name) {
      case 'HEAD': case 'config': case 'description': case 'packed-refs':
        observe(path, 'file');
        break;
      case 'hooks': case 'info': case 'remotes': case 'branches': {
        let count = 0;
        walk(path, () => check(legacyOkay('directory', ++count), `occupied ${name} directory`));
        break;
      }
      case 'refs':
        walk(path, (namespace, ns) => {
          check(namespace === 'heads' || namespace === 'tags', 'unsupported ref namespace');
          walk(ns, (leaf, file) => {
            if (namespace === 'heads' && leaf === 'main.lock') {
              try { exact(file, 'file', io); }
              catch (error) {
                if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
              }
              throw new EngineFailure('superseded', 'Native Git: main update in progress');
            }
            check(namespace === 'heads' && leaf === 'main', 'unexpected ref');
            observe(file, 'file');
            const bytes = smallFile(file, (f ?? sha256).hex + 1, io);
            tip = answer(bytes, f ?? (bytes.length === 65 ? sha256 : sha1));
          });
        });
        break;
      case 'objects':
        walk(path, (bucket, directory) => {
          check(bucketName(bucket), 'unexpected object storage directory');
          walk(directory, (leaf, file) => {
            check(memberName(bucket, leaf, f) || (!f && memberName(bucket, leaf, sha256)), 'unexpected object storage member');
            observe(file, 'file');
          });
        });
        break;
      default:
        throw new Error(`Native Git: unexpected repository entry ${name}`);
    }
  });
  check(['HEAD', 'config', 'objects', 'refs'].every(name => root.has(name)), 'incomplete bare repository');
  check(smallFile(join(store, 'HEAD'), 64, io).equals(Buffer.from(`ref: ${ref}\n`)), 'HEAD must point directly to main');
  if (root.has('packed-refs')) {
    const lines = smallFile(join(store, 'packed-refs'), 512, io).toString('latin1').split('\n');
    check(lines.pop() === '', 'invalid packed refs terminator');
    if (lines[0]?.startsWith('#')) check(/^# pack-refs with:(?: peeled| fully-peeled| sorted)* ?$/.test(lines.shift()!), 'invalid packed refs header');
    check(lines.length <= 1, 'unexpected packed refs');
    if (lines.length) {
      const line = lines[0];
      const width = f ?? (line.length === sha256.hex + 1 + ref.length ? sha256 : sha1);
      check(line.length === width.hex + 1 + ref.length && line.slice(width.hex) === ` ${ref}`, 'unexpected packed ref');
      const packed = oid(line.slice(0, width.hex), width);
      tip ||= packed;
    }
  }
  const snapshot = createHash('sha256');
  seen.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const item of seen) {
    if (stamp(exact(item.path, item.kind, io)) !== item.value) throw new EngineFailure('superseded', 'Native Git: repository changed during storage scan');
    snapshot.update(`${item.path}\0${item.value}\0`);
  }
  // Between history commands guard refs, config and all Git control paths,
  // including pack storage. Loose objects are authenticated by ID on read.
  // Repeat the full storage scan before releasing any history result.
  const controls = seen.filter(item => !/^objects\/[a-f0-9]{2}(?:\/|$)/.test(item.path.slice(store.length + 1)));
  function checkControls() {
    for (const item of controls) {
      if (stamp(exact(item.path, item.kind, io)) !== item.value) throw new EngineFailure('superseded', 'Native Git: repository changed during verified read');
    }
  }
  return { checkControls, tip: oid(tip, f ?? (tip.length === 64 ? sha256 : sha1)), snapshot: snapshot.digest('hex') };
}

function configOkay(bytes: Buffer): Format {
  const bool = /^(?:true|false)$/;
  const allowed = new Map([
    ['core.repositoryformatversion', /^(?:0|1)$/], ['core.bare', /^true$/],
    ['core.filemode', bool], ['core.ignorecase', bool], ['core.precomposeunicode', bool],
    ['core.logallrefupdates', /^false$/], ['extensions.objectformat', /^(?:sha1|sha256)$/],
  ]);
  const seen = new Map<string, string>();
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0, start);
    check(end > start && end - start <= 1024, 'invalid local Git configuration record');
    const line = bytes.subarray(start, end).toString('latin1');
    const at = line.indexOf('\n');
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    check(at > 0 && !seen.has(key) && !value.includes('\n') && allowed.get(key)?.test(value), 'unsafe local Git configuration');
    seen.set(key, value);
    start = end + 1;
  }
  check(seen.has('core.bare') && seen.has('core.repositoryformatversion'), 'missing bare repository configuration');
  const name = seen.get('extensions.objectformat') ?? 'sha1';
  check(name === 'sha1' || seen.get('core.repositoryformatversion') === '1', 'sha256 requires repository format version 1');
  return name === 'sha256' ? sha256 : sha1;
}

export async function pinGit(store: string, language: SourceLanguage = 'typescript') {
  check(language === 'typescript' || language === 'go', 'unsupported source language');
  return pinRepository(store, path => editPath(language, path), true, gitIO);
}

export async function pinTargetGit(store: string, allowed: (path: string) => boolean, io: GitIO = gitIO,
  purpose: 'preflight' | 'strict' = 'strict') {
  return pinRepository(store, path => check(allowed(path), 'protected or out-of-scope edit path'), false, io, purpose === 'preflight');
}

async function pinRepository(store: string, authorize: (path: string) => void, source: boolean, io: GitIO, allowReadRetry = false) {
  check(isAbsolute(store) && resolve(store) === store && !store.includes('\0') && store !== '/', 'expected exact absolute repository path');
  const root = exact(store, 'directory', io);
  const env = {
    HOME: '/dev/null', XDG_CONFIG_HOME: '/dev/null', PATH: dirname(executable), LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'Maxxing', GIT_AUTHOR_EMAIL: 'maxxing@example.invalid',
    GIT_COMMITTER_NAME: 'Maxxing', GIT_COMMITTER_EMAIL: 'maxxing@example.invalid',
  };
  function invoke(args: readonly string[], stdin?: Buffer, index?: string, config = false): Promise<CommandResult> {
    const options = config ? [] : [`--git-dir=${store}`, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'core.attributesFile=/dev/null', '-c', 'core.quotePath=true', '-c', 'core.ignorecase=false', '-c', 'core.precomposeUnicode=false'];
    return io.runCommand([executable, '--no-replace-objects', ...options, ...args], {
      cwd: config ? '/' : store, env: index ? { ...env, GIT_INDEX_FILE: index } : env,
      stdin, timeoutMs: 30000, maxOutputBytes: config ? 16384 : cap,
    });
  }
  // One extra read across target pinning, history and builder input reads.
  // Never retry writes or turn a candidate verification failure into a free attempt.
  let pinning = true;
  let retried = false;
  async function git(args: readonly string[], stdin?: Buffer, index?: string, preflight = pinning): Promise<Buffer> {
    let result = await invoke(args, stdin, index);
    if (allowReadRetry && preflight && args[0] === 'cat-file' && result.termination === 'timeout') {
      if (!retried) {
        retried = true;
        result = await invoke(args, stdin, index);
      }
      if (result.termination === 'timeout') {
        throw new EngineFailure('unverified-base', 'Native Git: target preflight cat-file timeout, read retry exhausted');
      }
    }
    return capture(result, cap, args[0]);
  }
  // Parsing is deterministic with --file -, --no-includes and the fixed
  // environment. Re-read the exact bytes and verify storage on every gate.
  let validatedConfig: Buffer | undefined;
  let format: Format = sha1;
  async function gate() {
    const current = exact(store, 'directory', io);
    check(current.dev === root.dev && current.ino === root.ino, 'repository identity changed');
    const before = inspect(store, io, validatedConfig ? format : undefined);
    const config = smallFile(join(store, 'config'), 16384, io);
    if (!validatedConfig?.equals(config)) {
      const detected = configOkay(capture(await invoke(['config', '--file', '-', '--no-includes', '--null', '--list'], config, undefined, true), 16384, 'config'));
      check(!validatedConfig || format.name === detected.name, 'repository object format changed');
      format = detected;
      validatedConfig = config;
    }
    check(smallFile(join(store, 'config'), 16384, io).equals(config), 'repository changed during configuration inspection');
    const after = inspect(store, io, format);
    if (before.snapshot !== after.snapshot) throw new EngineFailure('superseded', 'Native Git: repository changed during configuration inspection');
    return after;
  }
  async function verified(kind: 'commit' | 'blob', id: string, preflight = pinning): Promise<Buffer> {
    return authenticate(kind, oid(id, format), await git(['cat-file', kind, oid(id, format)], undefined, undefined, preflight), format);
  }
  const readEntries = (id: string, budget?: ObjectBudget) => treeEntries(id, git, budget, source, format);
  async function unchanged(snapshot: string): Promise<void> {
    if ((await gate()).snapshot !== snapshot) throw new EngineFailure('superseded', 'Native Git: repository changed during verified read');
  }
  const initial = await gate();
  const commit = initial.tip;
  const pinned = commitBody(await verified('commit', commit), format);
  async function verifiedTree(id: string): Promise<Map<string, Entry>> {
    const budget = { remaining: aggregate };
    const entries = await readEntries(id, budget);
    await verifyTreeLeaves(entries, git, budget, format);
    return entries;
  }
  const original = await verifiedTree(pinned.tree);
  await unchanged(initial.snapshot);
  pinning = false;
  const staged = new Map<string, Set<string>>();
  const candidates = new Map<string, string>();
  let historySnapshot: string | undefined;
  const historyCache = new Map<string, Readonly<{ commit: HistoryCommit; bytes: number }>>();
  let busy = false;
  async function transaction<T>(operation: (snapshot: string, checkControls: () => void) => Promise<T>): Promise<T> {
    check(!busy, 'concurrent use of pinned transaction');
    busy = true;
    try {
      const { snapshot, checkControls } = await gate();
      return await operation(snapshot, checkControls);
    } finally {
      busy = false;
    }
  }
  async function verifyBlobs(ids: Set<string>): Promise<void> {
    let bytes = 0;
    for (const id of ids) check((bytes += (await verified('blob', id)).length) <= aggregate, 'changed blob byte limit');
  }
  async function landing(snapshot: string) {
    if (pinned.parents.length !== 1) return null;
    const contract = landingContract(await git(trailerArgs, pinned.message));
    await unchanged(snapshot);
    return contract === undefined ? null : { ...contract, tree: pinned.tree, parent: pinned.parents[0] };
  }
  async function completedGoals(contracts: readonly Trailers[]) {
    const expected = new Map<string, Trailers>();
    for (const trailers of contracts) {
      const copy = { ...trailers };
      check(keys.every(key => typeof copy[key] === 'string' && trailerValue(key, copy[key])), 'invalid contract trailers');
      check(!expected.has(copy['Goal-Id']), 'duplicate goal in history lookup');
      expected.set(copy['Goal-Id'], copy);
    }
    return transaction(async (snapshot, checkControls) => {
      if (historySnapshot !== snapshot) historyCache.clear();
      // Until the closing gate succeeds, no partial walk can serve a later call.
      historySnapshot = undefined;
      let bytes = 0;
      const visited = new Set<string>();
      async function read(id: string): Promise<HistoryCommit> {
        const cached = historyCache.get(id);
        if (cached) {
          if (!visited.has(id)) {
            check((bytes += cached.bytes) <= aggregate, 'history byte limit');
            visited.add(id);
          }
          return cached.commit;
        }
        const body = await verified('commit', id, true);
        check((bytes += body.length) <= aggregate, 'history byte limit');
        const parsed = commitBody(body, format);
        checkControls();
        const result: HistoryCommit = { tree: parsed.tree, parents: parsed.parents, trailers: await git(trailerArgs, parsed.message) };
        checkControls();
        visited.add(id);
        historyCache.set(id, { commit: result, bytes: body.length });
        return result;
      }
      const completed = await activeContracts(commit, expected, read);
      await unchanged(snapshot);
      historySnapshot = snapshot;
      return completed;
    });
  }
  return Object.freeze({
    commit,
    repositoryId: `${root.dev}:${root.ino}`,
    tree: pinned.tree,
    async revalidate() {
      await transaction(async snapshot => {
        if (snapshot !== initial.snapshot) throw new EngineFailure('superseded', 'Native Git: repository changed before dispatch');
      });
    },
    async landing() {
      return transaction(landing);
    },
    async reviewRange(base: string, head: string) {
      check(!source && oid(head, format) === commit, 'review head does not match target main');
      check(oid(base, format) !== head, 'empty review range');
      return transaction(async snapshot => {
        check(snapshot === initial.snapshot, 'target changed before review');
        const range = [];
        let bytes = 0;
        for (let id = head; id !== base;) {
          check(range.length < 32, 'review range exceeds 32 commits');
          const body = commitBody(await verified('commit', id), format);
          const identity = landingIdentity(await git(trailerArgs, body.message));
          check(identity && body.parents.length === 1, 'review requires a linear range of native landings');
          const parent = body.parents[0];
          const paths = await git(['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--no-commit-id', parent, body.tree, '--']);
          check(paths.length > 0 && paths.at(-1) === 0, 'missing review paths');
          const files = utf8.decode(paths.subarray(0, -1)).split('\0');
          files.forEach(authorize);
          const patch = await git(patchArgs(parent, body.tree));
          bytes += patch.length;
          check(patch.length > 0 && bytes <= cap, 'empty or oversized review patch');
          await unchanged(snapshot);
          range.push({ ...identity, commit: id, files, patch });
          id = parent;
        }
        check(commitBody(await verified('commit', base), format).tree !== pinned.tree, 'review has no net changes');
        await unchanged(snapshot);
        return range.reverse();
      });
    },
    async stageRollback(): Promise<string> {
      return transaction(async snapshot => {
        const culprit = await landing(snapshot);
        check(culprit && (await gate()).tip === commit, 'rollback requires the current native landing');
        const { tree } = commitBody(await verified('commit', culprit.parent), format);
        const blobs = rollbackBlobs(original, await verifiedTree(tree), authorize);
        await unchanged(snapshot);
        staged.set(tree, blobs);
        return tree;
      });
    },
    async regularPaths(): Promise<string[]> {
      return transaction(async () => [...original].filter(([, entry]) => entry.mode === '100644' || entry.mode === '100755').map(([path]) => path));
    },
    async readHealthSources(tree: string, include: (path: string) => boolean): Promise<ReadonlyMap<string, Buffer>> {
      return transaction(async snapshot => {
        check(tree === pinned.tree || staged.has(tree), 'health requires the pinned or staged tree');
        const entries = tree === pinned.tree ? original : await verifiedTree(tree);
        const sources = new Map<string, Buffer>();
        for (const [path, entry] of entries) {
          if (include(path) && (entry.mode === '100644' || entry.mode === '100755')) {
            sources.set(path, await verified('blob', entry.id));
          }
        }
        await unchanged(snapshot);
        return sources;
      });
    },
    async readBlob(path: string): Promise<Buffer> {
      return transaction(async snapshot => {
        const entry = original.get(path);
        check(entry && entry.mode !== '40000', 'path is not a pinned regular file');
        const bytes = await verified('blob', entry.id, true);
        await unchanged(snapshot);
        return bytes;
      });
    },
    completedGoals,
    async completed(trailers: Trailers): Promise<boolean> {
      return (await completedGoals([trailers])).size === 1;
    },
    async stage(edits: readonly Edit[], indexPath: string): Promise<string> {
      check(edits.length > 0 && edits.length <= 256, 'invalid edit count');
      const authorized = new Map<string, { content: Buffer | null; mode: Mode }>();
      const spellings = new Map([...original].map(([path, entry]) => [fold(path), entry.mode]));
      const edited = new Set<string>();
      let size = 0;
      for (const { path, content } of edits) {
        authorize(path);
        const key = fold(path);
        const old = original.get(path);
        check(!edited.has(key) && (!spellings.has(key) || old) && old?.mode !== '40000', 'aliased or duplicate edit');
        for (let end = key.length; end > 0; end = key.lastIndexOf('/', end - 1)) {
          check(spellings.get(key.slice(0, end)) !== '120000', 'aliased or duplicate edit');
        }
        check(content === null ? old : Buffer.isBuffer(content) && (size += content.length) <= cap / 2, 'invalid edit content');
        edited.add(key);
        authorized.set(path, { content: content === null ? null : Buffer.from(content), mode: old?.mode ?? '100644' });
      }
      return transaction(async snapshot => {
        check(staged.size < 32, 'staged tree limit');
        const parent = dirname(indexPath);
        check(isAbsolute(indexPath) && resolve(indexPath) === indexPath && indexPath !== store && !indexPath.startsWith(store + '/') && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(basename(indexPath)) && !/[\0\r\n]/.test(indexPath), 'unsafe index path');
        const scratch = exact(parent, 'directory', io);
        check((scratch.mode & 0o077n) === 0n, 'index requires a private directory');
        function checkScratch(): void {
          const current = exact(parent, 'directory', io);
          check(current.dev === scratch.dev && current.ino === scratch.ino && (current.mode & 0o077n) === 0n, 'index directory changed');
        }
        check(!io.exists(indexPath + '.lock'), 'index lock is occupied');
        const fd = io.openSync(indexPath, 'wx', 0o600);
        let result: { tree: string; blobs: Set<string> };
        try {
          try {
            const empty = Buffer.alloc(12 + format.raw);
            empty.write('DIRC');
            empty.writeUInt32BE(2, 4);
            createHash(format.name).update(empty.subarray(0, 12)).digest().copy(empty, 12);
            io.writeFileSync(fd, empty);
          } finally {
            io.closeSync(fd);
          }
          await readEntries(pinned.tree);
          await unchanged(snapshot);
          checkScratch();
          exact(indexPath, 'file', io);
          await git(['read-tree', pinned.tree], undefined, indexPath);
          const updates: Buffer[] = [];
          for (const [path, { content, mode }] of authorized) {
            await gate();
            const id = content === null ? zeroId(format) : answer(await git(['hash-object', '-w', '--no-filters', '--stdin'], content), format);
            if (content !== null) authenticate('blob', id, content, format);
            updates.push(Buffer.from(`${content === null ? '0' : mode} ${id}\t${path}\0`));
          }
          await gate();
          checkScratch();
          exact(indexPath, 'file', io);
          await git(['update-index', '-z', '--index-info'], Buffer.concat(updates), indexPath);
          await gate();
          checkScratch();
          exact(indexPath, 'file', io);
          const tree = answer(await git(['write-tree'], undefined, indexPath), format);
          const current = await gate();
          const actual = await readEntries(tree);
          const changed = new Set<string>();
          const ancestors = new Set<string>();
          for (const path of authorized.keys()) {
            for (let slash = path.lastIndexOf('/'); slash >= 0; slash = path.lastIndexOf('/', slash - 1)) ancestors.add(path.slice(0, slash));
          }
          for (const path of new Set([...original.keys(), ...actual.keys()])) {
            const old = original.get(path);
            const next = actual.get(path);
            if (old?.id === next?.id && old?.mode === next?.mode) continue;
            if ((!old || old.mode === '40000') && (!next || next.mode === '40000')) {
              check(ancestors.has(path), 'collateral tree change');
            } else {
              changed.add(path);
            }
          }
          check(changed.size === authorized.size && [...changed].every(path => authorized.has(path)), 'staged paths differ from authorized edits');
          const blobs = new Set<string>();
          for (const [path, { content, mode }] of authorized) {
            const entry = actual.get(path);
            check(content === null ? !entry : entry?.mode === mode && (await verified('blob', entry.id)).equals(content), 'staged bytes or mode differ from authorized edit');
            const old = original.get(path);
            if (old) blobs.add(old.id);
            if (entry) blobs.add(entry.id);
          }
          await unchanged(current.snapshot);
          result = { tree, blobs };
        } finally {
          checkScratch();
          exact(indexPath, 'file', io);
          io.unlinkSync(indexPath);
        }
        staged.set(result.tree, result.blobs);
        return result.tree;
      });
    },
    async diff(tree: string): Promise<Buffer> {
      return transaction(async snapshot => {
        const blobs = staged.get(tree);
        check(blobs, 'tree was not staged by this transaction');
        await readEntries(pinned.tree);
        await readEntries(tree);
        await verifyBlobs(blobs);
        await unchanged(snapshot);
        const patch = await git(patchArgs(source ? pinned.tree : commit, tree));
        await unchanged(snapshot);
        return patch;
      });
    },
    async candidateCommit(tree: string, message: string): Promise<string> {
      check(typeof message === 'string' && message.length > 0 && message.length <= 65536 && Buffer.byteLength(message) <= 65536 && !message.includes('\0'), 'invalid candidate message');
      return transaction(async snapshot => {
        check(staged.has(tree) && candidates.size < 32, 'unstaged tree or candidate limit');
        await verified('commit', commit);
        await verifiedTree(tree);
        await unchanged(snapshot);
        const id = answer(await git(['commit-tree', tree, '-p', commit, '--no-gpg-sign', '-F', '-'], Buffer.from(message)), format);
        const current = await gate();
        const body = commitBody(await verified('commit', id), format);
        check(body.tree === tree && body.parents.length === 1 && body.parents[0] === commit, 'invalid candidate ancestry');
        await unchanged(current.snapshot);
        candidates.set(id, tree);
        return id;
      });
    },
    async compareAndSwap(oldTip: string, newTip: string): Promise<void> {
      return transaction(async snapshot => {
        const tree = candidates.get(newTip);
        check(oldTip === commit && tree, 'CAS is not for this pinned candidate');
        const body = commitBody(await verified('commit', newTip), format);
        check(body.tree === tree && body.parents.length === 1 && body.parents[0] === commit, 'invalid candidate ancestry');
        await verifiedTree(tree);
        const blobs = staged.get(tree);
        check(blobs, 'candidate tree no longer staged');
        await verifyBlobs(blobs);
        const current = await gate();
        check(current.snapshot === snapshot && current.tip === oldTip, 'repository or main changed before CAS');
        await git(['update-ref', '--no-deref', ref, oid(newTip, format), oid(oldTip, format)]);
      });
    },
    async fastForward(newTip: string, checkedTree: string): Promise<void> {
      return transaction(async snapshot => {
        const body = commitBody(await verified('commit', newTip), format);
        check(newTip !== commit && body.tree === checkedTree, 'sync target was not health checked');
        await verifiedTree(body.tree);
        await git(['merge-base', '--is-ancestor', commit, oid(newTip, format)]);
        const current = await gate();
        check(current.snapshot === snapshot && current.tip === commit, 'repository or main changed before sync');
        await git(['update-ref', '--no-deref', ref, oid(newTip, format), commit]);
      });
    },
  });
}

export async function validateGitFixture(): Promise<void> {
  const prefix = sourceProfiles.typescript.root;
  const scope = prefix.slice(0, -1).split('/');
  const goRoot = sourceProfiles.go.root;
  const goPath = goRoot + 'adapter.go';
  const goFixture = goRoot + 'AdapterFixture.go';
  for (const { language, root, components } of sourceRoots) {
    const guide = root + 'AGENTS.md';
    checkPath(guide, '100644');
    checkPath(guide, '100755');
    assert.throws(() => checkPath(guide, '40000'), /invalid .* source entry/);
    for (const name of ['agents.md', 'AGENTS.MD', 'nested/AGENTS.md', 'README.md']) {
      assert.throws(() => checkPath(root + name, '100644'), /invalid .* source entry/);
    }
    assert.throws(() => checkPath(root.replace('/Maxxing/', '/maxxing/') + 'AGENTS.md', '100644'), /source root/);
    assert.throws(() => editPath(language, guide), /protected or out-of-scope edit path/);
    for (let n = 1; n <= components.length; n++) {
      const ancestor = components.slice(0, n).join('/');
      assert.throws(() => checkPath(ancestor, '100644'), /source root/);
      checkPath(ancestor, '40000');
    }
    checkPath(root.slice(0, -1), '40000');
  }
  for (const path of ['Implementations/typescript/src/Maxxing/a.ts', 'implementations/TypeScript/src/Maxxing/a.ts', 'implementations/typescript/src/maxxing/a.ts', 'implementations/Go', 'implementations/go/src/maxxing/a.go']) {
    assert.throws(() => checkPath(path, '40000'), /source root/);
  }
  checkPath(goPath, '100755');
  checkPath(goFixture, '100644');
  for (const path of [goRoot + 'nested/adapter.go', goRoot + 'adapter.GO']) {
    assert.throws(() => checkPath(path, '100644'), /invalid go source entry/);
  }
  assert.throws(() => checkPath(goPath, '40000'), /invalid go source entry/);
  editPath('typescript', prefix + 'adapter.ts');
  for (const name of ['main.ts', 'Fixture.ts', 'nested/adapter.ts', '../adapter.ts']) assert.throws(() => editPath('typescript', prefix + name));
  assert.throws(() => editPath('typescript', goPath), /out-of-scope/);
  assert.throws(() => editPath('go', prefix + 'adapter.ts'), /out-of-scope/);
  assert.throws(() => editPath('go', goFixture), /protected/);
  editPath('go', goPath);
  assert.ok(legacyOkay('absent', 0));
  assert.ok(legacyOkay('directory', 0));
  assert.ok(!legacyOkay('directory', 1));
  assert.ok(!legacyOkay('other', 0));
  const owner = 42n;
  const directory: StorageStat = { uid: owner, mode: 0o40700n, nlink: 2n, isDirectory: () => true, isFile: () => false };
  const file: StorageStat = { uid: owner, mode: 0o100400n, nlink: 1n, isDirectory: () => false, isFile: () => true };
  const link: StorageStat = { ...file, isFile: () => false };
  const loose = 'a'.repeat(38);
  assert.ok(bucketName('ab') && safeType(directory, 'directory', owner));
  assert.ok(bucketName('ab') && !safeType(file, 'directory', owner));
  assert.ok(memberName('ab', loose) && safeType(file, 'file', owner));
  assert.ok(memberName('ab', loose) && !safeType({ ...directory, nlink: 1n }, 'file', owner));
  assert.ok(!safeType(link, 'directory', owner) && !safeType(link, 'file', owner));
  assert.ok(!safeType({ ...file, nlink: 2n }, 'file', owner));
  assert.ok(!bucketName('AB') && !memberName('ab', loose.toUpperCase()));
  for (const extension of ['pack', 'idx', 'rev']) assert.ok(memberName('pack', `pack-${'a'.repeat(40)}.${extension}`));
  assert.ok(!memberName('pack', `pack-${'a'.repeat(40)}.promisor`));
  assert.ok(!memberName('info', 'alternates'));
  assert.deepEqual(patchArgs('old', 'tree'), ['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--no-commit-id', '--src-prefix=a/', '--dst-prefix=b/', '--diff-algorithm=myers', 'old', 'tree', '--']);
  const blob = Buffer.from('hello\n');
  const id = 'ce013625030ba8dba906f756967f9e9ca394464a';
  assert.equal(authenticate('blob', id, blob), blob);
  assert.throws(() => authenticate('blob', id, Buffer.from('world\n')), /hash mismatch/);
  const record = (mode: string, name: string, child: string) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(child, 'hex')]);
  const child = record('100755', 'adapter.ts', id);
  const childId = digest('tree', child);
  const linkTarget = Buffer.from('nested/adapter.ts');
  const linkId = digest('blob', linkTarget);
  const root = Buffer.concat([record('120000', 'alias', linkId), record('40000', 'nested', childId)]);
  const rootId = digest('tree', root);
  const objects = new Map([[rootId, root], [childId, child], [id, blob], [linkId, linkTarget]]);
  const read = async (requested: string) => {
    const object = objects.get(requested);
    assert.ok(object);
    return object;
  };
  const readSingle: ReadGit = args => read(args[2]);
  const wide = Buffer.concat(['a', 'b', 'c'].map(name => record('40000', name, childId)));
  const wideId = digest('tree', wide);
  const header = Buffer.from(childId + ' tree ' + child.length + '\n');
  const batch = Buffer.concat([header, child, Buffer.from('\n')]);
  const treeCommands: string[] = [];
  const readWide: ReadGit = async (args, input) => {
    treeCommands.push(args[1]);
    if (args[1] === 'tree') { assert.equal(args[2], wideId); return wide; }
    assert.equal(input?.toString(), (childId + '\n').repeat(3));
    return Buffer.concat(Array(3).fill(args[1] === '--batch-check' ? header : batch));
  };
  const wideBudget = { remaining: wide.length + 3 * child.length };
  const breadth = await treeEntries(wideId, readWide, wideBudget);
  assert.deepEqual([...breadth.keys()], ['a', 'a/adapter.ts', 'b', 'b/adapter.ts', 'c', 'c/adapter.ts']);
  assert.equal(wideBudget.remaining, 0);
  assert.deepEqual(treeCommands, ['tree', '--batch-check', '--batch']);
  await assert.rejects(treeEntries(wideId, readWide, { remaining: wide.length + 3 * child.length - 1 }), /object-byte budget/);
  batch[header.length] ^= 1;
  await assert.rejects(treeEntries(wideId, readWide), /tree object hash mismatch/);
  const objectBytes = root.length + child.length + blob.length + linkTarget.length;
  const exactBudget = { remaining: objectBytes };
  const entries = await treeEntries(rootId, readSingle, exactBudget);
  assert.deepEqual([...entries], [
    ['alias', { mode: '120000', id: linkId }], ['nested', { mode: '40000', id: childId }],
    ['nested/adapter.ts', { mode: '100755', id }],
  ]);
  await verifyTreeLeaves(entries, readSingle, exactBudget);
  assert.equal(exactBudget.remaining, 0);
  // A large snapshot uses one size query and bounded batches, even with
  // duplicate, empty, binary and newline-containing blobs.
  const sample = [blob, linkTarget, Buffer.alloc(0), Buffer.from([0, 10, 255])];
  const ids = sample.map(data => digest('blob', data));
  const large = new Map([...ids, id].map((id, i) => [String(i), { mode: '100644' as const, id }]));
  const headers = sample.map((data, i) => Buffer.from(`${ids[i]} blob ${data.length}\n`));
  const sizes = Buffer.concat(headers);
  const bodies = Buffer.concat(sample.flatMap((data, i) => [headers[i], data, Buffer.from('\n')]));
  const total = sample.reduce((n, data) => n + data.length, 0);
  async function verifyBatch(metadata: Buffer, output: Buffer, remaining = total) {
    const commands: string[] = [];
    const budget = { remaining };
    await verifyTreeLeaves(large, async (args, stdin) => {
      assert.equal(args[0], 'cat-file');
      assert.equal(stdin?.toString(), ids.join('\n') + '\n');
      commands.push(args[1]);
      return args[1] === '--batch-check' ? metadata : output;
    }, budget);
    assert.deepEqual(commands, ['--batch-check', '--batch']);
    assert.equal(budget.remaining, 0);
  }
  await verifyBatch(sizes, bodies);
  await assert.rejects(verifyBatch(sizes, bodies, total - 1), /object-byte budget/);
  for (const malformed of [sizes.subarray(1), Buffer.concat([sizes, blob]), Buffer.from(sizes.toString().replace('blob', 'tree')),
    Buffer.from(sizes.toString().replace('blob 6', 'blob 06')), Buffer.from(sizes.toString().replace('blob 6', 'blob ' + cap))]) {
    await assert.rejects(verifyBatch(malformed, bodies), /batch/);
  }
  for (const malformed of [bodies.subarray(1), bodies.subarray(0, -1), Buffer.concat([bodies, blob])]) {
    await assert.rejects(verifyBatch(sizes, malformed), /batch/);
  }
  const wrongDelimiter = Buffer.from(bodies);
  wrongDelimiter[wrongDelimiter.length - 1] = 0;
  await assert.rejects(verifyBatch(sizes, wrongDelimiter), /batch delimiter/);
  const forged = Buffer.from(bodies);
  forged[headers[0].length] ^= 1;
  await assert.rejects(verifyBatch(sizes, forged), /blob object hash mismatch/);
  await assert.rejects(verifyTreeLeaves(entries, args => args[2] === linkId ? Promise.resolve(blob) : readSingle(args), { remaining: aggregate }), /blob object hash mismatch/);
  const shortBudget = { remaining: objectBytes - 1 };
  const shortEntries = await treeEntries(rootId, readSingle, shortBudget);
  await assert.rejects(verifyTreeLeaves(shortEntries, readSingle, shortBudget), /object-byte budget/);
  const wrongLeaf = new Map([['mislabelled.ts', { mode: '100644', id: childId }]] as const);
  await assert.rejects(verifyTreeLeaves(wrongLeaf, async () => child, { remaining: aggregate }), /blob object hash mismatch/);
  await assert.rejects(treeEntries(rootId, async () => child), /tree object hash mismatch/);
  objects.set(childId, record('100755', 'other.ts', id));
  await assert.rejects(treeEntries(rootId, readSingle), /tree object hash mismatch/);
  objects.set(childId, child);
  const aliases = Buffer.concat([record('100755', 'e\u0301.ts', id), record('100755', '\u00e9.ts', id)]);
  for (const [malformed, error] of [
    [child.subarray(0, -1), /truncated/], [record('100644', 'a/b', id), /slash/],
    [record('160000', 'gitlink', id), /unsupported/],
    [record('040000', 'nested', childId), /unsupported/], [Buffer.concat([child, child]), /duplicate/],
    [Buffer.concat([record('100644', 'A', id), record('100644', 'a', id)]), /collision/], [aliases, /non-ASCII/],
  ] as const) await assert.rejects(treeEntries(digest('tree', malformed), async () => malformed), error);
  for (const name of ['\u00e9.ts', 'e\u0301.ts']) assert.throws(() => checkPath(prefix + name, '100644'), /non-ASCII/);
  assert.throws(() => checkPath('implementations/type\u200cscript/src/Maxxing/a.ts', '100644'), /non-ASCII/);
  function scopedTree(tree: Buffer, components: readonly string[]): string {
    for (const name of [...components].reverse()) {
      const subtree = digest('tree', tree);
      objects.set(subtree, tree);
      tree = record('40000', name, subtree);
    }
    const scopedId = digest('tree', tree);
    objects.set(scopedId, tree);
    return scopedId;
  }
  await assert.rejects(treeEntries(scopedTree(aliases, scope), readSingle), /non-ASCII/);
  for (const { language, components } of sourceRoots) {
    for (const name of ['AGENTS.md', language === 'typescript' ? 'adapter.ts' : 'adapter.go']) {
      const scopedId = scopedTree(record('120000', name, linkId), components);
      await assert.rejects(treeEntries(scopedId, readSingle), new RegExp(`invalid ${language} source entry`));
    }
  }
  const expected = { 'Goal-Id': 'g', 'Ambition-Id': 'a', 'Contract-Hash': 'b'.repeat(64) };
  const block = `Goal-Id: g\nAmbition-Id: a\nContract-Hash: ${expected['Contract-Hash']}\n`;
  const signed = `${block}Signed-off-by: Jane Doe <jane@example.org>\n`;
  const extended = `${signed}Attempt-Id: attempt-1\nAcked-by: Jane Doe <jane@example.org>\nNotes: Ren\u00e9e Doe\n`;
  for (const valid of [block, signed, extended]) assert.ok(trailerMatch(Buffer.from(valid), expected));
  assert.ok(!trailerMatch(Buffer.alloc(0), expected));
  for (const invalid of [
    `${extended}Goal-Id: g\n`, `${extended}Goal-Id: other\n`, `${extended}goal-id: g\n`,
    extended.replace('Goal-Id: g', 'goal-id: g'), extended.replace('Ambition-Id: a', 'Ambition-Id: two words'),
    extended.replace('Goal-Id: g', 'Other-Id: g'), extended.replace(expected['Contract-Hash'], 'B'.repeat(64)),
  ]) assert.ok(!trailerMatch(Buffer.from(invalid), expected));
  const message = Buffer.from(`subject\n\n${block}Signed-off-by:Jane Doe <jane@example.org>\nAttempt-Id:  attempt-1  \nAcked-by: Jane Doe\n <jane@example.org>\n`);
  const raw = Buffer.concat([Buffer.from(`tree ${rootId}\nauthor A <a@example.invalid> 1 +0000\ncommitter A <a@example.invalid> 1 +0000\n\n`), message]);
  const commit = digest('commit', raw);
  const parsed = commitBody(authenticate('commit', commit, raw));
  assert.equal(parsed.tree, rootId);
  assert.deepEqual(parsed.message, message);
  assert.throws(() => authenticate('commit', commit, Buffer.from(raw.toString().replace('subject', 'altered'))), /hash mismatch/);
  const success: CommandResult = { stdout: Buffer.from(extended), stderr: Buffer.alloc(0), termination: 'exit', code: 0, signal: null };
  function stub(result: CommandResult): Invoke {
    return async (args, input) => {
      assert.deepEqual(args, ['interpret-trailers', '--parse', '--no-divider']);
      assert.deepEqual(input, message);
      return result;
    };
  }
  assert.equal(await parseTrailers(stub(success), parsed.message, expected), true);
  for (const termination of ['timeout', 'output_limit'] as const) {
    await assert.rejects(parseTrailers(stub({ ...success, termination }), parsed.message, expected), new RegExp(termination));
  }
  for (const result of [{ ...success, stdout: Buffer.alloc(cap) }, { ...success, signal: 'SIGKILL' as const }, { ...success, stderr: Buffer.from('warning') }]) {
    await assert.rejects(parseTrailers(stub(result), parsed.message, expected), /interpret-trailers failed/);
  }
  await assert.rejects(parseTrailers(stub({ ...success, stdout: success.stdout.subarray(0, -1) }), parsed.message, expected), /trailer framing/);

  const store = mkdtempSync(join(realpathSync.native(tmpdir()), 'maxxing-native-git-'));
  try {
    mkdirSync(join(store, 'refs', 'heads'), { recursive: true, mode: 0o700 });
    mkdirSync(join(store, 'objects'), { mode: 0o700 });
    writeFileSync(join(store, 'HEAD'), `ref: ${ref}\n`, { mode: 0o600 });
    writeFileSync(join(store, ref), `${commit}\n`, { mode: 0o600 });
    writeFileSync(join(store, 'config'), '[core]\nrepositoryformatversion = 0\nbare = true\n', { mode: 0o600 });
    objects.set(commit, raw);
    let failure: CommandResult['termination'] | undefined;
    let failures = 0;
    let transient = false;
    const fixtureIO: GitIO = {
      ...gitIO,
      runCommand: async argv => {
        if (argv[2] === 'config') return { ...success, stdout: Buffer.from('core.repositoryformatversion\n0\0core.bare\ntrue\0') };
        const [command, kind, requested] = argv.slice(-3);
        assert.equal(command, 'cat-file');
        assert.ok(kind === 'commit' || kind === 'tree' || kind === 'blob');
        if (failure && (!transient || failures === 0)) {
          failures++;
          return { ...success, termination: failure };
        }
        return { ...success, stdout: await read(requested) };
      },
    };
    const lock = join(store, ref + '.lock');
    writeFileSync(lock, '', { mode: 0o600 });
    await assert.rejects(pinTargetGit(store, () => true, fixtureIO), { category: 'superseded' });
    await assert.rejects(pinTargetGit(store, () => true, {
      ...fixtureIO,
      stat(path) { if (path === lock) unlinkSync(lock); return fixtureIO.stat(path); },
    }), { category: 'superseded' });
    failure = 'timeout';
    // Staging re-pins the same repository after a build. That default pin
    // must fail normally even when the failed command is a read.
    await assert.rejects(pinTargetGit(store, () => true, fixtureIO),
      error => isCounted(classifyFailure(error)) && /cat-file failed .*timeout/.test(String(error)));
    assert.equal(failures, 1);
    failures = 0;
    const infrastructure = (error: unknown) =>
      error instanceof EngineFailure && error.category === 'unverified-base' && !isCounted(classifyFailure(error));
    await assert.rejects(pinTargetGit(store, () => true, fixtureIO, 'preflight'), infrastructure);
    assert.equal(failures, 2);
    failures = 0;
    transient = true;
    const recovered = await pinTargetGit(store, () => true, fixtureIO, 'preflight');
    assert.equal(recovered.commit, commit);
    assert.equal(failures, 1);
    transient = false;
    await assert.rejects(recovered.completed(expected), infrastructure);
    assert.equal(failures, 2, 'a history read cannot replenish the pin retry allowance');
    failures = 0;
    failure = 'output_limit';
    await assert.rejects(pinTargetGit(store, () => true, fixtureIO, 'preflight'), /cat-file failed .*output_limit/);
    assert.equal(failures, 1);
    failure = undefined;
    const target = await pinTargetGit(store, () => true, fixtureIO, 'preflight');
    failure = 'timeout';
    failures = 0;
    await assert.rejects(target.readBlob('alias'), infrastructure);
    assert.equal(failures, 2);
    // Candidate verification still fails strictly on a preflight pin.
    await assert.rejects(target.readHealthSources(target.tree, () => true), /cat-file failed .*timeout/);
    assert.equal(failures, 3);
    failure = undefined;
    assert.deepEqual(await target.regularPaths(), ['nested/adapter.ts']);
    assert.deepEqual(await target.readBlob('alias'), linkTarget);
    for (const path of ['alias', 'ALIAS', 'alias/file', 'ALIAS/nested/file']) {
      for (const content of [blob, null]) {
        await assert.rejects(target.stage([{ path, content }], join(store, 'index')), /aliased or duplicate edit/);
      }
    }
  } finally {
    rmSync(store, { recursive: true });
  }
}
