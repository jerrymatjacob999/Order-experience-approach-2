// Discovery LLM and human governance: propose a framework from historical orders, then revise it
// from the reviewer's plain-language feedback until they approve it.

import { callModel } from './llm.js';
import { digestOrder, estimateTokens } from './digest.js';
import { makeRedactor } from './privacy.js';
import { orderIdOf } from './orders.js';
import { normalizeFramework, frameworkForPrompt, diffFrameworks, describeDiff } from './framework.js';
import { DISCOVERY_TOOL, DISCOVERY_SYSTEM, discoveryUserMessage, REFINE_TOOL, REFINE_SYSTEM, refineUserMessage } from './prompts.js';

// Discovery reads many orders in one call. Orders are chosen for coverage within a token budget:
// one order per scenario first, then a second example of each, and so on.
export const DISCOVERY_BUDGETS = [60000, 120000, 200000, 0]; // input tokens; 0 = no limit
export const DEFAULT_DISCOVERY_BUDGET = 120000;

const digestCache = new WeakMap();
function digestOf(history) {
  if (!digestCache.has(history)) {
    const d = digestOrder(history);
    digestCache.set(history, { digest: d, tokens: estimateTokens(d.versions) });
  }
  return digestCache.get(history);
}
const asItem = (x) => (x && x.history ? x : { history: x, meta: null });

/**
 * The orders a discovery run sends.
 * @param items  order histories, or { history, meta: { caseId, scenarioId, scenarioName, label } }
 * @returns {{ selected: [item], skipped, tokens, scenarios, scenariosCovered }}
 */
