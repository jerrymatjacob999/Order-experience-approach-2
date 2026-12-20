// Evaluation against a golden data set: orders, each with the score the team agreed it should get.
// The golden-set file format is the same as Approach 1's, so the same files work in both.
//
// A run classifies every golden order (N trials each) with a chosen framework version — the
// active one, an older one, or a DRAFT before it is approved — and records each trial. KPIs are
// computed from the run afterwards, so thresholds can change without re-running. Because the
// classification is separate from the weights, a run can also be re-weighted with another
// framework version for free (no model calls), which shows what a weight change would do to
// golden-set agreement before anyone approves it.
//
// Golden set (JSON):
// { "goldenSet": "name", "description": "…", "tolerance": 5,
//   "cases": [{ "caseId": "B1-01", "scenarioId": "B1", "scenarioName": "…", "expectedScore": 45,
//               "tolerance": 5, "label": "FAILURE" | "CONTROL", "notes": "…",
//               "order": { …order history… } | "file": "order.json" }] }

import { orderFormatProblem, orderIdOf, uid } from './orders.js';
import { bandFor, scoreObservations, eventByCode } from './framework.js';
import { classifyOrder } from './classifier.js';
import { CLAUDE_MODELS, engineLabel } from './llm.js';
import { digestOrder, estimateTokens } from './digest.js';

export const DEFAULT_TOLERANCE = 5;
export const DECISION_THRESHOLD = 70;
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const round = (v, d = 1) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

// ------------------------------------------------------------------ golden set

/**
 * Read and check a golden set.
 * @param opts.files  Map(fileName -> order history) for cases that name a "file"
 * @returns {{ name, description, tolerance, cases, errors, notes }}
 */
export function parseGolden(doc, { files = new Map(), fileName = 'golden set', threshold = DECISION_THRESHOLD } = {}) {
  if (typeof doc === 'string') doc = JSON.parse(doc);
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.cases) ? doc.cases : null;
  if (!list) throw new Error(`${fileName} is not a golden set: it needs a "cases" list (download the template to see the format).`);
  const defTol = Number.isFinite(num(doc?.tolerance)) ? num(doc.tolerance) : DEFAULT_TOLERANCE;
  const cases = [];
  const errors = [];
  const notes = [];
  const seen = new Set();
  const base = (p) => String(p || '').split(/[\\/]/).pop();
  list.forEach((c, i) => {
    const where = `Case ${i + 1}${c?.caseId ? ` (${c.caseId})` : ''}`;
    if (!c || typeof c !== 'object') { errors.push(`${where} is not an object.`); return; }
    const order = c.order || c.history || (c.file ? files.get(base(c.file)) : null);
    if (!order) { errors.push(c.file ? `${where}: the order file ${c.file} was not uploaded with the golden set.` : `${where} has no "order" and no "file".`); return; }
    const problem = orderFormatProblem(order);
    if (problem) { errors.push(`${where}: the order cannot be read: ${problem}`); return; }
    const raw = c.expectedScore ?? c.expected_score ?? (typeof c.expected === 'object' ? c.expected?.score : c.expected);
    const expected = num(raw);
    if (!Number.isFinite(expected) || expected < 0 || expected > 100) { errors.push(`${where}: "expectedScore" must be a number from 0 to 100.`); return; }
    const tolRaw = num(c.tolerance);
    let id = String(c.caseId || c.id || orderIdOf(order) || `case-${i + 1}`);
    if (seen.has(id)) { let k = 2; while (seen.has(`${id}#${k}`)) k++; notes.push(`Two cases use the id ${id}; the second is called ${id}#${k}.`); id = `${id}#${k}`; }
    seen.add(id);
    const label = String(c.label || '').toUpperCase();
    const known = label === 'FAILURE' || label === 'CONTROL';
    cases.push({
      caseId: id,
      scenarioId: String(c.scenarioId || c.scenario || ''),
      scenarioName: String(c.scenarioName || c.title || ''),
      expectedScore: expected,
      tolerance: Number.isFinite(tolRaw) && tolRaw >= 0 ? tolRaw : defTol,
      label: known ? label : expected < threshold ? 'FAILURE' : 'CONTROL',
      labelDerived: !known,
      notes: c.notes ? String(c.notes) : '',
      order,
    });
  });
  if (cases.some((c) => c.labelDerived)) notes.push(`Cases without a label are labelled from their agreed score: below ${threshold} is a bad experience (FAILURE).`);
  return { name: String(doc?.goldenSet || doc?.name || fileName), description: String(doc?.description || ''), tolerance: defTol, cases, errors, notes };
}

