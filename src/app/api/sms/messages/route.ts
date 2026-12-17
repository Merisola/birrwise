import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { detectSmsSource } from '@/lib/smsSource';
import { SmsLogEntry, TransactionType } from '@/types';

export const dynamic = 'force-dynamic';

const MAX_PAGE_SIZE = 500;

/**
 * Read-only list of stored CBE, BOA and Telebirr messages, newest first.
 * Protected by the app session (see middleware). Optional `status` filter and
 * `limit`; `total` lets the screen say when more messages exist than it shows.
 */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const status = params.get('status');
  const limitParam = Number(params.get('limit') || 200);
  const take = Math.min(
    Math.max(1, Number.isFinite(limitParam) ? Math.floor(limitParam) : 200),
    MAX_PAGE_SIZE
  );
  const where = status ? { status } : {};

  const rows = await prisma.smsMessage.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take,
  });
  const total = await prisma.smsMessage.count({ where });
  const pendingCount = await prisma.smsMessage.count({
    where: { status: { in: ['needs_review', 'received'] } },
  });

  const transactionIds = rows.map((r) => r.transactionId).filter((id): id is string => !!id);
  const transactions = transactionIds.length
    ? await prisma.transaction.findMany({
        where: { id: { in: transactionIds } },
        select: {
          id: true,
          name: true,
          type: true,
          amount: true,
          category: true,
          transferDirection: true,
        },
      })
    : [];
  const byId = new Map(transactions.map((t) => [t.id, t]));

  const patternIds = rows.map((r) => r.patternId).filter((id): id is string => !!id);
  const patterns = patternIds.length
    ? await prisma.smsPattern.findMany({
        where: { id: { in: patternIds } },
        select: { id: true, name: true, version: true, status: true, origin: true },
      })
    : [];
  const patternById = new Map(patterns.map((p) => [p.id, p]));

  const messages: SmsLogEntry[] = rows.map((row) => ({
    id: row.id,
    sender: row.sender,
    message: row.message,
    status: row.status as SmsLogEntry['status'],
    deliveryCount: row.deliveryCount,
    receivedAt: row.createdAt.toISOString(),
    processingNote: row.processingNote,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    // The webhook only stores messages from these three, so this always resolves.
    source: detectSmsSource(row.sender, row.message) || 'CBE',
    pattern: row.patternId
      ? (() => {
          const p = patternById.get(row.patternId);
          return p
            ? {
                id: p.id,
                name: p.name,
                version: p.version,
                status: p.status,
                origin: p.origin,
              }
            : null;
        })()
      : null,
    transaction: row.transactionId
      ? (() => {
          const t = byId.get(row.transactionId);
          return t
            ? {
                id: t.id,
                name: t.name,
                type: t.type as TransactionType,
                amount: t.amount,
                category: t.category,
                transferDirection:
                  t.transferDirection === 'in' || t.transferDirection === 'out'
                    ? t.transferDirection
                    : null,
              }
            : null;
        })()
      : null,
  }));

  return NextResponse.json({ messages, total, pendingCount });
}
