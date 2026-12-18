import { extractText, getDocumentProxy } from 'unpdf';
import { route, groqChat, httpError, money } from '../lib/groq.js';
import { parseStatementText, ruleCategory } from '../lib/parse.js';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

const CATEGORIES = ['Salary', 'Other income', 'Rent', 'Groceries', 'Transport', 'Utilities', 'Shopping', 'Entertainment', 'Subscriptions', 'Healthcare', 'Food & dining', 'EMI & loans', 'Transfers', 'Other'];

async function extract(chunk) {
  // Compact row format keeps token use low (free-tier limits are per minute).
  const out = await groqChat({
    json: true,
    temperature: 0,
    max_tokens: 2600,
    messages: [
      {
        role: 'system',
        content: `Extract every transaction from this Indian bank statement text.
Return JSON {"rows":[["YYYY-MM-DD","short description (max 6 words)",amount,"in"|"out",categoryIndex]],"holder":string|null,"period":string|null}.
amount is a positive number. "in" = credit/deposit, "out" = debit/withdrawal. Ignore balance columns, headers and opening/closing balance lines. Do not invent rows.
categoryIndex is the index in ${JSON.stringify(CATEGORIES)} (use ${CATEGORIES.indexOf('Other')} if unsure).`,
      },
      { role: 'user', content: chunk },
    ],
  });
  return {
    accountHolder: out.holder || out.accountHolder || null,
    period: out.period || null,
    transactions: (out.rows || []).map((r) =>
      Array.isArray(r)
        ? { date: r[0], description: r[1], amount: r[2], type: r[3] === 'in' ? 'income' : 'expense', category: CATEGORIES[Number(r[4])] || 'Other' }
        : r
    ),
  };
}

// AI only picks categories for already-parsed rows: small, fast and cheap. Rules are the fallback.
async function categorize(rows) {
  const out = rows.map((r) => ruleCategory(r.description, r.type));
  const uniq = [...new Set(rows.map((r) => `${r.type === 'income' ? '+' : '-'} ${r.description}`))].slice(0, 200);
  try {
    const res = await groqChat({
      json: true,
      temperature: 0,
      max_tokens: 900,
      messages: [
        {
          role: 'system',
          content: `Categorise Indian bank transactions. Categories (by index): ${CATEGORIES.map((c, i) => `${i}=${c}`).join(', ')}.
"+" lines are money in (use Salary, Other income or Transfers), "-" lines are money out. Return JSON {"c":[index for each line, same order]}.`,
        },
        { role: 'user', content: uniq.map((u, i) => `${i}. ${u}`).join('\n') },
      ],
    });
    const map = new Map(uniq.map((u, i) => [u, CATEGORIES[Number(res.c?.[i])]]));
    rows.forEach((r, i) => {
      const c = map.get(`${r.type === 'income' ? '+' : '-'} ${r.description}`);
      const incomeCats = ['Salary', 'Other income', 'Transfers'];
      if (c && (r.type === 'income' ? incomeCats.includes(c) : c !== 'Salary' && c !== 'Other income')) {
        // keep a confident rule match if the AI says "Other"
        if (!(c === 'Other' && out[i] !== 'Other')) out[i] = c;
      }
    });
  } catch (e) {
    console.warn('categorize fell back to rules:', e.message);
  }
  return out;
}

export default route(async (body) => {
  const { pdfBase64 } = body;
  if (!pdfBase64) throw httpError(400, 'pdfBase64 required');
  const buf = Buffer.from(pdfBase64, 'base64');
  if (buf.length > 4 * 1024 * 1024) throw httpError(413, 'PDF is larger than 4 MB');
  if (buf.slice(0, 4).toString() !== '%PDF') throw httpError(422, 'That file is not a valid PDF.');

  let text = '';
  let pages = 0;
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    pages = pdf.numPages;
    const r = await extractText(pdf, { mergePages: true });
    text = (r.text || '').replace(/[ \t]+/g, ' ').trim();
  } catch (e) {
    if (/password/i.test(String(e?.message))) throw httpError(422, 'This PDF is password protected. Please upload an unlocked statement.');
    throw httpError(422, 'We could not read this PDF. Try downloading the statement again from your bank.');
  }
  if (text.length < 40) throw httpError(422, 'This statement looks like a scanned image, so no text could be read. Please upload a text-based PDF or add details manually.');

  const seen = new Set();
  const transactions = [];
  let accountHolder = null;
  let period = null;
  const push = (t) => {
    const amount = Math.abs(Number(String(t.amount).replace(/[,₹\s]/g, '')));
    if (!amount || !isFinite(amount)) return;
    const type = t.type === 'income' ? 'income' : 'expense';
    const category = CATEGORIES.includes(t.category) ? t.category : 'Other';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? t.date : null;
    const description = String(t.description || 'Transaction').slice(0, 80);
    const k = `${date}|${description}|${amount}|${type}|${transactions.length}`;
    if (seen.has(k)) return;
    seen.add(k);
    transactions.push({ date, description, amount: money(amount), type, category });
  };

  // 1) Groq reads the statement (dates, descriptions, amounts, in/out, categories).
  // 2) If Groq is busy or misses rows, the rule-based parser is used, with Groq or rules for categories.
  const parsed = parseStatementText(text);
  let engine = 'groq';
  let aiRows = [];
  let aiFailed = false;
  try {
    const chunks = [];
    for (let i = 0; i < text.length && chunks.length < 4; i += 9000) chunks.push(text.slice(i, i + 9000));
    for (const c of chunks) {
      const r = await extract(c);
      accountHolder = accountHolder || r.accountHolder;
      period = period || r.period;
      aiRows.push(...(r.transactions || []));
    }
  } catch (e) {
    console.warn('Groq extraction failed, using parser:', e.message);
    aiRows = [];
    aiFailed = true;
  }
  const aiGood = aiRows.length > 0 && aiRows.length >= Math.floor(parsed.rows.length * 0.9);
  if (aiGood) {
    aiRows.forEach(push);
  } else if (parsed.rows.length >= 1) {
    engine = 'parser';
    accountHolder = accountHolder || parsed.accountHolder;
    period = period || parsed.period;
    // If Groq is rate-limited right now, don't wait again: categorise with rules.
    const cats = aiFailed ? parsed.rows.map((r) => ruleCategory(r.description, r.type)) : await categorize(parsed.rows);
    parsed.rows.forEach((r, i) => push({ ...r, category: cats[i] }));
  }
  if (transactions.length === 0) throw httpError(422, 'No transactions were found in this statement. You can continue by entering your details manually.');

  const income = transactions.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
  const expenses = transactions.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
  const byCategory = {};
  for (const t of transactions) if (t.type === 'expense') byCategory[t.category] = money((byCategory[t.category] || 0) + t.amount);

  return {
    preview: text.slice(0, 700),
    engine,
    pages,
    accountHolder,
    period,
    transactions,
    summary: { income: money(income), expenses: money(expenses), net: money(income - expenses), byCategory, count: transactions.length },
  };
});
