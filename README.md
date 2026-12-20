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

`js/discovery.js` sends the digests of up to 40 historical orders to the Discovery model, which
returns:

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
| `js/app.js`, `index.html`, `css/` | Web app |
| `js/llm.js`, `js/privacy.js`, `js/model-picker.js`, `js/orders.js` | Providers, redaction, model picker, order helpers (from Approach 1) |
| `cli/oes.mjs`, `cli/serve.mjs` | CLI and local static server |
| `samples/` | Five sample order histories |
| `tests/` | Unit and end-to-end tests with a fake model API |

## Hosting on GitHub Pages

`.github/workflows/ci.yml` runs the tests on every push and pull request, and on the default
branch publishes the app to GitHub Pages. One-time setup: **Settings → Pages → Build and
deployment → Source: GitHub Actions**.
