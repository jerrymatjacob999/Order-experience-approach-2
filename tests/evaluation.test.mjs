import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGolden, goldenDoc, goldenTemplate, estimateRun, runEvaluation, reweightRun, computeReport, caseRows, summaryMarkdown } from '../js/evaluation.js';
import { normalizeFramework } from '../js/framework.js';
import { sample, fixture, fakeAnthropic, SETTINGS, goldenFile } from './helpers.mjs';

const fw = (v = 1, status = 'approved') => normalizeFramework(fixture('framework-raw.json'), { version: v, status });
const golden = () => parseGolden(goldenFile('sample-golden.json'));

test('the Approach 1 sample golden set loads unchanged', () => {
  const g = golden();
  assert.equal(g.cases.length, 5);
  assert.deepEqual(g.errors, []);
  assert.equal(g.cases[0].expectedScore, 45);
  assert.equal(g.cases[0].tolerance, 5);
});

test('golden set checks: missing order, bad score, file references, derived labels, duplicate ids', () => {
  const order = sample('goodwill-voucher-after-delay.json');
  const g = parseGolden({ tolerance: 4, cases: [
    { caseId: 'A', expectedScore: 50, order },
    { caseId: 'A', expectedScore: 90, file: 'x/o.json' },
    { caseId: 'B', expectedScore: 120, order },
    { caseId: 'C', expectedScore: 50 },
    { caseId: 'D', expectedScore: 60, order: { changeGroup: [] } },
  ] }, { files: new Map([['o.json', order]]) });
  assert.deepEqual(g.cases.map((c) => c.caseId), ['A', 'A#2']);
  assert.equal(g.cases[0].label, 'FAILURE');
  assert.equal(g.cases[1].label, 'CONTROL');
  assert.equal(g.cases[0].tolerance, 4);
  assert.equal(g.errors.length, 3);
  assert.throws(() => parseGolden({}), /needs a "cases" list/);
  const doc = goldenDoc({ name: 'x', tolerance: 4, cases: g.cases });
  assert.equal(parseGolden(doc).cases.length, 2);
  assert.equal(goldenTemplate().cases.length, 1);
});

test('estimate counts calls, tokens and Claude cost', () => {
  const e = estimateRun(fw(), golden().cases, { trials: 2, model: 'claude-opus-5-5' });
  assert.equal(e.calls, 10);
  assert.ok(e.inputTokens > 10000);
  assert.ok(e.usd > 0);
  assert.equal(estimateRun(fw(), golden().cases, { model: 'gpt-x' }).usd, null);
});

// A classifier stand-in: score depends on which order it is, and trial 2 differs for one order.
function classifierFor(seq = { n: 0 }) {
  return (body) => {
    const text = JSON.stringify(body.messages).split('ORDER CHANGE DIGEST')[1];
    seq.n++;
    const delayed = /delayMinutes/.test(text);
    const obs = [{ summary: 'Order created', changeRefs: ['v1.1'], code: 'BOOKING_CREATED', modifierIds: [], confidence: 0.95, rationale: 'r', uncertainty: null }];
    if (delayed) obs.push({ summary: 'Delay', changeRefs: ['v2.1'], code: 'FLIGHT_DELAY', modifierIds: ['BEYOND_THRESHOLD'], confidence: 0.9, rationale: 'r', uncertainty: null });
    else obs.push({ summary: 'Unclear change', changeRefs: ['v2.1'], code: null, modifierIds: [], confidence: 0.4, rationale: 'r', uncertainty: 'no event' });
    return { orderSummary: 's', observations: obs };
  };
}

