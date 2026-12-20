#!/usr/bin/env node
// Command line for the whole Approach 2 workflow. State lives in a workspace folder
// (default ./workspace/state.json), so you can discover, review, approve, score and evolve
// in separate runs, and keep the file under version control.
//
//   node cli/oes.mjs discover samples/*.json [--instructions "…"] [--budget 120000|0] [--hints]
//     (files may hold one order, a list of orders, or a golden-set file with cases)
//   node cli/oes.mjs show [--draft]
//   node cli/oes.mjs refine "Delays over 3 hours should cost 15 points"
//   node cli/oes.mjs approve [--summary "…"]
//   node cli/oes.mjs score orders/*.json
//   node cli/oes.mjs queue
//   node cli/oes.mjs cluster [--offline]
//   node cli/oes.mjs review <themeId> approve|reject [--note "…"]
//   node cli/oes.mjs evolve
//   node cli/oes.mjs export [file]      import <file>      new-draft      discard
//   node cli/oes.mjs eval golden/sample-golden.json [order files…] [--framework active|draft|<n>]
//                    [--trials 2] [--baseline <run.json>] [--yes]       (without --yes: plan and cost only)
//   node cli/oes.mjs eval --run <run.json> [--baseline <run.json>]      report an earlier run
//   node cli/oes.mjs eval --run <run.json> --reweight draft|<n>         new weights, no model calls
//
// Model options: --provider anthropic|openai|… --model <id> --effort low|…|max --base-url <url>
// Per role: --discovery-model, --classifier-model, --cluster-model. Keys come from the provider's
// environment variable (ANTHROPIC_API_KEY, OPENAI_API_KEY, …).

import fs from 'node:fs';
import path from 'node:path';
import { PROVIDERS, DEFAULT_SETTINGS, engineLabel } from '../js/llm.js';
import { extractOrders } from '../js/orders.js';
import { selectForDiscovery, DEFAULT_DISCOVERY_BUDGET } from '../js/discovery.js';
import { describeDiff, diffFrameworks, frameworkForPrompt } from '../js/framework.js';
import { openItems } from '../js/learning.js';
import * as wf from '../js/workflow.js';
import { parseGolden, estimateRun, runEvaluation, reweightRun, computeReport, KPI_DEFS, DEFAULT_THRESHOLDS, VERDICTS } from '../js/evaluation.js';

const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  } else pos.push(a);
}
const cmd = pos.shift();

const wsDir = path.resolve(flags.workspace || 'workspace');
const stateFile = path.join(wsDir, 'state.json');
const load = () => wf.loadState(fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null);
const save = (s) => { fs.mkdirSync(wsDir, { recursive: true }); const { lastUsage, ...rest } = s; fs.writeFileSync(stateFile, JSON.stringify(rest, null, 1)); };

function settingsFor(role) {
  const provider = flags.provider || 'anthropic';
  const p = PROVIDERS[provider];
  if (!p) die(`Unknown provider ${provider}. Choose one of: ${Object.keys(PROVIDERS).join(', ')}`);
  const model = flags[`${role}-model`] || flags.model || (provider === 'anthropic' ? DEFAULT_SETTINGS.model : '');
  return { ...DEFAULT_SETTINGS, provider, model, apiKey: process.env[p.env] || '', baseUrl: flags['base-url'] || '', effort: flags.effort || 'high', maxTokens: Number(flags['max-tokens'] || 32000) };
}

function die(msg) { console.error(`Error: ${msg}`); process.exit(1); }

function readOrders(files) {
  if (!files.length) die('Give one or more order history JSON files.');
  const out = [];
  for (const f of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { console.warn(`Skipped ${f}: ${e.message}`); continue; }
    const found = extractOrders(data, path.basename(f));
    for (const msg of found.skipped) console.warn(`Skipped ${msg}`);
    out.push(...found.orders);
  }
  if (!out.length) die('No readable orders.');
  return out;
}

