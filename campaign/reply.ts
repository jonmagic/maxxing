import type { Files, Goal } from './lane.ts';

const file = /^@@@ FILE (\S+) @@@\n(.*?)^@@@ END @@@\n/gms;
const edit = /^@@@ EDIT (\S+) @@@\n<<<<<<< OLD\n(.*?)^=======\n(.*?)^>>>>>>> NEW\n@@@ END @@@\n/gms;
const bodyBlock = /^@@@ BODY @@@\n(.*?)^@@@ END @@@\n/ms;

type ReplyResult = { candidate: Files; body: string | null; problem: string | null };

// Apply a builder reply to a copy of the candidate. An edit may target a file
// that exists at the base commit but is not in the candidate yet.
export function applyReply(goal: Goal, reply: string, candidate: Files, baseFiles: Files): ReplyResult {
  reply = `${reply.replace(/\n+$/, '')}\n`;
  const updated = new Map(candidate);
  const allowed = new Set(goal.editableFiles);
  const refuse = (problem: string): ReplyResult => ({ candidate, body: null, problem });
  let blocks = 0;
  for (const [, path, content] of reply.matchAll(file)) {
    if (!allowed.has(path)) return refuse(`FILE block for a path outside editableFiles: ${path}`);
    updated.set(path, content);
    blocks += 1;
  }
  for (const [, path, old, replacement] of reply.matchAll(edit)) {
    const current = updated.has(path) ? updated.get(path) : baseFiles.get(path);
    const start = current?.indexOf(old) ?? -1;
    if (!allowed.has(path) || current == null || old === '' || start < 0 || current.indexOf(old, start + 1) >= 0) {
      return refuse(`EDIT block for ${path} did not match exactly once. OLD began: ${JSON.stringify(old.slice(0, 200))}`);
    }
    // Splice by position: String.replace would expand $ patterns in the replacement.
    updated.set(path, current.slice(0, start) + replacement + current.slice(start + old.length));
    blocks += 1;
  }
  const body = bodyBlock.exec(reply);
  if (!blocks && !body) return refuse('The reply contained no FILE, EDIT or BODY block in the required format.');
  return { candidate: updated, body: body ? body[1].trim() : null, problem: null };
}
