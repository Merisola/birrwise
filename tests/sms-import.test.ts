import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { prisma } from '../src/lib/prisma';
import { parseImportFile } from '../src/lib/import';
import { blankMessage, serializeSpec } from '../src/lib/smsPatterns';
import { observedAt, recordBalanceSnapshot } from '../src/lib/balance';
import { POST as commitImport } from '../src/app/api/import/commit/route';
import {
  assertSmsTestDatabase,
  resetSmsTestDb,
  seedAccount,
  telebirrPaidSms,
  telebirrReceivedSms,
  toCsv,
} from './sms-helpers';

assertSmsTestDatabase();

beforeEach(async () => {
  await resetSmsTestDb();
});

function commitCsvRows(rows: unknown[]) {
  return commitImport(
    new NextRequest('http://localhost/api/import/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transactions: rows }),
    })
  );
}

test('SMS backup CSV rows flow through SMS storage, review, ignore patterns and duplicate checks', async () => {
  await seedAccount('Telebirr', 100);
  await seedAccount('CBE', 500);

  const notice = (amount: number, date: string, time: string) =>
    `CBE notice: your request ETB ${amount.toFixed(2)} was reviewed on ${date} at ${time}.`;
  const queuedNotice = (amount: number, date: string, time: string) =>
    `CBE notice: a different kind of alert ETB ${amount.toFixed(2)} arrived on ${date} at ${time}.`;

  // A pre-existing ignore format for one wording.
  const noticeTemplate = blankMessage(notice(33, '17/11/2026', '10:00 AM')).template;
  const ignorePattern = await prisma.smsPattern.create({
    data: {
      source: 'CBE',
      name: 'Ignored notices',
      spec: serializeSpec({
        template: noticeTemplate,
        roles: {},
        type: 'expense',
        account: 'CBE',
        category: '',
        name: 'Ignored notices',
      }),
      status: 'ignore',
      origin: 'learned',
      version: 1,
      cleanApprovals: 0,
    },
  });

  const paidBody = telebirrPaidSms(70, 'Ride payment', '16/11/2026', '08:15 AM');
  const receivedBody = telebirrReceivedSms('DLGIMP0001', {
    amount: 50,
    date: '19/12/2026',
    time: '08:00:00',
    balance: 900,
  });
  const receivedDuplicateBody = telebirrReceivedSms('DLGIMP0001', {
    amount: 60,
    date: '20/12/2026',
    time: '09:00:00',
    balance: 800,
  });

  const csv = toCsv(
    ['address', 'body', 'readable_date'],
    [
      ['127', paidBody, '2026-11-16T08:15:00+03:00'],
      ['CBE', notice(33, '17/11/2026', '10:00 AM'), '2026-11-17T10:05:00+03:00'],
      ['+251911234567', 'Good morning, see you at 10', '2026-11-17T11:00:00+03:00'],
      ['127', paidBody, '2026-11-16T08:15:00+03:00'],
      ['CBE', queuedNotice(44, '18/11/2026', '11:00 AM'), '2026-11-18T11:05:00+03:00'],
      ['127', receivedBody, '2026-12-19T08:00:01+03:00'],
      ['127', receivedDuplicateBody, '2026-12-20T09:00:01+03:00'],
    ]
  );

  const preview = parseImportFile(csv, { dateFormat: 'DD/MM/YYYY' });
  assert.equal(preview.stats.total, 7);
  assert.equal(preview.rows.length, 6);
  assert.equal(preview.errors.length, 1);
  assert.equal(preview.stats.duplicates, 0);
  // The personal message is dropped during parsing.
  assert.equal(preview.errors[0].rowNumber, 4);
  assert.ok(preview.rows.every((row) => row.rawSms));

  const paidRow = preview.rows[0];
  assert.equal(paidRow.formatId, 'telebirr.paid');
  assert.equal(paidRow.amount, 70);
  assert.equal(paidRow.name, 'Ride payment');
  assert.equal(paidRow.rawSms?.sender, '127');
  assert.equal(paidRow.rawSms?.message, paidBody);
  assert.equal(paidRow.rawSms?.timestamp, '2026-11-16T08:15:00+03:00');

  // Unparseable bank wording becomes a raw SMS placeholder row, not an error.
  const placeholders = preview.rows.filter((row) => !row.formatId);
  assert.equal(placeholders.length, 2);
  for (const row of placeholders) {
    assert.equal(row.amount, 0);
    assert.equal(row.date, '');
    assert.equal(row.account, 'CBE');
  }
  assert.deepEqual(
    placeholders.map((row) => row.rawSms?.message),
    [notice(33, '17/11/2026', '10:00 AM'), queuedNotice(44, '18/11/2026', '11:00 AM')]
  );

  const response = await commitCsvRows(preview.rows);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.imported, 2);
  assert.equal(data.queued, 1);
  assert.equal(data.ignored, 1);
  assert.equal(data.skippedDuplicates, 2);
  assert.equal(data.failed, 0);
  assert.deepEqual(data.errors, []);

  assert.equal(await prisma.transaction.count(), 2);
  const transactions = await prisma.transaction.findMany();
  const paidTx = transactions.find((t) => t.name === 'Ride payment');
  assert.ok(paidTx);
  assert.equal(paidTx.amount, 70);
  assert.equal(paidTx.accountId, (await prisma.account.findUniqueOrThrow({ where: { short: 'Telebirr' } })).id);
  assert.match(paidTx.note || '', /Imported from SMS backup/);
  const receivedTx = transactions.find((t) => t.name === 'Feben Mentesnot');
  assert.ok(receivedTx);
  assert.equal(receivedTx.amount, 50);
  assert.equal(receivedTx.type, 'income');

  const messages = await prisma.smsMessage.findMany();
  assert.equal(messages.length, 5);
  assert.deepEqual(
    messages.map((m) => m.status).sort(),
    ['created', 'created', 'duplicate', 'ignored', 'needs_review']
  );
  const paidMessage = messages.find((m) => m.message === paidBody);
  assert.ok(paidMessage);
  assert.equal(paidMessage.status, 'created');
  assert.equal(paidMessage.deliveryCount, 2); // exact duplicate row retried the delivery
  assert.equal(paidMessage.transactionId, paidTx.id);

  const queuedMessage = messages.find(
    (m) => m.message === queuedNotice(44, '18/11/2026', '11:00 AM')
  );
  assert.ok(queuedMessage);
  assert.equal(queuedMessage.status, 'needs_review');
  assert.equal(queuedMessage.sender, 'CBE');
  assert.ok(queuedMessage.processingNote);

  const ignoredMessage = messages.find((m) => m.message === notice(33, '17/11/2026', '10:00 AM'));
  assert.ok(ignoredMessage);
  assert.equal(ignoredMessage.status, 'ignored');
  assert.equal(ignoredMessage.patternId, ignorePattern.id);

  const duplicateRefMessage = messages.find((m) => m.message === receivedDuplicateBody);
  assert.ok(duplicateRefMessage);
  assert.equal(duplicateRefMessage.status, 'duplicate');
  assert.match(duplicateRefMessage.processingNote || '', /already exists/i);

  const audits = await prisma.smsAudit.findMany({ where: { messageId: { not: null } } });
  assert.ok(audits.length > 0);
  assert.ok(audits.every((a) => a.actor === 'import'));
  const actions = new Set(audits.map((a) => a.action));
  for (const expected of ['received', 'auto_logged', 'ignored', 'duplicate', 'needs_review']) {
    assert.ok(actions.has(expected), `missing audit action ${expected}`);
  }

  const snapshots = await prisma.balanceSnapshot.findMany();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].balance, 900);
  const telebirr = await prisma.account.findUniqueOrThrow({ where: { short: 'Telebirr' } });
  assert.equal(telebirr.balance, 900);
  const cbe = await prisma.account.findUniqueOrThrow({ where: { short: 'CBE' } });
  assert.equal(cbe.balance, 500);
});

