// Web app for Approach 2. All state stays in this browser (localStorage); model calls go straight
// from the browser to the provider chosen in Settings.

import { PROVIDERS, DEFAULT_SETTINGS, EFFORTS, isLive, engineLabel, callModel, listModels, migrateSettings } from './llm.js';
import { modelPicker } from './model-picker.js';
import { orderIdOf, extractOrders } from './orders.js';
import { digestOrder, estimateTokens } from './digest.js';
import { diffFrameworks, describeDiff, validateFramework, eventByCode, diffIsEmpty } from './framework.js';
import { restoreNames } from './classifier.js';
import { openItems } from './learning.js';
import { selectForDiscovery, DISCOVERY_BUDGETS, DEFAULT_DISCOVERY_BUDGET } from './discovery.js';
import * as wf from './workflow.js';
import { createEvalView } from './eval-view.js';

// ------------------------------------------------------------------ persistence

const LS = { state: 'oes2.state', settings: 'oes2.settings', historical: 'oes2.historical', toScore: 'oes2.toScore' };
const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
function write(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; }
}

const ROLES = [
  { key: 'discovery', label: 'Discovery LLM', hint: 'Proposes the framework, revises it from your feedback, and evolves it from approved themes.' },
  { key: 'classifier', label: 'Classification LLM', hint: 'Maps each order onto the framework with a confidence per event.' },
  { key: 'cluster', label: 'Theme clustering LLM', hint: 'Finds recurring themes among low-confidence events.' },
];

let state = wf.loadState(read(LS.state));
let historical = read(LS.historical) || []; // [{ name, history }]
let toScore = read(LS.toScore) || [];
let settings = loadSettings();

function saveState() {
  const { lastUsage, ...rest } = state;
  if (!write(LS.state, rest)) toast('The browser storage is full: the latest changes will be lost on reload. Export the framework to keep it.', 'error');
}
function saveOrders() {
  const ok = write(LS.historical, historical) && write(LS.toScore, toScore);
  if (!ok) toast('These orders are too large to keep in browser storage. They stay loaded until you reload the page.', 'error');
}


function loadSettings() {
  const s = read(LS.settings) || {};
  const roles = {};
  for (const r of ROLES) roles[r.key] = { provider: s.roles?.[r.key]?.provider || 'anthropic', model: s.roles?.[r.key]?.model ?? (r.key === 'classifier' ? 'claude-sonnet-5-5' : 'claude-opus-5-5') };
  return { roles, creds: s.creds || {}, effort: s.effort || 'high', maxTokens: s.maxTokens || 32000 };
}

function settingsFor(role) {
  const r = settings.roles[role];
  const c = settings.creds[r.provider] || {};
  return migrateSettings({ ...DEFAULT_SETTINGS, provider: r.provider, model: r.model, apiKey: c.apiKey || '', baseUrl: c.baseUrl || '', authHeader: c.authHeader || '', authPrefix: c.authPrefix || '', effort: settings.effort, maxTokens: settings.maxTokens });
}
const ready = (role) => isLive(settingsFor(role));

// ------------------------------------------------------------------ ui state

let view = 'discover';
let busy = null;
let selectedOrder = null;
let viewVersion = null; // a framework version picked in the version list (null: draft or active)
let queueFilter = 'open';
let feedbackText = ''; // what the reviewer is typing, kept across re-renders
const expanded = new Set();
const digestCache = new Map();

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pts = (n) => `<span class="${n < 0 ? 'pts-neg' : n > 0 ? 'pts-pos' : ''}">${n > 0 ? '+' : ''}${n}</span>`;
const pct = (x) => `${Math.round(x * 100)}%`;
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');

function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 9000 : 4000);
}

async function run(label, fn) {
  if (busy) return;
  busy = label;
  renderBusy();
  render();
  try { await fn(); } catch (e) { console.error(e); toast(e.message || String(e), 'error'); }
  finally { busy = null; renderBusy(); render(); }
}
function renderBusy() {
  $('busy').hidden = !busy;
  $('busy-text').textContent = busy || '';
}
const dis = (cond) => (busy || cond ? 'disabled' : '');

function digestOf(entry) {
  if (!digestCache.has(entry.history)) digestCache.set(entry.history, digestOrder(entry.history));
  return digestCache.get(entry.history);
}

// ------------------------------------------------------------------ pipeline (the architecture as navigation)

function renderPipeline() {
  const act = wf.active(state);
  const open = openItems(state.queue).length;
  const approvedThemes = state.themes.filter((t) => t.status === 'approved').length;
  const node = (cls, label, target, count, extra = '') => `<button class="node ${cls} ${extra} ${view === target ? 'current' : ''}" data-action="goto" data-view="${target}">${label}${count != null ? `<span class="count">${esc(count)}</span>` : ''}</button>`;
  $('pipeline').innerHTML = `
    <div class="legend"><span><i style="background:var(--llm)"></i>LLM agent</span><span><i style="background:var(--human)"></i>Human</span><span><i style="background:var(--fw)"></i>Framework</span></div>
    ${node('data', 'Historical order data', 'discover', `${historical.length} order${historical.length === 1 ? '' : 's'}`, 'arrow-r')}
    ${node('llm', 'Discovery LLM', 'discover', settingsFor('discovery').model || '', 'arrow-r')}
    ${node('human', 'Human governance', 'framework', state.draft ? `draft v${state.draft.version} under review` : act ? 'nothing to review' : 'waiting for a draft', 'arrow-r')}
    ${node('fw', 'Event &amp; Impact Framework', 'framework', act ? `v${act.version} · ${act.events.length} events` : 'not approved yet', 'arrow-r')}
    ${node('llm', 'Classification LLM', 'score', settingsFor('classifier').model || '', 'arrow-r')}
    ${node('score', 'Contextual score', 'score', `${Object.keys(state.results).length} scored`)}
    <div class="loop-label">Second learning loop</div>
    ${node('fw', 'Framework evolution', 'learning', state.draft?.source === 'learning-loop' ? `draft v${state.draft.version} → framework` : 'feeds the framework')}
    ${node('human', 'Human approval', 'learning', `${approvedThemes} approved`, 'arrow-r')}
    ${node('llm', 'Theme clustering LLM', 'learning', `${state.themes.length} theme${state.themes.length === 1 ? '' : 's'}`, 'arrow-r')}
    ${node('low', 'Low-confidence events', 'learning', `${open} open`, 'arrow-r')}
    <div></div>`;
  // arrows on the second row point left (low-confidence → clustering → approval → evolution)
  for (const n of [...$('pipeline').querySelectorAll('.node')].slice(7, 10)) { n.classList.remove('arrow-r'); n.classList.add('arrow-l'); }
  const b = $('fw-badge');
  b.className = `badge ${act ? 'approved' : 'draft'}`;
  b.textContent = act ? `Framework v${act.version} active` : 'No approved framework';
}