function printFramework(fw) {
  console.log(`\n${fw.name} — version ${fw.version} (${fw.status}${fw.source ? `, ${fw.source}` : ''})`);
  console.log(`Baseline ${fw.baseline} · bands ${fw.bands.map((b) => `${b.name} ≥ ${b.min}`).join(', ')} · confidence threshold ${fw.confidenceThreshold}`);
  console.log('\nEvents:');
  for (const e of fw.events) {
    console.log(`  ${String(e.points > 0 ? '+' + e.points : e.points).padStart(6)}  ${e.code.padEnd(32)} ${e.name}${e.maxPerOrder ? ` (max ${e.maxPerOrder}/order)` : ''}`);
    for (const m of e.modifiers) console.log(`  ${''.padStart(6)}    ${(m.points > 0 ? '+' : '') + m.points} ${m.id}: ${m.description}`);
  }
  if (fw.scoringPrinciples.length) console.log(`\nPrinciples:\n${fw.scoringPrinciples.map((p) => `  - ${p}`).join('\n')}`);
  if (fw.classificationGuidance.length) console.log(`\nClassification guidance:\n${fw.classificationGuidance.map((p) => `  - ${p}`).join('\n')}`);
  const problems = wf.validateFramework(fw);
  if (problems.length && fw.status === 'draft') console.log(`\nBefore approval:\n${problems.map((p) => `  ! ${p}`).join('\n')}`);
}

