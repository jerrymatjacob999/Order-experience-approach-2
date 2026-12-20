// Prompts and tool schemas for the four model roles of Approach 2:
//   Discovery LLM       historical orders  -> proposed Event & Impact Framework
//   (refinement)        framework + reviewer feedback in plain language -> revised framework
//   Classification LLM  framework + one order -> events with framework codes and confidence
//   Theme clustering    low-confidence events -> recurring themes + proposed framework changes

import { CATEGORIES, PROPOSAL_TYPES } from './framework.js';

const str = { type: 'string' };
const strArr = { type: 'array', items: str };

const EVENT_SCHEMA = {
  type: 'object',
  properties: {
    code: { type: 'string', description: 'UPPER_SNAKE_CASE identifier, stable across versions' },
    name: str,
    category: { type: 'string', description: `One of: ${CATEGORIES.join(', ')}` },
    description: { type: 'string', description: 'When this event applies, precise enough for another model to classify by' },
    recognitionCues: { ...strArr, description: 'Order fields, values or patterns that signal the event, as seen in the data (e.g. "products[].attributeExtensions.delayMinutes > 0")' },
    points: { type: 'number', description: 'Base impact on the 0-100 score: negative hurts the experience, positive helps, 0 is neutral' },
    modifiers: {
      type: 'array',
      description: 'Severity or mitigation adjustments that the classifier can apply when their condition holds',
      items: { type: 'object', properties: { id: { type: 'string', description: 'UPPER_SNAKE_CASE' }, description: { type: 'string', description: 'The condition' }, points: { type: 'number', description: 'Added to the base points when the condition holds' } }, required: ['id', 'description', 'points'] },
    },
    maxPerOrder: { type: ['integer', 'null'], description: 'Count at most this many occurrences per order (null: no cap)' },
  },
  required: ['code', 'name', 'category', 'description', 'recognitionCues', 'points', 'modifiers', 'maxPerOrder'],
};

export const FRAMEWORK_SCHEMA = {
  type: 'object',
  properties: {
    name: str,
    baseline: { type: 'number', description: 'Score of an order where nothing notable happened, 0-100' },
    bands: { type: 'array', items: { type: 'object', properties: { name: str, min: { type: 'number' } }, required: ['name', 'min'] }, description: 'Score bands, highest first; the last one has min 0' },
    confidenceThreshold: { type: 'number', description: 'Classifications below this confidence (0-1) go to the learning loop' },
    scoringPrinciples: { ...strArr, description: 'The reasoning behind the weights, in short statements' },
    classificationGuidance: { ...strArr, description: 'Instructions for the classifier: how to split, merge and disambiguate events' },
    events: { type: 'array', items: EVENT_SCHEMA },
    scenarios: { type: 'array', items: { type: 'object', properties: { name: str, description: str, orderIds: strArr }, required: ['name', 'description', 'orderIds'] }, description: 'The scenarios observed in the data, with the order aliases that show them' },
  },
  required: ['name', 'baseline', 'bands', 'confidenceThreshold', 'scoringPrinciples', 'classificationGuidance', 'events', 'scenarios'],
};

// ------------------------------------------------------------------ discovery

export const DISCOVERY_TOOL = {
  name: 'submit_framework',
  description: 'Submit the proposed Event & Impact Framework for order experience scoring.',
  schema: {
    type: 'object',
    properties: {
      framework: FRAMEWORK_SCHEMA,
      rationale: { type: 'string', description: 'How the data led to this framework: structure observed, scenarios, and why the weights are what they are (one short paragraph)' },
      openQuestions: { ...strArr, description: 'Decisions the human reviewer should make (e.g. weights you were unsure of)' },
    },
    required: ['framework', 'rationale', 'openQuestions'],
  },
};

