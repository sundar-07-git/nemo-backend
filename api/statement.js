import { extractText, getDocumentProxy } from 'unpdf';
import { route, groqChat, httpError, money } from '../lib/groq.js';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

const CATEGORIES = ['Salary', 'Other income', 'Rent', 'Groceries', 'Transport', 'Utilities', 'Shopping', 'Entertainment', 'Subscriptions', 'Healthcare', 'Food & dining', 'EMI & loans', 'Transfers', 'Other'];

async function extract(chunk) {
  const out = await groqChat({
    json: true,
    temperature: 0,
    max_tokens: 4000,
    messages: [
      {
        role: 'system',
        content: `You extract transactions from Indian bank statement text. Return JSON {"transactions":[{"date":"YYYY-MM-DD","description":string,"amount":number (positive),"type":"income"|"expense","category":one of ${JSON.stringify(CATEGORIES)}}],"currency":"INR","accountHolder":string|null,"period":string|null}.
Credits/deposits are income, debits/withdrawals are expense. Skip opening/closing balance lines and headers. Do not invent rows. If unsure of category use "Other".`,
      },
      { role: 'user', content: chunk },
    ],
  });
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

  const chunks = [];
  for (let i = 0; i < text.length && chunks.length < 4; i += 14000) chunks.push(text.slice(i, i + 14000));
  const results = await Promise.all(chunks.map(extract));

  const seen = new Set();
  const transactions = [];
  let accountHolder = null;
  let period = null;
  for (const r of results) {
    accountHolder = accountHolder || r.accountHolder || null;
    period = period || r.period || null;
    for (const t of r.transactions || []) {
      const amount = Math.abs(Number(String(t.amount).replace(/[,₹\s]/g, '')));
      if (!amount || !isFinite(amount)) continue;
      const type = t.type === 'income' ? 'income' : 'expense';
      const category = CATEGORIES.includes(t.category) ? t.category : 'Other';
      const date = /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? t.date : null;
      const description = String(t.description || 'Transaction').slice(0, 80);
      const k = `${date}|${description}|${amount}|${type}`;
      if (seen.has(k)) continue;
      seen.add(k);
      transactions.push({ date, description, amount: money(amount), type, category });
    }
  }
  if (transactions.length === 0) throw httpError(422, 'No transactions were found in this statement. You can continue by entering your details manually.');

  const income = transactions.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
  const expenses = transactions.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
  const byCategory = {};
  for (const t of transactions) if (t.type === 'expense') byCategory[t.category] = money((byCategory[t.category] || 0) + t.amount);

  return {
    preview: text.slice(0, 700),
    pages,
    accountHolder,
    period,
    transactions,
    summary: { income: money(income), expenses: money(expenses), net: money(income - expenses), byCategory, count: transactions.length },
  };
});
