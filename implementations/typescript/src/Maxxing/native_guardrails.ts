import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

export type GuardrailViolation = { rule: string; path: string; line: number; message: string };
export type GuardrailReport = { ok: boolean; root: string; filesScanned: number; violations: readonly GuardrailViolation[] };

const skippedDirectories = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist']);
const homeExtensions = new Set(['.ts', '.js', '.go', '.cs', '.md', '.json']);
const selfName = 'native_guardrails.ts';
const focusedCall = /\.(only|skip|todo)\s*\(/;
const homePath = /\/(?:Users|home)\/[A-Za-z0-9._-]+\//g;
const homePlaceholders = new Set(['/Users/example/', '/home/u/']);

function walk(dir: string, out: string[]): void {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name) && !entry.name.startsWith('.')) walk(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
}

// Blanks comments and string/template literal contents so only active code remains; line structure is preserved.
function stripCommentsAndStrings(text: string): string[] {
  const lines: string[] = [];
  let current = '';
  let mode: 'code' | 'line' | 'block' | "'" | '"' | '`' = 'code';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') {
      lines.push(current);
      current = '';
      if (mode === 'line' || mode === "'" || mode === '"') mode = 'code';
      continue;
    }
    if (mode === 'code') {
      if (c === '/' && text[i + 1] === '/') { mode = 'line'; i++; current += '  '; }
      else if (c === '/' && text[i + 1] === '*') { mode = 'block'; i++; current += '  '; }
      else if (c === "'" || c === '"' || c === '`') { mode = c; current += c; }
      else current += c;
    } else if (mode === 'block') {
      if (c === '*' && text[i + 1] === '/') { mode = 'code'; i++; current += '  '; } else current += ' ';
    } else if (mode === 'line') {
      current += ' ';
    } else if (c === '\\') {
      if (text[i + 1] !== '\n') i++;
      current += '  ';
    } else if (c === mode) {
      mode = 'code';
      current += c;
    } else {
      current += ' ';
    }
  }
  lines.push(current);
  return lines;
}

function isTestFile(name: string): boolean {
  return name.endsWith('.test.ts') || name.endsWith('.test.js') || name.endsWith('_check.ts');
}

function checkFocusedTests(path: string, text: string, out: GuardrailViolation[]): void {
  stripCommentsAndStrings(text).forEach((line, index) => {
    const match = focusedCall.exec(line);
    if (match) out.push({ rule: 'no-focused-or-skipped-tests', path, line: index + 1, message: `active .${match[1]}( call in test file` });
  });
}

function checkHomePaths(path: string, text: string, out: GuardrailViolation[]): void {
  text.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(homePath)) {
      if (homePlaceholders.has(match[0])) continue;
      out.push({ rule: 'no-local-home-paths', path, line: index + 1, message: `hardcoded local home path ${match[0]}` });
      break;
    }
  });
}

function checkMarkdownLinks(root: string, file: string, path: string, text: string, out: GuardrailViolation[]): void {
  const link = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
  let fenced = false;
  text.split('\n').forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return; }
    if (fenced) return;
    for (const match of line.matchAll(link)) {
      const raw = match[1];
      if (raw.startsWith('#') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) continue;
      let target = raw.split('#')[0].split('?')[0];
      if (!target) continue;
      try { target = decodeURIComponent(target); } catch { /* keep raw target */ }
      const resolved = target.startsWith('/') ? join(root, target) : resolve(dirname(file), target);
      if (!existsSync(resolved)) out.push({ rule: 'valid-relative-markdown-links', path, line: index + 1, message: `broken relative link ${raw}` });
    }
  });
}

export function runGuardrails(repoRoot: string = process.cwd()): GuardrailReport {
  const root = resolve(repoRoot);
  const files: string[] = [];
  walk(root, files);
  const violations: GuardrailViolation[] = [];
  let filesScanned = 0;
  for (const file of files) {
    const name = file.slice(file.lastIndexOf(sep) + 1);
    const extension = extname(name);
    const path = relative(root, file).split(sep).join('/');
    const wantsTests = isTestFile(name);
    const wantsHome = homeExtensions.has(extension) && name !== selfName;
    const wantsLinks = extension === '.md' && (path === 'README.md' || path.startsWith('docs/'));
    if (!wantsTests && !wantsHome && !wantsLinks) continue;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    filesScanned++;
    if (wantsTests && name !== selfName) checkFocusedTests(path, text, violations);
    if (wantsHome) checkHomePaths(path, text, violations);
    if (wantsLinks) checkMarkdownLinks(root, file, path, text, violations);
  }
  return { ok: violations.length === 0, root, filesScanned, violations };
}

export function formatGuardrails(report: GuardrailReport): string {
  const lines = [`guardrails: scanned ${report.filesScanned} file(s) in ${report.root}`];
  for (const violation of report.violations) lines.push(`FAIL ${violation.rule} ${violation.path}:${violation.line} ${violation.message}`);
  lines.push(report.ok ? 'guardrails: ok' : `guardrails: failed (${report.violations.length} violation(s))`);
  return lines.join('\n');
}

export function formatGuardrailsJson(report: GuardrailReport): string {
  return JSON.stringify(report, null, 2);
}
