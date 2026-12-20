// Bank-alert parser. Pure & host-agnostic — no Worker/D1 imports so it can be
// unit-tested directly. Given the text of an email (subject + body), it returns
// a parsed transaction or `null` when the message is not a spend alert.
//
// Adding a bank is usually just confirming its alert wording matches the
// generic patterns below; add a dedicated rule to BANK_RULES if it doesn't.

export interface ParsedTxn {
  amount: number;
  merchant: string | null;
  currency: string | null;
}

// Messages that mention money but are NOT outgoing spend — skip these so we
// never count income, refunds, declines, statements, or one-time codes.
const NON_SPEND = /\b(refund|credited|credit\s+of|received|reversal|reversed|declined|statement|balance\s+is|one[-\s]?time\s+code|verification\s+code|otp|password)\b/i;

// At least one of these must be present for us to treat a message as a spend.
const SPEND_HINT = /\b(spent|purchase|purchased|charged|debited|transaction|paid|payment\s+of|withdrawn|withdrawal|deducted)\b/i;

const CURRENCY_SYMBOL: Record<string, string> = {
  $: "USD",
  "£": "GBP",
  "€": "EUR",
};

interface Rule {
  name: string;
  // `subject` is the email subject alone; `combined` is subject + body. Some
  // banks (Chase) put the merchant at the end of the subject, so keeping the
  // subject boundary matters — merging them lets a merchant match bleed into
  // body text.
  extract: (subject: string, combined: string) => ParsedTxn | null;
}

// Pull the first monetary amount, supporting "$42.10", "USD 42.10", "42.10 GBP".
function findAmount(text: string): { amount: number; currency: string | null } | null {
  const symbolFirst = text.match(/(USD|GBP|EUR|\$|£|€)\s?([0-9](?:[0-9,]*)(?:\.[0-9]{1,2})?)/i);
  if (symbolFirst) {
    return {
      amount: toNumber(symbolFirst[2]),
      currency: normalizeCurrency(symbolFirst[1]),
    };
  }
  const numberFirst = text.match(/\b([0-9](?:[0-9,]*)(?:\.[0-9]{1,2})?)\s?(USD|GBP|EUR)\b/i);
  if (numberFirst) {
    return {
      amount: toNumber(numberFirst[1]),
      currency: normalizeCurrency(numberFirst[2]),
    };
  }
  return null;
}