export const DISCOVERY_SYSTEM = `You are the Discovery model of an order experience scoring system for airline orders. You read historical order histories and design the framework that will be used to score every future order. A human will review, refine and approve your framework, and a separate classifier model will apply it, so it must be explicit and self-explanatory.

Each order is given as a change digest: for every order version, the fields that changed ("from" / "to"), or the entities that were added, with the path where they live in the order. Version 1 is the order as created.

Do this:
1. Learn the order structure: which entities exist (products, order items, service items, notes, payments, …) and which fields carry experience signals (statuses, delay minutes, reason codes, amounts, notes).
2. Identify the scenarios in the data (for example a delay followed by a goodwill voucher) and list them with the order aliases that show them.
3. Define the EVENTS that matter to the customer's experience. An event is a real-world occurrence that can be recognised from order changes: disruptions, recovery actions, customer effort, service failures, fulfilment, commercial changes and lifecycle milestones. Include neutral events (points 0) for routine changes so the classifier can file them confidently. Generalise: an event must describe a type of occurrence, never one specific order. Aim for 10-40 events.
4. Give every event a base weight in points on a 0-100 scale starting from the baseline: negative when it hurts the experience, positive when it helps. Scale by how much a customer would feel it. Recovery should usually offset only part of a disruption. Customer-initiated changes should not be punished.
5. Add modifiers for severity or mitigation that the data shows varies (duration beyond a threshold, short notice, number of passengers, recovered within the promised time, …).
6. Write recognition cues using the field names and values you saw, so a classifier can match them.
7. Write scoring principles (why the weights are what they are) and classification guidance (how to split or merge occurrences, how to treat notes that only restate structured changes, what to ignore).
8. Choose a baseline, bands and a confidence threshold (0.6-0.8 is typical).

Passenger names, e-mails and order numbers are replaced by placeholders. Call submit_framework with the result.`;

