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

export async function groqChat({ messages, json = false, temperature = 0.4, max_tokens = 900, model }) {
  const res = await fetch(`${GROQ_URL}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model || (json ? JSON_MODEL : CHAT_MODEL),
      messages,
      temperature,
      // gpt-oss models spend some tokens on reasoning first, so leave room for the answer.
      max_tokens: /gpt-oss/.test(model || (json ? JSON_MODEL : CHAT_MODEL)) ? max_tokens + 1500 : max_tokens,
      ...(/gpt-oss/.test(model || (json ? JSON_MODEL : CHAT_MODEL)) ? { reasoning_effort: 'low' } : {}),
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw httpError(502, `AI provider error (${res.status}): ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content ?? '';
  if (!json) return content;
  try {
    return JSON.parse(content);
  } catch {
    const m = content.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw httpError(502, 'AI returned invalid JSON');
  }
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
