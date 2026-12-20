// The second learning loop: low-confidence events -> theme clustering -> human approval ->
// framework evolution. Nothing here changes the approved framework on its own: evolution makes
// a new DRAFT version that a human approves like any other.

import { callModel } from './llm.js';
import { uid } from './orders.js';
import { applyProposals, PROPOSAL_TYPES, toCode } from './framework.js';
import { refineFramework } from './discovery.js';
import { CLUSTER_TOOL, CLUSTER_SYSTEM, clusterUserMessage } from './prompts.js';

/** Low-confidence and unmapped events of a scored order, as learning-queue items. */
export function queueItemsFromResult(result) {
  const byRef = new Map();
  for (const v of result.digest?.versions || []) for (const c of v.changes) byRef.set(c.ref, c);
  return result.events.filter((e) => e.lowConfidence).map((e) => ({
    id: uid('LC'),
    orderId: result.orderId,
    frameworkVersion: result.frameworkVersion,
    observationId: e.id,
    reason: e.code ? 'low_confidence' : 'no_matching_event',
    summary: e.summary,
    code: e.code,
    confidence: e.confidence,
    uncertainty: e.uncertainty,
    rationale: e.rationale,
    changes: e.changeRefs.map((r) => byRef.get(r)).filter(Boolean),
    placeholders: result.placeholders || {},
    status: 'open',
    themeId: null,
    createdAt: result.scoredAt,
  }));
}

/** Replace an order's open items with those from its latest scoring. Clustered and resolved items stay. */
export function mergeQueue(queue, orderId, items) {
  return [...queue.filter((q) => !(q.orderId === orderId && q.status === 'open')), ...items];
}

export const openItems = (queue) => queue.filter((q) => q.status === 'open');

// ------------------------------------------------------------------ clustering

function normProposal(p = {}) {
  const type = PROPOSAL_TYPES.includes(p.type) ? p.type : 'no_change';
  const changes = p.changes && typeof p.changes === 'object' ? Object.fromEntries(Object.entries(p.changes).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length))) : null;
  return {
    type,
    rationale: String(p.rationale || ''),
    eventCode: p.eventCode ? toCode(p.eventCode) : null,
    event: type === 'add_event' ? p.event || null : null,
    changes: type === 'update_event' ? changes : null,
    modifier: type === 'add_modifier' ? p.modifier || null : null,
    guidance: type === 'add_guidance' ? String(p.guidance || '') : null,
  };
}

/** Keep only themes whose members are real queue items, each item in one theme at most. */
export function validateThemes(raw, items) {
  const ids = new Set(items.map((i) => i.id));
  const taken = new Set();
  const themes = [];
  for (const t of Array.isArray(raw) ? raw : []) {
    const memberIds = [...new Set((t.memberIds || []).map(String))].filter((id) => ids.has(id) && !taken.has(id));
    if (!memberIds.length) continue;
    memberIds.forEach((id) => taken.add(id));
    themes.push({ id: uid('TH'), title: String(t.title || 'Theme'), description: String(t.description || ''), memberIds, proposal: normProposal(t.proposal), status: 'pending', reviewerNote: '' });
  }
  return { themes, unclusteredIds: items.map((i) => i.id).filter((id) => !taken.has(id)) };
}

/** Theme clustering LLM over the open low-confidence events. */
export async function clusterQueue(settings, framework, items, { fetchImpl } = {}) {
  if (!items.length) throw new Error('The learning queue is empty: there are no low-confidence events to cluster.');
  const res = await callModel(settings, { system: CLUSTER_SYSTEM, messages: [{ role: 'user', content: clusterUserMessage(framework, items) }], tool: CLUSTER_TOOL }, fetchImpl);
  if (!Array.isArray(res.json?.themes)) throw new Error('The clustering model did not return any themes. Try again or choose another model.');
  return { ...validateThemes(res.json.themes, items), usage: res.usage, model: res.model, method: 'llm' };
}

const STOP = new Set('the a an of to and or in on for by with at from is was were be been this that it as no not but are has have had order passenger flight'.split(' '));
const words = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)));
function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}

/**
 * Offline grouping (no model): items with the same proposed code whose texts overlap.
 * It finds themes but proposes no change; the reviewer describes the change in plain language.
 */
