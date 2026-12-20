// Test helpers: load samples, and a fake Anthropic API that answers each tool with a canned input.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sample = (name) => JSON.parse(fs.readFileSync(path.join(root, 'samples', name), 'utf8'));
export const goldenFile = (name) => JSON.parse(fs.readFileSync(path.join(root, 'golden', name), 'utf8'));
export const fixture = (name) => JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', name), 'utf8'));
export const SAMPLE_FILES = fs.readdirSync(path.join(root, 'samples')).filter((f) => f.endsWith('.json') && f !== 'index.json');

export const SETTINGS = { provider: 'anthropic', apiKey: 'test-key', model: 'claude-opus-5-5', effort: 'low', maxTokens: 16000 };

/**
 * fetch() stand-in. answers: { toolName: input | (body) => input }. Records every request body.
 */
export function fakeAnthropic(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const tool = body.tools?.[0]?.name;
    const a = answers[tool];
    const input = typeof a === 'function' ? a(body) : a;
    if (input === undefined) return { ok: false, status: 500, statusText: 'no canned answer', json: async () => ({ error: { message: `no answer for ${tool}` } }) };
    return { ok: true, status: 200, json: async () => ({ model: body.model, stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'tool_use', id: 'tu_1', name: tool, input }] }) };
  };
  return { fetchImpl, calls };
}

/** The user message text of a recorded call. */
export const promptOf = (call) => call.body.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