function renderBanner() {
  const missing = ROLES.filter((r) => !ready(r.key)).map((r) => r.label);
  $('banner').innerHTML = missing.length
    ? `<div class="banner"><span>Add an API key in Settings to use the models (${esc(missing.join(', '))}). Without one you can still import a framework, review it and group low-confidence events offline.</span><span class="spacer"></span><button class="primary" data-action="settings">Open Settings</button></div>`
    : '';
}

// ------------------------------------------------------------------ view: discovery

function ordersTable(list, kind, sent = null) {
  if (!list.length) return '<p class="empty">No orders yet.</p>';
  const cases = list.some((o) => o.meta);
  return `<div class="scroll"><table><thead><tr><th>Order</th>${cases ? '<th>Scenario</th><th>Label</th>' : ''}<th class="num">Versions</th><th class="num">Changes</th><th class="num">≈ tokens</th>${sent ? '<th>Sent</th>' : ''}<th></th></tr></thead><tbody>
    ${list.map((o, i) => { const d = digestOf(o); return `<tr><td><b>${esc(o.meta?.caseId || d.orderId)}</b><br><span class="muted small">${esc(o.meta?.caseId ? d.orderId : o.name)}</span></td>${cases ? `<td class="small">${esc(o.meta?.scenarioName || o.meta?.scenarioId || '—')}</td><td class="small">${esc(o.meta?.label || '—')}</td>` : ''}<td class="num">${d.versionCount}</td><td class="num">${d.versions.reduce((n, v) => n + v.changes.length, 0)}</td><td class="num">${estimateTokens(d).toLocaleString()}</td>${sent ? `<td class="small">${sent.has(o) ? '✓' : '<span class="muted">not this run</span>'}</td>` : ''}<td><button class="link danger" data-action="remove-order" data-kind="${kind}" data-i="${i}">remove</button></td></tr>`; }).join('')}
  </tbody></table></div>`;
}