/** A golden-set file from cases (for download after editing, or built from scored orders). */
export function goldenDoc({ name = 'Golden set', description = '', tolerance = DEFAULT_TOLERANCE, cases }) {
  return {
    goldenSet: name,
    description,
    tolerance,
    cases: cases.map((c) => ({
      caseId: c.caseId, scenarioId: c.scenarioId || '', scenarioName: c.scenarioName || '',
      expectedScore: Number.isFinite(c.expectedScore) ? c.expectedScore : null,
      ...(c.tolerance !== tolerance ? { tolerance: c.tolerance } : {}),
      ...(c.labelDerived ? {} : { label: c.label }),
      ...(c.notes ? { notes: c.notes } : {}),
      order: c.order,
    })),
  };
}

export function goldenTemplate() {
  return {
    goldenSet: 'My golden set',
    description: 'Orders with the score the team agreed each should get. Replace the example case with your own.',
    tolerance: DEFAULT_TOLERANCE,
    cases: [{ caseId: 'B1-01', scenarioId: 'B1', scenarioName: 'Flight cancelled, rebooked next day', expectedScore: 45, tolerance: 5, label: 'FAILURE', notes: 'Why the team agreed on this score', order: { orderId: 'PASTE-THE-ORDER-JSON-HERE', changeGroup: [] } }],
  };
}

// ------------------------------------------------------------------ cost estimate

const priceOf = (model) => CLAUDE_MODELS.find((m) => m.id === String(model || '').replace(/-\d{8}$/, ''))?.price || null;
const OUTPUT_TOKENS_PER_CALL = 3000;
const SYSTEM_TOKENS = 900;

/** Calls, tokens and (for Claude) list-price cost of a run, before it starts. */
export function estimateRun(framework, cases, { trials = 1, model } = {}) {
  const fwTokens = estimateTokens({ events: framework.events.map(({ code, name, description, recognitionCues, modifiers }) => ({ code, name, description, recognitionCues, modifiers })), g: framework.classificationGuidance });
  const perCase = cases.map((c) => estimateTokens(digestOrder(c.order).versions) + fwTokens + SYSTEM_TOKENS);
  const calls = cases.length * trials;
  const inputTokens = perCase.reduce((a, b) => a + b, 0) * trials;
  const outputTokens = calls * OUTPUT_TOKENS_PER_CALL;
  const p = priceOf(model);
  return { calls, inputTokens, outputTokens, usd: p ? round((inputTokens * p[0] + outputTokens * p[1]) / 1e6, 2) : null };
}

export function usageCost(records, model) {
  const p = priceOf(model);
  const tin = records.reduce((s, r) => s + (r.usage?.input_tokens || 0), 0);
  const tout = records.reduce((s, r) => s + (r.usage?.output_tokens || 0), 0);
  return { inputTokens: tin, outputTokens: tout, usd: p ? round((tin * p[0] + tout * p[1]) / 1e6, 2) : null };
}

// ------------------------------------------------------------------ running

const slimEvent = (e) => ({ id: e.id, summary: e.summary, changeRefs: e.changeRefs, code: e.code, modifierIds: e.modifierIds, confidence: e.confidence, rationale: e.rationale, uncertainty: e.uncertainty, validation: e.validation, points: e.points, lowConfidence: e.lowConfidence });

function recordOf(caseId, trial, result, ms) {
  return {
    caseId, trial, ok: true, ms, usage: result.usage || null,
    score: result.score, band: result.band, confidence: result.confidence, provisional: result.provisional,
    lowConfidenceCount: result.lowConfidenceCount, scoreExcludingLowConfidence: result.scoreExcludingLowConfidence,
    placeholders: result.placeholders,
    events: result.events.map(slimEvent),
  };
}

/**
 * Classify every golden case `trials` times with `framework` (approved or draft).
 * @param opts.onProgress ({ done, total, record }) => void
 * @param opts.signal     an AbortSignal-like { aborted } to cancel between calls
 * @returns {{ run, results }} results: caseId -> full result of trial 1 (with digest), for the learning loop
 */
