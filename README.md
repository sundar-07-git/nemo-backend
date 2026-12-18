# Nemo backend (Node.js)

Serverless API used by the Nemo app. Deployed on Vercel.

| Route | What it does |
| --- | --- |
| `GET /api/health` | Status check |
| `POST /api/chat` | Nemo AI chat. Gets the user's financial profile as context and answers only from that data (Groq, Llama 3.3 70B) |
| `POST /api/statement` | Bank statement PDF → text (unpdf) → transactions, categories and a summary (Groq) |
| `POST /api/voice` | Voice onboarding: speech-to-text (Groq Whisper) → structured answer for the current question |

Environment variable: `GROQ_API_KEY`.
