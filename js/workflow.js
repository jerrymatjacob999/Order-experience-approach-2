// The Approach 2 workflow as state transitions, shared by the web app (state kept in the browser)
// and the CLI (state kept in a JSON file). Each step returns the new state.
//
// state = {
//   frameworks: [framework]   every approved / superseded version
//   draft: framework | null   the version under review (from discovery, refinement or evolution)
//   discovery: { rationale, openQuestions, orderCount, model, at } | null
//   reviewLog: [{ at, feedback, response, changeSummary }]   the conversation on the current draft
//   results: { [orderId]: classification result }
//   queue: [learning-queue item]   low-confidence events
//   themes: [theme]                latest clustering
// }

import { discoverFramework, refineFramework } from './discovery.js';
import { classifyOrder, rescore } from './classifier.js';
import { queueItemsFromResult, mergeQueue, openItems, clusterQueue, offlineClusters, evolveFramework, resolveThemes } from './learning.js';
import { approve, activeFramework, nextVersion, normalizeFramework, validateFramework } from './framework.js';

export const emptyState = () => ({ frameworks: [], draft: null, discovery: null, reviewLog: [], results: {}, queue: [], themes: [] });

export function loadState(raw) {
  const s = { ...emptyState(), ...(raw && typeof raw === 'object' ? raw : {}) };
  for (const k of ['frameworks', 'reviewLog', 'queue', 'themes']) if (!Array.isArray(s[k])) s[k] = [];
  if (!s.results || typeof s.results !== 'object') s.results = {};
  return s;
}

export const active = (state) => activeFramework(state.frameworks);

/** Discovery LLM: a new draft from historical orders. */
export async function stepDiscover(state, settings, histories, opts = {}) {
  const version = nextVersion(state.frameworks);
  const out = await discoverFramework(settings, histories, { ...opts, version });
  if (state.frameworks.length) out.framework.parentVersion = active(state)?.version ?? null;
  return {
    ...state,
    draft: out.framework,
    discovery: { rationale: out.rationale, openQuestions: out.openQuestions, orderCount: out.sent, skipped: out.skipped, scenarios: out.scenarios, scenariosCovered: out.scenariosCovered, hints: !!opts.includeHints, model: out.model, at: new Date().toISOString() },
    reviewLog: [],
    lastUsage: out.usage,
  };
}

/** Human governance: revise the draft from plain-language feedback. */
export async function stepRefine(state, settings, feedback, opts = {}) {
  if (!state.draft) throw new Error('There is no draft framework to refine. Run discovery, or start a new version from the active one.');
  const out = await refineFramework(settings, state.draft, feedback, opts);
  return {
    ...state,
    draft: out.framework,
    reviewLog: [...state.reviewLog, { at: new Date().toISOString(), feedback: String(feedback), response: out.response, changeSummary: out.changeSummary }],
    lastUsage: out.usage,
  };
}

/** Start a draft from the active framework (to refine it in plain language without the learning loop). */
export function stepNewDraft(state) {
  const base = active(state);
  if (!base) throw new Error('There is no approved framework yet. Run discovery first.');
  const draft = normalizeFramework(base, { version: nextVersion(state.frameworks), status: 'draft', parentVersion: base.version, source: 'refinement', changelog: base.changelog, model: base.model, createdAt: new Date().toISOString(), approvedAt: null });
  return { ...state, draft, reviewLog: [] };
}

export function stepDiscardDraft(state) {
  return { ...state, draft: null, reviewLog: [] };
}

/** Human approval: the draft becomes the active framework. Learning-loop themes it absorbed are resolved. */
export function stepApprove(state, { summary = '' } = {}) {
  if (!state.draft) throw new Error('There is no draft to approve.');
  const { frameworks, approved } = approve(state.frameworks, state.draft, { summary });
  let { queue, themes } = state;
  if (state.draft.source === 'learning-loop') {
    queue = resolveThemes(queue, themes, approved.version);
    themes = themes.filter((t) => t.status === 'pending');
  }
  return { ...state, frameworks, draft: null, reviewLog: [], queue, themes };
}

/** Import a framework file as a draft (it still needs approval). */
export function stepImport(state, raw) {
  const draft = normalizeFramework(raw, { version: nextVersion(state.frameworks), status: 'draft', source: 'import', parentVersion: active(state)?.version ?? null, createdAt: new Date().toISOString(), approvedAt: null, changelog: [...(Array.isArray(raw?.changelog) ? raw.changelog : [])] });
  return { ...state, draft, reviewLog: [] };
}

/** Classification LLM: score one order with the active framework; low-confidence events join the queue. */
export async function stepScore(state, settings, history, opts = {}) {
  const fw = active(state);
  if (!fw) throw new Error('Approve a framework before scoring orders.');
  const result = await classifyOrder(settings, fw, history, opts);
  return {
    ...state,
    results: { ...state.results, [result.orderId]: result },
    queue: mergeQueue(state.queue, result.orderId, queueItemsFromResult(result)),
    lastUsage: result.usage,
  };
}

/** Re-apply the active framework's weights to stored classifications (no model call). */
export function stepReapply(state) {
  const fw = active(state);
  if (!fw) return state;
  const results = Object.fromEntries(Object.entries(state.results).map(([id, r]) => [id, rescore(fw, r)]));
  return { ...state, results };
}

/** Theme clustering over the open queue, with the model or offline. */
export async function stepCluster(state, settings, { offline = false, fetchImpl } = {}) {
  const fw = active(state);
  if (!fw) throw new Error('Approve a framework first.');
  const items = openItems(state.queue);
  const out = offline ? offlineClusters(items) : await clusterQueue(settings, fw, items, { fetchImpl });
  return { ...state, themes: out.themes, unclusteredIds: out.unclusteredIds, clusteredAt: new Date().toISOString(), clusterMethod: out.method, lastUsage: out.usage };
}

/** Human approval of a theme's proposal: 'approved' | 'rejected' | 'pending', with an optional note. */
export function stepReviewTheme(state, themeId, status, reviewerNote) {
  return { ...state, themes: state.themes.map((t) => (t.id === themeId ? { ...t, status, ...(reviewerNote !== undefined ? { reviewerNote } : {}) } : t)) };
}

/** Framework evolution: approved themes become the next draft. */
export async function stepEvolve(state, settings, opts = {}) {
  const fw = active(state);
  if (!fw) throw new Error('Approve a framework first.');
  if (state.draft) throw new Error(`Draft version ${state.draft.version} is still under review. Approve or discard it first.`);
  const out = await evolveFramework(settings, fw, state.themes, state.queue, { ...opts, version: nextVersion(state.frameworks) });
  return { ...state, draft: out.framework, reviewLog: [{ at: new Date().toISOString(), feedback: 'Learning loop: approved themes', response: out.response || (out.skipped.length ? `Applied the approved proposals. Skipped: ${out.skipped.join(' ')}` : 'Applied the approved proposals exactly as approved.'), changeSummary: out.applied }], evolution: { applied: out.applied, skipped: out.skipped } };
}

export { validateFramework };
