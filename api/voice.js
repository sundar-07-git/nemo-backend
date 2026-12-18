import { route, groqChat, groqTranscribe, httpError } from '../lib/groq.js';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

// Voice onboarding: transcribe the answer, then turn it into a structured value for the current question.
export default route(async (body) => {
  const { audioBase64, mimeType, question } = body;
  if (!audioBase64) throw httpError(400, 'audioBase64 required');
  const buf = Buffer.from(audioBase64, 'base64');
  if (buf.length < 1000) throw httpError(422, "I couldn't hear anything. Try holding the mic a little longer.");
  const ext = (mimeType || '').includes('webm') ? 'webm' : (mimeType || '').includes('wav') ? 'wav' : 'm4a';
  const transcript = await groqTranscribe(buf, mimeType || 'audio/m4a', `answer.${ext}`);
  if (!transcript) throw httpError(422, "I couldn't catch that. Please try again.");
  if (!question) return { transcript };

  const out = await groqChat({
    json: true,
    temperature: 0,
    max_tokens: 400,
    messages: [
      {
        role: 'system',
        content: `Convert a spoken answer into a form value. Question: ${JSON.stringify(question)}.
Rules: for type "number" return a plain number in rupees (understand "fifty thousand", "50k", "1.2 lakh" = 120000, "two lakhs" = 200000); for type "choice" return the closest option string exactly as listed in options; for type "multi" return an array of matching option strings; for type "text" return a short cleaned string; for type "expenses" return an object mapping the listed keys to numbers for any amounts mentioned.
Return JSON {"value": ..., "understood": true|false, "say": short friendly confirmation or a clarifying question}.`,
      },
      { role: 'user', content: transcript },
    ],
  });
  return { transcript, value: out.value ?? null, understood: Boolean(out.understood), say: String(out.say || '') };
});
