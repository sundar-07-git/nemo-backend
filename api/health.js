import { route, CHAT_MODEL } from '../lib/groq.js';

export default route(async () => ({ ok: true, service: 'nemo-backend', model: CHAT_MODEL, ai: Boolean(process.env.GROQ_API_KEY) }), { method: 'GET' });
