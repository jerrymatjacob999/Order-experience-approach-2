// The Event & Impact Framework: the explicit, versioned, human-governed contract between the
// models. The Discovery LLM proposes it, a human refines and approves it, the Classification LLM
// maps order changes onto its events, and THIS module turns those classifications into a score.
// The score is plain arithmetic over the approved framework, so anyone can recompute it by hand.
//
// framework = {
//   version, status: 'draft' | 'approved' | 'superseded', parentVersion, createdAt, approvedAt,
//   source: 'discovery' | 'refinement' | 'learning-loop' | 'import',
//   name, baseline, bands: [{ name, min }], confidenceThreshold,
//   scoringPrinciples: [string], classificationGuidance: [string],
//   events: [{ code, name, category, description, recognitionCues: [string], points,
//              modifiers: [{ id, description, points }], maxPerOrder }],
//   scenarios: [{ name, description, orderIds }], changelog: [{ version, date, source, summary }]
// }

export const CATEGORIES = ['disruption', 'recovery', 'customer_effort', 'service_failure', 'fulfilment', 'commercial', 'lifecycle', 'administrative'];
export const DEFAULT_BANDS = [{ name: 'Excellent', min: 85 }, { name: 'Good', min: 70 }, { name: 'Fair', min: 50 }, { name: 'Poor', min: 0 }];
export const DEFAULT_THRESHOLD = 0.7;

const num = (v, d = 0) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);
const round1 = (v) => Math.round(v * 10) / 10;
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const strList = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);

/** UPPER_SNAKE code from any text. */
export function toCode(s) {
  return String(s || '').trim().replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
}

function normEvent(e, i) {
  const code = toCode(e?.code || e?.name) || `EVENT_${i + 1}`;
  const seen = new Set();
  const modifiers = (Array.isArray(e?.modifiers) ? e.modifiers : []).map((m, j) => {
    let id = toCode(m?.id || m?.description) || `M${j + 1}`;
    while (seen.has(id)) id += '_2';
    seen.add(id);
    return { id, description: String(m?.description || '').trim(), points: round1(num(m?.points)) };
  });
  const cap = e?.maxPerOrder == null || e?.maxPerOrder === '' ? null : Math.max(1, Math.round(num(e.maxPerOrder, 1)));
  return {
    code,
    name: String(e?.name || code).trim(),
    category: String(e?.category || 'administrative').trim().toLowerCase().replace(/[\s-]+/g, '_'),
    description: String(e?.description || '').trim(),
    recognitionCues: strList(e?.recognitionCues),
    points: round1(num(e?.points)),
    modifiers,
    maxPerOrder: cap,
  };
}

/** A clean framework from model output or an imported file. Bookkeeping comes from meta. */
export function normalizeFramework(raw = {}, meta = {}) {
  const events = [];
  const codes = new Set();
  (Array.isArray(raw.events) ? raw.events : []).forEach((e, i) => {
    const ev = normEvent(e, i);
    while (codes.has(ev.code)) ev.code += '_2';
    codes.add(ev.code);
    events.push(ev);
  });
  const bands = (Array.isArray(raw.bands) && raw.bands.length ? raw.bands : DEFAULT_BANDS)
    .map((b) => ({ name: String(b?.name || '').trim() || 'Band', min: clamp(num(b?.min), 0, 100) }))
    .sort((a, b) => b.min - a.min);
  if (!bands.some((b) => b.min === 0)) bands.push({ name: 'Poor', min: 0 });
  const threshold = num(raw.confidenceThreshold, DEFAULT_THRESHOLD);
  return {
    version: meta.version ?? raw.version ?? 1,
    status: meta.status ?? raw.status ?? 'draft',
    parentVersion: meta.parentVersion ?? raw.parentVersion ?? null,
    createdAt: meta.createdAt ?? raw.createdAt ?? new Date().toISOString(),
    approvedAt: meta.approvedAt ?? raw.approvedAt ?? null,
    source: meta.source ?? raw.source ?? 'import',
    model: meta.model ?? raw.model ?? null,
    name: String(raw.name || 'Order Experience Framework').trim(),
    baseline: clamp(num(raw.baseline, 80), 0, 100),
    bands,
    confidenceThreshold: clamp(threshold > 1 ? threshold / 100 : threshold, 0, 1),
    scoringPrinciples: strList(raw.scoringPrinciples),
    classificationGuidance: strList(raw.classificationGuidance),
    events,
    scenarios: (Array.isArray(raw.scenarios) ? raw.scenarios : []).map((s) => ({ name: String(s?.name || '').trim(), description: String(s?.description || '').trim(), orderIds: strList(s?.orderIds) })).filter((s) => s.name),
    changelog: Array.isArray(meta.changelog ?? raw.changelog) ? (meta.changelog ?? raw.changelog) : [],
  };
}