test('a run classifies every case per trial and the report computes the KPIs', async () => {
  const api = fakeAnthropic({ submit_classification: classifierFor() });
  const progress = [];
  const { run, results } = await runEvaluation(SETTINGS, fw(), golden(), { trials: 2, concurrency: 3, fetchImpl: api.fetchImpl, onProgress: (p) => progress.push(p.done) });
  assert.equal(run.records.length, 10);
  assert.equal(progress.at(-1), 10);
  assert.equal(run.status, 'complete');
  assert.equal(Object.keys(results).length, 5, 'trial-1 results kept for the learning loop');
  assert.ok(!JSON.stringify(api.calls.map((c) => c.body.messages)).includes('expectedScore'), 'agreed scores never reach the model');
  const rep = computeReport(run);
  for (const id of ['golden', 'accuracy', 'discrimination', 'repeatability', 'coverage', 'calibration', 'grounding', 'drift', 'operations']) assert.ok(rep.kpis[id], id);
  assert.equal(rep.kpis.golden.metrics.scored, 5);
  assert.equal(rep.kpis.repeatability.metrics.meanSd, 0);
  assert.equal(rep.kpis.repeatability.metrics.eventAgreement, 1);
  assert.ok(rep.kpis.coverage.metrics.confidentShare < 1);
  assert.equal(rep.kpis.drift.status, 'na');
  assert.ok(rep.kpis.operations.metrics.usd > 0);
  assert.ok(rep.findings.length > 0);
  assert.match(summaryMarkdown(run, rep), /Golden set \*\*Sample golden set/);
});

test('a draft framework can be evaluated; the learning loop does not run on it', async () => {
  const api = fakeAnthropic({ submit_classification: classifierFor() });
  const { run } = await runEvaluation(SETTINGS, fw(2, 'draft'), golden(), { fetchImpl: api.fetchImpl });
  assert.ok(run.records.every((r) => r.ok));
  assert.match(run.name, /draft/);
});

test('failures are recorded, cancellation stops new calls', async () => {
  const api = fakeAnthropic({});
  const { run } = await runEvaluation(SETTINGS, fw(), golden(), { fetchImpl: api.fetchImpl, concurrency: 1 });
  assert.ok(run.records.every((r) => !r.ok));
  const rep = computeReport(run);
  assert.equal(rep.kpis.operations.status, 'fail');
  const signal = { aborted: false };
  const ok = fakeAnthropic({ submit_classification: classifierFor() });
  const r2 = await runEvaluation(SETTINGS, fw(), golden(), { fetchImpl: ok.fetchImpl, concurrency: 1, signal, onProgress: (p) => { if (p.done === 2) signal.aborted = true; } });
  assert.equal(r2.run.records.length, 2);
  assert.equal(r2.run.status, 'cancelled');
});

test('re-weighting with another version changes scores without model calls; drift compares runs', async () => {
  const api = fakeAnthropic({ submit_classification: classifierFor() });
  const { run } = await runEvaluation(SETTINGS, fw(), golden(), { fetchImpl: api.fetchImpl });
  const v2raw = fixture('framework-raw.json');
  v2raw.events[1].points = -30;
  const v2 = normalizeFramework(v2raw, { version: 2, status: 'draft' });
  const calls = api.calls.length;
  const rw = reweightRun(run, v2);
  assert.equal(api.calls.length, calls);
  const before = caseRows(run);
  const after = caseRows(rw);
  const delayed = before.findIndex((r, i) => r.score !== after[i].score);
  assert.ok(delayed >= 0);
  assert.equal(after[delayed].score, before[delayed].score - 20);
  const rep = computeReport(rw, { baseline: run });
  assert.equal(rep.kpis.drift.status, 'info', 'a new framework version is expected to move scores');
  assert.ok(rep.kpis.drift.metrics.meanAbsDelta > 0);
  assert.equal(rep.kpis.operations.status, 'na');
  const same = computeReport(run, { baseline: run });
  assert.equal(same.kpis.drift.status, 'pass');
});

test('thresholds are configurable and KPIs can be turned off', async () => {
  const api = fakeAnthropic({ submit_classification: classifierFor() });
  const { run } = await runEvaluation(SETTINGS, fw(), golden(), { fetchImpl: api.fetchImpl });
  const strict = computeReport(run, { thresholds: { coverage: { metric: 'confidentShare', higher: true, pass: 1, warn: 0.99 } }, disabled: ['drift'] });
  assert.equal(strict.kpis.coverage.status, 'fail');
  assert.equal(strict.kpis.drift, undefined);
});
