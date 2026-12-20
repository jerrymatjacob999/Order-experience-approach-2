# Order Experience Score — Approach 2: where the intelligence lives

Scores how a passenger **experienced** an airline order from the order's version history.

In Approach 1 a frontier model scored every order directly and learned from feedback in memory.
In **Approach 2** the model *proposes what the framework should be*, but the framework itself is
**explicit, versioned and human-governed**. The score is plain arithmetic over that framework, so
anyone can recompute it by hand.

```mermaid
flowchart LR
  H[Historical order data] --> D[Discovery LLM]
  D --> G[Human governance]
  G --> F[(Event & Impact Framework)]
  F --> C[Classification LLM]
  C --> S[Contextual score]
  C --> L[Low-confidence events]
  subgraph Second learning loop
    L --> T[Theme clustering LLM]
    T --> A[Human approval]
    A --> E[Framework evolution]
  end
  E --> F
  classDef llm fill:#16697a,color:#fff,stroke:none
  classDef human fill:#1f7a5a,color:#fff,stroke:none
  classDef fw fill:#0d3b4a,color:#fff,stroke:none
  classDef score fill:#e8a33d,color:#000,stroke:none
  classDef low fill:#fbefd9,color:#000,stroke:#e8a33d
  class D,C,T llm
  class G,A human
  class F,E fw
  class S score
  class L low
```

---

## Quick start

No build step and no dependencies: plain HTML and ES modules, Node 18+ for the CLI and tests.

```bash
npm start          # http://localhost:8080
```

```bash
npm test           # model APIs are faked; no key needed
```

1. Open **Settings**, paste an API key (Anthropic by default) and pick a model for each role.
2. **Historical order data**: upload order histories (or *Load the 5 sample orders*) and click
   **Run discovery**.
3. **Human governance**: read the draft framework, tell the model what to change in plain
   language, repeat, then **Approve**.
4. **Score**: upload orders and click **Score**. Each order gets a score, a band, a confidence and
   a per-event breakdown that links every event to the order fields it came from.
5. **Learning loop**: low-confidence events collect here. **Find themes**, approve or reject each
   proposed change, then **Evolve the framework**. That makes the next draft version, which you
   approve like any other.
6. **Evaluation**: load a golden data set and run it against any framework version, including a
   draft, to see how far the scores are from the agreed ones.

The pipeline strip at the top of the page is the architecture diagram; click any box to go to
that step. It shows live counts (orders, draft under review, open low-confidence events, …).

---

## How each step works

### 1. Change digest (no model)

`js/digest.js` turns a raw order history into a compact, framework-agnostic **change digest**: for
every version, the fields that changed (`from` → `to`) or the entities that were added, each with
its evidence path (`v3.new.order.orderItems[#1].serviceItems[#5]…`) and a short reference
(`v3.2`). Bookkeeping fields are dropped. There is deliberately **no hand-written event taxonomy**:
the digest says *what changed*; deciding *what it means* is the models' job. Every path resolves
back to the raw order (tested).

### 2. Discovery LLM → draft framework

**Input.** Upload any mix of:

- a single order history (`{ changeGroup: [...] }`),
- a list of order histories, or `{ "orders": [...] }`,
- a golden-set style file of cases: `{ "cases": [{ caseId, scenarioId, scenarioName, label, notes, order }] }`
  (a bare list of such cases works too; `history` is accepted in place of `order`).

From a case file only the case id, scenario and label are kept with each order. Notes and agreed
scores are dropped and never reach the Discovery model.

**What is sent.** You choose an input budget (60k, 120k (default), 200k tokens or no limit).
Orders are picked one per scenario first, then second examples, and so on, until the budget is
used, so a small budget still covers as many scenarios as it can. The page shows the plan (for
example *46 of 77 orders, about 119k tokens, covering 41 of 41 scenarios*) and marks which orders
are sent.

**Hints (optional, off by default).** With *Show the model each order's scenario name and label*,
every order is tagged with the reviewer's scenario name and label (e.g. FAILURE / AT_RISK /
CONTROL). The model then learns what your team calls a failure, but it is told to define every
event from the order data. If you later evaluate on the same orders, expect the result to look
better than it would on unseen orders.

