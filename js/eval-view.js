// The Evaluation tab: golden data set, runs against any framework version (including a draft),
// KPI report with findings, re-weighting without model calls, and a hand-off of low-confidence
// events to the learning loop.

import { parseGolden, goldenDoc, goldenTemplate, estimateRun, runEvaluation, reweightRun, computeReport, summaryMarkdown, KPI_DEFS, DEFAULT_THRESHOLDS, VERDICTS, DEFAULT_TOLERANCE } from './evaluation.js';
import { orderFormatProblem, orderIdOf } from './orders.js';
import { queueItemsFromResult, mergeQueue, openItems } from './learning.js';
import { engineLabel } from './llm.js';

const LS = { golden: 'oes2.golden', runs: 'oes2.evalRuns', thresholds: 'oes2.evalThresholds', disabled: 'oes2.evalDisabled' };
const MAX_RUNS = 15;
const DOT = '#257de0'; // validated categorical slot 1 (dataviz default palette)

const STATUS = { pass: ['✓', 'Pass'], warn: ['!', 'Warn'], fail: ['✕', 'Fail'], info: ['i', 'Info'], na: ['–', 'n/a'] };
const pct = (x) => (x == null ? '—' : `${Math.round(x * 1000) / 10}%`);
const fmt = (v) => (v == null || v === '' ? '—' : typeof v === 'number' ? String(v) : v);

