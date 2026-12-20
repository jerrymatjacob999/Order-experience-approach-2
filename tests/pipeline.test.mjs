// The model roles end to end, with the Anthropic API faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverFramework, refineFramework, discoveryDigests } from '../js/discovery.js';
import { classifyOrder, rescore, restoreNames } from '../js/classifier.js';
import { queueItemsFromResult, mergeQueue, clusterQueue, offlineClusters, evolveFramework, resolveThemes, openItems } from '../js/learning.js';
import { normalizeFramework, approve } from '../js/framework.js';
import { strictSchema } from '../js/llm.js';
import { DISCOVERY_TOOL, REFINE_TOOL, CLASSIFY_TOOL, CLUSTER_TOOL } from '../js/prompts.js';
import { sample, fixture, fakeAnthropic, promptOf, SETTINGS, SAMPLE_FILES } from './helpers.mjs';

const approvedV1 = () => normalizeFramework(fixture('framework-raw.json'), { version: 1, status: 'approved' });

test('tool schemas are valid strict schemas (every object closed, every property required)', () => {
  for (const tool of [DISCOVERY_TOOL, REFINE_TOOL, CLASSIFY_TOOL, CLUSTER_TOOL]) {
    (function walk(n, where) {
      if (Array.isArray(n)) return n.forEach((x, i) => walk(x, `${where}[${i}]`));
      if (!n || typeof n !== 'object') return;
      if (n.type === 'object') {
        assert.equal(n.additionalProperties, false, `${tool.name} ${where}`);
        assert.deepEqual([...(n.required || [])].sort(), Object.keys(n.properties).sort(), `${tool.name} ${where}: not every property required`);
      }
      for (const [k, v] of Object.entries(n)) walk(v, `${where}.${k}`);
    })(strictSchema(tool.schema), '$');
  }
});

test('discovery sends redacted digests with aliases and maps scenarios back to real order ids', async () => {
  const histories = SAMPLE_FILES.map(sample);
  const { fetchImpl, calls } = fakeAnthropic({ submit_framework: { framework: fixture('framework-raw.json'), rationale: 'r', openQuestions: ['q'] } });
  const out = await discoverFramework(SETTINGS, histories, { fetchImpl });
  const prompt = promptOf(calls[0]);
  assert.ok(prompt.includes('### order-1'));
  assert.ok(!/\bPriya\b|Desai/.test(prompt), 'passenger names must not reach the model');
  assert.ok(!prompt.includes('SYN_ORD_'), 'order numbers must not reach the model');
  assert.equal(calls[0].body.tools[0].strict, true);
  assert.equal(out.framework.status, 'draft');
  assert.equal(out.framework.source, 'discovery');
  assert.equal(out.framework.events.length, 4);
  const { aliases } = discoveryDigests(histories);
  assert.deepEqual(out.framework.scenarios[0].orderIds, [aliases.get('order-1')]);
  assert.deepEqual(out.openQuestions, ['q']);
});

test('refinement keeps the version, records the feedback and reports the diff', async () => {
  const draft = normalizeFramework(fixture('framework-raw.json'), { version: 1, status: 'draft', source: 'discovery' });
  draft.scenarios[0].orderIds = ['SYN_ORD_9247'];
  const revised = fixture('framework-raw.json');
  revised.events[1].points = -14;
  const { fetchImpl, calls } = fakeAnthropic({ submit_revised_framework: { framework: revised, changeSummary: ['FLIGHT_DELAY -10 → -14'], response: 'Done.' } });
  const out = await refineFramework(SETTINGS, draft, 'Delays should hurt more, -14', { fetchImpl });
  assert.ok(promptOf(calls[0]).includes('Delays should hurt more'));
  assert.ok(!promptOf(calls[0]).includes('"changelog"'), 'bookkeeping is not sent');
  assert.ok(!promptOf(calls[0]).includes('SYN_ORD_9247'), 'scenario order numbers are not sent');
  assert.equal(calls[0].body.tools[0].input_schema.properties.framework.properties.scenarios, undefined);
  assert.equal(out.framework.version, 1);
  assert.equal(out.framework.events[1].points, -14);
  assert.equal(out.diff.changed[0].code, 'FLIGHT_DELAY');
  assert.equal(out.framework.changelog.at(-1).source, 'refinement');
  assert.equal(out.response, 'Done.');
  assert.deepEqual(out.framework.scenarios[0].orderIds, ['SYN_ORD_9247'], 'scenarios are kept from the draft');
});

