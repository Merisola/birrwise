import { prisma } from '../src/lib/prisma';

/**
 * Shared helpers for the SMS ingestion/review tests. These tests must only run
 * against the dedicated SQLite test database whose URL contains
 * "birrwise-sms-test" (see README.md).
 */
export function assertSmsTestDatabase() {
  if (!process.env.DATABASE_URL?.includes('birrwise-sms-test')) {
    throw new Error('SMS tests require a dedicated birrwise-sms-test database');
  }
}

/** Wipe every table the SMS pipeline touches, in FK-safe order. */
export async function resetSmsTestDb() {
  await prisma.smsAudit.deleteMany();
  await prisma.smsPatternVersion.deleteMany();
  await prisma.smsPattern.deleteMany();
  await prisma.balanceSnapshot.deleteMany();
  await prisma.smsMessage.deleteMany();
  await prisma.transaction.deleteMany();
  await prisma.account.deleteMany();
  await prisma.rule.deleteMany();
}

export async function seedAccount(short: string, balance: number, name = short, type = 'Bank') {
  return prisma.account.create({
    data: { name, short, type, balance, icon: short.slice(0, 1).toUpperCase() },
  });
}

export function telebirrPaidSms(amount: number, name: string, date = '16/11/2026', time = '08:15 AM') {
  return `You have paid ETB ${amount.toFixed(2)} to ${name} on ${date} ${time}.`;
}

export function telebirrReceivedSms(
  trx: string,
  opts: {
    amount?: number;
    name?: string;
    date?: string;
    time?: string;
    balance?: number;
  } = {}
) {
  const amount = (opts.amount ?? 70).toFixed(2);
  const name = opts.name ?? 'Feben Mentesnot';
  const date = opts.date ?? '16/12/2026';
  const time = opts.time ?? '06:53:21';
  const balance = (opts.balance ?? 451.38).toFixed(2);
  return `You have received ETB ${amount} from ${name}(2519****7823)  on ${date} ${time}. Your transaction number is ${trx}. Your current E-Money Account balance is ETB ${balance}.`;
}

export function cbeDebitSms(amount: number, balance: number) {
  const total = amount.toFixed(2);
  const bal = balance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `Dear Meron A debit transaction of ETB ${total} has occurred on your account 1********7897. Your current balance is ETB ${bal}. Thanks for Banking with CBE.`;
}

export function unknownSpendSms(shop: string, amount: number, date: string, time: string) {
  return `CBE alert: ETB ${amount.toFixed(2)} was spent at ${shop} on ${date} at ${time}.`;
}

export function csvCell(value: string) {
  return `"${value.replace(/"/g, '""')}"`;
}

export function toCsv(headers: string[], rows: string[][]) {
  return [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n');
}