function findMerchant(text: string): string | null {
  // "... at TESCO on ..." / "... at AMAZON.COM." / "... to NETFLIX"
  // Allow dots inside the name (AMAZON.COM) but stop at a trailing sentence
  // period, other punctuation, or a following clause word (was/is/on/for/…).
  const m = text.match(
    /\b(?:at|to)\s+([A-Za-z0-9][A-Za-z0-9 &'*.\-]{1,40}?)(?=\s+(?:on|for|using|with|via|by|was|is|were|has|have|and)\b|[,;!]|\.\s|\.?$)/i,
  );
  if (!m) return null;
  const merchant = m[1].trim().replace(/\s+/g, " ").replace(/\.+$/, "");
  return merchant.length ? merchant : null;
}

function toNumber(raw: string): number {
  return parseFloat(raw.replace(/,/g, ""));
}

function normalizeCurrency(token: string): string | null {
  const upper = token.toUpperCase();
  if (upper === "USD" || upper === "GBP" || upper === "EUR") return upper;
  return CURRENCY_SYMBOL[token] ?? null;
}

// Generic rule that handles the vast majority of bank alert formats.
const genericRule: Rule = {
  name: "generic",
  extract(_subject, combined) {
    if (NON_SPEND.test(combined)) return null;
    if (!SPEND_HINT.test(combined)) return null;
    const money = findAmount(combined);
    if (!money || !Number.isFinite(money.amount) || money.amount <= 0) return null;
    return {
      amount: money.amount,
      merchant: findMerchant(combined),
      currency: money.currency,
    };
  },
};

// Chase alerts put everything in the SUBJECT:
//   "You made a $10.46 transaction with TOP GOLF BAY RESERVA"
// The merchant runs to the end of the subject (and is often truncated by
// Chase). Parse from the subject alone so the merchant match can't spill into
// body text. A trailing "on <date>" clause, if present, is dropped.
const chaseRule: Rule = {
  name: "chase",
  extract(subject) {
    if (NON_SPEND.test(subject)) return null;
    const m = subject.match(
      /you made a\s+\$?([0-9](?:[0-9,]*)(?:\.[0-9]{1,2})?)\s+transaction(?:\s+with\s+(.+?)(?:\s+on\s.*)?)?$/i,
    );
    if (!m) return null;
    const amount = toNumber(m[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    let merchant: string | null = m[2] ? m[2].trim().replace(/\s+/g, " ") : null;
    // Guard against "...transaction with your Freedom card" style phrasing.
    if (merchant && /^your\b/i.test(merchant)) merchant = null;
    return { amount, merchant: merchant || null, currency: "USD" };
  },
};

// Wells Fargo puts the amount in a sentence and the merchant on a labelled
// line of the BODY:
//   "You made a purchase of $24.31"
//   "Merchant: TRADER JOES #123"
//   "Date: 08/14/2026"
// Body text is collapsed to a single line before rules run, so the merchant is
// read up to the next "Label:" (normally "Date:") rather than to end of line.
// Like the Chase rule, NON_SPEND is only checked against the subject: the
// "You made a purchase of" phrasing is spend-specific, and Wells Fargo footers
// ("You received this message because...") would otherwise veto a real alert.
const wellsFargoRule: Rule = {
  name: "wells-fargo",
  extract(subject, combined) {
    if (NON_SPEND.test(subject)) return null;
    const m = combined.match(
      /you made a purchase of\s+(USD|GBP|EUR|\$|£|€)?\s?([0-9](?:[0-9,]*)(?:\.[0-9]{1,2})?)/i,
    );
    if (!m) return null;
    const amount = toNumber(m[2]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    return {
      amount,
      merchant: findLabelledMerchant(combined),
      currency: m[1] ? normalizeCurrency(m[1]) : "USD",
    };
  },
};

// "Merchant: <name>" / "Merchant Name: <name>". The value stops at the next
// "Label:" field, at sentence punctuation, or at the end of the text, and is
// length-capped so a missing terminator can't swallow the email footer.
// Keep the label lookahead to a single word (or a known two-word label prefix)
// so multi-word merchant names like "SANTA CLARA UTILITIES Date:" aren't
// truncated after the first word.
function findLabelledMerchant(text: string): string | null {
  const m = text.match(
    /\bmerchant(?:\s+name)?\s*:\s*([^:]{1,60}?)(?=\s+(?:(?:Transaction|Purchase|Post|Card|Account|Reference|Auth(?:orization)?)\s+)?[A-Za-z]{2,15}\s*:|[,;!]|\.\s|\.?$)/i,
  );
  if (!m) return null;
  const merchant = m[1].trim().replace(/\s+/g, " ").replace(/\.+$/, "");
  return merchant.length ? merchant : null;
}

// AMEX "Large Purchase Approved" alerts put the merchant and amount on separate
// lines in the body, with the amount possibly trailing an asterisk:
//   "ISLAND PACKERS"
//   "$144.00*"
//   "Sun, Sep 27, 2026"
// The subject is "Large Purchase Approved" and the body contains the threshold
// sentence "this purchase was more than $X.XX". We match the standalone amount
// (with optional asterisk) that follows the merchant name.
const amexLargePurchaseRule: Rule = {
  name: "amex-large-purchase",
  extract(subject, combined) {
    if (!/large purchase approved/i.test(subject)) return null;
    if (NON_SPEND.test(subject)) return null;
    const m = combined.match(
      /([$£€]|USD|GBP|EUR)\s?([0-9](?:[0-9,]*)(?:\.[0-9]{1,2})?)\s*\*/i,
    );
    if (!m) return null;
    const amount = toNumber(m[2]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    // Merchant is the all-caps name directly before the dollar amount (case-sensitive).
    const before = combined.slice(0, m.index!);
    const merchantMatch = before.match(/([A-Z][A-Z0-9 &'#*.\-]{0,60})\s*$/);
    let merchant: string | null = merchantMatch
      ? merchantMatch[1].trim().replace(/\s+/g, " ").replace(/\.+$/, "")
      : null;
    if (merchant !== null && !merchant.length) merchant = null;
    return {
      amount,
      merchant,
      currency: normalizeCurrency(m[1]),
    };
  },
};

// Discover Card "Transaction Alert" emails list labelled fields in the body:
//   "Merchant: SANTA CLARA UTILITIES"
//   "Date: September 29, 2026"
//   "Amount: $79.04"
// Like Wells Fargo, NON_SPEND is only checked against the subject because the
// Discover footer links to a "privacy-statement" URL, which would otherwise
// trigger the "statement" veto in genericRule. Matching the labelled "Amount:"
// field also avoids picking up the "$1 authorization charge" example later in
// the disclaimer text.
const discoverRule: Rule = {
  name: "discover",
  extract(subject, combined) {
    if (NON_SPEND.test(subject)) return null;
    if (!/transaction alert/i.test(subject) && !/\bdiscover\b/i.test(combined)) return null;
    const m = combined.match(
      /\bamount\s*:\s*(USD|GBP|EUR|\$|£|€)\s?([0-9](?:[0-9,]*)(?:\.[0-9]{1,2})?)/i,
    );
    if (!m) return null;
    const amount = toNumber(m[2]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const merchant = findLabelledMerchant(combined);
    if (!merchant && !/transaction alert/i.test(subject)) return null;
    return {
      amount,
      merchant,
      currency: normalizeCurrency(m[1]),
    };
  },
};

// Capital One & Discover-by-Capital-One alerts put the details in a single
// sentence in the body:
//   "on Oct. 23, 2026, at MINT MOBILE, a pending authorization or purchase in
//    the amount of $115.49 was placed or charged on your Discover it Card."
// The generic rule grabs "your account" from the subject ("A new transaction
// was charged to your account") as the merchant; this rule extracts the
// merchant and amount directly from the body sentence.
const capitalOneRule: Rule = {
  name: "capital-one",
  extract(subject, combined) {
    if (NON_SPEND.test(subject)) return null;
    const m = combined.match(
      /\bon\s+[A-Za-z0-9.,/\- ]{4,30}?,\s+at\s+(.{1,80}?),\s+a\s+(?:pending\s+authorization\s+or\s+)?(?:purchase|charge|transaction)\s+in\s+the\s+amount\s+of\s+(USD|GBP|EUR|\$|£|€)\s?([0-9](?:[0-9,]*)(?:\.[0-9]{1,2})?)/i,
    );
    if (!m) return null;
    const amount = toNumber(m[3]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const merchant = m[1].trim().replace(/\s+/g, " ").replace(/\.+$/, "");
    return {
      amount,
      merchant: merchant.length ? merchant : null,
      currency: normalizeCurrency(m[2]),
    };
  },
};

// Bank-specific rules run first; add entries here for banks whose wording the
// generic rule mis-parses. Each returns a ParsedTxn or null.
const BANK_RULES: Rule[] = [
  chaseRule,
  wellsFargoRule,
  amexLargePurchaseRule,
  discoverRule,
  capitalOneRule,
];

const collapse = (s: string): string => (s ?? "").replace(/\s+/g, " ").trim();

export function parseTransaction(subject: string, body = ""): ParsedTxn | null {
  const subj = collapse(subject);
  const combined = collapse(`${subject}\n${body}`);
  if (!combined) return null;
  for (const rule of [...BANK_RULES, genericRule]) {
    const result = rule.extract(subj, combined);
    if (result) return result;
  }
  return null;
}