function classification() {
  return {
    orderSummary: 'Passenger 1 and Passenger 2 flew after a delay.',
    observations: [
      { summary: 'Order created', changeRefs: ['v1.1'], code: 'BOOKING_CREATED', modifierIds: [], confidence: 0.97, rationale: 'v1', uncertainty: null },
      { summary: 'AX206 delayed 5h30', changeRefs: ['v2.1', 'v2.2', 'v2.4'], code: 'FLIGHT_DELAY', modifierIds: ['BEYOND_THRESHOLD'], confidence: 0.95, rationale: 'delayMinutes 330 > 180', uncertainty: null },
      { summary: 'Goodwill voucher USD 150 for Passenger 1', changeRefs: ['v3.1', 'v3.2', 'v3.3'], code: 'GOODWILL_VOUCHER', modifierIds: ['MADE_UP'], confidence: 0.55, rationale: 'voucher', uncertainty: 'Could be compensation rather than goodwill' },
      { summary: 'Order locked after travel', changeRefs: ['v4.99'], code: 'ORDER_LOCKED', modifierIds: [], confidence: 0.8, rationale: 'lock', uncertainty: 'No lock event' },
      { summary: 'Journey completed', changeRefs: ['v4.1'], code: 'JOURNEY_COMPLETED', modifierIds: [], confidence: 0.9, rationale: 'FLOWN', uncertainty: null },
    ],
  };
}

test('classification is validated against the order and framework, then scored by the framework', async () => {
  const { fetchImpl, calls } = fakeAnthropic({ submit_classification: classification() });
  const fw = approvedV1();
  const r = await classifyOrder(SETTINGS, fw, sample('goodwill-voucher-after-delay.json'), { fetchImpl });
  assert.ok(!promptOf(calls[0]).includes('Priya'));
  assert.ok(promptOf(calls[0]).includes('FLIGHT_DELAY'));
  assert.ok(!promptOf(calls[0]).includes('"points"'), 'the classifier does not see the weights');
  assert.equal(r.frameworkVersion, 1);
  const voucher = r.events[2];
  assert.deepEqual(voucher.modifierIds, [], 'unknown modifier dropped');
  const locked = r.events[3];
  assert.equal(locked.code, null, 'unknown code becomes no matching event');
  assert.equal(locked.confidence, 0.3, 'ungrounded observation capped');
  assert.equal(r.score, 80 + 0 - 15 + 4 + 0 + 3);
  assert.equal(r.lowConfidenceCount, 2);
  assert.equal(r.scoreExcludingLowConfidence, 68);
  assert.equal(restoreNames(voucher.summary, r.placeholders), 'Goodwill voucher USD 150 for Priya Desai');
});

test('classification refuses an unapproved framework and an unreadable order', async () => {
  const { fetchImpl } = fakeAnthropic({});
  await assert.rejects(classifyOrder(SETTINGS, { ...approvedV1(), status: 'draft' }, sample('goodwill-voucher-after-delay.json'), { fetchImpl }), /Approve a framework/);
  await assert.rejects(classifyOrder(SETTINGS, approvedV1(), { changeGroup: [] }, { fetchImpl }), /cannot be read/);
});

