// Rule-based parsing of bank statement text. Works for the common Indian layout:
// date ... narration ... amount ... balance. Debit vs credit is worked out from the
// change in running balance, so it does not depend on column positions.

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

// dd-mm-yyyy, dd/mm/yy, dd.mm.yyyy, dd MMM yyyy, dd-MMM-yy (allowing line breaks inside)
const DATE_RE = /(?<![\d,.])(\d{1,2})\s*[-/. ]\s*(\d{1,2}|[A-Za-z]{3,4})\s*[-/. ]\s*(\d{4}|\d{2})(?![\d.,]*\d{2}\b(?![-/]))/g;
const AMT_RE = /(?<![\d/-])(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+\.\d{2})(?:\s*(Cr|Dr|CR|DR))?(?![\d])/g;

function toISO(d, m, y) {
  let mm = Number(m);
  if (isNaN(mm)) mm = MONTHS[String(m).toLowerCase()] || 0;
  let yy = Number(y);
  if (yy < 100) yy += 2000;
  const dd = Number(d);
  if (!mm || mm > 12 || !dd || dd > 31 || yy < 2000 || yy > 2100) return null;
  return `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

const num = (s) => Number(String(s).replace(/,/g, ''));

export function parseStatementText(raw) {
  const text = raw.replace(/\s+/g, ' ');
  const holder = (text.match(/(?:account holder|customer name|name)\s*[:\-]\s*([A-Z][A-Za-z .]{2,40}?)(?=\s+(?:account|a\/c|cust|address|branch|id|no\b)|$)/i) || [])[1] || null;
  const periodM = text.match(/(?:statement period|period|from)\s*[:\-]?\s*(\d{1,2}[-/. ]\s*(?:\d{1,2}|[A-Za-z]{3})[-/. ]\s*\d{2,4}\s*(?:to|-)\s*\d{1,2}[-/. ]\s*(?:\d{1,2}|[A-Za-z]{3})[-/. ]\s*\d{2,4})/i);
  const openM = text.match(/opening balance\s*[:\-]?\s*(?:INR|Rs\.?|₹)?\s*(\d[\d,]*\.\d{2})/i);

  const dates = [...text.matchAll(DATE_RE)].map((m) => ({ i: m.index, end: m.index + m[0].length, iso: toISO(m[1], m[2], m[3]) })).filter((d) => d.iso);
  const rows = [];
  let prevBal = openM ? num(openM[1]) : null;
  let pending = null; // narration seen after a date but before the amounts (value-date layouts)

  for (let k = 0; k < dates.length; k++) {
    const seg = text.slice(dates[k].end, k + 1 < dates.length ? dates[k + 1].i : text.length);
    const amts = [...seg.matchAll(AMT_RE)].map((m) => ({ v: num(m[1]), tag: (m[2] || '').toLowerCase(), i: m.index }));
    if (amts.length === 0) {
      // e.g. HDFC: date, narration, ref, value date, amounts. Keep the narration for the next date.
      const t = seg.replace(/\b\d{6,}\b/g, '').trim();
      if (t.length >= 2 && !/^(to|from)\b/i.test(t)) pending = { date: dates[k].iso, desc: t };
      continue;
    }
    let rowDate = dates[k].iso;
    let desc = seg
      .slice(0, amts[0].i)
      .replace(/\b(\d{6,})\b/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 80);
    if ((!desc || desc.length < 2) && pending) {
      desc = pending.desc.slice(0, 80);
      rowDate = pending.date;
    }
    pending = null;
    if (!desc || desc.length < 2) continue;
    if (/opening balance|closing balance|statement period|brought forward|b\/f|currency\s*:/i.test(desc)) continue;

    let amount = amts[0].v;
    let type = null;
    let balance = amts.length >= 2 ? amts[amts.length - 1].v : null;
    if (amts.length >= 2) amount = amts[amts.length - 2].v;
    if (balance !== null && prevBal !== null) {
      const delta = Math.round((balance - prevBal) * 100) / 100;
      if (Math.abs(Math.abs(delta) - amount) < 0.02) type = delta > 0 ? 'income' : 'expense';
      else if (Math.abs(delta) > 0) {
        amount = Math.abs(delta);
        type = delta > 0 ? 'income' : 'expense';
      }
    }
    if (!type) {
      const tag = amts[amts.length >= 2 ? amts.length - 2 : 0].tag;
      if (tag === 'cr' || /\b(cr|credit|salary|refund|interest|neft cr|imps cr|received)\b/i.test(desc)) type = 'income';
      else type = 'expense';
    }
    if (balance !== null) prevBal = balance;
    if (!amount || amount <= 0) continue;
    rows.push({ date: rowDate, description: cleanDesc(desc), amount, type });
  }
  return { rows, accountHolder: holder ? holder.trim() : null, period: periodM ? periodM[1].trim() : null };
}

function cleanDesc(d) {
  return d
    .replace(/^(UPI|NEFT|IMPS|RTGS|POS|ACH|NACH)[\s/:-]*(CR|DR)?[\s/:-]*/i, (m, a) => '')
    .replace(/[\/|]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 60) || d.slice(0, 60);
}

const RULES = [
  ['Salary', /salary|payroll|sal cr|stipend/i],
  ['Rent', /\brent\b|landlord|house owner/i],
  ['Groceries', /bigbasket|zepto|blinkit|grofers|dmart|grocer|instamart|jiomart|more retail|reliance fresh|kirana/i],
  ['Food & dining', /swiggy|zomato|restaurant|cafe|domino|pizza|kfc|mcdonald|starbucks|food/i],
  ['Transport', /uber|ola\b|rapido|petrol|fuel|indian oil|hpcl|bpcl|metro|irctc|fastag|redbus/i],
  ['Subscriptions', /netflix|spotify|prime|hotstar|youtube|apple\.com|google one|subscription|gym|cult\.?fit/i],
  ['Utilities', /electric|bescom|tneb|apspdcl|water|gas\b|airtel|jio|vodafone|\bvi\b|bsnl|broadband|recharge|bill/i],
  ['Shopping', /amazon|flipkart|myntra|ajio|meesho|nykaa|shopping|mall|store/i],
  ['Entertainment', /pvr|inox|bookmyshow|cinema|movie|steam|playstation|game/i],
  ['Healthcare', /pharma|apollo|medplus|hospital|clinic|doctor|diagnostic|health|lab/i],
  ['EMI & loans', /\bemi\b|loan|credit card|cc payment|bajaj fin/i],
  ['Transfers', /transfer|to self|sent to|paid to|mom|dad|family/i],
];

export function ruleCategory(desc, type) {
  if (type === 'income') return /salary|payroll|stipend/i.test(desc) ? 'Salary' : /transfer|self/i.test(desc) ? 'Transfers' : 'Other income';
  for (const [c, re] of RULES) if (c !== 'Salary' && re.test(desc)) return c;
  return 'Other';
}