/** Problems that stop a framework from being approved (empty list: fine). */
export function validateFramework(fw) {
  const out = [];
  if (!fw?.events?.length) out.push('The framework has no events.');
  for (const e of fw?.events || []) {
    if (!e.description) out.push(`${e.code} has no description, so the classifier cannot tell when it applies.`);
    if (!e.recognitionCues.length) out.push(`${e.code} has no recognition cues (which order changes signal it).`);
    if (Math.abs(e.points) > 100) out.push(`${e.code} moves the score by ${e.points} points, more than the whole scale.`);
  }
  return out;
}

export function bandFor(fw, score) {
  return (fw.bands || DEFAULT_BANDS).find((b) => score >= b.min)?.name || 'Poor';
}

export const eventByCode = (fw, code) => (fw?.events || []).find((e) => e.code === code);

/**
 * Score a set of classified observations against a framework. Deterministic.
 * observation: { code | null, modifierIds: [string], confidence: 0..1, ... }
 * An observation counts in the score when its code is a framework event. It is low confidence
 * when its confidence is under the framework threshold or it matched no framework event;
 * those go to the learning loop.
 */
export function scoreObservations(fw, observations) {
  const used = new Map();
  const events = observations.map((o) => {
    const ev = o.code ? eventByCode(fw, o.code) : null;
    const confidence = clamp(num(o.confidence, 0), 0, 1);
    const lowConfidence = !ev || confidence < fw.confidenceThreshold;
    if (!ev) return { ...o, code: null, confidence, basePoints: 0, modifiers: [], points: 0, capped: false, lowConfidence };
    const mods = [...new Set(o.modifierIds || [])].map((id) => ev.modifiers.find((m) => m.id === id)).filter(Boolean);
    const n = (used.get(ev.code) || 0) + 1;
    used.set(ev.code, n);
    const capped = ev.maxPerOrder != null && n > ev.maxPerOrder;
    const raw = ev.points + mods.reduce((s, m) => s + m.points, 0);
    return { ...o, confidence, basePoints: ev.points, modifiers: mods.map((m) => ({ id: m.id, points: m.points, description: m.description })), points: capped ? 0 : round1(raw), capped, lowConfidence };
  });
  const sum = (list) => list.reduce((s, e) => s + e.points, 0);
  const score = round1(clamp(fw.baseline + sum(events), 0, 100));
  const confident = events.filter((e) => !e.lowConfidence);
  const scoreExcludingLowConfidence = round1(clamp(fw.baseline + sum(confident), 0, 100));
  // overall confidence: weighted by how much each event moves the score
  const weight = (e) => Math.max(1, Math.abs(e.points));
  const totalW = events.reduce((s, e) => s + weight(e), 0);
  const confidence = events.length ? round1((events.reduce((s, e) => s + e.confidence * weight(e), 0) / totalW) * 100) / 100 : 1;
  return {
    baseline: fw.baseline,
    events,
    score,
    band: bandFor(fw, score),
    confidence,
    lowConfidenceCount: events.length - confident.length,
    scoreExcludingLowConfidence,
    provisional: events.length !== confident.length,
  };
}

// ------------------------------------------------------------------ versions & diffs