export async function runEvaluation(settings, framework, golden, { trials = 1, cases = golden.cases, concurrency = 2, name, onProgress = () => {}, signal, fetchImpl } = {}) {
  const jobs = [];
  for (let t = 1; t <= trials; t++) for (const c of cases) jobs.push({ c, t });
  const run = {
    id: uid('RUN'),
    name: name || `v${framework.version}${framework.status === 'draft' ? ' draft' : ''} · ${settings.model || settings.provider} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    createdAt: new Date().toISOString(),
    goldenSet: { name: golden.name, tolerance: golden.tolerance, cases: cases.map(({ order, ...c }) => c) },
    framework,
    engine: engineLabel(settings),
    model: settings.model,
    trials,
    threshold: DECISION_THRESHOLD,
    records: [],
    status: 'running',
  };
  const results = {};
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < jobs.length) {
      if (signal?.aborted) return;
      const { c, t } = jobs[next++];
      const start = Date.now();
      let record;
      try {
        const result = await classifyOrder(settings, framework, c.order, { fetchImpl, allowDraft: true });
        record = recordOf(c.caseId, t, result, Date.now() - start);
        if (t === 1) results[c.caseId] = { ...result, orderId: c.caseId };
      } catch (e) {
        record = { caseId: c.caseId, trial: t, ok: false, error: e.message, ms: Date.now() - start };
      }
      run.records.push(record);
      onProgress({ done: ++done, total: jobs.length, record });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, worker));
  run.status = signal?.aborted ? 'cancelled' : 'complete';
  run.completedAt = new Date().toISOString();
  return { run, results };
}

/** Re-apply another framework's weights to a run's classifications (no model calls). */
export function reweightRun(run, framework) {
  const records = run.records.map((r) => {
    if (!r.ok) return r;
    const obs = r.events.map((e) => ({ ...e, code: e.code && eventByCode(framework, e.code) ? e.code : null }));
    const s = scoreObservations(framework, obs);
    return { ...r, score: s.score, band: s.band, confidence: s.confidence, provisional: s.provisional, lowConfidenceCount: s.lowConfidenceCount, scoreExcludingLowConfidence: s.scoreExcludingLowConfidence, events: s.events.map(slimEvent), usage: null };
  });
  return { ...run, id: uid('RUN'), name: `${run.name} → re-weighted with v${framework.version}${framework.status === 'draft' ? ' draft' : ''}`, createdAt: new Date().toISOString(), framework, records, reweightedFrom: { runId: run.id, frameworkVersion: run.framework.version } };
}

// ------------------------------------------------------------------ KPIs

export const KPI_DEFS = [
  { id: 'golden', name: 'Golden-set agreement', main: true, question: 'Does each order get the score the team agreed for it?' },
  { id: 'accuracy', name: 'Good / bad verdict', main: true, question: 'Do bad experiences score below the decision threshold, and good ones above it?' },
  { id: 'discrimination', name: 'Discrimination', question: 'Whatever the threshold, do bad experiences rank below good ones?' },
  { id: 'repeatability', name: 'Repeatability', main: true, question: 'Does the same order get the same score, and the same events, when it is classified again?' },
  { id: 'coverage', name: 'Framework coverage', main: true, question: 'Does the framework cover what happens in the orders, so the classifier is confident?' },
  { id: 'calibration', name: 'Confidence calibration', question: 'Are orders with low-confidence events the ones the score gets wrong? (Then confidence means something.)' },
  { id: 'grounding', name: 'Grounding', question: 'Do classifications cite real order changes and real framework events?' },
  { id: 'drift', name: 'Change against baseline', question: 'How did scores and agreement move against the baseline run (for example the previous framework version)?' },
  { id: 'operations', name: 'Operations and cost', question: 'Failed calls, tokens, time and cost.' },
];

/** Pass/warn levels per KPI. higher: true when bigger is better. `also` is a second check; the worse grade wins. */
export const DEFAULT_THRESHOLDS = {
  golden: { metric: 'withinTolerance', higher: true, pass: 0.9, warn: 0.75, also: { metric: 'mae', higher: false, pass: 5, warn: 8 } },
  accuracy: { metric: 'balancedAccuracy', higher: true, pass: 0.85, warn: 0.7 },
  discrimination: { metric: 'auc', higher: true, pass: 0.9, warn: 0.75 },
  repeatability: { metric: 'meanSd', higher: false, pass: 1.5, warn: 3, also: { metric: 'eventAgreement', higher: true, pass: 0.9, warn: 0.75 } },
  coverage: { metric: 'confidentShare', higher: true, pass: 0.9, warn: 0.75 },
  calibration: { metric: 'maeGap', higher: true, pass: 0, warn: -2 },
  grounding: { metric: 'groundedShare', higher: true, pass: 0.99, warn: 0.95 },
  drift: { metric: 'meanAbsDelta', higher: false, pass: 2, warn: 5 },
  operations: { metric: 'failedShare', higher: false, pass: 0.01, warn: 0.05 },
};

function grade(v, t) {
  if (v == null || !Number.isFinite(v)) return 'na';
  if (t.higher ? v >= t.pass : v <= t.pass) return 'pass';
  if (t.higher ? v >= t.warn : v <= t.warn) return 'warn';
  return 'fail';
}
const worst = (...g) => (g.includes('fail') ? 'fail' : g.includes('warn') ? 'warn' : g.every((x) => x === 'na') ? 'na' : 'pass');

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const quantile = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
function spearman(xs, ys) {
  if (xs.length < 3) return null;
  const rank = (a) => { const idx = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]); const r = Array(a.length); let i = 0; while (i < idx.length) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2; i = j + 1; } return r; };
  const rx = rank(xs), ry = rank(ys), mx = mean(rx), my = mean(ry);
  let n = 0, dx = 0, dy = 0;
  for (let i = 0; i < xs.length; i++) { n += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return dx && dy ? n / Math.sqrt(dx * dy) : null;
}
function jaccardMulti(a, b) {
  const ca = new Map(), cb = new Map();
  for (const x of a) ca.set(x, (ca.get(x) || 0) + 1);
  for (const x of b) cb.set(x, (cb.get(x) || 0) + 1);
  let inter = 0, uni = 0;
  for (const k of new Set([...ca.keys(), ...cb.keys()])) { inter += Math.min(ca.get(k) || 0, cb.get(k) || 0); uni += Math.max(ca.get(k) || 0, cb.get(k) || 0); }
  return uni ? inter / uni : 1;
}

/** One row per golden case: mean score across trials, error against the agreed score, verdicts. */
export function caseRows(run) {
  const fw = run.framework;
  return run.goldenSet.cases.map((c) => {
    const recs = run.records.filter((r) => r.caseId === c.caseId);
    const ok = recs.filter((r) => r.ok);
    const scores = ok.map((r) => r.score);
    const m = mean(scores);
    const diff = m == null ? null : m - c.expectedScore;
    const codes = [...new Set(ok.flatMap((r) => r.events.map((e) => e.code).filter(Boolean)))];
    return {
      ...c,
      trials: recs.length, failed: recs.length - ok.length,
      score: round(m), sd: round(sd(scores), 2), scores,
      diff: round(diff), within: diff == null ? null : Math.abs(diff) <= c.tolerance,
      allWithin: ok.length ? ok.every((r) => Math.abs(r.score - c.expectedScore) <= c.tolerance) : null,
      band: m == null ? null : bandFor(fw, Math.round(m)), expectedBand: bandFor(fw, Math.round(c.expectedScore)),
      predictedBad: m == null ? null : m < run.threshold, actualBad: c.label === 'FAILURE',
      confidence: round(mean(ok.map((r) => r.confidence)), 2),
      provisional: ok.some((r) => r.provisional),
      lowConfidenceCount: round(mean(ok.map((r) => r.lowConfidenceCount)), 1),
      codes,
    };
  });
}

/**
 * All KPIs for a run.
 * @returns {{ kpis: { [id]: { status, metrics, ... } }, rows, verdict, findings, cost }}
 */
export function computeReport(run, { baseline = null, thresholds = DEFAULT_THRESHOLDS, disabled = [] } = {}) {
  const T = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const rows = caseRows(run);
  const scored = rows.filter((r) => r.score != null);
  const ok = run.records.filter((r) => r.ok);
  const K = {};
  const status = (id, metrics) => { const t = T[id]; return worst(grade(metrics[t.metric], t), t.also ? grade(metrics[t.also.metric], t.also) : 'na'); };

  // 1 golden
  {
    const abs = scored.map((r) => Math.abs(r.diff));
    const miss = [...scored].sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))[0];
    const metrics = {
      cases: rows.length, scored: scored.length,
      withinTolerance: scored.length ? round(scored.filter((r) => r.within).length / scored.length, 3) : null,
      mae: round(mean(abs)), bias: round(mean(scored.map((r) => r.diff))), rmse: round(Math.sqrt(mean(scored.map((r) => r.diff ** 2)) ?? NaN)),
      largestMiss: miss ? { caseId: miss.caseId, diff: miss.diff } : null,
      bandAgreement: scored.length ? round(scored.filter((r) => r.band === r.expectedBand).length / scored.length, 3) : null,
      verdictAgreement: scored.length ? round(scored.filter((r) => r.predictedBad === r.actualBad).length / scored.length, 3) : null,
      allTrialsWithin: scored.length ? round(scored.filter((r) => r.allWithin).length / scored.length, 3) : null,
    };
    const byScenario = new Map();
    for (const r of scored) { const k = r.scenarioId || '(none)'; if (!byScenario.has(k)) byScenario.set(k, []); byScenario.get(k).push(r); }
    const scenarios = [...byScenario.entries()].map(([id, list]) => ({ scenarioId: id, scenarioName: list[0].scenarioName, cases: list.length, within: round(list.filter((r) => r.within).length / list.length, 3), mae: round(mean(list.map((r) => Math.abs(r.diff)))), bias: round(mean(list.map((r) => r.diff))) })).sort((a, b) => b.mae - a.mae);
    // which framework events sit in the orders the score gets wrong: points to weights to revisit
    const byCode = new Map();
    for (const r of scored) for (const code of r.codes) { if (!byCode.has(code)) byCode.set(code, []); byCode.get(code).push(r); }
    const eventDiagnostics = [...byCode.entries()].map(([code, list]) => {
      const bias = mean(list.map((r) => r.diff));
      const ev = eventByCode(run.framework, code);
      // an event in (nearly) every order says nothing about which weight is off
      const telling = list.length >= 2 && list.length < Math.max(2, 0.8 * scored.length) && (ev?.points || ev?.modifiers?.length);
      return { code, name: ev?.name || code, points: ev?.points ?? null, cases: list.length, bias: round(bias), misses: list.filter((r) => !r.within).length, hint: !telling ? (list.length >= 0.8 * scored.length && scored.length > 2 ? 'In almost every order, so it cannot single out a weight.' : '') : bias > 3 ? 'Scores run high where this event appears: it may be weighted too leniently.' : bias < -3 ? 'Scores run low where this event appears: it may be weighted too harshly.' : '' };
    }).sort((a, b) => Math.abs(b.bias) - Math.abs(a.bias));
    K.golden = { status: status('golden', metrics), metrics, scenarios, eventDiagnostics };
  }

  // 2 accuracy and 3 discrimination
  {
    const bad = scored.filter((r) => r.actualBad);
    const good = scored.filter((r) => !r.actualBad);
    const tp = bad.filter((r) => r.predictedBad).length, fn = bad.length - tp;
    const tn = good.filter((r) => !r.predictedBad).length, fp = good.length - tn;
    const recall = bad.length ? tp / bad.length : null;
    const specificity = good.length ? tn / good.length : null;
    const metrics = { threshold: run.threshold, tp, fn, tn, fp, recall: round(recall, 3), specificity: round(specificity, 3), precision: tp + fp ? round(tp / (tp + fp), 3) : null, balancedAccuracy: recall != null && specificity != null ? round((recall + specificity) / 2, 3) : null };
    K.accuracy = { status: status('accuracy', metrics), metrics, note: recall == null || specificity == null ? 'Needs both bad (FAILURE) and good (CONTROL) cases.' : '' };
    let auc = null;
    if (bad.length && good.length) {
      let s = 0;
      for (const b of bad) for (const g of good) s += b.score < g.score ? 1 : b.score === g.score ? 0.5 : 0;
      auc = s / (bad.length * good.length);
    }
    const dm = { auc: round(auc, 3), meanGap: bad.length && good.length ? round(mean(good.map((r) => r.score)) - mean(bad.map((r) => r.score))) : null };
    K.discrimination = { status: status('discrimination', dm), metrics: dm, note: auc == null ? 'Needs both bad and good cases.' : '' };
  }

  // 4 repeatability
  {
    const multi = rows.filter((r) => r.scores.length >= 2);
    let agree = null;
    if (multi.length) {
      const vals = [];
      for (const r of multi) {
        const recs = ok.filter((x) => x.caseId === r.caseId);
        for (let i = 0; i < recs.length; i++) for (let j = i + 1; j < recs.length; j++) vals.push(jaccardMulti(recs[i].events.map((e) => e.code || '∅'), recs[j].events.map((e) => e.code || '∅')));
      }
      agree = mean(vals);
    }
    const metrics = multi.length ? {
      meanSd: round(mean(multi.map((r) => r.sd)), 2), maxSd: round(Math.max(...multi.map((r) => r.sd)), 2),
      identicalShare: round(multi.filter((r) => r.sd === 0).length / multi.length, 3),
      bandFlips: round(multi.filter((r) => new Set(r.scores.map((s) => bandFor(run.framework, s))).size > 1).length / multi.length, 3),
      eventAgreement: round(agree, 3),
    } : {};
    K.repeatability = { status: multi.length ? status('repeatability', metrics) : 'na', metrics, note: multi.length ? '' : 'Run 2 or more trials per order to measure repeatability.', leastRepeatable: [...multi].sort((a, b) => b.sd - a.sd).slice(0, 5).map((r) => ({ caseId: r.caseId, sd: r.sd, scores: r.scores })) };
  }

  // 5 coverage
  {
    const obs = ok.flatMap((r) => r.events);
    const low = obs.filter((e) => e.lowConfidence);
    const unmapped = obs.filter((e) => !e.code);
    const codes = new Map();
    for (const e of low) { const k = e.code || 'NO MATCHING EVENT'; codes.set(k, (codes.get(k) || 0) + 1); }
    const used = new Set(obs.map((e) => e.code).filter(Boolean));
    const metrics = {
      events: obs.length, confidentShare: obs.length ? round(1 - low.length / obs.length, 3) : null,
      unmappedShare: obs.length ? round(unmapped.length / obs.length, 3) : null,
      provisionalOrders: scored.length ? round(scored.filter((r) => r.provisional).length / scored.length, 3) : null,
      meanConfidence: round(mean(obs.map((e) => e.confidence)), 3),
      frameworkEventsUsed: `${used.size} of ${run.framework.events.length}`,
    };
    K.coverage = { status: status('coverage', metrics), metrics, lowByCode: [...codes.entries()].sort((a, b) => b[1] - a[1]).map(([code, n]) => ({ code, n })), unusedEvents: run.framework.events.filter((e) => !used.has(e.code)).map((e) => e.code) };
  }

  // 6 calibration
  {
    const prov = scored.filter((r) => r.provisional);
    const conf = scored.filter((r) => !r.provisional);
    const gap = prov.length && conf.length ? mean(prov.map((r) => Math.abs(r.diff))) - mean(conf.map((r) => Math.abs(r.diff))) : null;
    const metrics = { maeGap: round(gap), maeProvisional: round(mean(prov.map((r) => Math.abs(r.diff)))), maeConfident: round(mean(conf.map((r) => Math.abs(r.diff)))), confidenceErrorCorrelation: round(spearman(scored.map((r) => r.confidence), scored.map((r) => Math.abs(r.diff))), 2) };
    K.calibration = { status: gap == null ? 'na' : status('calibration', metrics), metrics, note: gap == null ? 'Needs some orders with and some without low-confidence events.' : '' };
  }

  // 7 grounding
  {
    const obs = ok.flatMap((r) => r.events);
    const flagged = obs.filter((e) => e.validation?.length);
    const metrics = { events: obs.length, groundedShare: obs.length ? round(1 - flagged.length / obs.length, 3) : null, droppedRefs: obs.filter((e) => e.validation?.some((v) => /change refs/.test(v))).length, unknownCodes: obs.filter((e) => e.validation?.some((v) => /not in framework/.test(v))).length, ungrounded: obs.filter((e) => e.validation?.some((v) => /not grounded/.test(v))).length };
    K.grounding = { status: status('grounding', metrics), metrics, examples: flagged.slice(0, 5).map((e) => ({ summary: e.summary, notes: e.validation })) };
  }

  // 8 drift against a baseline run
  if (baseline) {
    const b = new Map(caseRows(baseline).map((r) => [r.caseId, r]));
    const pairs = scored.filter((r) => b.get(r.caseId)?.score != null).map((r) => ({ caseId: r.caseId, from: b.get(r.caseId).score, to: r.score, delta: round(r.score - b.get(r.caseId).score), expected: r.expectedScore, fromWithin: b.get(r.caseId).within, toWithin: r.within }));
    const sameFramework = baseline.framework?.version === run.framework.version && JSON.stringify(baseline.framework?.events) === JSON.stringify(run.framework.events);
    const bg = computeReport(baseline, { thresholds: T }).kpis.golden.metrics;
    const metrics = {
      baseline: baseline.name, matched: pairs.length, meanAbsDelta: round(mean(pairs.map((p) => Math.abs(p.delta)))), meanDelta: round(mean(pairs.map((p) => p.delta))),
      p95AbsDelta: round(quantile(pairs.map((p) => Math.abs(p.delta)), 0.95)),
      withinToleranceChange: bg.withinTolerance != null && K.golden.metrics.withinTolerance != null ? round(K.golden.metrics.withinTolerance - bg.withinTolerance, 3) : null,
      maeChange: bg.mae != null && K.golden.metrics.mae != null ? round(K.golden.metrics.mae - bg.mae) : null,
      fixed: pairs.filter((p) => !p.fromWithin && p.toWithin).length, broken: pairs.filter((p) => p.fromWithin && !p.toWithin).length,
      sameFramework,
    };
    // with the same framework, movement is model drift and is graded; with a new version it is the point
    K.drift = { status: sameFramework ? status('drift', metrics) : 'info', metrics, moves: [...pairs].sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta)).slice(0, 10) };
  } else K.drift = { status: 'na', metrics: {}, note: 'Choose a baseline run to compare with (for example the same golden set scored with the previous framework version).' };

  // 9 operations
  {
    const cost = usageCost(run.records, run.model);
    const ms = run.records.map((r) => r.ms).filter(Number.isFinite);
    const metrics = { calls: run.records.length, failed: run.records.length - ok.length, failedShare: run.records.length ? round((run.records.length - ok.length) / run.records.length, 3) : null, p50Seconds: round((quantile(ms, 0.5) ?? 0) / 1000), p95Seconds: round((quantile(ms, 0.95) ?? 0) / 1000), inputTokens: cost.inputTokens, outputTokens: cost.outputTokens, usd: cost.usd, usdPer1000Orders: cost.usd != null && scored.length ? round((cost.usd / (run.records.length || 1)) * 1000, 2) : null };
    K.operations = { status: run.reweightedFrom ? 'na' : status('operations', metrics), metrics, errors: run.records.filter((r) => !r.ok).slice(0, 5).map((r) => `${r.caseId} (trial ${r.trial}): ${r.error}`), note: run.reweightedFrom ? 'Re-weighted run: no model calls were made.' : '' };
  }

  for (const id of disabled) delete K[id];
  const verdict = ['golden', 'accuracy'].some((k) => K[k]?.status === 'fail') ? 'not-ready' : Object.values(K).some((k) => k.status === 'fail' || k.status === 'warn') ? 'with-care' : 'ready';
  return { kpis: K, rows, verdict, findings: findings(K, rows, run) };
}

/** Plain-language findings, problems first. */
export function findings(K, rows, run) {
  const F = [];
  const pc = (x) => `${Math.round(x * 100)}%`;
  const g = K.golden?.metrics;
  if (g?.scored) {
    const misses = rows.filter((r) => r.within === false);
    F.push({ kind: K.golden.status, text: `${pc(g.withinTolerance)} of golden orders scored within tolerance of the agreed score (average miss ${g.mae} points, ${g.bias > 0 ? `scores run ${g.bias} high` : g.bias < 0 ? `scores run ${-g.bias} low` : 'no bias'}).${misses.length ? ` Misses: ${misses.slice(0, 6).map((r) => `${r.caseId} ${r.diff > 0 ? '+' : ''}${r.diff}`).join(', ')}${misses.length > 6 ? '…' : ''}.` : ''}` });
    const hint = K.golden.eventDiagnostics.find((d) => /weighted too/.test(d.hint));
    if (hint) F.push({ kind: 'warn', text: `${hint.name} (${hint.code}, ${hint.points} points) appears in ${hint.cases} golden orders with an average error of ${hint.bias > 0 ? '+' : ''}${hint.bias}. ${hint.hint} Try a change in a draft and re-weight this run to see the effect before approving.` });
  }
  const a = K.accuracy;
  if (a?.metrics.balancedAccuracy != null) F.push({ kind: a.status, text: `At the ${a.metrics.threshold} threshold the score catches ${a.metrics.tp} of ${a.metrics.tp + a.metrics.fn} bad experiences and wrongly flags ${a.metrics.fp} of ${a.metrics.fp + a.metrics.tn} good ones.` });
  const c = K.coverage;
  if (c?.metrics.events) F.push({ kind: c.status, text: `${pc(c.metrics.confidentShare)} of classified events were confident. ${c.lowByCode.length ? `Most low-confidence: ${c.lowByCode.slice(0, 3).map((x) => `${x.code} (${x.n})`).join(', ')}. Send them to the learning loop to improve the framework.` : ''}` });
  const r = K.repeatability;
  if (r?.metrics.meanSd != null) F.push({ kind: r.status, text: `Classified again, an order's score moves by ${r.metrics.meanSd} points on average (SD) and ${pc(r.metrics.eventAgreement)} of its events stay the same.` });
  const cal = K.calibration;
  if (cal?.metrics.maeGap != null) F.push({ kind: cal.status, text: cal.metrics.maeGap >= 0 ? `Confidence is informative: orders with low-confidence events miss by ${cal.metrics.maeProvisional} points on average, against ${cal.metrics.maeConfident} for the rest.` : `Confidence is not informative yet: orders the classifier was sure about miss by more (${cal.metrics.maeConfident} points) than those it flagged (${cal.metrics.maeProvisional}). Errors come from the weights, not from classification.` });
  const d = K.drift;
  if (d?.metrics.matched) F.push({ kind: d.status === 'info' ? (d.metrics.withinToleranceChange < 0 ? 'warn' : 'pass') : d.status, text: `Against ${d.metrics.baseline}: scores moved ${d.metrics.meanAbsDelta} points on average; ${d.metrics.fixed} order(s) now within tolerance that were not, ${d.metrics.broken} the other way${d.metrics.withinToleranceChange != null ? ` (within tolerance ${d.metrics.withinToleranceChange >= 0 ? '+' : ''}${Math.round(d.metrics.withinToleranceChange * 100)} points)` : ''}.` });
  const o = K.operations;
  if (o?.metrics.failed) F.push({ kind: o.status, text: `${o.metrics.failed} of ${o.metrics.calls} calls failed. ${o.errors[0] || ''}` });
  if (run.status === 'cancelled') F.push({ kind: 'warn', text: 'The run was cancelled: the KPIs cover only the orders scored before that.' });
  const rank = { fail: 0, warn: 1, info: 2, pass: 3, na: 4 };
  return F.sort((x, y) => rank[x.kind] - rank[y.kind]);
}

export const VERDICTS = {
  'not-ready': 'Not ready to rely on yet',
  'with-care': 'Usable with care',
  ready: 'Ready to use',
};

/** A short Markdown summary of a report, for sharing. */
export function summaryMarkdown(run, report) {
  const lines = [`# Evaluation: ${run.name}`, '', `Golden set **${run.goldenSet.name}** (${run.goldenSet.cases.length} cases) · framework v${run.framework.version} (${run.framework.status}) · ${run.engine} · ${run.trials} trial(s) · ${run.createdAt}`, '', `**Verdict: ${VERDICTS[report.verdict]}**`, '', '## Findings', ...report.findings.map((f) => `- [${f.kind}] ${f.text}`), '', '## KPIs', '| KPI | Status | Main metric |', '|---|---|---|'];
  for (const def of KPI_DEFS) {
    const k = report.kpis[def.id];
    if (!k) continue;
    const t = DEFAULT_THRESHOLDS[def.id];
    lines.push(`| ${def.name} | ${k.status} | ${t.metric} = ${k.metrics[t.metric] ?? '—'} |`);
  }
  lines.push('', '## Cases', '| Case | Scenario | Agreed | Score | Diff | Within |', '|---|---|---|---|---|---|');
  for (const r of report.rows) lines.push(`| ${r.caseId} | ${r.scenarioName || r.scenarioId} | ${r.expectedScore} | ${r.score ?? '—'} | ${r.diff ?? '—'} | ${r.within == null ? '—' : r.within ? 'yes' : 'no'} |`);
  return lines.join('\n');
}
