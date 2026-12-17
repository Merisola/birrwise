import { normalizeDate, normalizeTime } from '@/lib/import';

/**
 * Learned SMS formats.
 *
 * A format is the message text with values blanked out:
 *   "You have paid ETB {{m1}} to Ride payment on {{d1}} {{t1}}."
 * Each blank has a role (the amount, a fee, the balance, the date, a
 * reference) or is ignored. The spec also stores the defaults to apply to
 * messages of this format. Nothing here touches the database.
 */
export type PatternFieldRole = 'amount' | 'fee' | 'balance' | 'date' | 'time' | 'ref' | 'ignore';

export interface PatternSpec {
  template: string;
  roles: Record<string, PatternFieldRole>;
  type: 'income' | 'expense' | 'transfer';
  /** Account short name (CBE, BOA, Telebirr, Cash…). */
  account: string;
  category: string;
  /** Transaction name; may reference blanks as {m1}, {w1}… */
  name: string;
  transferDirection?: 'in' | 'out';
  /** Set for overrides of a built-in parser format. */
  builtinId?: string;
}

export interface Extraction {
  amount: number | null;
  feeAmount: number;
  balance?: number;
  date?: string;
  time?: string;
  ref?: string;
  errors: string[];
}

const TOKEN_RE = new RegExp(
  [
    '(?<url>https?:\\/\\/\\S+)',
    '(?<money>\\d[\\d,]*\\.\\d{2})',
    '(?<date>\\d{1,2}\\/\\d{1,2}\\/\\d{4}|\\d{4}-\\d{2}-\\d{2})',
    '(?<time>\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM|am|pm)?)',
    '(?<mask>\\d[\\d*]*\\*[\\d*]*\\d|\\d{9,})',
    '(?<ref>[A-Z0-9]{8,})',
  ].join('|'),
  'g'
);

const SLOT_RE = /\{\{([a-z]\d+)\}\}/g;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slotPattern(slot: string): string {
  switch (slot[0]) {
    case 'm': return '([\\d,]+(?:\\.\\d{1,2})?)';
    case 'd': return '(\\d{1,2}[/-]\\d{1,2}[/-]\\d{4}|\\d{4}-\\d{2}-\\d{2})';
    case 't': return '(\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM|am|pm)?)';
    case 'a': return '([\\d*]{4,})';
    case 'r': return '([A-Za-z0-9]{6,})';
    case 'u': return '(\\S+)';
    case 'w': return '(.+?)';
    default: return '(\\S+)';
  }
}

/** Turn a message into a template with its values replaced by blanks. */
export function blankMessage(message: string): { template: string; slots: Record<string, string> } {
  const counts: Record<string, number> = {};
  const slots: Record<string, string> = {};
  const prefixes: Record<string, 'u' | 'm' | 'd' | 't' | 'a' | 'r'> = {
    url: 'u',
    money: 'm',
    date: 'd',
    time: 't',
    mask: 'a',
    ref: 'r',
  };
  const template = message.trim().replace(TOKEN_RE, (match, ...rest) => {
    const groups = rest[rest.length - 1] as Record<string, string | undefined>;
    const kind = ['url', 'money', 'date', 'time', 'mask', 'ref'].find((k) => groups[k] !== undefined) || 'url';
    const prefix = prefixes[kind];
    counts[prefix] = (counts[prefix] || 0) + 1;
    const slot = `${prefix}${counts[prefix]}`;
    slots[slot] = match.trim();
    return `{{${slot}}}`;
  });
  return { template, slots };
}

/** Sensible first guess for each blank's role, based on the words before it. */
export function defaultRoles(template: string): Record<string, PatternFieldRole> {
  const roles: Record<string, PatternFieldRole> = {};
  const money: string[] = [];
  SLOT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SLOT_RE.exec(template))) {
    const slot = m[1];
    const before = template.slice(Math.max(0, m.index - 45), m.index);
    const kind = slot[0];
    if (kind === 'm') {
      money.push(slot);
      if (/balance/i.test(before)) roles[slot] = 'balance';
      else if (/(fee|charge|vat|disaster\s+recovery|service)/i.test(before)) roles[slot] = 'fee';
      else roles[slot] = 'ignore';
    } else if (kind === 'd') roles[slot] = 'date';
    else if (kind === 't') roles[slot] = 'time';
    else if (kind === 'r') roles[slot] = /(trx|transaction\s+number|ref|receipt)/i.test(before) ? 'ref' : 'ignore';
    else if (kind === 'w') roles[slot] = 'ignore';
    else roles[slot] = 'ignore';
  }

  const free = money.filter((s) => roles[s] === 'ignore');
  if (free.length > 0) {
    const total = free.find((s) => {
      const at = template.indexOf(`{{${s}}}`);
      return /total/i.test(template.slice(Math.max(0, at - 25), at));
    });
    roles[total || free[0]] = 'amount';
    for (const s of free) {
      if (s !== (total || free[0])) roles[s] = 'fee';
    }
  } else if (money.length > 0 && !money.some((s) => roles[s] === 'amount')) {
    roles[money[0]] = 'amount';
  }
  return roles;
}

function templateToRegex(template: string): RegExp {
  let out = '^\\s*';
  let last = 0;
  SLOT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  // Keep whitespace at segment edges: a slot is surrounded by spaces in the
  // message and the template ("ETB {{m1}} was…"), so they must stay required.
  const literal = (s: string) => escapeRegex(s).replace(/\s+/g, '\\s+');
  while ((m = SLOT_RE.exec(template))) {
    if (m.index > last) out += literal(template.slice(last, m.index));
    out += slotPattern(m[1]);
    last = m.index + m[0].length;
  }
  if (last < template.length) out += literal(template.slice(last));
  out += '\\s*$';
  return new RegExp(out, 'i');
}

