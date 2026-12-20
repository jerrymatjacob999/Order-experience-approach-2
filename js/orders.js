// Order history helpers: version access, merging patches, and resolving evidence paths.
// An order history is NDC/ONE Order style: changeGroup[].changeOperationGroup[] with an
// orderVersionNumber and changeOperation[] records whose new/old sides carry order patches.

/** All change-operation groups (order versions) sorted by version number. */
export function getVersions(history) {
  const groups = [];
  for (const cg of history?.changeGroup || []) {
    for (const g of cg?.changeOperationGroup || []) groups.push(g);
  }
  return groups.sort((a, b) => (a.orderVersionNumber ?? 0) - (b.orderVersionNumber ?? 0));
}

export const ORDER_FORMAT_HELP = 'Orders must be versioned order histories: changeGroup[].changeOperationGroup[] with orderVersionNumber and changeOperation[].new.order, as in the sample orders.';

/** Why an object cannot be read as an order history, or null when it can. */
export function orderFormatProblem(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return 'it is not an order history object.';
  if (!Array.isArray(h.changeGroup)) return 'it has no changeGroup list.';
  if (!h.changeGroup.length) return 'its changeGroup list is empty.';
  if (getVersions(h).some((g) => Array.isArray(g?.changeOperation) && g.changeOperation.length)) return null;
  return 'none of its changeGroup entries has a changeOperationGroup with changeOperation records, so there are no order versions to read.';
}

/**
 * Every order in an uploaded JSON value, whatever the wrapper:
 *   - one order history
 *   - a list of order histories
 *   - a golden-set file { goldenSet, cases: [{ caseId, scenarioId, scenarioName, label, order }] }
 *     or a bare list of such cases (the order may also be under "history")
 *   - { orders: [...] }
 * Case details (id, scenario, label) are kept as `meta`; agreed scores and notes are not, so they
 * can never reach the Discovery or Classification models.
 * @returns {{ orders: [{ name, history, meta }], skipped: [string] }}
 */
export function extractOrders(data, name = 'file') {
  const orders = [];
  const skipped = [];
  const take = (h, meta, where) => {
    const bad = orderFormatProblem(h);
    if (bad) skipped.push(`${where}: ${bad}`);
    else orders.push({ name: meta?.caseId ? `${name} · ${meta.caseId}` : name, history: h, meta: meta || null });
  };
  const fromCase = (c, i) => {
    const h = c.order || c.history;
    const meta = Object.fromEntries(Object.entries({ caseId: c.caseId || c.id, scenarioId: c.scenarioId || c.scenario, scenarioName: c.scenarioName || c.title, label: c.label }).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
    take(h, Object.keys(meta).length ? meta : null, `${name}, case ${c.caseId || i + 1}`);
  };
  const isCase = (x) => x && typeof x === 'object' && !Array.isArray(x) && !x.changeGroup && (x.order || x.history);
  const list = (arr) => arr.forEach((x, i) => (isCase(x) ? fromCase(x, i) : take(x, null, `${name}, item ${i + 1}`)));
  if (Array.isArray(data)) list(data);
  else if (data && Array.isArray(data.cases)) list(data.cases);
  else if (data && Array.isArray(data.orders)) list(data.orders);
  else if (isCase(data)) fromCase(data, 0);
  else take(data, null, name);
  return { orders, skipped };
}

/** The order id, from the top level or the first version that names it. */
export function orderIdOf(h) {
  if (h?.orderId) return String(h.orderId);
  for (const g of getVersions(h)) for (const op of g.changeOperation || []) if (op?.new?.order?.orderId) return String(op.new.order.orderId);
  return 'unknown-order';
}

export function isEntityArray(v) {
  return Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === 'object' && 'entityId' in x);
}

export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Merge an order patch into a running order state. Arrays of entities merge by entityId. */
export function mergeInto(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (isEntityArray(v)) {
      const arr = Array.isArray(target[k]) ? target[k] : (target[k] = []);
      for (const item of v) {
        const existing = arr.find((x) => x && x.entityId === item.entityId);
        if (existing) mergeInto(existing, item);
        else arr.push(clone(item));
      }
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== 'object' || Array.isArray(target[k])) target[k] = {};
      mergeInto(target[k], v);
    } else {
      target[k] = clone(v);
    }
  }
  return target;
}

/*
 * Evidence path syntax (human readable and machine resolvable):
 *   v3.new.order.orderItems[#1].serviceItems[#5].attributeExtensions.voucherCode
 * [#n] selects the array element whose entityId is n, [n] selects index n.
 */
const SEG_RE = /^([^[\]]+)((?:\[[^\]]+\])*)$/;

export function resolvePath(history, path) {
  if (typeof path !== 'string') return { ok: false, reason: 'not a string' };
  const m = path.trim().match(/^v(\d+)(?:\/(\d+))?\.(new|old)\.(.+)$/);
  if (!m) return { ok: false, reason: 'path must start with v<version>.new|old.' };
  const version = Number(m[1]);
  const group = getVersions(history).find((g) => g.orderVersionNumber === version);
  if (!group) return { ok: false, reason: `version ${version} does not exist` };
  const ops = group.changeOperation || [];
  const candidates = m[2] !== undefined ? [ops[Number(m[2])]] : ops;
  for (const op of candidates) {
    if (!op) continue;
    let cur = op[m[3]];
    let ok = true;
    for (const seg of splitPath(m[4])) {
      const sm = seg.match(SEG_RE);
      if (!sm || cur == null) { ok = false; break; }
      cur = cur[sm[1]];
      for (const sel of sm[2].match(/\[[^\]]+\]/g) || []) {
        if (!Array.isArray(cur)) { ok = false; break; }
        const inner = sel.slice(1, -1);
        cur = inner.startsWith('#') ? cur.find((x) => x && String(x.entityId) === inner.slice(1)) : cur[Number(inner)];
        if (cur === undefined) { ok = false; break; }
      }
      if (!ok || cur === undefined) { ok = false; break; }
    }
    if (ok && cur !== undefined) return { ok: true, value: cur };
  }
  return { ok: false, reason: 'path not found on the order' };
}

function splitPath(p) {
  const out = [];
  let buf = '';
  let depth = 0;
  for (const ch of p) {
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (ch === '.' && depth === 0) { out.push(buf); buf = ''; } else buf += ch;
  }
  if (buf) out.push(buf);
  return out;
}

export function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
}