`js/discovery.js` sends the redacted digests to the Discovery model, which returns:

| Part | What it is |
|---|---|
| `events[]` | Every experience event: `code`, `name`, `category`, `description`, `recognitionCues` (which fields and values signal it), base `points`, `modifiers[]` (severity / mitigation adjustments with their own points), `maxPerOrder` |
| `baseline`, `bands` | Score of an order where nothing happened (e.g. 80) and the bands (Excellent ≥ 85, …) |
| `confidenceThreshold` | Classifications below it go to the learning loop (e.g. 0.7) |
| `scoringPrinciples` | Why the weights are what they are |
| `classificationGuidance` | How the classifier should split, merge and disambiguate |
| `scenarios` | Scenarios observed in the data, with the orders that show them |

plus a rationale and **open questions** for the reviewer. Optional instructions (business
priorities, policy thresholds) can be given before the run.

### 3. Human governance

The draft is shown with validation problems (e.g. an event with no recognition cues cannot be
approved) and, for later versions, a diff against the approved version (added / changed / removed
events, `points -10 → -14`). You give feedback in plain language — *"delays beyond the threshold
should cost 15, add a modifier for less than 24 hours' notice"* — and the model returns the full
revised framework with a change summary. Every round is kept in the draft's changelog. **Nothing
is used for scoring until you approve it.** Approving makes it the active version and the previous
one *superseded*. Frameworks can be exported and imported as JSON (an import is a draft too).

### 4. Classification LLM → contextual score

`js/classifier.js` sends the approved framework (events, descriptions, cues, modifier conditions,
guidance — **not the points**) and the order's digest. The model returns one observation per
real-world occurrence: the change refs it cites, the framework event code (or `null` when nothing
fits), the modifiers that apply, a **confidence 0–1** and, when unsure, *why*. The prompt asks
for calibrated confidence (0.9+: cues clearly match and nothing else fits; 0.4–0.7: two events fit,
a cue is missing, …).

The app then checks the answer:

- change refs must exist in the order (an observation citing none is capped at 0.3 confidence);
- codes must be events of that framework version (an unknown code becomes *no matching event*);
- modifiers must belong to the chosen event.

and **computes the score itself** (`scoreObservations` in `js/framework.js`):

```
points(event) = event.points + Σ points of the modifiers that apply      (0 beyond maxPerOrder)
score         = clamp(baseline + Σ points(event), 0, 100)
band          = first band whose min ≤ score
confidence    = mean event confidence, weighted by |points|
```

An event is **low confidence** when its confidence is under the framework's threshold or it
matched no event. It still counts, but the score is marked **provisional** and shows what it would
be without those events. The page shows the arithmetic (`80 baseline − 15 + 4 + 3 = 72`) and,
for each event, the order changes it cites.

### 5. Second learning loop

- **Low-confidence events** of every scored order join a queue, with the order changes they cite
  (re-scoring an order replaces its open items).
- **Theme clustering LLM** (`js/learning.js`) groups them by root cause — the same missing event
  type, two events that are hard to tell apart, an unclear definition — and proposes **one minimal
  change per theme**: `update_event` (sharper description, more cues, new points), `add_guidance`,
  `add_modifier`, `add_event`, `retire_event` or `no_change`. **Group offline** does a model-free
  grouping (same code, overlapping words) that proposes no change.
- **Human approval**: approve or reject each theme, or write the change you want instead.
- **Framework evolution** applies the approved proposals **exactly as approved** (deterministic,
  `applyProposals`) and sends written changes to the Discovery model with the theme's events as
  context. The result is the next **draft** version, reviewed and approved like any other. On
  approval the themes' events are marked resolved in that version.
- Scores from an older version can be **re-classified** with the new version, or **re-weighted**
  without a model call (same classification, new points).

### 6. Evaluation against a golden data set

The **Evaluation** tab (and `node cli/oes.mjs eval`) checks the framework against a **golden data
set**: orders, each with the score the team agreed it should get. The file format is the same as
Approach 1's, so existing golden sets load unchanged (`golden/sample-golden.json` is the sample,
`golden/template.json` the empty template; its agreed scores are examples only).

