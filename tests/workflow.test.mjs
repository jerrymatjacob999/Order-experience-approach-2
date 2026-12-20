// The shared workflow (used by the web app and the CLI) from discovery to an evolved framework.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as wf from '../js/workflow.js';
import { sample, fixture, fakeAnthropic, SETTINGS, SAMPLE_FILES, goldenFile } from './helpers.mjs';
import { runEvaluation, parseGolden } from '../js/evaluation.js';
import { normalizeFramework } from '../js/framework.js';

test('discover → refine → approve → score → cluster → review → evolve → approve', async () => {
  const revised = fixture('framework-raw.json');
  revised.events[1].modifiers.push({ id: 'OVERNIGHT', description: 'Passengers stranded overnight', points: -5 });
  const api = fakeAnthropic({
    submit_framework: { framework: fixture('framework-raw.json'), rationale: 'r', openQuestions: [] },
    submit_revised_framework: { framework: revised, changeSummary: ['Added OVERNIGHT modifier'], response: 'Added.' },
    submit_classification: {
      orderSummary: 's',
      observations: [
        { summary: 'Delay', changeRefs: ['v2.1'], code: 'FLIGHT_DELAY', modifierIds: ['BEYOND_THRESHOLD'], confidence: 0.92, rationale: 'r', uncertainty: null },
        { summary: 'Seat swap by airline', changeRefs: ['v2.2'], code: null, modifierIds: [], confidence: 0.4, rationale: 'r', uncertainty: 'no seat event' },
      ],
    },
    submit_themes: (body) => {
      const ids = [...JSON.stringify(body.messages).matchAll(/LC-[A-Z0-9]+/g)].map((m) => m[0]);
      return { themes: [{ title: 'Seat changes', description: 'd', memberIds: [...new Set(ids)], proposal: { type: 'add_event', rationale: 'r', eventCode: null, event: { code: 'SEAT_CHANGED', name: 'Seat changed by airline', category: 'disruption', description: 'Airline moved a seat', recognitionCues: ['seat'], points: -3, modifiers: [], maxPerOrder: null }, changes: null, modifier: null, guidance: null } }], unclusteredIds: [] };
    },
  });
  const f = { fetchImpl: api.fetchImpl };
  let s = wf.emptyState();
  s = await wf.stepDiscover(s, SETTINGS, SAMPLE_FILES.map(sample), f);
  assert.equal(s.draft.version, 1);
  s = await wf.stepRefine(s, SETTINGS, 'Add an overnight modifier to delays', f);
  assert.equal(s.reviewLog.length, 1);
  s = wf.stepApprove(s);
  assert.equal(wf.active(s).version, 1);
  assert.equal(s.draft, null);

  s = await wf.stepScore(s, SETTINGS, sample('goodwill-voucher-after-delay.json'), f);
  s = await wf.stepScore(s, SETTINGS, sample('schedule-change-beyond-threshold.json'), f);
  assert.equal(Object.keys(s.results).length, 2);
  assert.equal(s.queue.length, 2);

  s = await wf.stepCluster(s, SETTINGS, f);
  assert.equal(s.themes.length, 1);
  await assert.rejects(wf.stepEvolve(s, SETTINGS, f), /Approve at least one theme/);
  s = wf.stepReviewTheme(s, s.themes[0].id, 'approved');
  s = await wf.stepEvolve(s, SETTINGS, f);
  assert.equal(s.draft.version, 2);
  assert.ok(s.draft.events.some((e) => e.code === 'SEAT_CHANGED'));
  await assert.rejects(wf.stepEvolve(s, SETTINGS, f), /still under review/);
  s = wf.stepApprove(s);
  assert.equal(wf.active(s).version, 2);
  assert.ok(s.queue.every((q) => q.status === 'resolved'));
  assert.equal(s.themes.length, 0);

  s = wf.stepReapply(s);
  assert.ok(Object.values(s.results).every((r) => r.frameworkVersion === 2));
});

test('CLI: import, approve, show, export and offline clustering need no model', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oes2-'));
  const cli = path.resolve('cli/oes.mjs');
  const fwFile = path.join(dir, 'fw.json');
  fs.writeFileSync(fwFile, JSON.stringify(fixture('framework-raw.json')));
  const run = (...args) => execFileSync('node', [cli, ...args, '--workspace', path.join(dir, 'ws')], { encoding: 'utf8' });
  assert.match(run('import', fwFile), /draft version 1/);
  assert.match(run('approve'), /Approved framework version 1/);
  assert.match(run('show'), /FLIGHT_DELAY/);
  const out = JSON.parse(run('export'));
  assert.equal(out.status, 'approved');
  assert.match(run('cluster', '--offline'), /0 event\(s\) fit no theme/);
});

test('CLI eval: plan without --yes; report and re-weight a saved run without model calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oes2-eval-'));
  const cli = path.resolve('cli/oes.mjs');
  const fwFile = path.join(dir, 'fw.json');
  fs.writeFileSync(fwFile, JSON.stringify(fixture('framework-raw.json')));
  const run = (...args) => execFileSync('node', [cli, ...args, '--workspace', path.join(dir, 'ws')], { encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: '' } });
  run('import', fwFile);
  run('approve');
  assert.match(run('eval', 'golden/sample-golden.json', '--trials', '2'), /Plan: 10 calls[\s\S]*Add --yes/);
  const api = fakeAnthropic({ submit_classification: { orderSummary: 's', observations: [{ summary: 'x', changeRefs: ['v1.1'], code: 'BOOKING_CREATED', modifierIds: [], confidence: 0.9, rationale: 'r', uncertainty: null }] } });
  const fw = normalizeFramework(fixture('framework-raw.json'), { version: 1, status: 'approved' });
  const { run: r } = await runEvaluation(SETTINGS, fw, parseGolden(goldenFile('sample-golden.json')), { fetchImpl: api.fetchImpl });
  const runFile = path.join(dir, 'run.json');
  fs.writeFileSync(runFile, JSON.stringify(r));
  assert.match(run('eval', '--run', runFile), /Golden-set agreement[\s\S]*SCHED-01/);
  assert.match(run('eval', '--run', runFile, '--reweight', '1'), /Re-weighted with v1/);
});