test('the learning loop: queue, cluster, approve, evolve, resolve', async () => {
  const fw = approvedV1();
  const { fetchImpl } = fakeAnthropic({ submit_classification: classification() });
  const r = await classifyOrder(SETTINGS, fw, sample('goodwill-voucher-after-delay.json'), { fetchImpl });
  let queue = mergeQueue([], r.orderId, queueItemsFromResult(r));
  assert.equal(queue.length, 2);
  assert.deepEqual(queue.map((q) => q.reason).sort(), ['low_confidence', 'no_matching_event']);
  assert.ok(queue[0].changes.length > 0, 'cited changes travel with the item');
  // re-scoring the same order replaces its open items
  queue = mergeQueue(queue, r.orderId, queueItemsFromResult(r));
  assert.equal(queue.length, 2);

  const [voucherItem, lockItem] = queue;
  const cluster = fakeAnthropic({
    submit_themes: {
      themes: [
        { title: 'Goodwill vs compensation', description: 'Vouchers ambiguous', memberIds: [voucherItem.id, 'LC-FAKE'], proposal: { type: 'update_event', rationale: 'sharpen', eventCode: 'GOODWILL_VOUCHER', event: null, changes: { name: null, description: 'A discretionary voucher (compensationReasonCode ending in GOODWILL), not a statutory payment.', category: null, points: null, maxPerOrder: null, addRecognitionCues: ['compensationReasonCode *_GOODWILL'] }, modifier: null, guidance: null } },
        { title: 'Order lock', description: 'Locking after travel', memberIds: [lockItem.id, voucherItem.id], proposal: { type: 'add_event', rationale: 'routine', eventCode: null, event: { code: 'ORDER_LOCKED', name: 'Order locked', category: 'administrative', description: 'The order is locked after travel.', recognitionCues: ['orderLockInd true'], points: 0, modifiers: [], maxPerOrder: 1 }, changes: null, modifier: null, guidance: null } },
      ],
      unclusteredIds: [],
    },
  });
  const c = await clusterQueue(SETTINGS, fw, openItems(queue), { fetchImpl: cluster.fetchImpl });
  assert.ok(promptOf(cluster.calls[0]).includes(voucherItem.id));
  assert.ok(!promptOf(cluster.calls[0]).includes('Priya'));
  assert.deepEqual(c.themes[0].memberIds, [voucherItem.id], 'unknown id dropped');
  assert.deepEqual(c.themes[1].memberIds, [lockItem.id], 'an item belongs to one theme only');

  c.themes[0].status = 'approved';
  c.themes[1].status = 'approved';
  const { framework: v2, applied } = await evolveFramework(SETTINGS, fw, c.themes, queue, { version: 2 });
  assert.equal(v2.version, 2);
  assert.equal(v2.status, 'draft');
  assert.equal(v2.source, 'learning-loop');
  assert.ok(v2.events.some((e) => e.code === 'ORDER_LOCKED'));
  assert.ok(v2.events.find((e) => e.code === 'GOODWILL_VOUCHER').recognitionCues.includes('compensationReasonCode *_GOODWILL'));
  assert.equal(applied.length, 2);
  assert.match(v2.changelog.at(-1).summary, /Evolved from version 1/);

  const { frameworks, approved } = approve([fw], v2);
  assert.equal(frameworks.length, 2);
  queue = resolveThemes(queue, c.themes, approved.version);
  assert.ok(queue.every((q) => q.status === 'resolved' && q.resolvedInVersion === 2));

  // re-score the stored classification under v2 without calling the model
  const again = rescore(approved, r);
  assert.equal(again.frameworkVersion, 2);
  assert.equal(again.rescoredFrom, 1);
});

test('a reviewer note on a theme goes through the refinement model', async () => {
  const fw = approvedV1();
  const items = [{ id: 'LC-1', summary: 'Seat changed by airline', code: null, confidence: 0.3, uncertainty: 'No seat event', changes: [] }];
  const theme = { id: 'TH-1', title: 'Seat changes', description: 'x', memberIds: ['LC-1'], proposal: { type: 'no_change' }, status: 'approved', reviewerNote: 'Add an event for airline-initiated seat changes at -3' };
  const revised = fixture('framework-raw.json');
  revised.events.push({ code: 'SEAT_CHANGED_BY_AIRLINE', name: 'Seat changed', category: 'disruption', description: 'Airline moved the seat', recognitionCues: ['seat'], points: -3, modifiers: [], maxPerOrder: null });
  const { fetchImpl, calls } = fakeAnthropic({ submit_revised_framework: { framework: revised, changeSummary: ['Added SEAT_CHANGED_BY_AIRLINE (-3)'], response: 'ok' } });
  const out = await evolveFramework(SETTINGS, fw, [theme], items, { version: 2, fetchImpl });
  assert.ok(promptOf(calls[0]).includes('Seat changed by airline'));
  assert.equal(out.framework.version, 2);
  assert.ok(out.framework.events.some((e) => e.code === 'SEAT_CHANGED_BY_AIRLINE'));
});

test('offline clustering groups similar items without proposing a change', () => {
  const items = [
    { id: 'a', code: null, summary: 'Seat reassigned by airline after equipment swap', uncertainty: 'no seat change event' },
    { id: 'b', code: null, summary: 'Airline reassigned seat 12A to 30C', uncertainty: 'no seat change event exists' },
    { id: 'c', code: 'FLIGHT_DELAY', summary: 'Delay of 20 minutes', uncertainty: 'below threshold' },
  ];
  const out = offlineClusters(items);
  assert.equal(out.themes.length, 1);
  assert.deepEqual(out.themes[0].memberIds.sort(), ['a', 'b']);
  assert.equal(out.themes[0].proposal.type, 'no_change');
  assert.deepEqual(out.unclusteredIds, ['c']);
});
