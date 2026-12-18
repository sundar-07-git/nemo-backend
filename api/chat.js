import { route, groqChat, httpError } from '../lib/groq.js';

const MOODS = ['happy', 'thinking', 'concerned', 'celebrate', 'neutral'];

function systemPrompt(context, memory) {
  return `You are Nemo, a warm, sharp personal finance companion inside a mobile app for users in India.
You talk like a smart friend: short, clear, specific. Use the user's name sometimes. Currency is Indian Rupees; write amounts like ₹12,500.

RULES
- Use ONLY the figures in USER FINANCIAL DATA below. Never invent amounts, transactions, accounts or dates.
- If the data needed to answer is missing, say what is missing and ask one short clarifying question.
- When you compute something (e.g. remaining money), show the simple math in one line. Say "estimate" when a figure is projected rather than recorded.
- Give practical, personal next steps tied to their actual numbers. No generic motivational filler.
- Keep replies under 120 words unless the user asks for detail. Use short bullet points when listing.
- You are not a licensed financial adviser; for investment or tax specifics suggest a professional briefly.

USER FINANCIAL DATA (JSON):
${JSON.stringify(context ?? {}, null, 0).slice(0, 12000)}

EARLIER CONVERSATION NOTES (may be empty):
${(memory || []).slice(0, 5).join('\n').slice(0, 2000)}

Respond as JSON: {"reply": string (markdown allowed: **bold**, bullets), "mood": one of ${MOODS.join('|')}, "suggestions": array of 2-3 short follow-up questions the user might tap next, "title": 3-5 word title for this conversation}.
Pick mood: celebrate for good news/goal progress, concerned for overspending/risk, thinking for analysis, happy for greetings, neutral otherwise.`;
}

export default route(async (body) => {
  const { messages, context, memory } = body;
  if (!Array.isArray(messages) || messages.length === 0) throw httpError(400, 'messages required');
  const history = messages.slice(-16).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 2000),
  }));
  const out = await groqChat({
    json: true,
    temperature: 0.5,
    max_tokens: 700,
    messages: [{ role: 'system', content: systemPrompt(context, memory) }, ...history],
  });
  return {
    reply: String(out.reply || "Sorry, I couldn't put that together. Could you ask again?"),
    mood: MOODS.includes(out.mood) ? out.mood : 'neutral',
    suggestions: Array.isArray(out.suggestions) ? out.suggestions.slice(0, 3).map(String) : [],
    title: out.title ? String(out.title).slice(0, 60) : undefined,
  };
});