export function selectForDiscovery(items, { tokenBudget = DEFAULT_DISCOVERY_BUDGET } = {}) {
  const all = items.map((src, i) => { const it = asItem(src); return { ...it, src: src && src.history ? src : it, i, tokens: digestOf(it.history).tokens }; });
  const groups = new Map();
  for (const it of all) {
    const k = it.meta?.scenarioId ? `s:${it.meta.scenarioId}` : `o:${it.i}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const chosen = [];
  let tokens = 0;
  const deepest = Math.max(0, ...[...groups.values()].map((g) => g.length));
  for (let round = 0; round < deepest; round++) {
    for (const g of groups.values()) {
      const it = g[round];
      if (!it) continue;
      if (tokenBudget && tokens + it.tokens > tokenBudget) continue;
      chosen.push(it);
      tokens += it.tokens;
    }
  }
  chosen.sort((a, b) => a.i - b.i); // keep the file's order in the prompt
  const covered = new Set(chosen.map((it) => it.meta?.scenarioId).filter(Boolean));
  const named = new Set(all.map((it) => it.meta?.scenarioId).filter(Boolean));
  return { selected: chosen.map((it) => it.src) /* the caller's own entries */, skipped: all.length - chosen.length, tokens, scenarios: named.size, scenariosCovered: covered.size };
}

/**
 * Redacted digests for the Discovery prompt. Orders are given aliases (order-1, order-2, …) so
 * order numbers never reach the model; `aliases` maps them back (to the case id when there is one).
 * With includeHints, each order also carries the reviewer's scenario name and label (never the
 * agreed score or notes).
 */
export function discoveryDigests(items, { tokenBudget = DEFAULT_DISCOVERY_BUDGET, includeHints = false } = {}) {
  const sel = selectForDiscovery(items, { tokenBudget });
  const aliases = new Map();
  const digests = sel.selected.map(({ history, meta }, i) => {
    const alias = `order-${i + 1}`;
    aliases.set(alias, meta?.caseId || orderIdOf(history));
    const { redact } = makeRedactor(history);
    const hint = includeHints && meta && (meta.scenarioName || meta.label) ? { scenario: meta.scenarioName || meta.scenarioId || null, label: meta.label || null } : null;
    return { ...redact(digestOf(history).digest), orderId: alias, ...(hint ? { hint: redact(hint) } : {}) };
  });
  return { digests, aliases, skipped: sel.skipped, scenarios: sel.scenarios, scenariosCovered: sel.scenariosCovered, tokens: estimateTokens(digests) };
}

/**
 * Ask the Discovery LLM for a framework.
 * @returns {{ framework, rationale, openQuestions, usage, model, sent, skipped, scenarios, scenariosCovered }}
 */
export async function discoverFramework(settings, items, { version = 1, instructions = '', tokenBudget, includeHints = false, fetchImpl } = {}) {
  if (!items.length) throw new Error('Add some historical orders first.');
  const { digests, aliases, skipped, scenarios, scenariosCovered } = discoveryDigests(items, { tokenBudget, includeHints });
  if (!digests.length) throw new Error('No order fits in the token budget. Choose a larger budget.');
  const res = await callModel(settings, { system: DISCOVERY_SYSTEM, messages: [{ role: 'user', content: discoveryUserMessage(digests, { instructions, hints: includeHints }) }], tool: DISCOVERY_TOOL }, fetchImpl);
  const out = res.json?.framework ? res.json : res.json?.events ? { framework: res.json } : null;
  if (!out) throw new Error('The Discovery model did not return a framework. Try again or choose another model.');
  const raw = out.framework;
  // scenarios cite aliases: map them back to the real order (or case) ids
  for (const s of raw.scenarios || []) s.orderIds = (s.orderIds || []).map((a) => aliases.get(a) || a);
  const now = new Date().toISOString();
  const coverage = scenarios ? `, covering ${scenariosCovered} of ${scenarios} scenarios` : '';
  const framework = normalizeFramework(raw, { version, status: 'draft', source: 'discovery', model: res.model || settings.model, createdAt: now, changelog: [{ version, date: now, source: 'discovery', summary: `Discovered from ${digests.length} historical order${digests.length === 1 ? '' : 's'}${coverage}${includeHints ? ', with the reviewer\'s scenario names and labels' : ''}.` }] });
  return { framework, rationale: String(out.rationale || ''), openQuestions: Array.isArray(out.openQuestions) ? out.openQuestions.map(String) : [], usage: res.usage, model: res.model, sent: digests.length, skipped, scenarios, scenariosCovered };
}

/**
 * Revise a draft from the reviewer's feedback. The draft keeps its version number until it is
 * approved; every revision is recorded in its changelog.
 * @returns {{ framework, changeSummary, response, diff, usage, model }}
 */
export async function refineFramework(settings, draft, feedback, { context = '', fetchImpl } = {}) {
  const text = String(feedback || '').trim();
  if (!text) throw new Error('Write what you would like to change.');
  const { scenarios, ...revisable } = frameworkForPrompt(draft);
  const res = await callModel(settings, { system: REFINE_SYSTEM, messages: [{ role: 'user', content: refineUserMessage(revisable, text, { context }) }], tool: REFINE_TOOL }, fetchImpl);
  const raw = res.json?.framework || (res.json?.events ? res.json : null);
  if (!raw) throw new Error('The model did not return a revised framework. Try again.');
  const now = new Date().toISOString();
  const changeSummary = Array.isArray(res.json?.changeSummary) ? res.json.changeSummary.map(String) : [];
  // scenarios are discovery's record of the data; refinement does not touch them
  raw.scenarios = draft.scenarios;
  const framework = normalizeFramework(raw, {
    version: draft.version, status: 'draft', parentVersion: draft.parentVersion, source: draft.source === 'discovery' ? 'discovery' : draft.source, model: draft.model, createdAt: draft.createdAt,
    changelog: [...(draft.changelog || []), { version: draft.version, date: now, source: 'refinement', summary: `Reviewer: "${text.slice(0, 300)}"${changeSummary.length ? ` → ${changeSummary.join('; ')}` : ''}` }],
  });
  const diff = diffFrameworks(draft, framework);
  return { framework, changeSummary: changeSummary.length ? changeSummary : describeDiff(diff), response: String(res.json?.response || ''), diff, usage: res.usage, model: res.model };
}