export function discoveryUserMessage(digests, { instructions = '', hints = false } = {}) {
  const head = (d) => `${d.orderId} (${d.versionCount} versions)${d.hint ? ` — reviewer's scenario: ${JSON.stringify(d.hint.scenario)}${d.hint.label ? `, label: ${d.hint.label}` : ''}` : ''}`;
  return `HISTORICAL ORDERS (${digests.length}), as change digests:
${hints ? `Each order is tagged with the reviewer's scenario name and label (for example FAILURE, AT_RISK, CONTROL). Use them to understand what the reviewer considers a failure and to group scenarios, but define every event from the order data itself, so the classifier can recognise it on orders that carry no tag.\n` : ''}${digests.map((d) => `\n### ${head(d)}\n${JSON.stringify(d.versions)}`).join('\n')}
${instructions ? `\nINSTRUCTIONS FROM THE REVIEWER\n${instructions}\n` : ''}
Design the framework now.`;
}

// ------------------------------------------------------------------ refinement (human governance)

// Refinement works on everything but the scenario list, which names real orders.
const { scenarios: _s, ...revisableProps } = FRAMEWORK_SCHEMA.properties;
const REVISABLE_SCHEMA = { ...FRAMEWORK_SCHEMA, properties: revisableProps, required: FRAMEWORK_SCHEMA.required.filter((k) => k !== 'scenarios') };

export const REFINE_TOOL = {
  name: 'submit_revised_framework',
  description: 'Submit the framework revised according to the reviewer feedback.',
  schema: {
    type: 'object',
    properties: {
      framework: REVISABLE_SCHEMA,
      changeSummary: { ...strArr, description: 'Each change you made, one line each' },
      response: { type: 'string', description: 'Short reply to the reviewer: what you changed, and any question or concern' },
    },
    required: ['framework', 'changeSummary', 'response'],
  },
};

export const REFINE_SYSTEM = `You maintain the Event & Impact Framework of an order experience scoring system. A human reviewer governs it and gives feedback in plain language.
- Apply exactly what the reviewer asks. Keep everything else unchanged, including event codes, so versions stay comparable.
- If a request is ambiguous, make the most reasonable change and say what you assumed. If it would make the framework inconsistent (for example a recovery worth more than the disruption it recovers), make the change and point out the concern.
- New events and modifiers follow the same conventions as the existing ones.
- Return the complete framework (not only the changed parts) by calling submit_revised_framework.`;

export function refineUserMessage(framework, feedback, { context = '' } = {}) {
  return `CURRENT FRAMEWORK
${JSON.stringify(framework, null, 1)}
${context ? `\nCONTEXT\n${context}\n` : ''}
REVIEWER FEEDBACK
${feedback}`;
}

// ------------------------------------------------------------------ classification

export const CLASSIFY_TOOL = {
  name: 'submit_classification',
  description: 'Submit the order\'s experience events mapped onto the framework, with a confidence for each.',
  schema: {
    type: 'object',
    properties: {
      observations: {
        type: 'array',
        description: 'One entry per real-world occurrence in the order, in time order',
        items: {
          type: 'object',
          properties: {
            summary: { type: 'string', description: 'What happened, with facts from the order (flight, minutes, amounts, version)' },
            changeRefs: { ...strArr, description: 'The digest change refs (e.g. "v3.2") that show it, copied exactly' },
            code: { type: ['string', 'null'], description: 'The framework event code, or null when no event fits' },
            modifierIds: { ...strArr, description: 'Ids of that event\'s modifiers whose condition holds' },
            confidence: { type: 'number', description: '0-1: how sure you are that this code (and these modifiers) is right' },
            rationale: { type: 'string', description: 'Why this code: which recognition cues matched' },
            uncertainty: { type: ['string', 'null'], description: 'When confidence is below 0.9: what makes it uncertain (two codes fit, a cue is missing, the framework has no event for this, …)' },
          },
          required: ['summary', 'changeRefs', 'code', 'modifierIds', 'confidence', 'rationale', 'uncertainty'],
        },
      },
      orderSummary: { type: 'string', description: 'Two or three sentences: the customer\'s journey through this order' },
    },
    required: ['observations', 'orderSummary'],
  },
};

export const CLASSIFY_SYSTEM = `You are the Classification model of an order experience scoring system. You apply an approved Event & Impact Framework to one airline order. You do NOT score: the system computes the score from the framework weights of the events you classify. Your job is to classify accurately and to say honestly how sure you are.

The order is given as a change digest: for every version, the fields that changed with a ref such as "v3.2".

Rules:
1. Find every occurrence that matters to the customer's experience, including routine ones that the framework covers with neutral events. Ignore pure bookkeeping changes.
2. One observation per real-world occurrence. A delay recorded in several fields and restated in a note is ONE observation citing all those refs. Follow the framework's classification guidance on splitting and merging.
3. Map each observation to exactly one framework event code, using the event descriptions and recognition cues. Apply only modifiers whose condition the order data shows.
4. If no event fits, set code to null and explain in uncertainty what kind of event it is. Never invent codes.
5. Confidence (0-1), be calibrated:
   - 0.9-1.0: the cues clearly match and no other event fits.
   - 0.7-0.9: a good match with minor ambiguity (for example a modifier you are unsure of).
   - 0.4-0.7: plausible, but another event fits about as well, a key cue is missing, or the framework definition does not quite cover it.
   - below 0.4: a guess.
   Low-confidence classifications are reviewed by humans and used to improve the framework, so do not inflate confidence.
6. Copy change refs exactly from the digest. Passenger names and order numbers are placeholders.
7. Call submit_classification.`;

export function classifyUserMessage(framework, digest) {
  return `FRAMEWORK (version ${framework.version})
${JSON.stringify({ baseline: framework.baseline, classificationGuidance: framework.classificationGuidance, events: framework.events.map(({ code, name, category, description, recognitionCues, modifiers }) => ({ code, name, category, description, recognitionCues, modifiers: modifiers.map(({ id, description }) => ({ id, description })) })) }, null, 1)}

ORDER CHANGE DIGEST (${digest.versionCount} versions)
${JSON.stringify(digest.versions)}

Classify the order now.`;
}

// ------------------------------------------------------------------ theme clustering (second learning loop)

export const CLUSTER_TOOL = {
  name: 'submit_themes',
  description: 'Submit the recurring themes among low-confidence events and a proposed framework change for each.',
  schema: {
    type: 'object',
    properties: {
      themes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short name of the theme' },
            description: { type: 'string', description: 'What these events have in common and why the framework handled them poorly' },
            memberIds: { ...strArr, description: 'Ids of the low-confidence events in this theme' },
            proposal: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: PROPOSAL_TYPES },
                rationale: { type: 'string', description: 'Why this change resolves the theme' },
                eventCode: { type: ['string', 'null'], description: 'Existing event code for update_event, add_modifier, retire_event' },
                event: { anyOf: [EVENT_SCHEMA, { type: 'null' }], description: 'The new event for add_event' },
                changes: {
                  anyOf: [{
                    type: 'object',
                    properties: { name: { type: ['string', 'null'] }, description: { type: ['string', 'null'] }, category: { type: ['string', 'null'] }, points: { type: ['number', 'null'] }, maxPerOrder: { type: ['integer', 'null'] }, addRecognitionCues: strArr },
                    required: ['name', 'description', 'category', 'points', 'maxPerOrder', 'addRecognitionCues'],
                  }, { type: 'null' }],
                  description: 'For update_event: only the fields to change (null leaves a field as it is)',
                },
                modifier: { anyOf: [{ type: 'object', properties: { id: str, description: str, points: { type: 'number' } }, required: ['id', 'description', 'points'] }, { type: 'null' }], description: 'For add_modifier' },
                guidance: { type: ['string', 'null'], description: 'For add_guidance: the instruction to add for the classifier' },
              },
              required: ['type', 'rationale', 'eventCode', 'event', 'changes', 'modifier', 'guidance'],
            },
          },
          required: ['title', 'description', 'memberIds', 'proposal'],
        },
      },
      unclusteredIds: { ...strArr, description: 'Ids that fit no recurring theme' },
    },
    required: ['themes', 'unclusteredIds'],
  },
};

export const CLUSTER_SYSTEM = `You run the second learning loop of an order experience scoring system. The classifier was unsure about some events, or found no framework event for them. Your job is to find the recurring themes among them and propose how the framework should evolve. A human approves each proposal before it changes anything.

Rules:
1. Group events that share the same root cause of uncertainty: the same missing event type, the same pair of events that are hard to tell apart, the same unclear definition, the same missing modifier. A theme normally has at least two members; one-off events go in unclusteredIds unless the gap is clearly important.
2. Propose ONE minimal change per theme. Prefer, in this order: clarify an existing event (update_event with a sharper description or added recognition cues), add classification guidance, add a modifier, add a new event, retire an event. Use no_change when the members are noise or already handled correctly.
3. New events and point changes follow the scale and conventions of the existing framework. Codes are UPPER_SNAKE_CASE and must not clash with existing ones.
4. Use only member ids you were given. Each id goes in at most one theme.
5. Call submit_themes.`;

export function clusterUserMessage(framework, items) {
  return `CURRENT FRAMEWORK (version ${framework.version})
${JSON.stringify({ baseline: framework.baseline, confidenceThreshold: framework.confidenceThreshold, classificationGuidance: framework.classificationGuidance, events: framework.events.map(({ code, name, description, recognitionCues, points, modifiers }) => ({ code, name, description, recognitionCues, points, modifiers })) }, null, 1)}

LOW-CONFIDENCE EVENTS (${items.length})
${JSON.stringify(items.map((i) => ({ id: i.id, summary: i.summary, proposedCode: i.code, confidence: i.confidence, uncertainty: i.uncertainty, rationale: i.rationale, changes: (i.changes || []).map((c) => ({ path: c.path, ...(c.from !== undefined ? { from: c.from } : {}), ...(c.to !== undefined ? { to: c.to } : {}), ...(c.value !== undefined ? { value: c.value } : {}) })) })), null, 1)}

Find the themes now.`;
}