```json
{ "goldenSet": "Airline disruption golden set", "tolerance": 5,
  "cases": [{ "caseId": "B1-01", "scenarioId": "B1", "scenarioName": "Flight cancelled, rebooked next day",
              "expectedScore": 45, "tolerance": 5, "label": "FAILURE", "notes": "why",
              "order": { "orderId": "…", "changeGroup": [ … ] } }] }
```

A case can name a `"file"` instead of embedding `order`: upload the order files with the golden set.
`label` is optional (an agreed score below 70 counts as a bad experience). The agreed scores and
notes are never sent to a model.

**On the page:**

1. **Golden data set**: upload one, try the sample, download the template, or **Build from scored
   orders** (starts from the orders on the Score page, with their current scores as agreed scores
   for the team to correct). Agreed scores and tolerances can be edited in the table; **Download as
   golden set** saves the result.
2. **Run**: choose the framework version — the active one, an older one, or the **draft**, so you
   can see whether a draft beats the active version *before* approving it — the runs per order
   (for repeatability), how many orders, and parallel calls. The plan shows the number of calls,
   tokens and the cost at list price; a run starts only after you tick the confirmation.
   **Cancel** keeps what was scored.
3. **Report**: a verdict (not ready / usable with care / ready), plain-language findings, the KPI
   cards, a chart of scored against agreed score with the tolerance band, and tables by case,
   by scenario and by framework event.

| KPI | Main metric (pass / warn) | Also reported |
|---|---|---|
| **Golden-set agreement** | Share within tolerance (≥ 90% / ≥ 75%) and average miss (≤ 5 / ≤ 8 points) | Bias, RMSE, largest miss, band agreement, every trial within, per scenario, **event weight diagnostics** |
| **Good / bad verdict** | Balanced accuracy at the 70 threshold (≥ 85% / ≥ 70%) | Recall, specificity, precision, confusion matrix |
| **Discrimination** | ROC AUC, bad below good (≥ 0.9 / ≥ 0.75) | Mean gap |
| **Repeatability** | Mean SD across runs of the same order (≤ 1.5 / ≤ 3) and share of **events** that stay the same (≥ 90% / ≥ 75%) | Identical scores, band flips, least repeatable orders |
| **Framework coverage** | Share of events classified above the confidence threshold (≥ 90% / ≥ 75%) | No matching event, provisional orders, framework events never used |
| **Confidence calibration** | Miss of orders with low-confidence events minus miss of the rest (≥ 0 / ≥ −2) | Correlation of confidence with error |
| **Grounding** | Events citing real changes and real framework codes (≥ 99% / ≥ 95%) | Dropped refs, unknown codes |
| **Change against baseline** | Mean \|Δ\| against a baseline run (graded only when the framework is the same: then it is model drift) | Change in within-tolerance and average miss, orders fixed and broken, largest moves |
| **Operations and cost** | Failed calls (≤ 1% / ≤ 5%) | Latency, tokens, cost, cost per 1,000 orders |

Thresholds and which KPIs are shown are editable under *KPI definitions and thresholds*, and
apply to every report without re-running.

**What Approach 2 adds to the evaluation:**

- **Re-weight (free)**: applies another framework version's points to a run's classifications,
  with no model calls. Change a weight in a draft, re-weight the last run, and the original run
  becomes the baseline, so *Change against baseline* shows how many golden orders the change fixes
  or breaks. Events that only exist in the new version need a real run.
- **Event weight diagnostics**: for each framework event, the average error of the golden orders it
  appears in. A consistent positive error means scores run high where it appears (its points may
  be too lenient). Events present in almost every order are not flagged, since they cannot single
  out a weight.
- **Send low-confidence events to the learning loop**: after a run with the active version, its
  low-confidence events can join the queue for theme clustering.

Runs are kept in the browser (the latest 15) and can be downloaded as JSON or as a Markdown
summary, and imported again.

**From the command line** (runs are saved in `workspace/runs/`):

