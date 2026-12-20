import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFramework, validateFramework, scoreObservations, diffFrameworks, describeDiff, approve, activeFramework, applyProposals, nextVersion } from '../js/framework.js';
import { fixture } from './helpers.mjs';

const fw = () => normalizeFramework(fixture('framework-raw.json'), { version: 1, status: 'approved' });

test('normalize cleans codes, bands and threshold', () => {
  const f = normalizeFramework({ events: [{ code: 'flight delay', points: '-5', modifiers: [{ id: 'x', points: 1 }, { id: 'x', points: 2 }] }, { name: 'Flight delay' }], confidenceThreshold: 75, bands: [{ name: 'Good', min: 70 }] });
  assert.deepEqual(f.events.map((e) => e.code), ['FLIGHT_DELAY', 'FLIGHT_DELAY_2']);
  assert.equal(f.events[0].points, -5);
  assert.deepEqual(f.events[0].modifiers.map((m) => m.id), ['X', 'X_2']);
  assert.equal(f.confidenceThreshold, 0.75);
  assert.equal(f.bands.at(-1).min, 0);
});

test('validate flags events a classifier could not use', () => {
  const f = normalizeFramework({ events: [{ code: 'A', points: 1 }] });
  assert.equal(validateFramework(f).length, 2);
  assert.deepEqual(validateFramework(fw()), []);
});

test('score = baseline + event points + modifiers, with caps and low-confidence handling', () => {
  const r = scoreObservations(fw(), [
    { code: 'FLIGHT_DELAY', modifierIds: ['BEYOND_THRESHOLD'], confidence: 0.95 },
    { code: 'GOODWILL_VOUCHER', modifierIds: [], confidence: 0.6 },
    { code: 'GOODWILL_VOUCHER', modifierIds: [], confidence: 0.9 },
    { code: null, modifierIds: [], confidence: 0.4 },
    { code: 'JOURNEY_COMPLETED', modifierIds: ['NOT_A_MODIFIER'], confidence: 0.9 },
  ]);
  assert.deepEqual(r.events.map((e) => e.points), [-15, 4, 0, 0, 3]);
  assert.equal(r.events[2].capped, true);
  assert.equal(r.score, 72);
  assert.equal(r.band, 'Good');
  assert.equal(r.lowConfidenceCount, 2);
  assert.equal(r.provisional, true);
  assert.equal(r.scoreExcludingLowConfidence, 68);
});

test('score is clamped to 0..100', () => {
  const f = fw();
  assert.equal(scoreObservations(f, Array(20).fill({ code: 'FLIGHT_DELAY', modifierIds: [], confidence: 1 })).score, 0);
});

test('diff names added, removed and changed events', () => {
  const a = fw();
  const b = normalizeFramework({ ...fixture('framework-raw.json'), events: [...fixture('framework-raw.json').events.slice(1), { code: 'NEW_ONE', description: 'x', recognitionCues: ['y'], points: -2 }] });
  b.events[0].points = -12;
  const d = diffFrameworks(a, b);
  assert.deepEqual(d.added, ['NEW_ONE']);
  assert.deepEqual(d.removed, ['BOOKING_CREATED']);
  assert.equal(d.changed[0].code, 'FLIGHT_DELAY');
  assert.ok(describeDiff(d).includes('FLIGHT_DELAY: points -10 → -12'));
});

test('approve supersedes the previous version and refuses an unusable draft', () => {
  const v1 = fw();
  const v2 = { ...normalizeFramework(fixture('framework-raw.json'), { version: 2, status: 'draft' }) };
  const { frameworks, approved } = approve([v1], v2, { summary: 'ok' });
  assert.equal(approved.status, 'approved');
  assert.equal(frameworks.find((f) => f.version === 1).status, 'superseded');
  assert.equal(activeFramework(frameworks).version, 2);
  assert.equal(nextVersion(frameworks), 3);
  assert.throws(() => approve([], normalizeFramework({ events: [] })), /cannot be approved/);
});

test('applyProposals makes exactly the approved changes in a new draft', () => {
  const base = fw();
  const { framework, applied, skipped } = applyProposals(base, [
    { type: 'add_event', event: { code: 'MEAL_VOUCHER', name: 'Meal voucher', category: 'recovery', description: 'Meal voucher during a delay', recognitionCues: ['MEAL'], points: 2, modifiers: [], maxPerOrder: 1 } },
    { type: 'update_event', eventCode: 'FLIGHT_DELAY', changes: { points: -12, addRecognitionCues: ['departure scheduledDateTime moved later'] } },
    { type: 'add_modifier', eventCode: 'GOODWILL_VOUCHER', modifier: { id: 'HIGH_VALUE', description: 'Voucher over 100 USD per passenger', points: 2 } },
    { type: 'add_guidance', guidance: 'Vouchers for several passengers in one version are one observation.' },
    { type: 'update_event', eventCode: 'NOPE', changes: { points: 1 } },
    { type: 'no_change' },
  ]);
  assert.equal(framework.version, 2);
  assert.equal(framework.status, 'draft');
  assert.equal(framework.parentVersion, 1);
  assert.equal(framework.events.find((e) => e.code === 'FLIGHT_DELAY').points, -12);
  assert.ok(framework.events.some((e) => e.code === 'MEAL_VOUCHER'));
  assert.equal(framework.events.find((e) => e.code === 'GOODWILL_VOUCHER').modifiers[0].id, 'HIGH_VALUE');
  assert.equal(applied.length, 4);
  assert.equal(skipped.length, 2);
  assert.equal(base.events.find((e) => e.code === 'FLIGHT_DELAY').points, -10, 'base untouched');
});