export function matchPattern(spec: Pick<PatternSpec, 'template'>, message: string):
  | { groups: Record<string, string>; slots: string[] }
  | null {
  // Static templates (no blanks) are valid too — used by "ignore messages like
  // this" for promotional texts that contain no amounts or dates.
  if (!spec.template) return null;
  const re = templateToRegex(spec.template);
  const m = re.exec(message.trim());
  if (!m) return null;
  const slots: string[] = [];
  SLOT_RE.lastIndex = 0;
  let s: RegExpExecArray | null;
  while ((s = SLOT_RE.exec(spec.template))) slots.push(s[1]);
  const groups: Record<string, string> = {};
  slots.forEach((slot, i) => {
    groups[slot] = (m[i + 1] ?? '').trim();
  });
  return { groups, slots };
}

function numberFrom(value?: string): number | null {
  if (!value) return null;
  const n = Number(value.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Read the fields out of a matched message and validate them. */
export function extractFields(spec: PatternSpec, groups: Record<string, string>): Extraction {
  const errors: string[] = [];
  let amount: number | null = null;
  let feeAmount = 0;
  let balance: number | undefined;
  let date: string | undefined;
  let time: string | undefined;
  let ref: string | undefined;

  for (const [slot, role] of Object.entries(spec.roles)) {
    const value = groups[slot];
    if (value === undefined) continue;
    if (role === 'amount') amount = numberFrom(value);
    else if (role === 'fee') feeAmount += numberFrom(value) ?? 0;
    else if (role === 'balance' && numberFrom(value) !== null) balance = numberFrom(value)!;
    else if (role === 'date') {
      const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : normalizeDate(value, 'DD/MM/YYYY');
      if (iso) date = iso;
      else errors.push('The date could not be read.');
    } else if (role === 'time') time = normalizeTime(value);
    else if (role === 'ref') ref = value;
  }

  const amountSlot = Object.entries(spec.roles).find(([, r]) => r === 'amount')?.[0];
  const rawAmount = (amountSlot ? groups[amountSlot] : '') || '';
  if (amount === null) errors.push('No amount was found in the message.');
  else if (!(amount > 0)) errors.push('The amount must be above zero.');
  else if (!/^\d+(?:\.\d{1,2})?$/.test(rawAmount.replace(/,/g, ''))) {
    errors.push('The amount has more than two decimals.');
  }
  if (feeAmount < 0) errors.push('The fee cannot be negative.');

  return {
    amount: errors.length ? null : amount,
    feeAmount: Math.round(feeAmount * 100) / 100,
    balance,
    date,
    time,
    ref,
    errors,
  };
}

/** Fill {slot} references in a transaction name. */
export function renderName(name: string, groups: Record<string, string>): string {
  return name.replace(/\{([a-z]\d+)\}/g, (_, slot) => groups[slot] ?? '').replace(/\s+/g, ' ').trim();
}

export function buildPatternSpec(input: {
  message: string;
  type: PatternSpec['type'];
  account: string;
  category: string;
  name: string;
  transferDirection?: 'in' | 'out';
  /** Roles chosen by the user; anything missing falls back to the defaults. */
  roles?: Record<string, PatternFieldRole>;
}): PatternSpec {
  const { template } = blankMessage(input.message);
  return {
    template,
    roles: { ...defaultRoles(template), ...(input.roles || {}) },
    type: input.type,
    account: input.account,
    category: input.category,
    name: input.name,
    ...(input.transferDirection ? { transferDirection: input.transferDirection } : {}),
  };
}

export function templateKey(spec: Pick<PatternSpec, 'template'>): string {
  return spec.template.toLowerCase().replace(/\s+/g, ' ').trim();
}

function units(template: string): string[] {
  // Split on whitespace only: punctuation stays attached to its slot
  // ("{{t1}}." must not become "{{t1}} ." when the units are joined again).
  return template.replace(/\s+/g, ' ').trim().split(' ');
}

/**
 * Widen a format explicitly: the message differs from the format only in one
 * run of plain words (for example a person or shop name). That run becomes a
 * blank {{w1}} in both. Never called automatically.
 */
export function widenPattern(spec: PatternSpec, message: string): {
  spec: PatternSpec;
  wildcard: string;
} | null {
  const next = blankMessage(message).template;
  const a = units(spec.template);
  const b = units(next);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  if (start === 0) return null; // nothing in common at the start
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length === 0 || midB.length === 0) return null;
  const hasSlot = (u: string[]) => u.some((x) => /\{\{[a-z]\d+\}\}/.test(x));
  if (hasSlot(midA) || hasSlot(midB)) return null; // only plain word runs can be widened

  // Use a slot name that does not collide with existing ones.
  let n = 1;
  while (spec.roles[`w${n}`]) n++;
  const wildcard = `w${n}`;
  const template = [...a.slice(0, start), `{{${wildcard}}}`, ...a.slice(endA + 1)].join(' ');
  return {
    spec: { ...spec, template, roles: { ...spec.roles, [wildcard]: 'ignore' } },
    wildcard: midB.join(' '),
  };
}

/** True when the message looks like the format but differs in one word run. */
export function canWiden(spec: PatternSpec, message: string): boolean {
  return widenPattern(spec, message) !== null;
}

export function parseSpec(json: string): PatternSpec {
  return JSON.parse(json) as PatternSpec;
}

export function serializeSpec(spec: PatternSpec): string {
  return JSON.stringify(spec);
}