```bash
node cli/oes.mjs eval golden/sample-golden.json --trials 2              # plan and cost only
node cli/oes.mjs eval golden/sample-golden.json --trials 2 --yes        # run it
node cli/oes.mjs eval golden/sample-golden.json --framework draft --yes --baseline workspace/runs/RUN-….json
node cli/oes.mjs eval --run workspace/runs/RUN-….json --reweight draft  # new weights, no model calls
```

---

## Models

Each role — Discovery (also used for refinement and evolution), Classification, Theme
clustering — has its own provider and model in **Settings**. Defaults: Claude Opus 5.5 for
discovery and clustering, Claude Sonnet 5.5 for classification. Any provider from Approach 1
works: Anthropic, OpenAI, Google Gemini, Azure OpenAI, Mistral, Groq, OpenRouter, Ollama, or any
OpenAI-compatible gateway. Keys are kept per provider in the browser's `localStorage` and sent
straight to the provider. Structured output uses a strict tool schema on Claude (adaptive
thinking, effort) and function calling with a JSON fallback elsewhere (`js/llm.js`).

## Privacy

Passenger names, e-mail addresses, ticket numbers and the order number are replaced with
placeholders (`Passenger 1`, `this order`) before any digest is sent (`js/privacy.js`). Discovery
sees orders as `order-1`, `order-2`, …; the app maps scenarios back to the real ids. The
refinement model never sees the scenario list. Model texts are stored with placeholders, so they
can go to the clustering model unchanged, and the page swaps names back in for display.

## CLI

The same workflow from the command line; state is kept in `workspace/state.json`.

```bash
export ANTHROPIC_API_KEY=…
node cli/oes.mjs discover samples/*.json --instructions "Delays over 3 hours are severe"
node cli/oes.mjs discover order_history_data.json --budget 0 --hints   # a case file: all orders, with labels
node cli/oes.mjs show --draft
node cli/oes.mjs refine "Goodwill vouchers should be worth 6 points"
node cli/oes.mjs approve --summary "Agreed with ops"
node cli/oes.mjs score orders/*.json --classifier-model claude-sonnet-5-5
node cli/oes.mjs queue
node cli/oes.mjs cluster              # or: cluster --offline
node cli/oes.mjs review TH-XXXX approve        # or: reject, or approve --note "…"
node cli/oes.mjs evolve
node cli/oes.mjs approve
node cli/oes.mjs export framework.json
```

Other providers: `--provider openai --model <id>` with `OPENAI_API_KEY`, and so on. Per role:
`--discovery-model`, `--classifier-model`, `--cluster-model`.

## Files

| Path | What it does |
|---|---|
| `js/digest.js` | Order history → change digest |
| `js/framework.js` | Framework schema, validation, scoring arithmetic, diffs, approval, applying proposals |
| `js/prompts.js` | System prompts and tool schemas for the four model roles |
| `js/discovery.js` | Discovery LLM and plain-language refinement |
| `js/classifier.js` | Classification LLM, validation of its answer, scoring, re-weighting |
| `js/learning.js` | Low-confidence queue, theme clustering (model and offline), framework evolution |
| `js/workflow.js` | The whole workflow as state steps, shared by the web app and the CLI |
| `js/evaluation.js` | Golden sets, evaluation runs, re-weighting, KPIs and findings |
| `js/eval-view.js` | The Evaluation tab |
| `js/app.js`, `index.html`, `css/` | Web app |
| `js/llm.js`, `js/privacy.js`, `js/model-picker.js`, `js/orders.js` | Providers, redaction, model picker, order helpers (from Approach 1) |
| `cli/oes.mjs`, `cli/serve.mjs` | CLI and local static server |
| `samples/` | Five sample order histories |
| `golden/` | Sample golden set and the empty template |
| `tests/` | Unit and end-to-end tests with a fake model API |

## Hosting on GitHub Pages

`.github/workflows/ci.yml` runs the tests on every push and pull request, and on the default
branch publishes the app to GitHub Pages. One-time setup: **Settings → Pages → Build and
deployment → Source: GitHub Actions**.