const SETTINGS = ['name', 'baseline', 'confidenceThreshold'];
const EVENT_FIELDS = ['name', 'category', 'description', 'points', 'maxPerOrder', 'recognitionCues', 'modifiers'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What changed between two frameworks, for the reviewer. */
export function diffFrameworks(a, b) {
  const d = { settings: [], added: [], removed: [], changed: [], principles: { added: [], removed: [] }, guidance: { added: [], removed: [] }, bands: !same(a?.bands, b?.bands) ? { from: a?.bands, to: b?.bands } : null };
  if (!a) { d.added = (b?.events || []).map((e) => e.code); return d; }
  for (const k of SETTINGS) if (!same(a[k], b[k])) d.settings.push({ field: k, from: a[k], to: b[k] });
  const ac = new Map(a.events.map((e) => [e.code, e]));
  const bc = new Map(b.events.map((e) => [e.code, e]));
  for (const [code] of bc) if (!ac.has(code)) d.added.push(code);
  for (const [code] of ac) if (!bc.has(code)) d.removed.push(code);
  for (const [code, eb] of bc) {
    const ea = ac.get(code);
    if (!ea) continue;
    const fields = EVENT_FIELDS.filter((f) => !same(ea[f], eb[f])).map((f) => ({ field: f, from: ea[f], to: eb[f] }));
    if (fields.length) d.changed.push({ code, fields });
  }
  for (const [key, field] of [['principles', 'scoringPrinciples'], ['guidance', 'classificationGuidance']]) {
    d[key].added = b[field].filter((x) => !a[field].includes(x));
    d[key].removed = a[field].filter((x) => !b[field].includes(x));
  }
  return d;
}

export function diffIsEmpty(d) {
  return !d.settings.length && !d.added.length && !d.removed.length && !d.changed.length && !d.principles.added.length && !d.principles.removed.length && !d.guidance.added.length && !d.guidance.removed.length && !d.bands;
}

/** One-line descriptions of a diff. */
export function describeDiff(d) {
  const out = [];
  for (const s of d.settings) out.push(`${s.field}: ${JSON.stringify(s.from)} → ${JSON.stringify(s.to)}`);
  if (d.bands) out.push(`bands: ${d.bands.to.map((b) => `${b.name} ≥ ${b.min}`).join(', ')}`);
  for (const c of d.added) out.push(`added event ${c}`);
  for (const c of d.removed) out.push(`removed event ${c}`);
  for (const c of d.changed) out.push(`${c.code}: ${c.fields.map((f) => (f.field === 'points' || f.field === 'maxPerOrder' ? `${f.field} ${f.from} → ${f.to}` : `${f.field} changed`)).join(', ')}`);
  for (const p of d.principles.added) out.push(`added principle: ${p}`);
  for (const p of d.principles.removed) out.push(`removed principle: ${p}`);
  for (const g of d.guidance.added) out.push(`added guidance: ${g}`);
  for (const g of d.guidance.removed) out.push(`removed guidance: ${g}`);
  return out;
}

/** The fields a model sees and may change (no bookkeeping). */
export function frameworkForPrompt(fw) {
  const { version, status, parentVersion, createdAt, approvedAt, source, model, changelog, ...rest } = fw;
  return rest;
}

/** Mark a draft approved; the previous approved version becomes superseded. */
export function approve(frameworks, draft, { summary = '', now = new Date().toISOString() } = {}) {
  const problems = validateFramework(draft);
  if (problems.length) throw new Error(`The framework cannot be approved yet: ${problems.join(' ')}`);
  const approved = { ...draft, status: 'approved', approvedAt: now, changelog: [...(draft.changelog || []), { version: draft.version, date: now, source: draft.source, summary: summary || `Approved version ${draft.version}.` }] };
  const list = frameworks.filter((f) => f.version !== draft.version).map((f) => (f.status === 'approved' ? { ...f, status: 'superseded' } : f));
  return { frameworks: [...list, approved].sort((a, b) => a.version - b.version), approved };
}

export const activeFramework = (frameworks) => [...(frameworks || [])].reverse().find((f) => f.status === 'approved') || null;
export const nextVersion = (frameworks) => Math.max(0, ...(frameworks || []).map((f) => f.version)) + 1;

// ------------------------------------------------------------------ learning-loop proposals

export const PROPOSAL_TYPES = ['add_event', 'update_event', 'add_modifier', 'add_guidance', 'retire_event', 'no_change'];

/**
 * Apply human-approved proposals to a framework, giving the next draft version. Deterministic,
 * so the change the human approved is exactly the change that is made.
 * proposal: { type, eventCode?, event?, changes?, modifier?, guidance?, rationale, themeId? }
 * @returns {{ framework, applied: [string], skipped: [string] }}
 */
export function applyProposals(base, proposals, meta = {}) {
  const fw = JSON.parse(JSON.stringify(base));
  const applied = [];
  const skipped = [];
  for (const p of proposals) {
    const tag = p.themeTitle ? ` (theme "${p.themeTitle}")` : '';
    const ev = p.eventCode ? fw.events.find((e) => e.code === toCode(p.eventCode)) : null;
    switch (p.type) {
      case 'add_event': {
        const e = normEvent(p.event || {}, fw.events.length);
        if (fw.events.some((x) => x.code === e.code)) { skipped.push(`${e.code} already exists${tag}.`); break; }
        fw.events.push(e);
        applied.push(`Added event ${e.code} (${e.points > 0 ? '+' : ''}${e.points})${tag}.`);
        break;
      }
      case 'update_event': {
        if (!ev) { skipped.push(`No event ${p.eventCode} to update${tag}.`); break; }
        const c = p.changes || {};
        const notes = [];
        if (c.name) { ev.name = String(c.name); notes.push('name'); }
        if (c.description) { ev.description = String(c.description); notes.push('description'); }
        if (c.category) { ev.category = String(c.category); notes.push('category'); }
        if (c.points != null && Number.isFinite(Number(c.points))) { notes.push(`points ${ev.points} → ${round1(Number(c.points))}`); ev.points = round1(Number(c.points)); }
        if (c.maxPerOrder !== undefined && c.maxPerOrder !== null) { ev.maxPerOrder = Math.max(1, Math.round(Number(c.maxPerOrder))); notes.push(`maxPerOrder ${ev.maxPerOrder}`); }
        const cues = strList(c.addRecognitionCues).filter((x) => !ev.recognitionCues.includes(x));
        if (cues.length) { ev.recognitionCues.push(...cues); notes.push(`${cues.length} recognition cue(s)`); }
        if (!notes.length) { skipped.push(`Nothing to change on ${ev.code}${tag}.`); break; }
        applied.push(`Updated ${ev.code}: ${notes.join(', ')}${tag}.`);
        break;
      }
      case 'add_modifier': {
        if (!ev) { skipped.push(`No event ${p.eventCode} for the modifier${tag}.`); break; }
        const m = { id: toCode(p.modifier?.id || p.modifier?.description) || `M${ev.modifiers.length + 1}`, description: String(p.modifier?.description || ''), points: round1(num(p.modifier?.points)) };
        if (ev.modifiers.some((x) => x.id === m.id)) { skipped.push(`${ev.code} already has modifier ${m.id}${tag}.`); break; }
        ev.modifiers.push(m);
        applied.push(`Added modifier ${m.id} (${m.points > 0 ? '+' : ''}${m.points}) to ${ev.code}${tag}.`);
        break;
      }
      case 'add_guidance': {
        const g = String(p.guidance || '').trim();
        if (!g || fw.classificationGuidance.includes(g)) { skipped.push(`Guidance empty or already present${tag}.`); break; }
        fw.classificationGuidance.push(g);
        applied.push(`Added classification guidance${tag}.`);
        break;
      }
      case 'retire_event': {
        if (!ev) { skipped.push(`No event ${p.eventCode} to retire${tag}.`); break; }
        fw.events = fw.events.filter((e) => e !== ev);
        applied.push(`Retired event ${ev.code}${tag}.`);
        break;
      }
      default:
        skipped.push(`No framework change proposed${tag}.`);
    }
  }
  const framework = normalizeFramework(fw, { version: meta.version ?? base.version + 1, status: 'draft', parentVersion: base.version, source: 'learning-loop', changelog: base.changelog, createdAt: meta.now, model: base.model });
  return { framework, applied, skipped };
}
