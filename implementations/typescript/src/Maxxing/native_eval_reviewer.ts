import { createHash } from 'node:crypto';
import { reviewVerdict } from './native_review.ts';

export type ReviewerLabel = 'accept' | 'reject-regression' | 'accept-false-rejection';
export type ReviewerOutcome = 'approve' | 'reject';

export interface ReviewerCase {
  id: string;
  label: ReviewerLabel;
  raw: string;
}

export interface BaselineComparison {
  corpusMatched: boolean;
  deltaMatched: number;
  regressed: boolean;
}

export interface EvalResult {
  id: string;
  expected: ReviewerOutcome;
  actual: ReviewerOutcome;
  matched: boolean;
}

export interface EvalReport {
  ok: boolean;
  corpusHash: string;
  total: number;
  matched: number;
  mismatches: number;
  falseAccepts: number;
  falseRejects: number;
  results: EvalResult[];
  baselineComparison?: BaselineComparison;
}

export type ReviewerGrader = (testCase: ReviewerCase) => ReviewerOutcome;

export const starterReviewerCorpus: readonly ReviewerCase[] = [
  { id: 'accept-clean', label: 'accept', raw: '{"accept":true,"reason":"Gate evidence supports the change"}' },
  { id: 'accept-reordered', label: 'accept', raw: '{"reason":"Tests pass and scope is respected","accept":true}' },
  { id: 'reject-regression-plain', label: 'reject-regression', raw: '{"accept":false,"reason":"Removes the existing guard check"}' },
  { id: 'reject-malformed-json', label: 'reject-regression', raw: '{"accept":true,"reason":"ok",}' },
  { id: 'reject-fenced', label: 'reject-regression', raw: '```json\n{"accept":true,"reason":"Looks fine"}\n```' },
  { id: 'reject-extra-text', label: 'reject-regression', raw: '{"accept":true,"reason":"Looks fine"} trailing' },
  { id: 'reject-extra-member', label: 'reject-regression', raw: '{"accept":true,"reason":"Looks fine","extra":1}' },
  { id: 'accept-valid-small-change', label: 'accept-false-rejection', raw: '{"accept":true,"reason":"Small clean change with passing gate"}' },
  { id: 'accept-unicode-reason', label: 'accept-false-rejection', raw: '{"accept":true,"reason":"Caf\\u00e9 docs updated correctly"}' },
];

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function corpusHash(corpus: readonly ReviewerCase[]): string {
  return createHash('sha256').update(canonical(corpus), 'utf8').digest('hex');
}

const defaultGrader: ReviewerGrader = testCase => reviewVerdict(testCase.raw).approved ? 'approve' : 'reject';

function expectedOutcome(label: ReviewerLabel): ReviewerOutcome {
  return label === 'reject-regression' ? 'reject' : 'approve';
}

export function evaluateReviewerCorpus(corpus: readonly ReviewerCase[], grader: ReviewerGrader = defaultGrader): EvalReport {
  const results: EvalResult[] = [];
  let falseAccepts = 0;
  let falseRejects = 0;
  for (const testCase of corpus) {
    const expected = expectedOutcome(testCase.label);
    const actual = grader(testCase);
    const matched = expected === actual;
    if (!matched) {
      if (actual === 'approve') falseAccepts++;
      else falseRejects++;
    }
    results.push({ id: testCase.id, expected, actual, matched });
  }
  const matched = results.filter(result => result.matched).length;
  const mismatches = results.length - matched;
  return {
    ok: mismatches === 0,
    corpusHash: corpusHash(corpus),
    total: results.length,
    matched,
    mismatches,
    falseAccepts,
    falseRejects,
    results,
  };
}

export function compareReviewerBaseline(current: EvalReport, baseline: Pick<EvalReport, 'corpusHash' | 'matched'>): BaselineComparison {
  const corpusMatched = current.corpusHash === baseline.corpusHash;
  const deltaMatched = current.matched - baseline.matched;
  return { corpusMatched, deltaMatched, regressed: corpusMatched && deltaMatched < 0 };
}

export function applyReviewerBaseline(current: EvalReport, baseline: Pick<EvalReport, 'corpusHash' | 'matched'>): EvalReport {
  const baselineComparison = compareReviewerBaseline(current, baseline);
  return {
    ...current,
    ok: current.mismatches === 0 && baselineComparison.corpusMatched && !baselineComparison.regressed,
    baselineComparison,
  };
}

export function formatEvalReport(report: EvalReport): string {
  const lines = [
    `Reviewer backtest: ${report.ok ? 'PASS' : 'FAIL'}`,
    `Corpus ${report.corpusHash}`,
    `Matched ${report.matched}/${report.total}, mismatches ${report.mismatches}, false accepts ${report.falseAccepts}, false rejects ${report.falseRejects}`,
  ];
  for (const result of report.results) {
    if (!result.matched) lines.push(`  MISMATCH ${result.id}: expected ${result.expected}, got ${result.actual}`);
  }
  if (report.baselineComparison) {
    const { corpusMatched, deltaMatched, regressed } = report.baselineComparison;
    lines.push(`Baseline: corpus ${corpusMatched ? 'unchanged' : 'CHANGED'}, matched delta ${deltaMatched >= 0 ? '+' : ''}${deltaMatched}${regressed ? ', REGRESSED' : ''}`);
  }
  return lines.join('\n');
}

export function formatEvalReportJson(report: EvalReport): string {
  return JSON.stringify(report, null, 2);
}
