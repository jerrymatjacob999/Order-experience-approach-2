// Model providers. Runs in the browser (GitHub Pages) or in Node 18+ (CLI).
//  - anthropic: Claude Messages API (default). Structured output via a strict tool, adaptive thinking,
//               effort, and server-side refusal fallbacks.
//  - every other provider speaks the OpenAI-compatible /chat/completions protocol: OpenAI, Google
//    Gemini, Azure OpenAI, Mistral, Groq, OpenRouter, a local Ollama, or any company AI gateway that
//    exposes that protocol ("custom"). The user brings their own key; it goes straight from the
//    browser (or the CLI) to the endpoint they chose.

/**
 * Provider presets. api: which wire protocol. env: the CLI environment variable for the key.
 * auth: how the key is sent (header name and prefix). needsBaseUrl: no default endpoint.
 * Model lists are only suggestions for Claude; for the others use "Load models" or type the id.
 */
export const PROVIDERS = {
  anthropic: { label: 'Anthropic Claude', api: 'anthropic', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-4-5'], baseUrl: 'https://api.anthropic.com', env: 'ANTHROPIC_API_KEY', keyHint: 'console.anthropic.com → API keys', effort: true },
  openai: { label: 'OpenAI', api: 'openai', models: [], baseUrl: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY', keyHint: 'platform.openai.com → API keys' },
  gemini: { label: 'Google Gemini', api: 'openai', models: [], baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', env: 'GEMINI_API_KEY', keyHint: 'aistudio.google.com → Get API key' },
  azure: { label: 'Azure OpenAI', api: 'openai', models: [], baseUrl: '', env: 'AZURE_OPENAI_API_KEY', auth: { header: 'api-key', prefix: '' }, needsBaseUrl: true, keyHint: 'Azure portal → your Azure OpenAI resource → Keys and Endpoint', baseUrlHint: 'Full URL: https://<resource>.openai.azure.com/openai/deployments/<deployment>/chat/completions?api-version=<version>' },
  mistral: { label: 'Mistral', api: 'openai', models: [], baseUrl: 'https://api.mistral.ai/v1', env: 'MISTRAL_API_KEY', keyHint: 'console.mistral.ai → API keys' },
  groq: { label: 'Groq', api: 'openai', models: ['openai/gpt-oss-120b'], baseUrl: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY', keyHint: 'console.groq.com → API keys' },
  openrouter: { label: 'OpenRouter (many models, one key)', api: 'openai', models: ['openai/gpt-oss-120b'], baseUrl: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY', keyHint: 'openrouter.ai → Keys' },
  ollama: { label: 'Ollama (local, no key)', api: 'openai', models: [], baseUrl: 'http://localhost:11434/v1', env: 'OLLAMA_API_KEY', keyOptional: true, keyHint: 'No key needed. To call it from the hosted page, start Ollama with OLLAMA_ORIGINS set to this site.' },
  custom: { label: 'Other OpenAI-compatible endpoint (company AI gateway, LiteLLM, vLLM…)', api: 'openai', models: [], baseUrl: '', env: 'LLM_API_KEY', needsBaseUrl: true, customAuth: true, keyHint: 'The token your gateway or provider issued.', baseUrlHint: 'The model API base URL (…/v1) or the full …/chat/completions URL. Not an MCP server address (…/mcp): that gives tools, not a model.' },
  offline: { label: 'Offline heuristic (no model, fallback only)', api: 'offline', models: ['heuristic-v1'] },
};

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Claude models offered in the pickers, cheapest last. price: USD per million tokens [input, output].
 * efforts: the effort levels the model accepts (null: it takes no effort setting).
 * thinking: 'adaptive' sends thinking {type:"adaptive"}; 'none' sends no thinking setting.
 */
export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', note: 'best quality', price: [4, 20], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', note: 'balanced, about half the cost', price: [2, 10], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'fastest, lowest cost', price: [0.1, 0.5], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', note: 'previous Sonnet', price: [2, 10], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', note: 'older Sonnet', price: [3, 15], efforts: ['low', 'medium', 'high', 'max'], thinking: 'adaptive' },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', note: 'older Haiku, no effort setting', price: [1, 5], efforts: null, thinking: 'none' },
];
const claudeInfo = (id) => CLAUDE_MODELS.find((m) => m.id === String(id || '').replace(/-\d{8}$/, ''));

/** Picker text for a model id: "Claude Haiku 5.5 — fastest, lowest cost ($0.10 / $0.50 per M tokens)". */
export function modelLabel(id) {
  const m = claudeInfo(id);
  if (!m) return id;
  const usd = (n) => `$${n < 1 ? n.toFixed(2) : n}`;
  return `${m.name} — ${m.note} (${usd(m.price[0])} in / ${usd(m.price[1])} out per M tokens)`;
}

/**
 * The effort a Claude model is actually sent: the requested level, the nearest level the model
 * accepts (xhigh becomes high on Sonnet 4.6), or null for a model with no effort setting.
 */
export function effortFor(model, effort = 'high') {
  const m = claudeInfo(model);
  const levels = m ? m.efforts : isClaude5(model) ? EFFORTS : null;
  if (!levels) return null;
  if (levels.includes(effort)) return effort;
  const want = EFFORTS.indexOf(effort);
  return [...levels].sort((a, b) => Math.abs(EFFORTS.indexOf(a) - want) - Math.abs(EFFORTS.indexOf(b) - want) || EFFORTS.indexOf(a) - EFFORTS.indexOf(b))[0];
}

// Claude is the default engine. Without a key the app shows an offline preview and asks for one.
export const DEFAULT_SETTINGS = { provider: 'anthropic', apiKey: '', model: 'claude-opus-5-5', baseUrl: '', authHeader: '', authPrefix: '', effort: 'high', temperature: 0, maxTokens: 16000, providersVersion: 2 };

/** True when these settings can call a live model (a key is set, or the provider needs none). */
export function isLive(settings) {
  const p = PROVIDERS[settings?.provider];
  return !!p && p.api !== 'offline' && (!!settings.apiKey || !!p.keyOptional);
}

/** Display name of the configured engine, e.g. "OpenAI · gpt-x" or "Anthropic Claude · claude-opus-5-5 · effort high". */
export function engineLabel(s) {
  const p = PROVIDERS[s?.provider];
  if (!p) return String(s?.provider || 'unknown');
  if (p.api === 'offline') return 'Offline heuristic';
  const effort = p.effort ? effortFor(s.model, s.effort || 'high') : null;
  return [p.label.split(' (')[0], s.model || '(no model)', effort ? `effort ${effort}` : null].filter(Boolean).join(' · ');
}

/**
 * Older builds had a single "openai" provider meaning "any OpenAI-compatible endpoint", with
 * OpenRouter as the default. Map saved settings onto the named presets.
 */
export function migrateSettings(saved = {}) {
  const s = { ...saved };
  if (s.provider === 'openai' && !s.providersVersion) {
    const u = String(s.baseUrl || '');
    s.provider = !u || /openrouter\.ai/.test(u) ? 'openrouter' : /api\.openai\.com/.test(u) ? 'openai' : /api\.groq\.com/.test(u) ? 'groq' : 'custom';
  }
  if (s.provider && !PROVIDERS[s.provider]) s.provider = DEFAULT_SETTINGS.provider;
  s.providersVersion = 2;
  return s;
}

/**
 * Call the configured model.
 * @param {object} settings  provider settings
 * @param {object} req       { system, messages:[{role,content}], tool?: {name, description, schema}, effort? }
 * @returns {Promise<{ json?: object, text?: string, usage?: object, model?: string, assistantContent?: any }>}
 */
export async function callModel(settings, req, fetchImpl = globalThis.fetch) {
  const p = PROVIDERS[settings?.provider];
  if (!settings || settings.provider === 'offline') throw new Error('No model configured (offline mode).');
  if (!p) throw new Error(`Unknown provider ${settings.provider}`);
  if (!settings.apiKey && !p.keyOptional) throw new Error('API key missing — open Settings.');
  if (p.needsBaseUrl && !settings.baseUrl) throw new Error(`${p.label.split(' (')[0]} needs an endpoint URL — open Settings.`);
  const bad = endpointProblem(settings.baseUrl);
  if (bad) throw new Error(bad);
  if (p.api === 'openai' && !settings.model && settings.provider !== 'azure') throw new Error('Choose a model in Settings (use "Load models" to see the ones your key can use).');
  if (p.api === 'anthropic') return callAnthropic(settings, req, fetchImpl);
  return callOpenAI(settings, req, fetchImpl);
}

/**
 * Why an endpoint URL cannot be a model API, or '' when it looks usable.
 * Catches the common mix-up of pasting an MCP server address (a tool server
 * for AI assistants, e.g. Atlassian Rovo's https://mcp.atlassian.com/v1/mcp)
 * where a chat-completions endpoint is expected: such a URL always answers 404.
 */
export function endpointProblem(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch { return 'The endpoint URL is not a valid web address. It should look like https://host/v1.'; }
  if (!/^https?:$/.test(u.protocol)) return 'The endpoint URL must start with https:// (or http:// for a local server).';
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '').toLowerCase();
  const isMcp = !/\/chat\/completions$/.test(path) && (/(^|\/)(mcp|sse)$/.test(path) || /\/mcp\//.test(path) || /^mcp\./.test(host));
  if (isMcp) {
    const atlassian = /(^|\.)atlassian\.(com|net)$/.test(host);
    return `${raw} is an MCP server address, not a model API. An MCP server gives an AI assistant tools (such as Jira or Confluence search); it cannot write the scores, and it has no /chat/completions endpoint, so every call returns 404.`
      + (atlassian ? ' Atlassian has no public API for calling Rovo as a model, so Rovo cannot be used as the scoring engine.' : '')
      + ' Use a model provider instead (OpenAI, Google Gemini, Azure OpenAI, Mistral, Groq, OpenRouter, Ollama or Anthropic), or your company\'s OpenAI-compatible AI gateway URL (it usually ends in /v1).';
  }
  return '';
}

/** fetch() that explains network failures (often a provider that blocks browser requests). */
async function send(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, init);
  } catch (e) {
    let host = url;
    try { host = new URL(url).host; } catch { /* keep url */ }
    const browser = typeof window !== 'undefined';
    throw new Error(`Could not reach ${host} (${e.message}).${browser ? ' Check the endpoint URL. If it is right, this provider may not accept requests from a web page (CORS): use the command-line scorer, or ask the gateway owner to allow this site.' : ' Check the endpoint URL and your network.'}`);
  }
}

// Current Claude models (Claude 5 family): adaptive thinking + effort; no sampling params.
const isClaude5 = (m) => /^claude-(fable|mythos|opus|sonnet|haiku)-5/.test(m);
// Models that accept server-side refusal fallbacks (fallbacks: "default").
const takesFallbacks = (m) => /^claude-(fable-5|opus-5|sonnet-5-5)/.test(m);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Strict tool schemas need additionalProperties:false on every object; type unions become anyOf. */
export function strictSchema(node) {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, strictSchema(pv)])) : strictSchema(v);
  if (Array.isArray(out.type)) {
    const { type, description, ...rest } = out;
    return { ...(description ? { description } : {}), anyOf: type.map((t) => (t === 'null' ? { type: 'null' } : { type: t, ...rest })) };
  }
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

