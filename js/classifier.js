// Classification LLM: maps one order's changes onto the approved framework with a confidence per
// event. The model classifies; the framework scores (see scoreObservations in framework.js).

import { callModel, engineLabel } from './llm.js';
import { digestOrder, changeIndex } from './digest.js';
import { makeRedactor } from './privacy.js';
import { orderFormatProblem, orderIdOf, uid } from './orders.js';
import { scoreObservations, eventByCode, toCode } from './framework.js';
import { CLASSIFY_TOOL, CLASSIFY_SYSTEM, classifyUserMessage } from './prompts.js';

const UNGROUNDED_CONFIDENCE = 0.3;

/**
 * Check the model's observations against the order and the framework:
 * - change refs must exist in the digest (an observation citing none is capped at low confidence)
 * - codes must be framework events (an unknown code becomes "no event fits")
 * - modifiers must belong to the chosen event
 */
export function validateObservations(framework, digest, raw) {
  const index = changeIndex(digest);
  return (Array.isArray(raw) ? raw : []).map((o) => {
    const notes = [];
    const refs = [...new Set((o.changeRefs || []).map(String))];
    const changeRefs = refs.filter((r) => index.has(r));
    if (changeRefs.length < refs.length) notes.push(`Dropped change refs that are not in the order: ${refs.filter((r) => !index.has(r)).join(', ')}.`);
    let code = o.code == null || o.code === '' || /^(null|none|unmapped)$/i.test(o.code) ? null : toCode(o.code);
    if (code && !eventByCode(framework, code)) { notes.push(`The model used ${code}, which is not in framework version ${framework.version}.`); code = null; }
    const ev = code ? eventByCode(framework, code) : null;
    const modIds = [...new Set((o.modifierIds || []).map(toCode))];
    const modifierIds = ev ? modIds.filter((id) => ev.modifiers.some((m) => m.id === id)) : [];
    if (ev && modifierIds.length < modIds.length) notes.push(`Dropped modifiers that ${code} does not have: ${modIds.filter((id) => !modifierIds.includes(id)).join(', ')}.`);
    let confidence = Number(o.confidence);
    if (!Number.isFinite(confidence)) confidence = 0;
    if (confidence > 1) confidence /= 100;
    if (!changeRefs.length) { notes.push('No valid change refs: the observation is not grounded in the order.'); confidence = Math.min(confidence, UNGROUNDED_CONFIDENCE); }
    return {
      id: uid('OBS'),
      summary: String(o.summary || ''),
      changeRefs,
      code,
      modifierIds,
      confidence: Math.max(0, Math.min(1, confidence)),
      rationale: String(o.rationale || ''),
      uncertainty: o.uncertainty ? String(o.uncertainty) : null,
      validation: notes,
    };
  });
}

/**
 * Classify and score one order history against an approved framework.
 * @returns {{ orderId, scoredAt, frameworkVersion, engine, model, orderSummary, digest, ...scoreObservations }}
 */
export async function classifyOrder(settings, framework, history, { fetchImpl, allowDraft = false } = {}) {
  const problem = orderFormatProblem(history);
  if (problem) throw new Error(`This order cannot be read: ${problem}`);
  // only the evaluation classifies with a draft or an older version (to compare versions)
  if (!framework || (framework.status !== 'approved' && !allowDraft)) throw new Error('Approve a framework before scoring orders.');
  const digest = digestOrder(history);
  const { redact, placeholders } = makeRedactor(history);
  const redacted = redact(digest);
  const res = await callModel(settings, { system: CLASSIFY_SYSTEM, messages: [{ role: 'user', content: classifyUserMessage(framework, redacted) }], tool: CLASSIFY_TOOL }, fetchImpl);
  if (!Array.isArray(res.json?.observations)) throw new Error('The Classification model did not return any events. Try again or choose another model.');
  // texts stay as the model wrote them (with placeholders), so they can go to the clustering
  // model unchanged; the page swaps the placeholders back for names when it shows them
  const observations = validateObservations(framework, digest, res.json.observations);
  const scored = scoreObservations(framework, observations);
  return {
    orderId: orderIdOf(history),
    scoredAt: new Date().toISOString(),
    frameworkVersion: framework.version,
    engine: engineLabel(settings),
    model: res.model || settings.model,
    usage: res.usage,
    orderSummary: String(res.json.orderSummary || ''),
    placeholders: Object.fromEntries(placeholders),
    // the redacted digest travels with the result so the learning loop never needs raw orders
    digest: redacted,
    ...scored,
  };
}

/** Swap "Passenger 1" placeholders in a model text back for the names on the order. */
export function restoreNames(text, placeholders = {}) {
  return String(text ?? '').replace(/\bPassenger (\d+)\b/g, (m) => placeholders[m] || m);
}

/** Re-apply a framework to an earlier classification without calling the model (e.g. after a weight change). */
export function rescore(framework, result) {
  const kept = result.events.map(({ id, summary, changeRefs, code, modifierIds, confidence, rationale, uncertainty, validation }) => ({ id, summary, changeRefs, code: code && eventByCode(framework, code) ? code : null, modifierIds, confidence, rationale, uncertainty, validation }));
  return { ...result, frameworkVersion: framework.version, rescoredFrom: result.frameworkVersion, ...scoreObservations(framework, kept) };
}
