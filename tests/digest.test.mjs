import test from 'node:test';
import assert from 'node:assert/strict';
import { digestOrder, changeIndex } from '../js/digest.js';
import { resolvePath } from '../js/orders.js';
import { sample, SAMPLE_FILES } from './helpers.mjs';

test('every sample digests into versions with changes', () => {
  for (const f of SAMPLE_FILES) {
    const d = digestOrder(sample(f));
    assert.ok(d.versionCount >= 2, f);
    assert.ok(d.versions.every((v) => v.changes.length > 0), `${f}: a version without changes`);
  }
});

test('the delay shows up as changed departure time and added delay attributes', () => {
  const d = digestOrder(sample('goodwill-voucher-after-delay.json'));
  const v2 = d.versions.find((v) => v.version === 2);
  const dep = v2.changes.find((c) => c.path.endsWith('dep.scheduledDateTime'));
  assert.equal(dep.kind, 'changed');
  assert.equal(dep.from, '2026-11-05T01:00:00.000+00:00');
  assert.equal(dep.to, '2026-11-05T06:30:00.000+00:00');
  const ext = v2.changes.find((c) => c.path.endsWith('products[#3].attributeExtensions'));
  assert.equal(ext.value.delayMinutes, 330);
});

test('change refs are unique and every path resolves against the raw order', () => {
  for (const f of SAMPLE_FILES) {
    const h = sample(f);
    const d = digestOrder(h);
    const idx = changeIndex(d);
    assert.equal(idx.size, d.versions.reduce((n, v) => n + v.changes.length, 0), `${f}: duplicate refs`);
    for (const c of idx.values()) assert.ok(resolvePath(h, c.path).ok, `${f}: ${c.path} does not resolve`);
  }
});

test('bookkeeping fields are left out', () => {
  const d = digestOrder(sample('refund-within-quoted-timeline.json'));
  const text = JSON.stringify(d);
  assert.ok(!text.includes('lastModifiedInfo'));
  assert.ok(!text.includes('"entityType"'));
});
