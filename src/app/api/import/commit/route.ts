import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { suggestCategory } from '@/lib/categorization';
import { ImportRow } from '@/lib/import';
import { receiveSms } from '@/lib/smsMessage';
import { applyBalanceDelta, observedAt } from '@/lib/balance';

export async function POST(request: NextRequest) {
  try {
    const { transactions } = await request.json();

    if (!Array.isArray(transactions) || transactions.length === 0) {
      return NextResponse.json(
        { error: 'No transactions to import' },
        { status: 400 }
      );
    }

    // Validate and split rows: SMS backup rows go through the shared SMS
    // storage / format / review pipeline; plain CSV rows keep the direct path.
    const validRows: ImportRow[] = [];
    const smsRows: ImportRow[] = [];
    const errors: { rowNumber: number; message: string }[] = [];

    for (const t of transactions) {
      if (t && typeof t === 'object' && t.rawSms && typeof t.rawSms.message === 'string') {
        smsRows.push(t as ImportRow);
        continue;
      }
      if (!t.date || !t.name || !Number.isFinite(t.amount) || t.amount <= 0) {
        errors.push({ rowNumber: t.rowNumber || -1, message: 'Invalid date, name, or amount' });
        continue;
      }
      validRows.push(t);
    }

    if (validRows.length === 0 && smsRows.length === 0) {
      return NextResponse.json(
        { error: 'No valid transactions to import', errors },
        { status: 400 }
      );
    }

    let smsImported = 0;
    let smsQueued = 0;
    let smsIgnored = 0;
    let smsDuplicates = 0;
    let smsFailed = 0;
    const smsErrors: { rowNumber: number; message: string }[] = [];

    for (const row of smsRows) {
      try {
        const receipt = await receiveSms(row.rawSms!, { source: 'import', actor: 'import' });
        if (receipt.status === 'ignored') {
          smsIgnored++;
          continue;
        }
        if (receipt.status === 'already_received') {
          smsDuplicates++;
          continue;
        }
        switch (receipt.result.status) {
          case 'created':
            smsImported++;
            break;
          case 'duplicate':
            smsDuplicates++;
            break;
          case 'needs_review':
            smsQueued++;
            break;
          case 'ignored':
            smsIgnored++;
            break;
        }
      } catch (e) {
        smsFailed++;
        smsErrors.push({
          rowNumber: row.rowNumber,
          message: e instanceof Error ? e.message : 'SMS import failed',
        });
      }
    }

    let importedCount = 0;
    let skippedDuplicates = 0;
    let failedCount = 0;
    const importErrors: { rowNumber: number; message: string }[] = [...smsErrors];
    const unmatchedAccounts: string[] = [];

    if (validRows.length > 0) {
      // Load accounts for resolution
      const allAccounts = await prisma.account.findMany();
      const acctMap: Record<string, string> = {};
      allAccounts.forEach((a) => {
        acctMap[a.short.toLowerCase()] = a.id;
        acctMap[a.name.toLowerCase()] = a.id;
      });

      let defaultAccountId = acctMap['cash'] || (allAccounts.length > 0 ? allAccounts[0].id : null);

      if (!defaultAccountId) {
        const createdDefault = await prisma.account.create({
          data: { name: 'Cash wallet', short: 'Cash', type: 'Cash wallet', balance: 0, icon: '₿' },
        });
        defaultAccountId = createdDefault.id;
      }

      // Load rules for categorization
      const rules = await prisma.rule.findMany();

      // Build existing fingerprints for deduplication
      const existingTx = await prisma.transaction.findMany({
        select: {
          date: true,
          time: true,
          name: true,
          amount: true,
          accountId: true,
          type: true,
          externalRef: true,
        },
      });
      const accountShortMap = new Map(allAccounts.map((a) => [a.id, a.short.toLowerCase()]));
      const existingFingerprints = new Set(
        existingTx.map(
          (t) =>
            `${t.date.toISOString().slice(0, 10)}|${t.time}|${t.name.toLowerCase().trim()}|${t.amount.toFixed(2)}|${accountShortMap.get(t.accountId) || ''}|${t.type}`
        )
      );
      const existingExternalRefs = new Set(
        existingTx
          .map((t) => t.externalRef)
          .filter((ref): ref is string => Boolean(ref))
      );

      const batchFingerprints = new Set<string>();

      await prisma.$transaction(async (tx) => {
        for (const t of validRows) {
          const targetAccountId =
            acctMap[(t.account || '').toLowerCase()] || defaultAccountId;

          if (!acctMap[(t.account || '').toLowerCase()]) {
            if (!unmatchedAccounts.includes(t.account)) {
              unmatchedAccounts.push(t.account);
            }
          }

          const dateObj = t.date ? new Date(`${t.date.slice(0, 10)}T12:00:00Z`) : new Date();

          // Determine category
          let category = t.category || 'Uncategorized';
          if (t.type === 'expense' && (category === 'Uncategorized' || !category)) {
            category = suggestCategory(t.name, rules) || 'Uncategorized';
          } else if (t.type === 'income') {
            category = 'Income';
          } else if (t.type === 'transfer') {
            category = 'Internal transfer';
          }

          // Fingerprint for deduplication
          const fingerprint = `${t.date}|${t.time}|${t.name.toLowerCase().trim()}|${t.amount.toFixed(2)}|${targetAccountId}|${t.type}`;
          if (
            existingFingerprints.has(fingerprint) ||
            batchFingerprints.has(fingerprint) ||
            (t.externalRef && existingExternalRefs.has(t.externalRef))
          ) {
            skippedDuplicates++;
            continue;
          }

          // Handle transfer destination
          const toAccountId: string | null = null;
          if (t.type === 'transfer' && t.account !== t.category) {
            // Transfers without a clear destination stay on the source account.
          }

          try {
            await tx.transaction.create({
              data: {
                date: dateObj,
                time: t.time || '12:00 PM',
                accountId: targetAccountId,
                toAccountId,
                name: t.name,
                category,
                type: t.type || 'expense',
                amount: Math.abs(Number(t.amount) || 0),
                icon: t.icon || (t.type === 'income' ? '↗' : t.type === 'transfer' ? '⇄' : '🛍'),
                note: t.note || 'Imported from CSV',
                transferDirection: t.transferDirection || null,
                transferGroupId: t.transferGroupId || null,
                externalRef: t.externalRef || null,
              },
            });

            // Snapshot-aware balance effect (same rule as every other write).
            const amt = Math.abs(Number(t.amount) || 0);
            const at = observedAt(dateObj.toISOString().slice(0, 10), t.time || '12:00 PM');
            const incomingTransfer = t.type === 'transfer' && t.transferDirection === 'in';
            if (t.type === 'income' || incomingTransfer) {
              await applyBalanceDelta(tx, targetAccountId, amt, at);
            } else {
              await applyBalanceDelta(tx, targetAccountId, -amt, at);
            }
            if (t.type === 'transfer' && toAccountId) {
              await applyBalanceDelta(tx, toAccountId, amt, at);
            }

            if (t.externalRef) existingExternalRefs.add(t.externalRef);
            batchFingerprints.add(fingerprint);
            importedCount++;
          } catch (e) {
            failedCount++;
            importErrors.push({
              rowNumber: t.rowNumber,
              message: e instanceof Error ? e.message : 'Insert failed',
            });
          }
        }
      });
    }

    importedCount += smsImported;
    skippedDuplicates += smsDuplicates;
    failedCount += smsFailed;

    // Determine date range of imported transactions
    const dates = validRows.map((t) => t.date).filter(Boolean).sort();
    const dateRange = dates.length > 0 ? { from: dates[0], to: dates[dates.length - 1] } : null;

    return NextResponse.json({
      imported: importedCount,
      queued: smsQueued,
      ignored: smsIgnored,
      skippedDuplicates,
      failed: failedCount,
      errors: importErrors,
      unmatchedAccounts: Array.from(new Set(unmatchedAccounts)),
      dateRange,
    });
  } catch (error) {
    console.error('Error committing import:', error);
    return NextResponse.json(
      { error: 'Failed to import transactions' },
      { status: 500 }
    );
  }
}
export const dynamic = 'force-dynamic';
