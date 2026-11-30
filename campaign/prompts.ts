import { resolve } from 'node:path';
import { languageSettings, readText, show, splitLines } from './lane.ts';
import type { Brief, Files, Goal, Lane } from './lane.ts';
import { masked } from './reply.ts';
import type { DiagnosticKind } from './runner.ts';

const declaration = /^(?:func|type|const|var|export |public |internal |class |def |module )/;

// Every prompt carries this, the contract draft included: a masked draft once put the marker into a landed contract.
const transport = `Transport rule: text of the form PWD=value or PASSWORD=value in your reply is replaced with ${masked} before it is ` +
  'read, which corrupts code and contract text. Never write PWD or PASSWORD directly followed by an equals sign. In code, keep the name ' +
  'and the equals sign in separate string parts, for example "PWD" + "=" + dir, or set a map entry by its key. In prose, write PWD set ' +
  `to dir. Where the text you are given already contains ${masked}, this rule removed something there: rewrite that statement in the safe form.`;

export function references(lane: Lane, brief: Brief): string[] {
  const parts: string[] = [];
  for (const path of brief.references ?? []) {
    const content = readText(resolve(lane.repo, path));
    parts.push(`Reference source (read-only; follow its behavior unless the contract says otherwise): ${path}\n\`\`\`\n${content}\n\`\`\``);
  }
  for (const path of brief.signatures ?? []) {
    const lines = splitLines(show(lane, path) ?? '').filter(line => declaration.test(line));
    parts.push(`Existing declarations in ${path} (bodies omitted; do not redeclare):\n\`\`\`\n${lines.join('\n')}\n\`\`\``);
  }
  return parts;
}

export function draftPrompt(lane: Lane, brief: Brief): string {
  return [
    `Write the body of a bounded goal contract for Maxxing's ${brief.language} implementation. Reply with the body text only: plain sentences in one block, no Markdown, no lists, no headings, at most 6000 characters.`,
    'The body tells a builder what to implement and tells an independent reviewer what to verify. The reviewer rejects a candidate when any sentence of the body is not exactly true of the code, or when a stated behavior is not pinned by the in-memory fixture. Therefore:\n' +
      '- State only requirements that the intent and the reference sources support. Be exact: name the functions and their signatures, limits, formats and orderings. Never use vague words such as safely, securely, appropriately, robust or etc.\n' +
      '- Prefer fewer exact requirements over broad promises. Say plainly what is out of scope and left to later goals.\n' +
      '- Say that unspecified details follow the reference adapter and are not part of this contract.\n' +
      (lane.cfg.targetSettings
        ? "- The gate runs the repository's own check commands; there is no fixture command. State requirements a reviewer can confirm by reading the diff and the check output, such as which file changes, what each element or link shows, and which existing behavior stays the same.\n"
        : '- Require the named fixture command and its exact output line, and list the behaviors the fixture must cover. During checks the program cannot fork, read or write files, or use the network. So state every requirement about real processes or files as a property of a pure helper the fixture can call, such as a function returning an argument list, an environment, or a policy text, and say that the real calls go through injectable seams.\n') +
      '- Require that existing commands and fixtures stay unchanged.\n' +
      '- Do not state any limit on file size, line count or fixture length. Size is checked outside the contract.',
    transport,
    `Operator intent and interface:\n${brief.intent}`,
    `Editable files: ${brief.editableFiles.join(', ')}\nChecks: ${JSON.stringify(brief.checks)}`,
    ...references(lane, brief),
  ].join('\n\n');
}

export function builderPrompt(
  lane: Lane, goal: Goal, brief: Brief, baseFiles: Files, candidate: Files,
  diagnostic: string | null, kind: DiagnosticKind | null,
): string {
  const settings = languageSettings(lane, goal.language ?? 'target');
  const parts = [
    settings.instructions,
    'Output format. Reply with blocks only, no prose and no Markdown fences.\n' +
      'A whole file:\n@@@ FILE <path> @@@\n<complete file content>\n@@@ END @@@\n' +
      'A targeted change to the current candidate (OLD must match exactly once):\n@@@ EDIT <path> @@@\n<<<<<<< OLD\n<exact existing text>\n=======\n<replacement text>\n>>>>>>> NEW\n@@@ END @@@\n' +
      "Only the contract's editableFiles may appear. The independent reviewer cannot read a large change: keep the changed files under " +
      '40000 bytes in total, fixture included. Write compact code and a compact table-driven fixture.',
    transport,
    `Contract:\n${JSON.stringify(goal, null, 2)}`,
  ];
  for (const path of settings.guides) {
    parts.push(`Repository guide: ${path}\n\`\`\`\n${readText(resolve(lane.repo, path))}\n\`\`\``);
  }
  parts.push(...references(lane, brief));
  for (const path of goal.contextFiles) {
    const content = baseFiles.get(path) || readText(resolve(lane.repo, path));
    parts.push(`Context file (read-only) ${path}\n\`\`\`\n${content}\n\`\`\``);
  }
  for (const path of goal.editableFiles) {
    const content = candidate.has(path) ? candidate.get(path) : baseFiles.get(path);
    const state = content == null ? 'does not exist yet' : 'current content';
    parts.push(`Editable file ${path} (${state})${content == null ? '' : `\n\`\`\`\n${content}\n\`\`\``}`);
  }
  if (diagnostic) {
    parts.push('The current candidate was rejected. Fix every reported defect with EDIT blocks, and extend the in-memory fixture so each ' +
      `reported case is covered. Change nothing unrelated.\n${diagnostic}`);
    if (kind === 'review' && (brief.amendable ?? true)) {
      parts.push('The reference source is the authority for behavior. When a reported defect asks for behavior the reference does not have ' +
        'because a sentence of the contract body is ambiguous or broader than the reference, do not widen the code. Instead return the ' +
        'complete corrected body, scoping or tightening that sentence so it states exactly what the reference and the code do:\n' +
        '@@@ BODY @@@\n<full body text>\n@@@ END @@@\n' +
        'Only make statements more exact. Never drop a requirement, a check, or a safety property.');
    }
  }
  return parts.join('\n\n');
}