test('plain CSV import applies balance changes only after the newest snapshot', async () => {
  const account = await seedAccount('CBE', 1000);
  await recordBalanceSnapshot(prisma, {
    accountId: account.id,
    balance: 5000,
    observedAt: observedAt('2026-11-20', '12:00 PM'),
  });

  const csv = toCsv(
    ['date', 'description', 'amount', 'type', 'account'],
    [
      ['2026-11-18', 'Before snapshot', '100', 'expense', 'CBE'],
      ['2026-11-21', 'After snapshot', '50', 'expense', 'CBE'],
    ]
  );
  const preview = parseImportFile(csv);
  assert.equal(preview.rows.length, 2);
  assert.ok(preview.rows.every((row) => !row.rawSms));

  const response = await commitCsvRows(preview.rows);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.imported, 2);
  assert.equal(data.queued, 0);
  assert.equal(data.ignored, 0);
  assert.equal(data.skippedDuplicates, 0);
  assert.equal(data.failed, 0);
  assert.deepEqual(data.dateRange, { from: '2026-11-18', to: '2026-11-21' });

  assert.equal(await prisma.transaction.count(), 2);
  const fresh = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(fresh.balance, 4950);
  assert.equal(await prisma.balanceSnapshot.count(), 1);
  assert.equal(await prisma.smsMessage.count(), 0);
});

after(async () => {
  await prisma.$disconnect();
});
