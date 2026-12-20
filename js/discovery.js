// Discovery LLM and human governance: propose a framework from historical orders, then revise it
// from the reviewer's plain-language feedback until they approve it.

import { callModel } from './llm.js';
import { digestOrder, estimateTokens } from './digest.js';
import { makeRedactor } from './privacy.js';
import { orderIdOf } from './orders.js';
import { normalizeFramework, frameworkForPrompt, diffFrameworks, describeDiff } from './framework.js';
import { DISCOVERY_TOOL, DISCOVERY_SYSTEM, discoveryUserMessage, REFINE_TOOL, REFINE_SYSTEM, refineUserMessage } from './prompts.js';

export const MAX_DISCOVERY_ORDERS = 40;

/**
 * Redacted digests for the Discovery prompt. Orders are given aliases (order-1, order-2, …) so
 * order numbers never reach the model; `aliases` maps them back.
 */
export function discoveryDigests(histories, { maxOrders = MAX_DISCOVERY_ORDERS } = {}) {
  const used = histories.slice(0, maxOrders);
  const aliases = new Map();
  const digests = used.map((h, i) => {
    const alias = `order-${i + 1}`;
    aliases.set(alias, orderIdOf(h));
    const { redact } = makeRedactor(h);
    return { ...redact(digestOrder(h)), orderId: alias };
  });
  return { digests, aliases, skipped: histories.length - used.length, tokens: estimateTokens(digests) };
}

/**
 * Ask the Discovery LLM for a framework.
 * @returns {{ framework, rationale, openQuestions, usage, model, skipped }}
 */
export async function discoverFramework(settings, histories, { version = 1, instructions = '', maxOrders, fetchImpl } = {}) {
  if (!histories.length) throw new Error('Add some historical orders first.');
  const { digests, aliases, skipped } = discoveryDigests(histories, { maxOrders });
  const res = await callModel(settings, { system: DISCOVERY_SYSTEM, messages: [{ role: 'user', content: discoveryUserMessage(digests, { instructions }) }], tool: DISCOVERY_TOOL }, fetchImpl);
  const out = res.json?.framework ? res.json : res.json?.events ? { framework: res.json } : null;
  if (!out) throw new Error('The Discovery model did not return a framework. Try again or choose another model.');
  const raw = out.framework;
  // scenarios cite aliases: map them back to the real order ids
  for (const s of raw.scenarios || []) s.orderIds = (s.orderIds || []).map((a) => aliases.get(a) || a);
  const now = new Date().toISOString();
  const framework = normalizeFramework(raw, { version, status: 'draft', source: 'discovery', model: res.model || settings.model, createdAt: now, changelog: [{ version, date: now, source: 'discovery', summary: `Discovered from ${digests.length} historical order${digests.length === 1 ? '' : 's'}.` }] });
  return { framework, rationale: String(out.rationale || ''), openQuestions: Array.isArray(out.openQuestions) ? out.openQuestions.map(String) : [], usage: res.usage, model: res.model, skipped };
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