export function createEvalView(ctx) {
  const { esc, read, write, toast, download } = ctx;
  let golden = loadGolden();
  let runs = read(LS.runs) || [];
  let thresholds = { ...DEFAULT_THRESHOLDS, ...(read(LS.thresholds) || {}) };
  let disabled = read(LS.disabled) || [];
  let selectedRunId = runs[0]?.id || null;
  let baselineId = null;
  let reweightKey = '';
  let config = { version: 'active', trials: 1, limit: 0, concurrency: 2, confirm: false };
  let running = null; // { done, total, signal }
  const liveResults = new Map(); // runId -> { caseId: full result } for the learning loop

  function loadGolden() {
    const g = read(LS.golden);
    return g && Array.isArray(g.cases) ? g : null;
  }
  function saveGolden() { if (golden && !write(LS.golden, golden)) toast('The golden set is too large to keep in browser storage. It stays loaded until you reload the page.', 'error'); }
  function saveRuns() {
    runs = runs.slice(0, MAX_RUNS);
    while (runs.length && !write(LS.runs, runs)) runs.pop();
  }

  const versions = () => {
    const s = ctx.getState();
    const list = [...s.frameworks].sort((a, b) => b.version - a.version).map((f) => ({ key: `v${f.version}`, fw: f, label: `v${f.version} · ${f.status}` }));
    if (s.draft) list.unshift({ key: 'draft', fw: s.draft, label: `v${s.draft.version} · draft (not approved yet)` });
    return list;
  };
  const chosenFramework = () => {
    const s = ctx.getState();
    if (config.version === 'active') return ctx.active();
    if (config.version === 'draft') return s.draft;
    return s.frameworks.find((f) => `v${f.version}` === config.version) || null;
  };
  const runnable = () => (golden?.cases || []).filter((c) => Number.isFinite(c.expectedScore));
  const selectedCases = () => (config.limit > 0 ? runnable().slice(0, config.limit) : runnable());

  // ---------------------------------------------------------------- golden-set loading

  async function loadGoldenFiles(files) {
    const items = await ctx.readFiles(files);
    const orders = new Map();
    let doc = null;
    let docName = '';
    for (const it of items) {
      if (Array.isArray(it.data?.cases) || (Array.isArray(it.data) && it.data[0]?.expectedScore !== undefined)) { doc = it.data; docName = it.name; } else if (!orderFormatProblem(it.data)) orders.set(it.name, it.data);
    }
    if (!doc) { toast('None of these files is a golden set (a JSON file with a "cases" list). Download the template to see the format.', 'error'); return; }
    setGolden(doc, { files: orders, fileName: docName });
  }

  function setGolden(doc, opts = {}) {
    try {
      const g = parseGolden(doc, opts);
      golden = { name: g.name, description: g.description, tolerance: g.tolerance, cases: g.cases };
      saveGolden();
      const msgs = [`${g.cases.length} golden case${g.cases.length === 1 ? '' : 's'} loaded from ${g.name}.`, ...g.notes, ...(g.errors.length ? [`Skipped:\n${g.errors.join('\n')}`] : [])];
      toast(msgs.join('\n'), g.errors.length && !g.cases.length ? 'error' : '');
    } catch (e) { toast(e.message, 'error'); }
    ctx.render();
  }

  function buildFromScored() {
    const entries = ctx.scoreEntries().filter((x) => x.entry);
    if (!entries.length) { toast('Load orders on the Score page first.', 'error'); return; }
    golden = {
      name: 'Golden set (draft from scored orders)',
      description: 'Agreed scores start from the scores the framework gave. Review and correct each one with the team.',
      tolerance: DEFAULT_TOLERANCE,
      cases: entries.map((x) => ({ caseId: x.orderId, scenarioId: '', scenarioName: '', expectedScore: x.result ? Math.round(x.result.score) : NaN, tolerance: DEFAULT_TOLERANCE, label: '', labelDerived: true, notes: '', order: x.entry.history })),
    };
    saveGolden();
    toast(`Golden set started from ${entries.length} orders. The agreed scores are the current scores: correct them before you rely on the evaluation.`);
    ctx.render();
  }

  // ---------------------------------------------------------------- run

  async function startRun() {
    const fw = chosenFramework();
    if (!fw) { toast('Choose a framework version.', 'error'); return; }
    const cases = selectedCases();
    const settings = ctx.settingsFor('classifier');
    const signal = { aborted: false };
    running = { done: 0, total: cases.length * config.trials, signal };
    ctx.render();
    try {
      const { run, results } = await runEvaluation(settings, fw, { ...golden, cases }, {
        trials: config.trials, cases, concurrency: config.concurrency, signal,
        onProgress: ({ done, total }) => { running = { ...running, done, total }; ctx.setBusy(`Evaluating: ${done} of ${total} calls`); },
      });
      runs.unshift(run);
      liveResults.set(run.id, results);
      saveRuns();
      selectedRunId = run.id;
      config.confirm = false;
      toast(`Run finished${run.status === 'cancelled' ? ' (cancelled)' : ''}: ${run.records.filter((r) => r.ok).length} of ${run.records.length} calls succeeded.`);
    } catch (e) { toast(e.message, 'error'); }
    running = null;
    ctx.setBusy(null);
    ctx.render();
  }

  // ---------------------------------------------------------------- render: golden set

  function goldenCard() {
    const last = runs.find((r) => r.id === selectedRunId);
    const lastRows = last ? new Map(computeReport(last).rows.map((r) => [r.caseId, r])) : new Map();
    const missing = (golden?.cases || []).filter((c) => !Number.isFinite(c.expectedScore)).length;
    return `<div class="card">
      <h2>1. Golden data set</h2>
      <p class="muted small">Orders with the score the team agreed each should get. Same file format as Approach 1, so existing golden sets load unchanged. The agreed scores and notes are never shown to the models.</p>
      <div class="drop" data-drop="golden">
        <button data-action="ev-upload">Upload golden set (JSON)</button>
        <button data-action="ev-sample">Try the sample golden set</button>
        <button data-action="ev-template" class="ghost">Download template</button>
        <button data-action="ev-build" class="ghost" title="Start a golden set from the orders on the Score page">Build from scored orders</button>
        <div class="small" style="margin-top:6px">Select the order files too when the cases name a "file".</div>
      </div>
      ${golden ? `
        <div class="row" style="margin:10px 0"><b>${esc(golden.name)}</b><span class="muted small">${golden.cases.length} cases · default tolerance ±${golden.tolerance}</span><span class="spacer"></span>
          <button class="ghost" data-action="ev-download-golden">Download as golden set</button><button class="ghost danger" data-action="ev-clear-golden">Remove</button></div>
        ${golden.description ? `<p class="small muted">${esc(golden.description)}</p>` : ''}
        ${missing ? `<p class="problems">${missing} case(s) have no agreed score yet and are left out of runs.</p>` : ''}
        <table><thead><tr><th>Case</th><th>Scenario</th><th>Label</th><th class="num">Agreed</th><th class="num">±</th>${last ? '<th class="num">Last score</th>' : ''}</tr></thead><tbody>
        ${golden.cases.map((c, i) => { const r = lastRows.get(c.caseId); return `<tr><td><b>${esc(c.caseId)}</b>${c.notes ? `<br><span class="small muted">${esc(c.notes)}</span>` : ''}</td>
          <td class="small">${esc(c.scenarioName || c.scenarioId || '—')}</td>
          <td class="small">${esc(c.labelDerived ? `${Number.isFinite(c.expectedScore) && c.expectedScore < 70 ? 'FAILURE' : 'CONTROL'} (from score)` : c.label)}</td>
          <td class="num"><input type="number" min="0" max="100" step="1" value="${Number.isFinite(c.expectedScore) ? c.expectedScore : ''}" data-ev-edit="expectedScore" data-i="${i}" style="width:70px;text-align:right" aria-label="Agreed score for ${esc(c.caseId)}"></td>
          <td class="num"><input type="number" min="0" max="50" step="1" value="${c.tolerance}" data-ev-edit="tolerance" data-i="${i}" style="width:56px;text-align:right" aria-label="Tolerance for ${esc(c.caseId)}"></td>
          ${last ? `<td class="num">${r?.score ?? '—'}${r?.diff != null ? `<span class="was">${r.diff > 0 ? '+' : ''}${r.diff}</span>` : ''}</td>` : ''}</tr>`; }).join('')}
        </tbody></table>` : '<p class="empty">No golden set loaded.</p>'}
    </div>`;
  }

  // ---------------------------------------------------------------- render: run setup

  function runCard() {
    const fw = chosenFramework();
    const cases = golden ? selectedCases() : [];
    const settings = ctx.settingsFor('classifier');
    const est = fw && cases.length ? estimateRun(fw, cases, { trials: config.trials, model: settings.model }) : null;
    const ready = ctx.ready('classifier');
    const canRun = !running && fw && cases.length && ready && config.confirm;
    return `<div class="card">
      <h2>2. Run</h2>
      <div class="grid2">
        <label>Framework version <select data-ev-config="version">
          <option value="active" ${config.version === 'active' ? 'selected' : ''}>Active${ctx.active() ? ` (v${ctx.active().version})` : ' (none approved)'}</option>
          ${versions().map((v) => `<option value="${v.key}" ${config.version === v.key ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}
        </select></label>
        <label>Classification model <input value="${esc(engineLabel(settings))}" disabled></label>
        <label>Runs per order (repeatability) <select data-ev-config="trials">${[1, 2, 3, 5].map((n) => `<option ${config.trials === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label>Orders <select data-ev-config="limit"><option value="0">All ${runnable().length}</option>${[3, 5, 10, 20, 50].filter((n) => n < runnable().length).map((n) => `<option value="${n}" ${config.limit === n ? 'selected' : ''}>First ${n}</option>`).join('')}</select></label>
        <label>Parallel calls <select data-ev-config="concurrency">${[1, 2, 3, 4].map((n) => `<option ${config.concurrency === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      </div>
      ${config.version === 'draft' ? '<p class="small">Evaluating the draft shows whether it beats the active version <b>before</b> you approve it. Its low-confidence events are not sent to the learning loop.</p>' : ''}
      ${est ? `<p class="small" style="margin-top:10px"><b>Plan:</b> ${est.calls} model call${est.calls === 1 ? '' : 's'}, about ${est.inputTokens.toLocaleString()} input and ${est.outputTokens.toLocaleString()} output tokens${est.usd != null ? `, roughly <b>$${est.usd}</b> at list price` : ' (no list price for this provider)'}.</p>
        <label class="row small" style="flex-direction:row;color:var(--ink)"><input type="checkbox" data-ev-config="confirm" ${config.confirm ? 'checked' : ''} style="width:auto"> Make ${est.calls} call${est.calls === 1 ? '' : 's'}${est.usd != null ? ` (about $${est.usd})` : ''}</label>` : `<p class="small muted">${!golden ? 'Load a golden set.' : !fw ? 'Approve a framework, or choose a draft.' : 'No cases with an agreed score.'}</p>`}
      ${!ready ? '<p class="small">Add an API key for the classification model in Settings.</p>' : ''}
      <div class="row" style="margin-top:8px">
        <button class="llm" data-action="ev-run" ${canRun ? '' : 'disabled'}>Run evaluation</button>
        ${running ? `<button class="danger" data-action="ev-cancel">Cancel (keeps what was scored)</button><span class="small">${running.done} of ${running.total}</span>` : ''}
      </div>
    </div>`;
  }

  // ---------------------------------------------------------------- render: runs list

  function runsCard() {
    return `<div class="card">
      <h2>Runs</h2>
      ${runs.length ? `<ul class="list">${runs.map((r) => { const g = computeReport(r).kpis.golden.metrics; return `<li class="clickable ${r.id === selectedRunId ? 'sel' : ''}" data-action="ev-select" data-id="${r.id}">
        <span class="grow"><b>${esc(r.name)}</b><br><span class="muted small">${esc(r.goldenSet.name)} · v${r.framework.version} ${esc(r.framework.status)} · ${r.trials} trial(s)${r.reweightedFrom ? ' · re-weighted' : ''}${r.status === 'cancelled' ? ' · cancelled' : ''}</span></span>
        <span class="small" title="within tolerance">${pct(g.withinTolerance)}</span></li>`; }).join('')}</ul>` : '<p class="empty">No runs yet.</p>'}
      <div class="row"><button class="ghost" data-action="ev-import-run">Import run JSON</button></div>
    </div>`;
  }

  // ---------------------------------------------------------------- render: report

  const badge = (status) => `<span class="status status-${status}"><b aria-hidden="true">${STATUS[status][0]}</b> ${STATUS[status][1]}</span>`;

  function kpiMetrics(id, k) {
    const m = k.metrics;
    const L = {
      golden: [['Within tolerance', pct(m.withinTolerance)], ['Average miss', fmt(m.mae)], ['Bias', fmt(m.bias)], ['Largest miss', m.largestMiss ? `${m.largestMiss.caseId} (${m.largestMiss.diff > 0 ? '+' : ''}${m.largestMiss.diff})` : '—'], ['Band agreement', pct(m.bandAgreement)], ['Every trial within', pct(m.allTrialsWithin)]],
      accuracy: [['Balanced accuracy', pct(m.balancedAccuracy)], ['Bad caught (recall)', pct(m.recall)], ['Good kept (specificity)', pct(m.specificity)], ['Confusion', `TP ${m.tp} · FN ${m.fn} · TN ${m.tn} · FP ${m.fp}`]],
      discrimination: [['ROC AUC', fmt(m.auc)], ['Mean gap good − bad', fmt(m.meanGap)]],
      repeatability: [['Mean SD', fmt(m.meanSd)], ['Same events across runs', pct(m.eventAgreement)], ['Identical scores', pct(m.identicalShare)], ['Band flips', pct(m.bandFlips)]],
      coverage: [['Confident events', pct(m.confidentShare)], ['No matching event', pct(m.unmappedShare)], ['Provisional orders', pct(m.provisionalOrders)], ['Events used', fmt(m.frameworkEventsUsed)]],
      calibration: [['Miss gap (flagged − confident)', fmt(m.maeGap)], ['Miss, flagged orders', fmt(m.maeProvisional)], ['Miss, confident orders', fmt(m.maeConfident)], ['Confidence vs error (ρ)', fmt(m.confidenceErrorCorrelation)]],
      grounding: [['Grounded events', pct(m.groundedShare)], ['Dropped refs', fmt(m.droppedRefs)], ['Unknown codes', fmt(m.unknownCodes)]],
      drift: m.matched ? [['Mean |Δ|', fmt(m.meanAbsDelta)], ['Mean Δ', fmt(m.meanDelta)], ['Within tolerance change', m.withinToleranceChange == null ? '—' : `${m.withinToleranceChange >= 0 ? '+' : ''}${Math.round(m.withinToleranceChange * 1000) / 10} pts`], ['Fixed / broken', `${m.fixed} / ${m.broken}`]] : [],
      operations: [['Failed calls', `${fmt(m.failed)} of ${fmt(m.calls)}`], ['Latency p50 / p95', `${fmt(m.p50Seconds)} s / ${fmt(m.p95Seconds)} s`], ['Tokens in / out', `${(m.inputTokens || 0).toLocaleString()} / ${(m.outputTokens || 0).toLocaleString()}`], ['Cost', m.usd != null ? `$${m.usd}` : '—']],
    }[id] || [];
    return `<dl class="kv">${L.map(([a, b]) => `<dt>${esc(a)}</dt><dd>${esc(b)}</dd>`).join('')}</dl>`;
  }

  function chart(rows, tol) {
    const pts = rows.filter((r) => r.score != null);
    if (!pts.length) return '';
    const W = 460, H = 340, P = { l: 44, r: 14, t: 12, b: 40 };
    const x = (v) => P.l + (v / 100) * (W - P.l - P.r);
    const y = (v) => H - P.b - (v / 100) * (H - P.t - P.b);
    const grid = [0, 25, 50, 75, 100];
    const band = `M${x(0)},${y(tol)} L${x(100 - tol)},${y(100)} L${x(100)},${y(100)} L${x(100)},${y(100 - tol)} L${x(tol)},${y(0)} L${x(0)},${y(0)} Z`;
    // label misses, skipping a label that would sit on top of one already placed
    const placed = [];
    const labelled = new Set();
    for (const r of [...pts].filter((r) => !r.within).sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))) {
      const px = x(r.expectedScore), py = y(r.score);
      if (placed.some(([qx, qy]) => Math.abs(qx - px) < 56 && Math.abs(qy - py) < 14)) continue;
      placed.push([px, py]);
      labelled.add(r.caseId);
    }
    return `<figure class="chart" style="margin:0;max-width:540px">
      <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Scored against agreed score for each golden case">
        ${grid.map((g) => `<line x1="${x(0)}" x2="${x(100)}" y1="${y(g)}" y2="${y(g)}" stroke="#e8edf0"/><text x="${P.l - 6}" y="${y(g) + 4}" text-anchor="end" font-size="11" fill="#5f6f76">${g}</text><text x="${x(g)}" y="${H - P.b + 16}" text-anchor="middle" font-size="11" fill="#5f6f76">${g}</text>`).join('')}
        <path d="${band}" fill="#e6ecef" opacity="0.8"/>
        <line x1="${x(0)}" y1="${y(0)}" x2="${x(100)}" y2="${y(100)}" stroke="#9aa8ae" stroke-dasharray="4 3"/>
        <text x="${(x(0) + x(100)) / 2}" y="${H - 6}" text-anchor="middle" font-size="12" fill="#17262d">Agreed score</text>
        <text transform="translate(12 ${(y(0) + y(100)) / 2}) rotate(-90)" text-anchor="middle" font-size="12" fill="#17262d">Scored</text>
        ${pts.map((r) => `<g class="pt" data-tip="${esc(`${r.caseId}${r.scenarioName ? ` · ${r.scenarioName}` : ''}\nAgreed ${r.expectedScore} ± ${r.tolerance} · scored ${r.score}${r.scores.length > 1 ? ` (${r.scores.join(', ')})` : ''}\n${r.within ? 'Within tolerance' : `Off by ${r.diff > 0 ? '+' : ''}${r.diff}`}`)}">
          <circle cx="${x(r.expectedScore)}" cy="${y(r.score)}" r="11" fill="transparent"/>
          <circle cx="${x(r.expectedScore)}" cy="${y(r.score)}" r="5" fill="${r.within ? DOT : '#fff'}" stroke="${r.within ? '#fff' : DOT}" stroke-width="2"/>
          ${!labelled.has(r.caseId) ? '' : `<text x="${x(r.expectedScore) + 8}" y="${y(r.score) - 7}" font-size="11" fill="#17262d">${esc(r.caseId)}</text>`}
        </g>`).join('')}
      </svg>
      <figcaption class="small muted">Each dot is a golden case. Filled: within tolerance. Hollow: outside (labelled where there is room). Dashed line: scored = agreed; shaded band: ±${tol} points. Hover a dot for details; the table below has every value.</figcaption>
    </figure>`;
  }

  function reportCard(run) {
    const baseline = runs.find((r) => r.id === baselineId && r.id !== run.id) || null;
    const rep = computeReport(run, { baseline, thresholds, disabled });
    const k = rep.kpis;
    const live = liveResults.get(run.id);
    const act = ctx.active();
    const lowLive = live ? Object.values(live).reduce((n, r) => n + r.events.filter((e) => e.lowConfidence).length, 0) : 0;
    const canQueue = live && act && run.framework.version === act.version && run.framework.status === 'approved' && lowLive;
    return `<div class="card">
      <div class="row"><h2 style="margin:0">3. Report</h2><span class="verdict verdict-${rep.verdict}">${esc(VERDICTS[rep.verdict])}</span><span class="spacer"></span>
        <button class="ghost" data-action="ev-download-run">Run JSON</button>
        <button class="ghost" data-action="ev-download-md">Summary (Markdown)</button>
        <button class="ghost danger" data-action="ev-delete-run">Delete</button></div>
      <p class="small muted">${esc(run.name)} · golden set ${esc(run.goldenSet.name)} (${run.goldenSet.cases.length} cases) · framework v${run.framework.version} (${esc(run.framework.status)}) · ${esc(run.engine)} · ${run.trials} trial(s) · ${new Date(run.createdAt).toLocaleString()}${run.reweightedFrom ? ` · re-weighted from a v${run.reweightedFrom.frameworkVersion} run, no model calls` : ''}</p>
      <div class="row" style="margin:8px 0">
        <label style="flex-direction:row;align-items:center;gap:6px">Baseline <select data-ev-baseline style="width:auto"><option value="">none</option>${runs.filter((r) => r.id !== run.id).map((r) => `<option value="${r.id}" ${r.id === baselineId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>
        <label style="flex-direction:row;align-items:center;gap:6px" title="Apply another version's points to this run's classifications. Free: no model calls. Events that only exist in the other version need a real run.">Re-weight with <select data-ev-reweight style="width:auto"><option value="">choose a version…</option>${versions().filter((v) => v.fw !== run.framework).map((v) => `<option value="${v.key}" ${reweightKey === v.key ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select></label>
        <button data-action="ev-reweight" ${reweightKey ? '' : 'disabled'}>Re-weight (free)</button>
        ${canQueue ? `<button class="llm" data-action="ev-queue">Send ${lowLive} low-confidence event${lowLive === 1 ? '' : 's'} to the learning loop</button>` : ''}
      </div>
      <h3>Findings</h3>
      <ul class="findings">${rep.findings.map((f) => `<li>${badge(f.kind)} ${esc(f.text)}</li>`).join('')}</ul>
      <div class="kpi-grid">${KPI_DEFS.filter((d) => k[d.id]).map((d) => `<div class="kpi kpi-${k[d.id].status}">
        <div class="row"><b>${esc(d.name)}</b><span class="spacer"></span>${badge(k[d.id].status)}</div>
        <p class="small muted">${esc(d.question)}</p>
        ${kpiMetrics(d.id, k[d.id])}
        ${k[d.id].note ? `<p class="small muted">${esc(k[d.id].note)}</p>` : ''}
      </div>`).join('')}</div>
      <div class="cols" style="margin-top:12px">
        <div>${chart(rep.rows, run.goldenSet.tolerance ?? DEFAULT_TOLERANCE)}</div>
        <div>
          <h3 style="margin-top:0">By scenario</h3>
          <table><thead><tr><th>Scenario</th><th class="num">Cases</th><th class="num">Within</th><th class="num">Avg miss</th><th class="num">Bias</th></tr></thead><tbody>
          ${k.golden.scenarios.map((s) => `<tr><td>${esc(s.scenarioName || s.scenarioId)}</td><td class="num">${s.cases}</td><td class="num">${pct(s.within)}</td><td class="num">${s.mae}</td><td class="num">${s.bias > 0 ? '+' : ''}${s.bias}</td></tr>`).join('')}
          </tbody></table>
        </div>
      </div>
      <h3>Cases</h3>
      <table><thead><tr><th>Case</th><th>Scenario</th><th class="num">Agreed</th><th class="num">Scored</th><th class="num">Diff</th><th>Within ±</th><th>Band</th><th class="num">Confidence</th><th class="num">Low-conf.</th><th>Framework events</th></tr></thead><tbody>
      ${rep.rows.map((r) => `<tr class="${r.within === false ? 'low' : ''}"><td><b>${esc(r.caseId)}</b></td><td class="small">${esc(r.scenarioName || r.scenarioId || '—')}</td>
        <td class="num">${r.expectedScore}</td><td class="num">${r.score ?? '—'}${r.scores.length > 1 ? `<span class="was">${r.scores.join(', ')}</span>` : ''}</td>
        <td class="num">${r.diff == null ? '—' : `${r.diff > 0 ? '+' : ''}${r.diff}`}</td><td>${r.within == null ? '—' : r.within ? '✓ yes' : `✕ no (±${r.tolerance})`}</td>
        <td class="small">${esc(r.band || '—')}${r.band && r.band !== r.expectedBand ? `<span class="was">agreed ${esc(r.expectedBand)}</span>` : ''}</td>
        <td class="num">${pct(r.confidence)}</td><td class="num">${r.lowConfidenceCount ?? '—'}</td>
        <td class="small">${r.codes.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}${r.failed ? `<br><span class="pts-neg">${r.failed} failed call(s)</span>` : ''}</td></tr>`).join('')}
      </tbody></table>
      ${k.golden.eventDiagnostics.length ? `<h3>Event weight diagnostics</h3>
      <p class="small muted">For each framework event: the average error of the golden orders it appears in. A consistent positive error means scores run high where it appears (its points may be too lenient); negative, too harsh. Try a change in a draft and use <b>Re-weight</b> to see the effect without model calls.</p>
      <table><thead><tr><th>Event</th><th class="num">Points</th><th class="num">Orders</th><th class="num">Misses</th><th class="num">Avg error</th><th>Hint</th></tr></thead><tbody>
      ${k.golden.eventDiagnostics.map((d) => `<tr><td>${esc(d.name)} <code>${esc(d.code)}</code></td><td class="num">${d.points ?? '—'}</td><td class="num">${d.cases}</td><td class="num">${d.misses}</td><td class="num">${d.bias > 0 ? '+' : ''}${d.bias}</td><td class="small">${esc(d.hint)}</td></tr>`).join('')}
      </tbody></table>` : ''}
      ${k.coverage?.lowByCode?.length ? `<h3>Low-confidence events by framework event</h3><p class="small">${k.coverage.lowByCode.map((x) => `<span class="chip">${esc(x.code)} × ${x.n}</span>`).join(' ')}</p>` : ''}
      ${k.coverage?.unusedEvents?.length ? `<p class="small muted">Framework events never used in this golden set: ${k.coverage.unusedEvents.map(esc).join(', ')}. The golden set may not cover those scenarios.</p>` : ''}
      ${k.drift?.moves?.length ? `<h3>Largest moves against the baseline</h3><table><thead><tr><th>Case</th><th class="num">Agreed</th><th class="num">Baseline</th><th class="num">This run</th><th class="num">Δ</th></tr></thead><tbody>${k.drift.moves.map((m) => `<tr><td>${esc(m.caseId)}</td><td class="num">${m.expected}</td><td class="num">${m.from}</td><td class="num">${m.to}</td><td class="num">${m.delta > 0 ? '+' : ''}${m.delta}</td></tr>`).join('')}</tbody></table>` : ''}
      ${k.grounding?.examples?.length ? `<h3>Grounding problems</h3><ul class="small">${k.grounding.examples.map((e) => `<li>${esc(e.summary)}: ${esc(e.notes.join(' '))}</li>`).join('')}</ul>` : ''}
      ${k.operations?.errors?.length ? `<h3>Failed calls</h3><ul class="small">${k.operations.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
      ${thresholdsPanel()}
      <div class="tip" id="ev-tip" hidden></div>
    </div>`;
  }

  function thresholdsPanel() {
    return `<details style="margin-top:14px"><summary>KPI definitions and thresholds</summary>
      <p class="small muted">Changes apply at once to every report; no re-run needed.</p>
      <table><thead><tr><th>On</th><th>KPI</th><th>Metric</th><th class="num">Pass</th><th class="num">Warn</th><th>Second check</th></tr></thead><tbody>
      ${KPI_DEFS.map((d) => { const t = thresholds[d.id]; return `<tr><td><input type="checkbox" data-ev-kpi-on="${d.id}" ${disabled.includes(d.id) ? '' : 'checked'} style="width:auto"></td><td>${esc(d.name)}</td><td class="small">${esc(t.metric)} (${t.higher ? 'higher' : 'lower'} is better)</td>
        <td class="num"><input type="number" step="any" value="${t.pass}" data-ev-thr="${d.id}" data-field="pass" style="width:72px"></td>
        <td class="num"><input type="number" step="any" value="${t.warn}" data-ev-thr="${d.id}" data-field="warn" style="width:72px"></td>
        <td class="small">${t.also ? `${esc(t.also.metric)}: pass <input type="number" step="any" value="${t.also.pass}" data-ev-thr="${d.id}" data-field="also.pass" style="width:60px"> warn <input type="number" step="any" value="${t.also.warn}" data-ev-thr="${d.id}" data-field="also.warn" style="width:60px">` : '—'}</td></tr>`; }).join('')}
      </tbody></table>
      <button class="ghost" data-action="ev-reset-thresholds">Reset to defaults</button>
    </details>`;
  }

  // ---------------------------------------------------------------- public

  function render(el) {
    const run = runs.find((r) => r.id === selectedRunId);
    el.innerHTML = `<div class="cols">
      <div>${goldenCard()}</div>
      <div>${runCard()}${runsCard()}</div>
    </div>
    ${run ? reportCard(run) : '<div class="card empty">Run an evaluation to see the report: golden-set agreement, verdict accuracy, repeatability, framework coverage, confidence calibration, grounding and cost.</div>'}`;
  }

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.multiple = true;
  let fileMode = 'golden';
  fileInput.addEventListener('change', async () => {
    const files = [...fileInput.files];
    fileInput.value = '';
    if (fileMode === 'golden') return loadGoldenFiles(files);
    for (const it of await ctx.readFiles(files)) {
      if (Array.isArray(it.data?.records) && it.data?.framework && it.data?.goldenSet) { runs.unshift(it.data); selectedRunId = it.data.id; } else toast(`${it.name} is not a run file.`, 'error');
    }
    saveRuns();
    ctx.render();
  });

  const actions = {
    'ev-upload': () => { fileMode = 'golden'; fileInput.click(); },
    'ev-import-run': () => { fileMode = 'run'; fileInput.click(); },
    'ev-sample': async () => { try { setGolden(await (await fetch('golden/sample-golden.json')).json(), { fileName: 'sample-golden.json' }); } catch (e) { toast(e.message, 'error'); } },
    'ev-template': () => download('golden-set-template.json', goldenTemplate()),
    'ev-build': () => buildFromScored(),
    'ev-download-golden': () => download(`${golden.name.replace(/[^\w-]+/g, '-').toLowerCase()}.json`, goldenDoc(golden)),
    'ev-clear-golden': () => { if (confirm('Remove the golden set from this page?')) { golden = null; localStorage.removeItem(LS.golden); ctx.render(); } },
    'ev-run': () => startRun(),
    'ev-cancel': () => { if (running) running.signal.aborted = true; },
    'ev-select': (el) => { selectedRunId = el.dataset.id; ctx.render(); },
    'ev-delete-run': () => { if (!confirm('Delete this run?')) return; runs = runs.filter((r) => r.id !== selectedRunId); if (baselineId === selectedRunId) baselineId = null; selectedRunId = runs[0]?.id || null; saveRuns(); ctx.render(); },
    'ev-download-run': () => { const r = runs.find((x) => x.id === selectedRunId); download(`evaluation-${r.id}.json`, r); },
    'ev-download-md': () => {
      const r = runs.find((x) => x.id === selectedRunId);
      const rep = computeReport(r, { baseline: runs.find((x) => x.id === baselineId && x.id !== r.id) || null, thresholds, disabled });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([summaryMarkdown(r, rep)], { type: 'text/markdown' }));
      a.download = `evaluation-${r.id}.md`;
      a.click();
    },
    'ev-reweight': () => {
      const r = runs.find((x) => x.id === selectedRunId);
      const v = versions().find((x) => x.key === reweightKey);
      if (!r || !v) return;
      const rw = reweightRun(r, v.fw);
      runs.unshift(rw);
      baselineId = r.id;
      selectedRunId = rw.id;
      reweightKey = '';
      saveRuns();
      toast(`Re-weighted with ${v.label}. The original run is now the baseline, so "Change against baseline" shows the effect.`);
      ctx.render();
    },
    'ev-queue': () => {
      const live = liveResults.get(selectedRunId);
      let s = ctx.getState();
      let queue = s.queue;
      for (const [caseId, res] of Object.entries(live)) queue = mergeQueue(queue, `golden:${caseId}`, queueItemsFromResult({ ...res, orderId: `golden:${caseId}` }));
      ctx.commit({ ...s, queue });
      liveResults.delete(selectedRunId);
      toast(`${openItems(queue).length} open low-confidence events are now in the learning loop.`);
      ctx.render();
    },
    'ev-reset-thresholds': () => { thresholds = { ...DEFAULT_THRESHOLDS }; disabled = []; write(LS.thresholds, thresholds); write(LS.disabled, disabled); ctx.render(); },
  };

  function onChange(e) {
    const t = e.target;
    if (t.dataset.evConfig) {
      const k = t.dataset.evConfig;
      config[k] = k === 'confirm' ? t.checked : k === 'version' ? t.value : Number(t.value);
      if (k !== 'confirm') config.confirm = false;
      return true;
    }
    if (t.dataset.evEdit) {
      const c = golden.cases[Number(t.dataset.i)];
      const v = t.value === '' ? NaN : Number(t.value);
      if (t.dataset.evEdit === 'expectedScore') c.expectedScore = Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : NaN;
      else c.tolerance = Number.isFinite(v) && v >= 0 ? v : golden.tolerance;
      saveGolden();
      return true;
    }
    if (t.hasAttribute('data-ev-baseline')) { baselineId = t.value || null; return true; }
    if (t.hasAttribute('data-ev-reweight')) { reweightKey = t.value; return true; }
    if (t.dataset.evKpiOn) { disabled = t.checked ? disabled.filter((x) => x !== t.dataset.evKpiOn) : [...disabled, t.dataset.evKpiOn]; write(LS.disabled, disabled); return true; }
    if (t.dataset.evThr) {
      const id = t.dataset.evThr;
      const v = Number(t.value);
      if (!Number.isFinite(v)) return false;
      const next = JSON.parse(JSON.stringify(thresholds[id]));
      if (t.dataset.field.startsWith('also.')) next.also[t.dataset.field.slice(5)] = v; else next[t.dataset.field] = v;
      thresholds = { ...thresholds, [id]: next };
      write(LS.thresholds, thresholds);
      return true;
    }
    return false;
  }

  // chart tooltip
  function onHover(e) {
    const tip = document.getElementById('ev-tip');
    if (!tip) return;
    const g = e.target.closest?.('.pt');
    if (!g) { tip.hidden = true; return; }
    tip.textContent = g.dataset.tip;
    tip.hidden = false;
    tip.style.left = `${e.pageX + 12}px`;
    tip.style.top = `${e.pageY + 12}px`;
  }

  return { render, actions, onChange, onHover, dropGolden: loadGoldenFiles, isRunning: () => !!running };
}
