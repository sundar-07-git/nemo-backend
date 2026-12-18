// Small helpers shared by the API routes.
const GROQ_URL = 'https://api.groq.com/openai/v1';
export const CHAT_MODEL = process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b';
export const JSON_MODEL = process.env.GROQ_JSON_MODEL || 'openai/gpt-oss-120b';
export const STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';

function key() {
  const k = process.env.GROQ_API_KEY;
  if (!k) throw httpError(500, 'Server is missing GROQ_API_KEY');
  return k;
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// Free-tier rate limits are per model, so if one model is busy we fall back to the next.
const PREFERRED = (process.env.GROQ_FALLBACK_MODELS || 'openai/gpt-oss-120b,openai/gpt-oss-20b,llama-3.3-70b-versatile,llama-3.1-8b-instant,qwen/qwen3-32b')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
let available = null; // cached list of chat models this key can use
export async function listModels() {
  if (available) return available;
  try {
    const r = await fetch(`${GROQ_URL}/models`, { headers: { Authorization: `Bearer ${key()}` } });
    const d = await r.json();
    available = (d.data || [])
      .map((m) => m.id)
      .filter((id) => !/whisper|guard|tts|orpheus|playai|distil|compound|prompt/i.test(id));
  } catch {
    available = [];
  }
  return available;
}
async function fallbackModels(first) {
  const av = await listModels();
  const ok = (m) => !av.length || av.includes(m);
  const pref = PREFERRED.filter(ok);
  const extra = av.filter((m) => !pref.includes(m));
  return [first, ...pref, ...extra].filter((m, i, a) => ok(m) && a.indexOf(m) === i).slice(0, 5);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callModel(model, { messages, json, temperature, max_tokens, strictJson = true }) {
  const oss = /gpt-oss/.test(model);
  return fetch(`${GROQ_URL}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      // gpt-oss reasons briefly before answering, so leave a little room for that.
      max_tokens: oss ? max_tokens + 500 : max_tokens,
      ...(oss ? { reasoning_effort: 'low' } : {}),
      ...(json && strictJson ? { response_format: { type: 'json_object' } } : {}),
    }),
  });
}

export async function groqChat({ messages, json = false, temperature = 0.4, max_tokens = 900, model }) {
  const first = model || (json ? JSON_MODEL : CHAT_MODEL);
  const models = await fallbackModels(first);
  let lastStatus = 0;
  for (let i = 0; i < models.length; i++) {
    const res = await callModel(models[i], { messages, json, temperature, max_tokens });
    if (res.ok) {
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content ?? '';
      if (!json) return content;
      try {
        return JSON.parse(content);
      } catch {
        const m = content.match(/\{[\s\S]*\}/);
        if (m) {
          try {
            return JSON.parse(m[0]);
          } catch {}
        }
        continue; // try next model
      }
    }
    lastStatus = res.status;
    const text = await res.text();
    console.warn(`Groq ${models[i]} -> ${res.status}: ${text.slice(0, 200)}`);
    // Short waits are worth it on the same model; otherwise move on to the next model.
    const wait = Number((text.match(/try again in ([\d.]+)s/i) || [])[1]);
    const jsonFailed = res.status === 400 && /json_validate_failed/.test(text);
    if ((res.status === 429 && wait && wait <= 20 && i === 0) || jsonFailed) {
      if (!jsonFailed) await sleep(wait * 1000 + 300);
      const again = await callModel(models[i], { messages, json, temperature, max_tokens, strictJson: !jsonFailed });
      if (again.ok) {
        const data = await again.json();
        const content = data.choices?.[0]?.message?.content ?? '';
        if (!json) return content;
        try {
          return JSON.parse(content);
        } catch {
          const m = content.match(/\{[\s\S]*\}/);
          if (m) {
            try {
              return JSON.parse(m[0]);
            } catch {}
          }
        }
      }
    }
    if (![429, 404, 400, 413, 500, 502, 503].includes(res.status)) break;
  }
  if (lastStatus === 429) throw httpError(503, 'Nemo is a little busy right now. Please try again in a minute.');
  throw httpError(502, 'Nemo could not reach its AI service. Please try again.');
}

export async function groqTranscribe(buffer, mimeType = 'audio/m4a', filename = 'voice.m4a') {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), filename);
  form.append('model', STT_MODEL);
  form.append('response_format', 'json');
  form.append('language', 'en');
  const res = await fetch(`${GROQ_URL}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key()}` },
    body: form,
  });
  if (!res.ok) throw httpError(502, `Transcription failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return (data.text || '').trim();
}

// Wraps a route: CORS, method check, simple app key, JSON body, errors.
export function route(handler, { method = 'POST' } = {}) {
  return async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Nemo-Client');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    try {
      if (req.method !== method) throw httpError(405, 'Method not allowed');
      if (method === 'POST' && req.headers['x-nemo-client'] !== 'nemo-app') throw httpError(401, 'Unknown client');
      let body = req.body;
      if (typeof body === 'string') body = body ? JSON.parse(body) : {};
      const out = await handler(body || {}, req);
      res.status(200).json(out);
    } catch (e) {
      console.error(e);
      res.status(e.status || 500).json({ error: e.message || 'Something went wrong' });
    }
  };
}

export const money = (n) => (typeof n === 'number' && isFinite(n) ? Math.round(n * 100) / 100 : 0);
