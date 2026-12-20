// Discovery input: golden-set style files with cases, scenario-aware selection and optional hints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractOrders, orderIdOf } from '../js/orders.js';
import { selectForDiscovery, discoveryDigests, discoverFramework } from '../js/discovery.js';
import { digestOrder, estimateTokens } from '../js/digest.js';
import { sample, fixture, fakeAnthropic, promptOf, SETTINGS, SAMPLE_FILES } from './helpers.mjs';

const histories = () => SAMPLE_FILES.map(sample);
// A file shaped like a golden set: { goldenSet, description, cases: [{ caseId, scenarioId, scenarioName, label, notes, order }] }
function caseFile() {
  const hs = histories();
  const cases = [];
  hs.forEach((h, i) => {
    cases.push({ caseId: `C-${i + 1}a`, scenarioId: `S${i + 1}`, scenarioName: `Scenario ${i + 1}`, label: i % 2 ? 'CONTROL' : 'FAILURE', notes: 'secret reviewer note', expectedScore: 42, order: h });
    cases.push({ caseId: `C-${i + 1}b`, scenarioId: `S${i + 1}`, scenarioName: `Scenario ${i + 1}`, label: 'AT_RISK', notes: 'secret reviewer note', order: h });
  });
  return { goldenSet: 'test', description: 'd', cases };
}

test('extractOrders reads a single order, a list, a case file, a bare list of cases and { orders }', () => {
  const hs = histories();
  assert.equal(extractOrders(hs[0], 'a.json').orders.length, 1);
  assert.equal(extractOrders(hs, 'a.json').orders.length, hs.length);
  assert.equal(extractOrders({ orders: hs }, 'a.json').orders.length, hs.length);
  const file = caseFile();
  const fromFile = extractOrders(file, 'golden.json');
  assert.equal(fromFile.orders.length, file.cases.length);
  assert.deepEqual(fromFile.skipped, []);
  const first = fromFile.orders[0];
  assert.equal(first.name, 'golden.json · C-1a');
  assert.equal(orderIdOf(first.history), orderIdOf(hs[0]));
  assert.deepEqual(first.meta, { caseId: 'C-1a', scenarioId: 'S1', scenarioName: 'Scenario 1', label: 'FAILURE' }, 'notes and agreed scores are not kept');
  assert.equal(extractOrders(file.cases, 'cases.json').orders.length, file.cases.length);
});

test('extractOrders skips unreadable entries with a reason', () => {
  const out = extractOrders({ cases: [{ caseId: 'X', order: { nope: 1 } }, { caseId: 'Y', order: sample(SAMPLE_FILES[0]) }] }, 'f.json');
  assert.equal(out.orders.length, 1);
  assert.equal(out.skipped.length, 1);
  assert.match(out.skipped[0], /X/);
});

test('selection covers every scenario once before second examples, and respects the budget', () => {
  const items = extractOrders(caseFile(), 'g').orders;
  const n = SAMPLE_FILES.length;
  const all = selectForDiscovery(items, { tokenBudget: 0 });
  assert.equal(all.selected.length, items.length);
  assert.equal(all.scenarios, n);
  assert.equal(all.scenariosCovered, n);
  // a budget that fits about one example per scenario
  const one = items.filter((_, i) => i % 2 === 0).reduce((t, o) => t + estimateTokens(digestOrder(o.history).versions), 0);
  const some = selectForDiscovery(items, { tokenBudget: one });
  assert.equal(some.scenariosCovered, n, 'every scenario is represented');
  assert.ok(some.selected.length >= n && some.selected.length < items.length);
  assert.ok(some.tokens <= one);
  assert.equal(some.skipped, items.length - some.selected.length);
  const tiny = selectForDiscovery(items, { tokenBudget: 1 });
  assert.equal(tiny.selected.length, 0);
});

test('hints carry only scenario name and label, and only when asked for', async () => {
  const items = extractOrders(caseFile(), 'g').orders;
  const without = discoveryDigests(items, { tokenBudget: 0 });
  assert.ok(without.digests.every((d) => !d.hint));
  assert.equal(without.aliases.get('order-1'), 'C-1a', 'aliases map back to case ids');
  const { fetchImpl, calls } = fakeAnthropic({ submit_framework: { framework: fixture('framework-raw.json'), rationale: 'r', openQuestions: [] } });
  const out = await discoverFramework(SETTINGS, items, { tokenBudget: 0, includeHints: true, fetchImpl });
  const prompt = promptOf(calls[0]);
  assert.match(prompt, /reviewer's scenario: "Scenario 1", label: FAILURE/);
  assert.match(prompt, /label: AT_RISK/);
  assert.ok(!prompt.includes('secret reviewer note'));
  assert.ok(!prompt.includes('expectedScore'));
  assert.ok(!prompt.includes('SYN_ORD_'));
  assert.equal(out.sent, items.length);
  assert.equal(out.scenariosCovered, SAMPLE_FILES.length);
  assert.match(out.framework.changelog[0].summary, /covering 5 of 5 scenarios.*labels/);
  const plain = fakeAnthropic({ submit_framework: { framework: fixture('framework-raw.json'), rationale: 'r', openQuestions: [] } });
  await discoverFramework(SETTINGS, items, { tokenBudget: 0, fetchImpl: plain.fetchImpl });
  assert.ok(!promptOf(plain.calls[0]).includes("reviewer's scenario"));
});
