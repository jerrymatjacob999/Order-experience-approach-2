// Turns a raw order history into a compact, framework-agnostic change digest: for every order
// version, the fields that actually changed (with their evidence path, old and new value).
//
// Approach 2 deliberately has no hand-written event taxonomy here. The digest only says WHAT
// changed; the Discovery LLM decides which changes are experience events and how much they
// weigh, and the Classification LLM maps an order's changes onto that framework. Every change
// gets a short reference ("v3.2") so the models can cite exactly the changes they used, and the
// app can check those citations exist.

import { getVersions, mergeInto, clone, isEntityArray, orderIdOf } from './orders.js';

// Bookkeeping fields that say nothing about the customer's experience.
const NOISE = new Set(['entityType', 'orderVersionNumber', 'lastModifiedInfo', 'creationDateTime', 'lastModifiedDateTime', 'createdBy', 'modifiedBy', 'version', 'productCatalogVersion', 'employee', 'additionalName', 'languageUsage', 'profileConsentInd', 'profileId', 'staffInd']);
const MAX_STRING = 400;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const empty = (v) => v == null || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);

/** Drop nulls, empty containers and bookkeeping fields; shorten long text. */
export function compact(v) {
  if (typeof v === 'string') return v.length > MAX_STRING ? v.slice(0, MAX_STRING) + '…' : v;
  if (Array.isArray(v)) return v.map(compact).filter((x) => !empty(x));
  if (isObj(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (NOISE.has(k)) continue;
      const c = compact(x);
      if (!empty(c)) out[k] = c;
    }
    return out;
  }
  return v;
}

/** A short human label for an entity, from whatever descriptive fields it carries. */
function labelOf(e) {
  if (!isObj(e)) return '';
  const csa = e.productAttributes?.categorySpecificAttributes || {};
  const psa = e.productAttributes?.productSpecificAttributes || {};
  const mc = psa.marketingCarrierInfo;
  const parts = [
    e.productType, e.productCategory !== e.productType ? e.productCategory : null, e.productSubType,
    mc ? `${mc.carrierCode || ''}${mc.marketingCarrierNumberText || ''}` : null,
    csa.dep?.locationCode && csa.arrival?.locationCode ? `${csa.dep.locationCode}-${csa.arrival.locationCode}` : null,
    e.noteType ? `${e.noteType} note` : null,
    e.serviceStatus ? `status ${e.serviceStatus}` : null,
    e.individualTypeCode ? `passenger (${e.individualTypeCode})` : null,
    e.status && typeof e.status === 'string' ? `status ${e.status}` : null,
    e.type && typeof e.type === 'string' ? e.type : null,
  ].filter(Boolean);
  const label = [...new Set(parts)].join(' ');
  return `#${e.entityId}${label ? ' ' + label : ''}`;
}

/** Walk one patch against the state before it, collecting leaf changes. */
function diffPatch(before, patch, rel, out, ctx) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (NOISE.has(k)) continue;
    const path = rel ? `${rel}.${k}` : k;
    const prev = before ? before[k] : undefined;
    if (isEntityArray(v)) {
      for (const item of v) {
        const old = Array.isArray(prev) ? prev.find((x) => x && x.entityId === item.entityId) : undefined;
        const ipath = `${path}[#${item.entityId}]`;
        const label = `${k} ${labelOf({ ...(old || {}), ...item })}`;
        if (!old) {
          const value = compact(item);
          if (!empty(value)) out.push({ kind: 'added', path: ipath, entity: label, value });
        } else diffPatch(old, item, ipath, out, { entity: label });
      }
    } else if (isObj(v)) {
      if (!isObj(prev)) {
        const value = compact(v);
        if (!empty(value)) out.push({ kind: 'added', path, entity: ctx.entity, value });
      } else diffPatch(prev, v, path, out, ctx);
    } else if (JSON.stringify(prev) !== JSON.stringify(v)) {
      if (v == null && prev == null) continue;
      const to = compact(v);
      const from = compact(prev);
      if (empty(to) && empty(from)) continue;
      out.push({ kind: prev === undefined ? 'added' : v == null ? 'removed' : 'changed', path, entity: ctx.entity, ...(prev !== undefined ? { from } : {}), to });
    }
  }
}

function versionTime(group) {
  for (const op of group.changeOperation || []) {
    const o = op?.new?.order;
    const t = o?.lastModifiedInfo?.dateTime || o?.createdInfo?.dateTime;
    if (t) return t;
  }
  return null;
}

/**
 * The change digest of one order history.
 * @returns {{ orderId, versionCount, versions: [{ version, timestamp, operation, changes: [{ ref, kind, path, entity, from?, to?, value? }] }] }}
 */
export function digestOrder(history) {
  const state = {};
  const versions = [];
  for (const group of getVersions(history)) {
    const v = group.orderVersionNumber;
    const changes = [];
    (group.changeOperation || []).forEach((op, i) => {
      const side = op?.new?.order ? 'new' : op?.old?.order ? 'old' : null;
      if (!side) return;
      const prefix = `v${v}${(group.changeOperation.length > 1 ? `/${i}` : '')}.${side}.order`;
      const found = [];
      if (side === 'new') {
        diffPatch(clone(state), op.new.order, '', found, { entity: '' });
        mergeInto(state, op.new.order);
      } else {
        // a delete: everything named on the old side goes away
        for (const [k, val] of Object.entries(op.old.order)) if (!NOISE.has(k)) found.push({ kind: 'removed', path: k, value: compact(val) });
      }
      for (const c of found) changes.push({ ...c, path: `${prefix}.${c.path}`, operation: op.changeTypeCode });
    });
    versions.push({
      version: v,
      timestamp: versionTime(group),
      operation: [...new Set((group.changeOperation || []).map((o) => o?.changeTypeCode).filter(Boolean))].join('+'),
      changes: changes.map(({ operation, entity, ...c }, i) => ({ ref: `v${v}.${i + 1}`, ...(entity ? { entity } : {}), ...c })),
    });
  }
  return { orderId: orderIdOf(history), versionCount: versions.length, versions };
}

/** Every change in a digest, keyed by its reference. */
export function changeIndex(digest) {
  const m = new Map();
  for (const v of digest.versions) for (const c of v.changes) m.set(c.ref, { ...c, version: v.version, timestamp: v.timestamp });
  return m;
}

/** Rough size of a digest in model tokens (about four characters per token). */
export function estimateTokens(value) {
  return Math.ceil(JSON.stringify(value).length / 4);
}
