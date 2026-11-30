import type { Files, Goal } from './lane.ts';

const file = /^@@@ FILE (\S+) @@@\n(.*?)^@@@ END @@@\n/gms;
const edit = /^@@@ EDIT (\S+) @@@\n<<<<<<< OLD\n(.*?)^=======\n(.*?)^>>>>>>> NEW\n@@@ END @@@\n/gms;
const bodyBlock = /^@@@ BODY @@@\n(.*?)^@@@ END @@@\n/ms;

// The Copilot CLI replaces text shaped like PWD=value or PASSWORD=value in a reply with this marker.
export const masked = '******';
export const maskedReply = `The transport replaced part of your reply with ${masked}, so the reply was discarded. Follow the ` +
  `transport rule, and rewrite any statement of the current candidate that contains ${masked}.`;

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
  const text = body ? body[1].trim() : null;
  // Masked text must never reach the gate or a contract. Text the base commit already holds is not the builder's.
  const spoiled = (text?.includes(masked) && !goal.body.includes(masked)) ||
    [...updated].some(([path, content]) => content?.includes(masked) && !baseFiles.get(path)?.includes(masked));
  if (spoiled) return refuse(maskedReply);
  return { candidate: updated, body: text, problem: null };
}