function renderDiscover() {
  const act = wf.active(state);
  const budget = state.discoveryBudget ?? DEFAULT_DISCOVERY_BUDGET;
  const plan = historical.length ? selectForDiscovery(historical, { tokenBudget: budget }) : null;
  const sent = plan ? new Set(plan.selected) : null;
  const hasMeta = historical.some((o) => o.meta?.scenarioName || o.meta?.label);
  const d = state.discovery;
  $('view-discover').innerHTML = `<div class="cols">
    <div class="card">
      <h2>Historical order data</h2>
      <p class="muted">Give the Discovery LLM a set of order histories that cover different scenarios: smooth journeys, delays, cancellations, refunds, servicing problems. It learns the order structure and the events from them. Each order is reduced to a change digest (what changed in each version) and personal details are replaced before anything is sent.</p>
      <div class="drop" data-drop="historical">Drop order JSON files here (single orders, lists of orders, or a golden-set file with cases), or
        <button data-action="upload" data-target="historical">Upload JSON</button>
        <button data-action="samples" data-target="historical">Load the 5 sample orders</button>
        ${historical.length ? '<button class="ghost danger" data-action="clear-orders" data-kind="historical">Clear</button>' : ''}
      </div>
      ${ordersTable(historical, 'historical', plan?.skipped ? sent : null)}
    </div>
    <div>
      <div class="card">
        <h2>Discovery LLM</h2>
        <p class="small muted">Model: <b>${esc(engineLabel(settingsFor('discovery')))}</b> <button class="link" data-action="settings">change</button></p>
        <label>Anything the model should know (optional)
          <textarea id="disc-instructions" placeholder="e.g. Our policy threshold for a significant delay is 3 hours. Refunds are promised within 7 days. Weigh customer effort heavily.">${esc(state.discoveryInstructions || '')}</textarea>
        </label>
        <div style="margin-top:10px">
          <label>Input budget <select id="disc-budget">${DISCOVERY_BUDGETS.map((b) => `<option value="${b}" ${b === budget ? 'selected' : ''}>${b ? `${b / 1000}k tokens` : 'No limit'}</option>`).join('')}</select></label>
          ${hasMeta ? `<label class="row small" style="flex-direction:row;align-items:center;gap:8px;margin-top:8px;color:var(--ink)" title="Only the scenario name and label are sent, never agreed scores or notes."><input type="checkbox" id="disc-hints" ${state.discoveryHints ? 'checked' : ''} style="width:auto"> Show the model each order's scenario name and label</label>` : '<span></span>'}
        </div>
        ${plan ? `<p class="small" style="margin-top:8px"><b>Plan:</b> ${plan.selected.length} of ${historical.length} orders, about ${plan.tokens.toLocaleString()} input tokens${plan.scenarios ? `, covering <b>${plan.scenariosCovered} of ${plan.scenarios}</b> scenarios` : ''}.${plan.skipped ? ` Orders are picked one per scenario first, then second examples, until the budget is used. Raise the budget to send more.` : ''}</p>` : ''}
        ${hasMeta && state.discoveryHints ? '<p class="small muted">With the labels, the model learns what your team calls a failure. If you later evaluate on these same orders, the result will look better than on unseen orders.</p>' : ''}
        <div class="row" style="margin-top:10px">
          <button class="llm" data-action="discover" ${dis(!plan?.selected.length || !ready('discovery'))}>Run discovery on ${plan?.selected.length || 0} order${plan?.selected.length === 1 ? '' : 's'}</button>
        </div>
        ${act ? `<p class="small muted">Framework v${act.version} stays in use. Discovery makes a new draft (v${Math.max(...state.frameworks.map((f) => f.version)) + 1}) that you review and approve.</p>` : ''}
        ${state.draft ? `<p class="small">Draft v${state.draft.version} is under review. Running discovery again replaces it.</p>` : ''}
      </div>
      ${d ? `<div class="card">
        <h2>Last discovery</h2>
        <p class="small muted">${when(d.at)} · ${d.orderCount} orders${d.scenarios ? ` · ${d.scenariosCovered} of ${d.scenarios} scenarios` : ''}${d.hints ? ' · with scenario names and labels' : ''} · ${esc(d.model || '')}</p>
        <p>${esc(d.rationale)}</p>
        ${d.openQuestions?.length ? `<h3>Questions for you</h3><ul>${d.openQuestions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
        ${state.draft ? '<button class="human" data-action="goto" data-view="framework">Review the draft framework →</button>' : ''}
      </div>` : ''}
    </div>
  </div>`;
}

// ------------------------------------------------------------------ view: framework & governance

function eventsTable(fw, base) {
  const baseCodes = new Map((base?.events || []).map((e) => [e.code, e]));
  const rows = fw.events.map((e) => {
    const b = baseCodes.get(e.code);
    const cls = base ? (!b ? 'added' : JSON.stringify(b) !== JSON.stringify(e) ? 'changed' : '') : '';
    return `<tr class="${cls}">
      <td><b>${esc(e.name)}</b> <code>${esc(e.code)}</code><br><span class="small">${esc(e.description)}</span>
        ${e.recognitionCues.length ? `<details class="small"><summary>${e.recognitionCues.length} recognition cue${e.recognitionCues.length === 1 ? '' : 's'}</summary><ul>${e.recognitionCues.map((c) => `<li>${esc(c)}</li>`).join('')}</ul></details>` : ''}</td>
      <td><span class="chip">${esc(e.category)}</span></td>
      <td class="num">${pts(e.points)}${b && b.points !== e.points ? `<span class="was">was ${b.points}</span>` : ''}</td>
      <td>${e.modifiers.map((m) => `<span class="chip ${m.points < 0 ? 'neg' : m.points > 0 ? 'pos' : ''}" title="${esc(m.description)}">${esc(m.id)} ${m.points > 0 ? '+' : ''}${m.points}</span>`).join('') || '<span class="muted small">none</span>'}
        ${e.modifiers.length ? `<details class="small"><summary>conditions</summary><ul>${e.modifiers.map((m) => `<li><b>${esc(m.id)}</b>: ${esc(m.description)}</li>`).join('')}</ul></details>` : ''}</td>
      <td class="num">${e.maxPerOrder ?? '—'}</td>
    </tr>`;
  });
  const removed = base ? base.events.filter((e) => !eventByCode(fw, e.code)).map((e) => `<tr class="removed"><td><b>${esc(e.name)}</b> <code>${esc(e.code)}</code></td><td>${esc(e.category)}</td><td class="num">${e.points}</td><td></td><td></td></tr>`) : [];
  return `<table><thead><tr><th>Event</th><th>Category</th><th class="num">Points</th><th>Modifiers</th><th class="num">Max / order</th></tr></thead><tbody>${rows.join('')}${removed.join('')}</tbody></table>`;
}

function frameworkCard(fw, { isDraft, base }) {
  const problems = isDraft ? validateFramework(fw) : [];
  const diff = isDraft && base ? diffFrameworks(base, fw) : null;
  return `<div class="card ${isDraft ? 'draft' : ''}">
    <div class="row"><h2 style="margin:0">${esc(fw.name)}</h2><span class="badge ${fw.status}">v${fw.version} · ${fw.status}</span><span class="muted small">${esc(fw.source)}${fw.model ? ` · ${esc(fw.model)}` : ''}</span>
      <span class="spacer"></span>
      <button class="ghost" data-action="export" data-version="${fw.version}" data-draft="${isDraft ? 1 : ''}">Export JSON</button>
      <button class="ghost" data-action="upload" data-target="framework">Import</button>
    </div>
    ${isDraft ? `
      ${problems.length ? `<div class="problems"><b>Before this can be approved:</b><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>` : ''}
      ${diff ? `<div><b>Changes from approved v${base.version}:</b>${diffIsEmpty(diff) ? ' <span class="muted">none yet</span>' : `<ul class="diff">${describeDiff(diff).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`}</div>` : ''}
      <div class="row" style="margin:10px 0">
        <input id="approve-summary" placeholder="Approval note (optional), e.g. Agreed with ops on 12 Dec" style="flex:1;min-width:200px">
        <button class="human" data-action="approve" ${dis(problems.length)}>Approve framework v${fw.version}</button>
        <button class="ghost danger" data-action="discard">Discard draft</button>
      </div>` : ''}
    <p><b>Baseline</b> ${fw.baseline} · <b>Bands</b> ${fw.bands.map((b) => `${esc(b.name)} ≥ ${b.min}`).join(', ')} · <b>Confidence threshold</b> ${pct(fw.confidenceThreshold)} <span class="muted small">(events classified below it go to the learning loop)</span></p>
    ${eventsTable(fw, isDraft ? base : null)}
    ${fw.scoringPrinciples.length ? `<h3>Scoring principles</h3><ul>${fw.scoringPrinciples.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    ${fw.classificationGuidance.length ? `<h3>Classification guidance</h3><ul>${fw.classificationGuidance.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    ${fw.scenarios.length ? `<h3>Scenarios observed</h3><ul>${fw.scenarios.map((s) => `<li><b>${esc(s.name)}</b>: ${esc(s.description)} ${s.orderIds.length ? `<span class="muted small">(${s.orderIds.map(esc).join(', ')})</span>` : ''}</li>`).join('')}</ul>` : ''}
  </div>`;
}

function governanceCard() {
  const d = state.discovery;
  const msgs = [];
  if (state.draft.source === 'discovery' && d) msgs.push(`<div class="msg llm"><b>Discovery LLM</b>\n${esc(d.rationale)}${d.openQuestions?.length ? `<ul>${d.openQuestions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}</div>`);
  for (const m of state.reviewLog) {
    msgs.push(`<div class="msg human"><b>You</b>\n${esc(m.feedback)}</div>`);
    msgs.push(`<div class="msg llm"><b>Model</b>\n${esc(m.response)}${m.changeSummary?.length ? `<ul>${m.changeSummary.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}</div>`);
  }
  return `<div class="card">
    <h2>Human governance</h2>
    <p class="muted small">Review the draft and say what to change in plain language. The ${esc(settingsFor('discovery').model || 'Discovery')} model revises it; nothing is used for scoring until you approve.</p>
    <div class="chat">${msgs.join('') || '<p class="muted small">No feedback yet.</p>'}</div>
    <textarea id="feedback" placeholder="e.g. A delay beyond the policy threshold should cost 15 points, not 10. Add a modifier when the delay is announced less than 24 hours before departure. Merge the two refund events.">${esc(feedbackText)}</textarea>
    <div class="row" style="margin-top:8px"><button class="llm" data-action="refine" ${dis(!ready('discovery'))}>Send to the model</button></div>
  </div>`;
}

function versionsCard(shown) {
  const all = [...state.frameworks, ...(state.draft ? [state.draft] : [])].sort((a, b) => b.version - a.version);
  return `<div class="card">
    <h2>Versions</h2>
    ${all.length ? `<ul class="list">${all.map((f) => `<li class="clickable ${f === shown ? 'sel' : ''}" data-action="view-version" data-version="${f.version}" data-draft="${f.status === 'draft' ? 1 : ''}"><span class="grow">v${f.version} · ${f.events.length} events<br><span class="muted small">${esc(f.source)} · ${when(f.approvedAt || f.createdAt)}</span></span><span class="badge ${f.status}">${f.status}</span></li>`).join('')}</ul>` : '<p class="empty">None yet.</p>'}
    ${wf.active(state) && !state.draft ? '<button data-action="new-draft">Start a new draft from the active version</button>' : ''}
    ${shown?.changelog?.length ? `<h3>Changelog of v${shown.version}</h3><ul class="small">${[...shown.changelog].reverse().map((c) => `<li><b>v${c.version}</b> ${esc(c.source)} · ${when(c.date)}<br>${esc(c.summary)}</li>`).join('')}</ul>` : ''}
  </div>`;
}

function renderFramework() {
  const act = wf.active(state);
  let shown = state.draft || act;
  if (viewVersion) shown = viewVersion.draft ? state.draft : state.frameworks.find((f) => f.version === viewVersion.version) || shown;
  if (!shown) {
    $('view-framework').innerHTML = `<div class="card empty"><h2>No framework yet</h2><p>Run discovery on historical orders to get a draft, or import a framework file.</p>
      <div class="row" style="justify-content:center"><button class="llm" data-action="goto" data-view="discover">Go to discovery</button><button data-action="upload" data-target="framework">Import a framework</button></div></div>`;
    return;
  }
  const isDraft = shown === state.draft;
  const base = isDraft ? (state.frameworks.find((f) => f.version === shown.parentVersion) || act) : null;
  $('view-framework').innerHTML = `<div class="cols">
    <div>${frameworkCard(shown, { isDraft, base })}</div>
    <div>${state.draft && isDraft ? governanceCard() : ''}${versionsCard(shown)}</div>
  </div>`;
}

// ------------------------------------------------------------------ view: score

function scoreEntries() {
  const m = new Map();
  for (const o of toScore) m.set(digestOf(o).orderId, { orderId: digestOf(o).orderId, entry: o });
  for (const id of Object.keys(state.results)) if (!m.has(id)) m.set(id, { orderId: id, entry: null });
  return [...m.values()].map((x) => ({ ...x, result: state.results[x.orderId] }));
}

function eventRows(r) {
  const thr = (wf.active(state) || {}).confidenceThreshold ?? 0.7;
  const name = (t) => esc(restoreNames(t, r.placeholders));
  const refs = new Map();
  for (const v of r.digest?.versions || []) for (const c of v.changes) refs.set(c.ref, c);
  return r.events.map((e) => {
    const versions = [...new Set(e.changeRefs.map((x) => x.split('.')[0]))].join(', ');
    const key = `${r.orderId}:${e.id}`;
    const open = expanded.has(key);
    const ev = e.code ? (state.frameworks.find((f) => f.version === r.frameworkVersion) || wf.active(state)) : null;
    const evName = ev ? eventByCode(ev, e.code)?.name : '';
    return `<tr class="${e.lowConfidence ? 'low' : ''} clickable" data-action="toggle" data-key="${esc(key)}">
      <td>${esc(versions)}</td>
      <td>${name(e.summary)}<br><span class="muted small">${name(e.rationale)}</span></td>
      <td>${e.code ? `<b>${esc(evName || e.code)}</b><br><code>${esc(e.code)}</code>` : '<span class="chip neg">No matching event</span>'}
        ${e.modifiers.map((m) => `<br><span class="chip ${m.points < 0 ? 'neg' : 'pos'}" title="${esc(m.description)}">${esc(m.id)} ${m.points > 0 ? '+' : ''}${m.points}</span>`).join('')}</td>
      <td class="num">${pts(e.points)}${e.modifiers.length ? `<span class="was">${e.basePoints} base</span>` : ''}${e.capped ? '<span class="was">over the cap</span>' : ''}</td>
      <td><span class="conf"><span class="conf-bar ${e.lowConfidence ? 'low' : ''}"><span style="width:${pct(e.confidence)}"></span><i style="left:${pct(thr)}" title="threshold ${pct(thr)}"></i></span>${pct(e.confidence)}</span>
        ${e.lowConfidence ? '<br><span class="chip" style="background:var(--low-bg)">→ learning loop</span>' : ''}</td>
    </tr>
    ${open ? `<tr class="details"><td></td><td colspan="4">
      ${e.uncertainty ? `<p><b>Why uncertain:</b> ${name(e.uncertainty)}</p>` : ''}
      ${e.validation?.length ? `<p class="problems">${e.validation.map(esc).join('<br>')}</p>` : ''}
      <b>Order changes cited</b>
      <ul>${e.changeRefs.map((x) => refs.get(x)).filter(Boolean).map((c) => `<li><code>${esc(c.path)}</code> ${c.kind === 'changed' ? `${esc(JSON.stringify(c.from))} → ${esc(JSON.stringify(c.to))}` : `<pre class="json">${esc(JSON.stringify(c.value ?? c.to, null, 1))}</pre>`}</li>`).join('')}</ul>
    </td></tr>` : ''}`;
  }).join('');
}

function resultDetail(x) {
  const act = wf.active(state);
  const r = x.result;
  if (!r) {
    return `<div class="card"><h2>${esc(x.orderId)}</h2><p class="muted">Not scored yet.</p>
      <button class="llm" data-action="score-one" data-order="${esc(x.orderId)}" ${dis(!ready('classifier') || !act)}>Classify and score with v${act?.version ?? '?'}</button></div>`;
  }
  const stale = act && r.frameworkVersion !== act.version;
  const arithmetic = `${r.baseline} baseline ${r.events.filter((e) => e.points).map((e) => `${e.points < 0 ? '−' : '+'} ${Math.abs(e.points)}`).join(' ')} = ${r.score}`;
  return `<div class="card">
    <div class="row"><h2 style="margin:0">${esc(r.orderId)}</h2><span class="spacer"></span>
      ${x.entry ? `<button class="llm" data-action="score-one" data-order="${esc(r.orderId)}" ${dis(!ready('classifier') || !act)}>Re-classify${stale ? ` with v${act.version}` : ''}</button>` : ''}
      ${stale ? `<button data-action="reapply" title="Recompute the score from the stored classification with the new weights, without calling the model">Re-apply v${act.version} weights</button>` : ''}
    </div>
    ${stale ? `<p class="problems">Scored with framework v${r.frameworkVersion}; v${act.version} is now active.</p>` : ''}
    <div class="score-big" style="margin:12px 0">
      <div class="score-num">${r.score}</div>
      <div><div class="band band-${esc(r.band)}">${esc(r.band)}</div>
        <div class="small">Confidence ${pct(r.confidence)} · framework v${r.frameworkVersion}${r.rescoredFrom ? ` (re-applied from v${r.rescoredFrom})` : ''}</div>
        ${r.provisional ? `<div class="small" style="color:#8a5a10">Provisional: ${r.lowConfidenceCount} low-confidence event${r.lowConfidenceCount === 1 ? '' : 's'} went to the learning loop. ${r.scoreExcludingLowConfidence !== r.score ? `Without them the score would be ${r.scoreExcludingLowConfidence}.` : 'They add no points until the framework covers them.'}</div>` : ''}
      </div>
    </div>
    <p class="small muted">${esc(arithmetic)}</p>
    <p>${esc(restoreNames(r.orderSummary, r.placeholders))}</p>
    <table><thead><tr><th>Ver.</th><th>What happened</th><th>Framework event</th><th class="num">Points</th><th>Confidence</th></tr></thead><tbody>${eventRows(r)}</tbody></table>
    <p class="small muted">Click a row for the order changes it cites. ${esc(r.engine || '')} · ${when(r.scoredAt)}</p>
  </div>`;
}

function renderScore() {
  const act = wf.active(state);
  if (!act) {
    $('view-score').innerHTML = `<div class="card empty"><h2>No approved framework</h2><p>The Classification LLM scores orders with an approved framework. Discover one and approve it first.</p><button class="human" data-action="goto" data-view="framework">Go to the framework</button></div>`;
    return;
  }
  const entries = scoreEntries();
  if (!selectedOrder && entries.length) selectedOrder = entries[0].orderId;
  const sel = entries.find((x) => x.orderId === selectedOrder);
  const unscored = entries.filter((x) => x.entry && (!x.result || x.result.frameworkVersion !== act.version));
  $('view-score').innerHTML = `<div class="cols score">
    <div class="card">
      <h2>Orders to score</h2>
      <p class="small muted">Classification model: <b>${esc(engineLabel(settingsFor('classifier')))}</b> · framework v${act.version}</p>
      <div class="drop" data-drop="toScore"><button data-action="upload" data-target="toScore">Upload order JSON</button>
        <button data-action="copy-historical" ${dis(!historical.length)}>Use the historical orders</button></div>
      <div class="row" style="margin:10px 0"><button class="llm" data-action="score-all" ${dis(!unscored.length || !ready('classifier'))}>Score ${unscored.length} order${unscored.length === 1 ? '' : 's'}</button>
        ${toScore.length ? '<button class="ghost danger" data-action="clear-orders" data-kind="toScore">Clear</button>' : ''}</div>
      <ul class="list">${entries.map((x) => `<li class="clickable ${x.orderId === selectedOrder ? 'sel' : ''}" data-action="select-order" data-order="${esc(x.orderId)}">
        <span class="grow"><b>${esc(x.orderId)}</b><br><span class="muted small">${x.result ? `v${x.result.frameworkVersion} · ${pct(x.result.confidence)} confidence${x.result.lowConfidenceCount ? ` · ${x.result.lowConfidenceCount} low` : ''}` : 'not scored'}</span></span>
        ${x.result ? `<span class="band band-${esc(x.result.band)}" style="font-size:20px">${x.result.score}</span>` : ''}</li>`).join('') || '<li class="muted">Upload orders to score.</li>'}</ul>
    </div>
    <div>${sel ? resultDetail(sel) : '<div class="card empty">Select an order.</div>'}</div>
  </div>`;
}

// ------------------------------------------------------------------ view: learning loop

function proposalHtml(p) {
  const head = { add_event: 'Add a new event', update_event: `Update ${p.eventCode}`, add_modifier: `Add a modifier to ${p.eventCode}`, add_guidance: 'Add classification guidance', retire_event: `Retire ${p.eventCode}`, no_change: 'No framework change' }[p.type] || p.type;
  let body = '';
  if (p.type === 'add_event' && p.event) body = `<b>${esc(p.event.name)}</b> <code>${esc(p.event.code)}</code> ${pts(p.event.points)} · ${esc(p.event.category)}<br>${esc(p.event.description)}${p.event.recognitionCues?.length ? `<br><span class="small muted">Cues: ${p.event.recognitionCues.map(esc).join('; ')}</span>` : ''}`;
  if (p.type === 'update_event' && p.changes) body = Object.entries(p.changes).map(([k, v]) => `<div><b>${esc(k)}</b>: ${esc(Array.isArray(v) ? v.join('; ') : v)}</div>`).join('');
  if (p.type === 'add_modifier' && p.modifier) body = `<code>${esc(p.modifier.id)}</code> ${pts(p.modifier.points)}: ${esc(p.modifier.description)}`;
  if (p.type === 'add_guidance') body = esc(p.guidance);
  return `<div class="proposal"><b>Proposal: ${esc(head)}</b>${body ? `<div style="margin-top:4px">${body}</div>` : ''}<div class="small muted" style="margin-top:4px">${esc(p.rationale)}</div></div>`;
}

function renderLearning() {
  const act = wf.active(state);
  if (!act) {
    $('view-learning').innerHTML = '<div class="card empty"><h2>The learning loop starts after scoring</h2><p>Approve a framework and score some orders. Events the classifier is unsure about collect here.</p></div>';
    return;
  }
  const items = queueFilter === 'open' ? openItems(state.queue) : state.queue;
  const byId = new Map(state.queue.map((i) => [i.id, i]));
  const themeOf = new Map(state.themes.flatMap((t) => t.memberIds.map((id) => [id, t])));
  const approved = state.themes.filter((t) => t.status === 'approved').length;
  $('view-learning').innerHTML = `<div class="cols">
    <div class="card">
      <div class="row"><h2 style="margin:0">Low-confidence events</h2><span class="spacer"></span>
        <select id="queue-filter" style="width:auto"><option value="open" ${queueFilter === 'open' ? 'selected' : ''}>Open</option><option value="all" ${queueFilter === 'all' ? 'selected' : ''}>All</option></select></div>
      <p class="muted small">Events classified below the ${pct(act.confidenceThreshold)} threshold of framework v${act.version}, or that matched no framework event. They count in a provisional score until the framework handles them.</p>
      ${items.length ? `<table><thead><tr><th>Order</th><th>Event</th><th>Classified as</th><th>Confidence</th><th>Theme</th></tr></thead><tbody>
        ${items.map((i) => `<tr><td class="small">${esc(i.orderId)}<br><span class="muted">v${i.frameworkVersion}</span></td>
          <td>${esc(restoreNames(i.summary, i.placeholders))}${i.uncertainty ? `<br><span class="small muted">${esc(restoreNames(i.uncertainty, i.placeholders))}</span>` : ''}</td>
          <td>${i.code ? `<code>${esc(i.code)}</code>` : '<span class="chip neg">no matching event</span>'}</td>
          <td>${pct(i.confidence)}</td>
          <td class="small">${themeOf.get(i.id) ? esc(themeOf.get(i.id).title) : i.status !== 'open' ? esc(i.status) + (i.resolvedInVersion ? ` in v${i.resolvedInVersion}` : '') : '—'}</td></tr>`).join('')}
      </tbody></table>` : '<p class="empty">Nothing here. Score more orders, or every event was classified confidently.</p>'}
    </div>
    <div>
      <div class="card">
        <h2>Theme clustering LLM</h2>
        <p class="small muted">Model: <b>${esc(engineLabel(settingsFor('cluster')))}</b></p>
        <div class="row">
          <button class="llm" data-action="cluster" ${dis(!openItems(state.queue).length || !ready('cluster'))}>Find themes in ${openItems(state.queue).length} open events</button>
          <button class="ghost" data-action="cluster-offline" ${dis(!openItems(state.queue).length)} title="Groups similar events without a model; proposes no change">Group offline</button>
        </div>
        ${state.clusteredAt ? `<p class="small muted">Last run ${when(state.clusteredAt)} (${esc(state.clusterMethod)}) · ${state.unclusteredIds?.length || 0} event(s) fit no theme.</p>` : ''}
      </div>
      ${state.themes.map((t) => `<div class="theme ${t.status}">
        <div class="row"><b>${esc(t.title)}</b><span class="spacer"></span><span class="badge ${t.status === 'approved' ? 'approved' : t.status === 'rejected' ? 'superseded' : 'draft'}">${esc(t.status)}</span></div>
        <p class="small">${esc(t.description)}</p>
        <details class="small"><summary>${t.memberIds.length} event${t.memberIds.length === 1 ? '' : 's'}</summary><ul>${t.memberIds.map((id) => byId.get(id)).filter(Boolean).map((i) => `<li>${esc(restoreNames(i.summary, i.placeholders))} <span class="muted">(${esc(i.code || 'no event')}, ${pct(i.confidence)})</span></li>`).join('')}</ul></details>
        ${proposalHtml(t.proposal)}
        <label>Or describe a different change (goes to the Discovery LLM when the framework evolves)
          <textarea data-note="${t.id}" rows="2" placeholder="e.g. Treat these as a SEAT_CHANGED_BY_AIRLINE event at −3">${esc(t.reviewerNote || '')}</textarea></label>
        <div class="row" style="margin-top:6px">
          <button class="human" data-action="theme" data-id="${t.id}" data-status="approved" ${dis(t.proposal.type === 'no_change' && !t.reviewerNote)}>Approve</button>
          <button data-action="theme" data-id="${t.id}" data-status="rejected">Reject</button>
          ${t.status !== 'pending' ? `<button class="ghost" data-action="theme" data-id="${t.id}" data-status="pending">Undo</button>` : ''}
        </div>
      </div>`).join('')}
      ${state.themes.length ? `<div class="card">
        <h2>Framework evolution</h2>
        <p class="small muted">Applies the approved proposals exactly as approved, and sends your written changes to the Discovery LLM. The result is draft v${Math.max(...state.frameworks.map((f) => f.version)) + 1}, which you review and approve like any other version.</p>
        <button class="primary" data-action="evolve" ${dis(!approved || state.draft || (state.themes.some((t) => t.status === 'approved' && t.reviewerNote) && !ready('discovery')))}>Evolve the framework with ${approved} approved theme${approved === 1 ? '' : 's'}</button>
        ${state.draft ? `<p class="small">Draft v${state.draft.version} is under review: approve or discard it first.</p>` : ''}
      </div>` : ''}
    </div>
  </div>`;
}

// ------------------------------------------------------------------ render

const TABS = [['discover', 'Discovery'], ['framework', 'Framework'], ['score', 'Score'], ['learning', 'Learning loop'], ['evaluate', 'Evaluation']];

function render() {
  for (const [v] of TABS) $(`view-${v}`).hidden = v !== view;
  $('tabs').innerHTML = TABS.map(([v, label]) => `<button class="tab ${v === view ? 'current' : ''}" data-action="goto" data-view="${v}" ${v === view ? 'aria-current="page"' : ''}>${label}</button>`).join('');
  renderPipeline();
  renderBanner();
  ({ discover: renderDiscover, framework: renderFramework, score: renderScore, learning: renderLearning, evaluate: () => evalView.render($('view-evaluate')) })[view]();
}

const evalView = createEvalView({
  esc, read, write, toast, download, readFiles, render,
  getState: () => state,
  commit: (next) => commit(next),
  active: () => wf.active(state),
  settingsFor, ready: (role) => ready(role),
  scoreEntries: () => scoreEntries(),
  setBusy: (label) => { busy = label; renderBusy(); },
});

// ------------------------------------------------------------------ loading orders and frameworks

let uploadTarget = 'historical';

function addOrders(target, items) {
  const list = target === 'historical' ? historical : toScore;
  let added = 0;
  const skipped = [];
  const keyOf = (o) => o.meta?.caseId || orderIdOf(o.history);
  for (const { name, data } of items) {
    const found = extractOrders(data, name);
    skipped.push(...found.skipped);
    for (const o of found.orders) {
      const i = list.findIndex((x) => keyOf(x) === keyOf(o));
      if (i >= 0) list[i] = o; else list.push(o);
      added++;
    }
  }
  saveOrders();
  toast(`${added} order${added === 1 ? '' : 's'} loaded.${skipped.length ? `\nSkipped:\n${skipped.join('\n')}` : ''}`, skipped.length && !added ? 'error' : '');
  render();
}

async function readFiles(files) {
  const out = [];
  for (const f of files) {
    try { out.push({ name: f.name, data: JSON.parse(await f.text()) }); } catch (e) { toast(`${f.name} is not valid JSON: ${e.message}`, 'error'); }
  }
  return out;
}

async function handleFiles(files, target) {
  const items = await readFiles(files);
  if (!items.length) return;
  if (target === 'framework') {
    state = wf.stepImport(state, items[0].data);
    saveState();
    viewVersion = null;
    view = 'framework';
    toast(`Imported as draft v${state.draft.version}. Review and approve it to use it.`);
    render();
    return;
  }
  addOrders(target, items);
}

async function loadSamples(target) {
  const idx = await (await fetch('samples/index.json')).json();
  const items = [];
  for (const s of idx.samples) items.push({ name: s.file, data: await (await fetch(`samples/${s.file}`)).json() });
  addOrders(target, items);
}

function download(name, value) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ actions

function commit(next) { state = next; saveState(); }

const actions = {
  goto: (el) => { view = el.dataset.view; viewVersion = null; render(); },
  settings: () => openSettings(),
  upload: (el) => { uploadTarget = el.dataset.target; $('file-input').value = ''; $('file-input').click(); },
  samples: (el) => run('Loading the sample orders…', () => loadSamples(el.dataset.target)),
  'copy-historical': () => addOrders('toScore', historical.map((o) => ({ name: o.name, data: o.meta ? { ...o.meta, order: o.history } : o.history }))),
  'remove-order': (el) => { (el.dataset.kind === 'historical' ? historical : toScore).splice(Number(el.dataset.i), 1); saveOrders(); render(); },
  'clear-orders': (el) => { if (el.dataset.kind === 'historical') historical = []; else toScore = []; saveOrders(); render(); },
  discover: () => {
    state.discoveryInstructions = $('disc-instructions').value;
    run(`Discovery LLM is reading ${historical.length} orders…`, async () => {
    commit(await wf.stepDiscover(state, settingsFor('discovery'), historical, { instructions: state.discoveryInstructions, tokenBudget: state.discoveryBudget ?? DEFAULT_DISCOVERY_BUDGET, includeHints: !!state.discoveryHints && historical.some((o) => o.meta) }));
    viewVersion = null;
    view = 'framework';
    toast(`Draft framework v${state.draft.version} is ready for your review.`);
  });
  },
  refine: () => {
    const text = $('feedback').value.trim();
    if (!text) { toast('Write what you would like to change.', 'error'); return; }
    run('The model is revising the framework…', async () => {
      commit(await wf.stepRefine(state, settingsFor('discovery'), text));
      feedbackText = '';
      toast('Draft revised. The changes are highlighted.');
    });
  },
  approve: () => {
    const summary = $('approve-summary')?.value || '';
    try {
      const wasEvolution = state.draft?.source === 'learning-loop';
      commit(wf.stepApprove(state, { summary }));
      viewVersion = null;
      toast(`Framework v${wf.active(state).version} approved and active.${wasEvolution ? ' Its themes are resolved.' : ''}${Object.keys(state.results).length ? ' Scores from earlier versions can be re-classified or re-weighted on the Score page.' : ''}`);
      render();
    } catch (e) { toast(e.message, 'error'); }
  },
  discard: () => { if (confirm(`Discard draft v${state.draft.version}?`)) { commit(wf.stepDiscardDraft(state)); viewVersion = null; render(); } },
  'new-draft': () => { commit(wf.stepNewDraft(state)); viewVersion = null; render(); },
  'view-version': (el) => { viewVersion = { version: Number(el.dataset.version), draft: !!el.dataset.draft }; render(); },
  export: (el) => {
    const fw = el.dataset.draft ? state.draft : state.frameworks.find((f) => f.version === Number(el.dataset.version));
    download(`order-experience-framework-v${fw.version}${fw.status === 'draft' ? '-draft' : ''}.json`, fw);
  },
  'select-order': (el) => { selectedOrder = el.dataset.order; render(); },
  toggle: (el) => { const k = el.dataset.key; if (expanded.has(k)) expanded.delete(k); else expanded.add(k); render(); },
  'score-one': (el) => {
    const x = scoreEntries().find((e) => e.orderId === el.dataset.order);
    if (!x?.entry) return;
    run(`Classifying ${x.orderId}…`, async () => { commit(await wf.stepScore(state, settingsFor('classifier'), x.entry.history)); });
  },
  'score-all': () => {
    const act = wf.active(state);
    const list = scoreEntries().filter((x) => x.entry && (!x.result || x.result.frameworkVersion !== act.version));
    run(`Scoring 1 of ${list.length}…`, async () => {
      const failed = [];
      for (let i = 0; i < list.length; i++) {
        busy = `Scoring ${i + 1} of ${list.length}: ${list[i].orderId}…`;
        renderBusy();
        try { commit(await wf.stepScore(state, settingsFor('classifier'), list[i].entry.history)); render(); } catch (e) { failed.push(`${list[i].orderId}: ${e.message}`); }
      }
      if (failed.length) toast(`Could not score:\n${failed.join('\n')}`, 'error');
      else toast(`${list.length} order${list.length === 1 ? '' : 's'} scored. ${openItems(state.queue).length} low-confidence event(s) are in the learning loop.`);
    });
  },
  reapply: () => { commit(wf.stepReapply(state)); toast('Scores recomputed with the active framework weights. Events the new version added need a re-classification.'); render(); },
  cluster: () => run('Theme clustering LLM is looking for themes…', async () => { commit(await wf.stepCluster(state, settingsFor('cluster'))); }),
  'cluster-offline': () => run('Grouping…', async () => { commit(await wf.stepCluster(state, null, { offline: true })); }),
  theme: (el) => {
    const note = document.querySelector(`[data-note="${el.dataset.id}"]`)?.value ?? '';
    const t = state.themes.find((x) => x.id === el.dataset.id);
    if (el.dataset.status === 'approved' && t.proposal.type === 'no_change' && !note.trim()) { toast('This theme proposes no change. Describe the change you want first.', 'error'); return; }
    commit(wf.stepReviewTheme(state, el.dataset.id, el.dataset.status, note));
    render();
  },
  evolve: () => run('Evolving the framework…', async () => {
    commit(await wf.stepEvolve(state, settingsFor('discovery')));
    viewVersion = null;
    view = 'framework';
    toast(`Draft v${state.draft.version} created from the approved themes. Review the highlighted changes and approve it.`);
  }),
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  if (el.tagName === 'BUTTON' && el.closest('form')) e.preventDefault();
  (actions[el.dataset.action] || evalView.actions[el.dataset.action])?.(el);
});
document.addEventListener('mouseover', (e) => { if (view === 'evaluate') evalView.onHover(e); });
document.addEventListener('change', (e) => {
  if (e.target.id === 'queue-filter') { queueFilter = e.target.value; render(); return; }
  if (e.target.id === 'disc-budget') { state.discoveryBudget = Number(e.target.value); saveState(); render(); return; }
  if (e.target.id === 'disc-hints') { state.discoveryHints = e.target.checked; saveState(); render(); return; }
  if (view === 'evaluate' && evalView.onChange(e)) render();
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'feedback') feedbackText = e.target.value;
  if (e.target.id === 'disc-instructions') state.discoveryInstructions = e.target.value;
  const id = e.target.dataset?.note;
  if (id) {
    // keep the note while typing; Approve picks it up. Enable Approve once a note exists.
    const t = state.themes.find((x) => x.id === id);
    if (t) { t.reviewerNote = e.target.value; saveState(); }
    const btn = e.target.closest('.theme')?.querySelector('[data-status="approved"]');
    if (btn && t?.proposal.type === 'no_change') btn.disabled = !!busy || !e.target.value.trim();
  }
});
$('file-input').addEventListener('change', (e) => handleFiles([...e.target.files], uploadTarget));
document.addEventListener('dragover', (e) => { const d = e.target.closest?.('[data-drop]'); if (d) { e.preventDefault(); d.classList.add('over'); } });
document.addEventListener('dragleave', (e) => { e.target.closest?.('[data-drop]')?.classList.remove('over'); });
document.addEventListener('drop', (e) => {
  const d = e.target.closest?.('[data-drop]');
  if (!d) return;
  e.preventDefault();
  d.classList.remove('over');
  if (d.dataset.drop === 'golden') evalView.dropGolden([...e.dataTransfer.files]);
  else handleFiles([...e.dataTransfer.files], d.dataset.drop);
});

// ------------------------------------------------------------------ settings dialog

const loaded = {}; // provider -> model ids from "Load models"
let draftCreds = {};
const pickers = {};

function providerOptions(selected) {
  return Object.entries(PROVIDERS).filter(([k]) => k !== 'offline').map(([k, p]) => `<option value="${k}" ${k === selected ? 'selected' : ''}>${esc(p.label)}</option>`).join('');
}

function openSettings() {
  draftCreds = JSON.parse(JSON.stringify(settings.creds));
  $('roles').innerHTML = ROLES.map((r) => `<div class="role"><b title="${esc(r.hint)}">${esc(r.label)}</b>
    <label>Provider <select data-role-provider="${r.key}">${providerOptions(settings.roles[r.key].provider)}</select></label>
    <label>Model <select data-role-model-select="${r.key}"></select><input data-role-model="${r.key}" placeholder="model id"></label></div>
    <p class="small muted" style="margin:-4px 0 10px 158px">${esc(r.hint)}</p>`).join('');
  for (const r of ROLES) {
    const sel = document.querySelector(`[data-role-model-select="${r.key}"]`);
    const inp = document.querySelector(`[data-role-model="${r.key}"]`);
    inp.value = settings.roles[r.key].model || '';
    pickers[r.key] = modelPicker(sel, inp);
    refreshPicker(r.key);
    document.querySelector(`[data-role-provider="${r.key}"]`).addEventListener('change', () => { pickers[r.key].set(''); refreshPicker(r.key); });
  }
  $('cred-provider').innerHTML = providerOptions(settings.roles.discovery.provider);
  fillCreds();
  $('set-effort').innerHTML = EFFORTS.map((e) => `<option ${e === settings.effort ? 'selected' : ''}>${e}</option>`).join('');
  $('set-max').value = settings.maxTokens;
  $('cred-status').textContent = '';
  $('settings').showModal();
}

function refreshPicker(role) {
  const p = document.querySelector(`[data-role-provider="${role}"]`).value;
  const list = [...(PROVIDERS[p].models || []), ...(loaded[p] || [])];
  pickers[role].setOptions(list);
  if (!pickers[role].get() && list.length) pickers[role].set(list[0]);
}

let credProvider = null;
function fillCreds() {
  credProvider = $('cred-provider').value;
  const p = PROVIDERS[credProvider];
  const c = draftCreds[credProvider] || {};
  $('cred-key').value = c.apiKey || '';
  $('cred-base').value = c.baseUrl || '';
  $('cred-base').placeholder = p.baseUrl || 'required: the endpoint URL';
  $('cred-header').value = c.authHeader || '';
  $('cred-prefix').value = c.authPrefix || '';
  for (const el of document.querySelectorAll('.cred-custom')) el.hidden = !p.customAuth;
  $('cred-hint').textContent = [p.keyHint, p.baseUrlHint].filter(Boolean).join(' ');
}
function keepCreds() {
  if (!credProvider) return;
  draftCreds[credProvider] = { apiKey: $('cred-key').value.trim(), baseUrl: $('cred-base').value.trim(), authHeader: $('cred-header').value.trim(), authPrefix: $('cred-prefix').value.trim() };
}
$('cred-provider').addEventListener('change', () => { keepCreds(); fillCreds(); });

function credSettings(model) {
  keepCreds();
  return migrateSettings({ ...DEFAULT_SETTINGS, provider: credProvider, ...draftCreds[credProvider], model, effort: 'low', maxTokens: 2000 });
}

$('cred-test').addEventListener('click', async () => {
  const role = ROLES.find((r) => document.querySelector(`[data-role-provider="${r.key}"]`).value === credProvider);
  const model = role ? pickers[role.key].get() : (PROVIDERS[credProvider].models[0] || '');
  $('cred-status').textContent = 'Testing…';
  try {
    const r = await callModel(credSettings(model), { system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'Connection test' }] });
    $('cred-status').textContent = `Connected: ${r.model || model} answered.`;
  } catch (e) { $('cred-status').textContent = e.message; }
});
$('cred-load').addEventListener('click', async () => {
  $('cred-status').textContent = 'Loading models…';
  try {
    loaded[credProvider] = await listModels(credSettings(''));
    $('cred-status').textContent = `${loaded[credProvider].length} models available.`;
    for (const r of ROLES) refreshPicker(r.key);
  } catch (e) { $('cred-status').textContent = e.message; }
});
$('settings-save').addEventListener('click', () => {
  keepCreds();
  const roles = {};
  for (const r of ROLES) roles[r.key] = { provider: document.querySelector(`[data-role-provider="${r.key}"]`).value, model: pickers[r.key].get() };
  settings = { roles, creds: draftCreds, effort: $('set-effort').value, maxTokens: Number($('set-max').value) || 32000 };
  write(LS.settings, settings);
  toast('Settings saved.');
  render();
});
$('btn-settings').addEventListener('click', openSettings);

// first visit: start on the step that comes next
view = !state.frameworks.length ? (state.draft ? 'framework' : 'discover') : 'score';
render();