async function callAnthropic(s, req, fetchImpl) {
  const model = s.model || 'claude-opus-5-5';
  const url = `${(s.baseUrl || PROVIDERS.anthropic.baseUrl).replace(/\/$/, '')}/v1/messages`;
  const opt = { strict: !!req.tool, fallbacks: takesFallbacks(model) && !s.baseUrl };
  let messages = req.messages;
  let nudged = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const body = { model, max_tokens: s.maxTokens || 16000, system: req.system, messages };
    const info = claudeInfo(model);
    if (info ? info.thinking === 'adaptive' : isClaude5(model)) body.thinking = { type: 'adaptive' };
    const effort = effortFor(model, req.effort || s.effort || 'high');
    if (effort) body.output_config = { effort };
    if (req.tool) {
      // Forced tool_choice is rejected by Claude Opus 5.5 / Sonnet 5.5: use auto, name the tool in
      // the prompt, and let strict mode guarantee schema-valid arguments.
      body.tools = [{ name: req.tool.name, description: req.tool.description, input_schema: opt.strict ? strictSchema(req.tool.schema) : req.tool.schema, ...(opt.strict ? { strict: true } : {}) }];
      body.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
    }
    const headers = {
      'content-type': 'application/json',
      'x-api-key': s.apiKey,
      'anthropic-version': '2023-06-01',
      // required for calls straight from a browser (the key never leaves the user's machine)
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    if (opt.fallbacks) {
      // If Claude's safety classifiers decline the request, the API re-runs it on Anthropic's
      // recommended fallback model instead of returning a refusal.
      headers['anthropic-beta'] = FALLBACK_BETA;
      body.fallbacks = 'default';
    }
    const res = await send(fetchImpl, url, { method: 'POST', headers, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || res.statusText;
      // degrade gracefully if an account or model does not take an optional feature
      if (res.status === 400 && opt.fallbacks && /fallback|beta/i.test(msg)) { opt.fallbacks = false; continue; }
      if (res.status === 400 && opt.strict && /strict|schema/i.test(msg)) { opt.strict = false; continue; }
      throw new Error(`Anthropic API ${res.status}: ${msg}`);
    }
    const content = data.content || [];
    if (data.stop_reason === 'refusal') {
      const cat = data.stop_details?.category;
      throw new Error(`Claude declined this request${cat ? ` (${cat})` : ''}. Try again, or use the offline engine for this order.`);
    }
    const toolUse = content.find((c) => c.type === 'tool_use' && (!req.tool || c.name === req.tool.name));
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (req.tool && !toolUse) {
      if (data.stop_reason === 'max_tokens') throw new Error(`Claude ran out of output tokens (max_tokens ${body.max_tokens}) before finishing. Raise "Max output tokens" in Settings or lower the effort.`);
      const parsed = safeJson(text);
      if (parsed) return { json: parsed, text, usage: data.usage, model: data.model, assistantContent: content };
      if (!nudged) {
        // tool_choice auto does not guarantee a call: ask once more, replaying the reply unchanged
        nudged = true;
        messages = [...messages, { role: 'assistant', content }, { role: 'user', content: `Submit your result now by calling the ${req.tool.name} tool.` }];
        continue;
      }
    }
    if (!req.tool && data.stop_reason === 'max_tokens' && !text) throw new Error(`Claude ran out of output tokens (max_tokens ${body.max_tokens}). Raise "Max output tokens" in Settings.`);
    return { json: toolUse?.input, text, usage: data.usage, model: data.model, assistantContent: content };
  }
  throw new Error('Claude did not return a structured result. Try again.');
}

/** The /chat/completions URL: a base URL (…/v1) gets the path appended; a full URL is used as is. */
export function chatUrl(s) {
  const p = PROVIDERS[s.provider] || {};
  const base = String(s.baseUrl || p.baseUrl || '').trim();
  if (/\/chat\/completions(\?|$)/.test(base)) return base;
  return `${base.replace(/\/+$/, '')}/chat/completions`;
}

/** Headers for an OpenAI-compatible call: the key goes in the provider's header with its prefix. */
export function authHeaders(s) {
  const p = PROVIDERS[s.provider] || {};
  const header = (s.authHeader || p.auth?.header || 'authorization').trim();
  let prefix = s.authPrefix != null && s.authPrefix !== '' ? s.authPrefix : (p.auth ? p.auth.prefix : 'Bearer');
  if (s.authPrefix === 'none') prefix = '';
  const h = { 'content-type': 'application/json' };
  if (s.apiKey) h[header] = prefix ? `${prefix.trim()} ${s.apiKey}` : s.apiKey;
  return h;
}

const normUsage = (u) => (u ? { input_tokens: u.prompt_tokens ?? u.input_tokens ?? 0, output_tokens: u.completion_tokens ?? u.output_tokens ?? 0 } : undefined);

async function callOpenAI(s, req, fetchImpl) {
  const url = chatUrl(s);
  const opt = { tokensParam: 'max_tokens', temperature: true, tools: !!req.tool };
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    const system = req.tool && !opt.tools
      ? `${req.system}\n\nRespond with ONLY a JSON object (no prose, no code fences) that matches this JSON Schema:\n${JSON.stringify(req.tool.schema)}`
      : req.system;
    const body = { model: s.model, messages: [{ role: 'system', content: system }, ...req.messages] };
    body[opt.tokensParam] = s.maxTokens || 8000;
    if (opt.temperature) body.temperature = s.temperature ?? 0;
    if (req.tool && opt.tools) {
      body.tools = [{ type: 'function', function: { name: req.tool.name, description: req.tool.description, parameters: req.tool.schema } }];
      body.tool_choice = { type: 'function', function: { name: req.tool.name } };
    }
    const res = await send(fetchImpl, url, { method: 'POST', headers: authHeaders(s), body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = data?.error || (Array.isArray(data) ? data[0]?.error : null) || {};
      const msg = err.message || data?.message || data?.detail || res.statusText || '';
      // models and gateways differ in what they accept: drop the optional feature and retry
      if ([400, 422].includes(res.status)) {
        if (opt.tokensParam === 'max_tokens' && /max_tokens/.test(msg) && /max_completion_tokens|not supported|unsupported/i.test(msg)) { opt.tokensParam = 'max_completion_tokens'; continue; }
        if (opt.temperature && /temperature/i.test(msg)) { opt.temperature = false; continue; }
        if (opt.tools && /tool|function/i.test(msg)) { opt.tools = false; continue; }
      }
      if (res.status === 401 || res.status === 403) throw new Error(`Model API ${res.status}: ${msg || 'the key was rejected'}. Check the API key${PROVIDERS[s.provider]?.customAuth ? ' and the authentication header' : ''}.`);
      if (res.status === 404) throw new Error(`Model API 404: ${msg || 'not found'}. Check the model name, and that the endpoint URL is an OpenAI-compatible model API (it answers POST ${url}); an MCP server or web page address will not work.`);
      lastErr = new Error(`Model API ${res.status}: ${msg}`);
      throw lastErr;
    }
    const msg = data.choices?.[0]?.message || {};
    const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((c) => c.text || '').join('') : '';
    const call = msg.tool_calls?.[0]?.function?.arguments;
    let json;
    if (call) json = typeof call === 'string' ? safeJson(call) : call;
    else if (req.tool) json = safeJson(content);
    // some models ignore tool_choice and answer in prose: ask once more for plain JSON
    if (req.tool && !json && opt.tools) { opt.tools = false; continue; }
    return { json, text: content, usage: normUsage(data.usage), model: data.model || s.model, assistantContent: content };
  }
  throw lastErr || new Error('The model did not return a structured result. Try again or choose another model.');
}

/** Ids of the models this key can use, for the model picker. */
export async function listModels(s, fetchImpl = globalThis.fetch) {
  const p = PROVIDERS[s.provider];
  if (!p || p.api === 'offline') return [];
  const bad = endpointProblem(s.baseUrl);
  if (bad) throw new Error(bad);
  if (p.api === 'anthropic') {
    const res = await send(fetchImpl, `${(s.baseUrl || p.baseUrl).replace(/\/$/, '')}/v1/models?limit=100`, { headers: { 'x-api-key': s.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${data?.error?.message || res.statusText}`);
    return (data.data || []).map((m) => m.id);
  }
  const url = chatUrl(s).replace(/\/chat\/completions(\?.*)?$/, '/models$1');
  const res = await send(fetchImpl, url, { headers: authHeaders(s) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Model API ${res.status}: ${data?.error?.message || res.statusText}`);
  const list = Array.isArray(data) ? data : data.data || data.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).map((id) => String(id).replace(/^models\//, '')).sort();
}

/** Parse the first JSON object in a string (tolerates code fences / prose around it). */
export function safeJson(s) {
  if (!s) return undefined;
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return undefined;
}