async function main() {
  let s = load();
  switch (cmd) {
    case 'discover': {
      const orders = readOrders(pos);
      const settings = settingsFor('discovery');
      const tokenBudget = flags.budget !== undefined ? Number(flags.budget) : DEFAULT_DISCOVERY_BUDGET;
      if (!Number.isFinite(tokenBudget) || tokenBudget < 0) die('--budget must be a number of tokens (0 for no limit).');
      const plan = selectForDiscovery(orders, { tokenBudget });
      console.log(`Discovering a framework from ${plan.selected.length} of ${orders.length} orders (about ${plan.tokens.toLocaleString()} tokens${plan.scenarios ? `, ${plan.scenariosCovered} of ${plan.scenarios} scenarios` : ''}${flags.hints ? ', with scenario names and labels' : ''}) with ${engineLabel(settings)}…`);
      if (plan.skipped) console.log(`  ${plan.skipped} orders left out to stay within the budget. Use --budget 0 to send all.`);
      s = await wf.stepDiscover(s, settings, orders, { instructions: flags.instructions || '', tokenBudget, includeHints: !!flags.hints });
      save(s);
      printFramework(s.draft);
      console.log(`\nRationale: ${s.discovery.rationale}`);
      if (s.discovery.openQuestions.length) console.log(`\nOpen questions:\n${s.discovery.openQuestions.map((q) => `  ? ${q}`).join('\n')}`);
      console.log('\nNext: review it, then `refine "<your feedback>"` or `approve`.');
      break;
    }
    case 'show': {
      const fw = flags.draft ? s.draft : wf.active(s) || s.draft;
      if (!fw) die('No framework yet. Run discover first.');
      if (flags.json) console.log(JSON.stringify(fw, null, 2)); else printFramework(fw);
      break;
    }
    case 'refine': {
      const text = pos.join(' ');
      const before = s.draft;
      s = await wf.stepRefine(s, settingsFor('discovery'), text);
      save(s);
      const last = s.reviewLog.at(-1);
      console.log(last.response);
      console.log(`\nChanges:\n${describeDiff(diffFrameworks(before, s.draft)).map((l) => `  - ${l}`).join('\n') || '  (none)'}`);
      break;
    }
    case 'approve': {
      s = wf.stepApprove(s, { summary: flags.summary || '' });
      save(s);
      console.log(`Approved framework version ${wf.active(s).version}. It is now used for scoring.`);
      break;
    }
    case 'new-draft': s = wf.stepNewDraft(s); save(s); console.log(`Draft version ${s.draft.version} started from the active framework. Use refine, then approve.`); break;
    case 'discard': s = wf.stepDiscardDraft(s); save(s); console.log('Draft discarded.'); break;
    case 'import': {
      const file = pos[0] || die('Give a framework JSON file.');
      s = wf.stepImport(s, JSON.parse(fs.readFileSync(file, 'utf8')));
      save(s);
      console.log(`Imported as draft version ${s.draft.version}. Review it with show --draft, then approve.`);
      break;
    }
    case 'export': {
      const fw = wf.active(s) || s.draft || die('No framework to export.');
      const text = JSON.stringify(fw, null, 2);
      if (pos[0]) { fs.writeFileSync(pos[0], text); console.log(`Wrote ${pos[0]}`); } else console.log(text);
      break;
    }
    case 'score': {
      const orders = readOrders(pos);
      const settings = settingsFor('classifier');
      const fw = wf.active(s) || die('Approve a framework first.');
      console.log(`Scoring ${orders.length} orders with framework v${fw.version} and ${engineLabel(settings)}…`);
      for (const { history: h } of orders) {
        try {
          s = await wf.stepScore(s, settings, h);
          save(s);
          const r = Object.values(s.results).sort((a, b) => b.scoredAt.localeCompare(a.scoredAt))[0];
          console.log(`\n${r.orderId}: ${r.score} (${r.band}) · confidence ${Math.round(r.confidence * 100)}%${r.provisional ? ` · provisional: ${r.lowConfidenceCount} low-confidence event(s); ${r.scoreExcludingLowConfidence} without them` : ''}`);
          for (const e of r.events) console.log(`  ${String(e.points > 0 ? '+' + e.points : e.points).padStart(6)}  ${(e.code || 'NO MATCHING EVENT').padEnd(30)} ${String(Math.round(e.confidence * 100)).padStart(3)}%${e.lowConfidence ? ' → learning loop' : ''}  ${e.summary}`);
        } catch (e) { console.error(`\nCould not score an order: ${e.message}`); }
      }
      break;
    }
    case 'queue': {
      const items = openItems(s.queue);
      console.log(`${items.length} open low-confidence event(s):`);
      for (const i of items) console.log(`  ${i.id}  ${i.orderId}  ${(i.code || 'NO MATCHING EVENT').padEnd(28)} ${Math.round(i.confidence * 100)}%  ${i.summary}${i.uncertainty ? ` — ${i.uncertainty}` : ''}`);
      break;
    }
    case 'cluster': {
      s = await wf.stepCluster(s, settingsFor('cluster'), { offline: !!flags.offline });
      save(s);
      for (const t of s.themes) {
        console.log(`\n${t.id}  ${t.title}  (${t.memberIds.length} events)\n  ${t.description}\n  Proposal: ${t.proposal.type}${t.proposal.eventCode ? ` ${t.proposal.eventCode}` : ''}${t.proposal.event ? ` ${t.proposal.event.code} (${t.proposal.event.points})` : ''} — ${t.proposal.rationale}`);
      }
      console.log(`\n${s.unclusteredIds?.length || 0} event(s) fit no theme. Next: review <themeId> approve|reject [--note "…"], then evolve.`);
      break;
    }
    case 'review': {
      const [id, decision] = pos;
      const status = { approve: 'approved', reject: 'rejected', pending: 'pending' }[decision];
      if (!id || !status) die('Usage: review <themeId> approve|reject|pending [--note "…"]');
      if (!s.themes.some((t) => t.id === id)) die(`No theme ${id}.`);
      s = wf.stepReviewTheme(s, id, status, typeof flags.note === 'string' ? flags.note : undefined);
      save(s);
      console.log(`Theme ${id}: ${status}.`);
      break;
    }
    case 'evolve': {
      s = await wf.stepEvolve(s, settingsFor('discovery'));
      save(s);
      console.log(`Draft version ${s.draft.version} created:\n${s.evolution.applied.map((a) => `  + ${a}`).join('\n')}${s.evolution.skipped.map((a) => `\n  - skipped: ${a}`).join('')}`);
      console.log(`\nChanges from v${wf.active(s).version}:\n${describeDiff(diffFrameworks(frameworkForPrompt(wf.active(s)), frameworkForPrompt(s.draft))).map((l) => `  - ${l}`).join('\n')}`);
      console.log('\nNext: show --draft, refine if needed, then approve.');
      break;
    }
    case 'eval': {
      const pickFramework = (key) => (key === 'draft' ? s.draft : key && key !== 'active' ? s.frameworks.find((f) => f.version === Number(key)) : wf.active(s));
      const runsDir = path.join(wsDir, 'runs');
      const saveRun = (run) => { fs.mkdirSync(runsDir, { recursive: true }); const f = path.join(runsDir, `${run.id}.json`); fs.writeFileSync(f, JSON.stringify(run)); return f; };
      const baseline = typeof flags.baseline === 'string' ? JSON.parse(fs.readFileSync(flags.baseline, 'utf8')) : null;
      let run;
      if (typeof flags.run === 'string') {
        run = JSON.parse(fs.readFileSync(flags.run, 'utf8'));
        if (flags.reweight) {
          const fw = pickFramework(String(flags.reweight)) || die(`No framework ${flags.reweight}.`);
          const rw = reweightRun(run, fw);
          console.log(`Re-weighted with v${fw.version} (${fw.status}), no model calls. Saved ${saveRun(rw)}`);
          printReport(rw, baseline || run);
          break;
        }
        printReport(run, baseline);
        break;
      }
      const [goldenFile, ...orderFiles] = pos;
      if (!goldenFile) die('Give a golden set JSON file.');
      const files = new Map(orderFiles.map((f) => [path.basename(f), JSON.parse(fs.readFileSync(f, 'utf8'))]));
      const dir = path.dirname(goldenFile);
      const doc = JSON.parse(fs.readFileSync(goldenFile, 'utf8'));
      for (const c of doc.cases || []) if (c.file && !files.has(path.basename(c.file)) && fs.existsSync(path.join(dir, c.file))) files.set(path.basename(c.file), JSON.parse(fs.readFileSync(path.join(dir, c.file), 'utf8')));
      const golden = parseGolden(doc, { files, fileName: goldenFile });
      for (const e of golden.errors) console.warn(`Skipped: ${e}`);
      if (!golden.cases.length) die('No usable golden cases.');
      const fw = pickFramework(flags.framework ? String(flags.framework) : 'active') || die('No such framework version. Approve one, or use --framework draft.');
      const settings = settingsFor('classifier');
      const trials = Number(flags.trials || 1);
      const est = estimateRun(fw, golden.cases, { trials, model: settings.model });
      console.log(`Golden set ${golden.name}: ${golden.cases.length} cases · framework v${fw.version} (${fw.status}) · ${engineLabel(settings)} · ${trials} trial(s)`);
      console.log(`Plan: ${est.calls} calls, ~${est.inputTokens.toLocaleString()} input / ${est.outputTokens.toLocaleString()} output tokens${est.usd != null ? `, ~$${est.usd} at list price` : ''}.`);
      if (!flags.yes) { console.log('Add --yes to run it.'); break; }
      ({ run } = await runEvaluation(settings, fw, golden, { trials, concurrency: Number(flags.parallel || 2), onProgress: ({ done, total }) => process.stdout.write(`\r${done}/${total}`) }));
      console.log(`\nSaved ${saveRun(run)}`);
      printReport(run, baseline);
      break;
    }
    default:
      console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  }
}

function printReport(run, baseline) {
  const rep = computeReport(run, { baseline });
  console.log(`\n${run.name}\nVerdict: ${VERDICTS[rep.verdict]}\n`);
  for (const d of KPI_DEFS) {
    const k = rep.kpis[d.id];
    const t = DEFAULT_THRESHOLDS[d.id];
    console.log(`  ${k.status.toUpperCase().padEnd(5)} ${d.name.padEnd(28)} ${t.metric} = ${k.metrics[t.metric] ?? '—'}${t.also ? `, ${t.also.metric} = ${k.metrics[t.also.metric] ?? '—'}` : ''}`);
  }
  console.log('\nFindings:');
  for (const f of rep.findings) console.log(`  [${f.kind}] ${f.text}`);
  console.log('\nCases:');
  for (const r of rep.rows) console.log(`  ${r.caseId.padEnd(16)} agreed ${String(r.expectedScore).padStart(3)}  scored ${String(r.score ?? '—').padStart(5)}  ${r.within == null ? '' : r.within ? 'within' : `off ${r.diff > 0 ? '+' : ''}${r.diff}`}`);
}

main().catch((e) => die(e.message));
