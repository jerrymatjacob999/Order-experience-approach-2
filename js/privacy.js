// Personal details carry no information about how an order went, so the model never sees them.
// Before scoring, passenger names, e-mail addresses, the order id and ticket numbers in the
// prompt are swapped for neutral placeholders ("Passenger 1", "this order"). Afterwards the
// placeholders in the model's explanations are swapped back so people still read real names.
// This keeps two customers with the same experience on the same score, whatever their name
// or booking number.

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function walkStrings(node, fn) {
  if (typeof node === 'string') return fn(node);
  if (Array.isArray(node)) return node.map((x) => walkStrings(x, fn));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walkStrings(v, fn)]));
  return node;
}

function collectAll(node, keys, out = []) {
  if (Array.isArray(node)) node.forEach((x) => collectAll(x, keys, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (keys.includes(k) && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) out.push(String(v).trim());
      else collectAll(v, keys, out);
    }
  }
  return out;
}

function individualsOf(history) {
  const byId = new Map();
  (function walk(n) {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n.individuals)) {
      for (const i of n.individuals) {
        if (!i || i.entityId == null) continue;
        const cur = byId.get(i.entityId) || {};
        byId.set(i.entityId, { ...cur, ...Object.fromEntries(Object.entries(i).filter(([, v]) => v != null && v !== '')) });
      }
    }
    Object.values(n).forEach(walk);
  })(history);
  return [...byId.entries()].sort((a, b) => Number(a[0]) - Number(b[0])).map(([, i]) => i);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Build a redactor for one order history.
 * @returns {{ redact: (value: any) => any, restore: (value: any) => any, placeholders: Map<string,string> }}
 */
export function makeRedactor(history, orderId = history?.orderId) {
  const pairs = []; // [original, placeholder]
  const restoreMap = new Map(); // placeholder -> display name
  const pax = individualsOf(history);
  const surnameCount = new Map();
  for (const p of pax) if (p.surname) surnameCount.set(p.surname, (surnameCount.get(p.surname) || 0) + 1);

  pax.forEach((p, i) => {
    const tag = `Passenger ${i + 1}`;
    const given = (p.givenName || '').trim();
    const sur = (p.surname || '').trim();
    const full = [given, sur].filter(Boolean).join(' ');
    if (full) restoreMap.set(tag, full);
    if (p.titleName && full) pairs.push([`${p.titleName} ${full}`, tag]);
    if (given && sur) pairs.push([full, tag], [`${sur} ${given}`, tag], [`${sur}/${given}`, tag]);
    if (given) pairs.push([given, tag]);
    if (p.surnameEnglish && p.surnameEnglish !== sur && given) pairs.push([`${given} ${p.surnameEnglish}`, tag]);
    // a family name shared by several passengers says nothing on its own: drop it
    if (sur) pairs.push([sur, surnameCount.get(sur) > 1 ? '' : tag]);
    if (p.surnameEnglish && p.surnameEnglish !== sur) pairs.push([p.surnameEnglish, surnameCount.get(sur) > 1 ? '' : tag]);
  });
  // other people named on the order (contacts) are not passengers but still personal data
  for (const n of collectAll(history, ['fullName'])) if (!pairs.some(([o]) => o === n)) pairs.push([n, 'the contact']);
  if (orderId) pairs.push([`Order ${orderId}`, 'The order'], [`order ${orderId}`, 'the order'], [String(orderId), 'this order']);
  [...new Set(collectAll(history, ['ticketNumber']))].forEach((t, i) => pairs.push([t, `ticket ${i + 1}`]));

  // longest first, so "Ms Pooja Saxena" wins over "Pooja"
  const uniq = [...new Map(pairs.filter(([o]) => o && o.length > 1).map((p) => [p[0], p[1]])).entries()].sort((a, b) => b[0].length - a[0].length);
  const table = new Map(uniq);
  const re = uniq.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(${uniq.map(([o]) => esc(o)).join('|')})(?![\\p{L}\\p{N}_])`, 'gu') : null;

  const tidy = (s) => s.replace(/ {2,}/g, ' ').replace(/ ([,.;:)])/g, '$1').replace(/\( /g, '(');
  const redactString = (s) => {
    let out = s.replace(EMAIL, 'the e-mail on file');
    if (re) out = out.replace(re, (m) => table.get(m) ?? m);
    return out === s ? s : tidy(out);
  };
  const restoreString = (s) => s.replace(/\bPassenger (\d+)\b/g, (m) => restoreMap.get(m) || m);

  return {
    redact: (value) => walkStrings(value, redactString),
    restore: (value) => walkStrings(value, restoreString),
    placeholders: restoreMap,
  };
}
