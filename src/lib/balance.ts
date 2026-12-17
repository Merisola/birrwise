import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';

/**
 * Balance rules in one place.
 *
 * - A bank SMS that states a balance records a snapshot (account, balance,
 *   the time the message describes).
 * - A snapshot only replaces the account balance when it is newer than every
 *   snapshot already recorded for that account. An old SMS never overwrites a
 *   newer balance.
 * - A transaction observed at or before the newest snapshot is already
 *   reflected in that balance, so it must not change the balance again.
 *   Transactions after the newest snapshot apply their amount as usual.
 */
export type Tx = Prisma.TransactionClient | typeof prisma;

/** Parse a stored "HH:MM AM/PM" time into minutes since midnight. */
export function timeToMinutes(value?: string | null): number {
  const m = /(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(value || '');
  if (!m) return 0;
  const hour = (Number(m[1]) % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0);
  return hour * 60 + Number(m[2]);
}

/** UTC instant for a transaction/SMS date (YYYY-MM-DD) and time (EAT, UTC+3). */
export function observedAt(dateISO: string, timeStr?: string | null): Date {
  const [h, m] = minutesToHM(timeToMinutes(timeStr));
  // Ethiopia is UTC+3 all year.
  return new Date(`${dateISO}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+03:00`);
}

function minutesToHM(total: number): [number, number] {
  return [Math.floor(total / 60) % 24, total % 60];
}

/** Observed time of an existing transaction row. */
export function transactionObservedAt(t: { date: Date; time?: string | null }): Date {
  return observedAt(t.date.toISOString().slice(0, 10), t.time);
}

export async function latestSnapshot(tx: Tx, accountId: string) {
  return tx.balanceSnapshot.findFirst({
    where: { accountId },
    orderBy: { observedAt: 'desc' },
  });
}

/**
 * Record a balance stated by an SMS. Returns true when it replaced the
 * account balance (it was newer than every earlier snapshot).
 */
export async function recordBalanceSnapshot(
  tx: Tx,
  input: { accountId: string; balance: number; observedAt: Date; smsMessageId?: string }
): Promise<boolean> {
  const latest = await latestSnapshot(tx, input.accountId);
  // Every stated balance is kept as its own snapshot row, even an older one
  // that arrives late. Only a strictly newer snapshot moves the live balance.
  const replaces = !latest || input.observedAt.getTime() > latest.observedAt.getTime();
  await tx.balanceSnapshot.create({
    data: {
      accountId: input.accountId,
      balance: input.balance,
      observedAt: input.observedAt,
      smsMessageId: input.smsMessageId ?? null,
    },
  });
  if (!replaces) return false;
  await tx.account.update({
    where: { id: input.accountId },
    data: { balance: input.balance },
  });
  return true;
}

/** True when a snapshot already covers this observation time for the account. */
export async function isCoveredBySnapshot(
  tx: Tx,
  accountId: string,
  at: Date
): Promise<boolean> {
  const latest = await latestSnapshot(tx, accountId);
  return !!latest && latest.observedAt.getTime() >= at.getTime();
}

/** Change an account balance by `delta`, unless a snapshot already covers it. */
export async function applyBalanceDelta(
  tx: Tx,
  accountId: string,
  delta: number,
  at: Date
): Promise<boolean> {
  if (delta === 0) return false;
  if (await isCoveredBySnapshot(tx, accountId, at)) return false;
  await tx.account.update({
    where: { id: accountId },
    data: { balance: { increment: delta } },
  });
  return true;
}

/** Balance effect of one transaction row (positive = money into the account). */
export function rowDelta(row: {
  type: string;
  amount: number;
  toAccountId: string | null;
  transferDirection?: string | null;
}): number {
  if (row.type === 'income') return row.amount;
  if (row.type === 'transfer') {
    const incoming = row.transferDirection === 'in' && !row.toAccountId;
    return incoming ? row.amount : -row.amount;
  }
  return -row.amount;
}