export function offlineClusters(items, { similarity = 0.2 } = {}) {
  const groups = new Map();
  for (const i of items) {
    const k = i.code || 'NO_MATCHING_EVENT';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const themes = [];
  const unclusteredIds = [];
  for (const [code, list] of groups) {
    const bags = list.map((i) => words(`${i.summary} ${i.uncertainty || ''}`));
    const parent = list.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (jaccard(bags[i], bags[j]) >= similarity) parent[find(i)] = find(j);
    const clusters = new Map();
    list.forEach((it, i) => { const r = find(i); if (!clusters.has(r)) clusters.set(r, []); clusters.get(r).push({ it, bag: bags[i] }); });
    for (const members of clusters.values()) {
      if (members.length < 2) { unclusteredIds.push(members[0].it.id); continue; }
      const freq = new Map();
      for (const m of members) for (const w of m.bag) freq.set(w, (freq.get(w) || 0) + 1);
      const top = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4).map(([w]) => w);
      themes.push({
        id: uid('TH'),
        title: code === 'NO_MATCHING_EVENT' ? `No framework event: ${top.join(', ')}` : `Unsure about ${code}: ${top.join(', ')}`,
        description: `${members.length} events ${code === 'NO_MATCHING_EVENT' ? 'matched no framework event' : `were classified as ${code} with low confidence`} and share the words ${top.join(', ')}.`,
        memberIds: members.map((m) => m.it.id),
        proposal: { type: 'no_change', rationale: 'Grouped offline, without a model, so no change is proposed. Describe the change you want in plain language, or run the clustering model.', eventCode: code === 'NO_MATCHING_EVENT' ? null : code, event: null, changes: null, modifier: null, guidance: null },
        status: 'pending',
        reviewerNote: '',
      });
    }
  }
  return { themes, unclusteredIds, method: 'offline' };
}

// ------------------------------------------------------------------ evolution

/**
 * Turn approved themes into the next draft framework version.
 * - approved proposals are applied exactly as approved (deterministic)
 * - themes where the reviewer described a different change in plain language go through the
 *   refinement model, with the theme and its events as context
 * @returns {{ framework, applied: [string], skipped: [string], response: string }}
 */
export async function evolveFramework(settings, base, themes, items, { version, fetchImpl } = {}) {
  const approved = themes.filter((t) => t.status === 'approved');
  if (!approved.length) throw new Error('Approve at least one theme first.');
  const byId = new Map(items.map((i) => [i.id, i]));
  const structured = approved.filter((t) => !t.reviewerNote?.trim() && t.proposal.type !== 'no_change').map((t) => ({ ...t.proposal, themeTitle: t.title }));
  const { framework, applied, skipped } = applyProposals(base, structured, { version });
  const noted = approved.filter((t) => t.reviewerNote?.trim());
  let draft = framework;
  let response = '';
  if (noted.length) {
    const context = noted.map((t) => `Theme "${t.title}": ${t.description}\nEvents:\n${t.memberIds.map((id) => byId.get(id)).filter(Boolean).map((i) => `- ${i.summary} (classified ${i.code || 'no event'} at ${i.confidence}; ${i.uncertainty || 'no reason given'})`).join('\n')}`).join('\n\n');
    const feedback = noted.map((t) => `For theme "${t.title}": ${t.reviewerNote.trim()}`).join('\n');
    const r = await refineFramework(settings, framework, feedback, { context: `Low-confidence events from the learning loop:\n${context}`, fetchImpl });
    draft = r.framework;
    response = r.response;
    applied.push(...r.changeSummary.map((s) => `${s} (reviewer note)`));
  }
  const now = new Date().toISOString();
  draft = { ...draft, source: 'learning-loop', changelog: [...(base.changelog || []), { version: draft.version, date: now, source: 'learning-loop', summary: `Evolved from version ${base.version} with ${approved.length} approved theme${approved.length === 1 ? '' : 's'}: ${applied.join(' ') || 'no change applied'}` }] };
  return { framework: draft, applied, skipped, response };
}

/** After an evolved framework is approved, the items of its approved themes are resolved. */
export function resolveThemes(queue, themes, version) {
  const resolved = new Map();
  for (const t of themes) if (t.status === 'approved' || t.status === 'rejected') for (const id of t.memberIds) resolved.set(id, t);
  return queue.map((q) => (resolved.has(q.id) ? { ...q, status: resolved.get(q.id).status === 'approved' ? 'resolved' : 'dismissed', themeId: resolved.get(q.id).id, resolvedInVersion: resolved.get(q.id).status === 'approved' ? version : null } : q));
}

