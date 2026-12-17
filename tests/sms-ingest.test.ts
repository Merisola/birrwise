import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { prisma } from '../src/lib/prisma';
import { approveSmsMessage, receiveSms, smsDeliveryKey } from '../src/lib/smsMessage';
import { ingestSms } from '../src/lib/smsIngest';
import { observedAt, recordBalanceSnapshot } from '../src/lib/balance';
import {
  createTransactionRecord,
  deleteTransactionRecord,
  updateTransactionRecord,
} from '../src/lib/transactions';
import { POST as smsWebhook } from '../src/app/api/webhooks/sms/route';
import { BOA_TELEBIRR_FEE_NAME } from '../src/lib/boaReceipt';
import {
  assertSmsTestDatabase,
  cbeDebitSms,
  resetSmsTestDb,
  seedAccount,
  telebirrPaidSms,
  telebirrReceivedSms,
} from './sms-helpers';

assertSmsTestDatabase();

beforeEach(async () => {
  await resetSmsTestDb();
});

// ---------------------------------------------------------------------------
// Built-in verified formats
// ---------------------------------------------------------------------------

test('built-in Telebirr received SMS logs income once, records a snapshot and audit', async () => {
  const account = await seedAccount('Telebirr', 1000);
  const sms = {
    sender: '127',
    message: telebirrReceivedSms('DLG0ML1F74', { balance: 451.38 }),
    timestamp: '2026-12-16T06:53:21+03:00',
  };
  const receipt = await receiveSms(sms);
  assert.equal(receipt.status, 'processed');
  if (receipt.status !== 'processed') return;
  assert.equal(receipt.result.status, 'created');
  if (receipt.result.status !== 'created') return;
  const created = receipt.result;
  assert.equal(created.formatId, 'telebirr.received');
  assert.equal(created.transaction.amount, 70);
  assert.equal(created.transaction.type, 'income');
  assert.equal(created.transaction.name, 'Feben Mentesnot');
  assert.equal(created.transaction.account.short, 'Telebirr');
  assert.equal(created.smsBalance, 451.38);
  assert.equal(created.balanceBefore, 1000);
  assert.equal(created.balanceAfter, 451.38);

  const stored = await prisma.smsMessage.findUniqueOrThrow({
    where: { deliveryKey: smsDeliveryKey(sms) },
  });
  assert.equal(stored.status, 'created');
  assert.equal(stored.transactionId, created.transaction.id);
  assert.ok(stored.decidedAt);
  assert.equal(stored.processingNote, null);

  const freshAccount = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(freshAccount.balance, 451.38);

  const snapshots = await prisma.balanceSnapshot.findMany({ where: { accountId: account.id } });
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].balance, 451.38);
  assert.equal(snapshots[0].observedAt.toISOString(), '2026-12-16T03:53:00.000Z');
  assert.equal(snapshots[0].smsMessageId, stored.id);

  const tx = await prisma.transaction.findUniqueOrThrow({
    where: { id: created.transaction.id },
  });
  assert.equal(tx.externalRef, 'DLG0ML1F74');
  assert.equal(tx.dedupeKey, 'ref:telebirr:dlg0ml1f74');

  const audits = await prisma.smsAudit.findMany({
    where: { messageId: stored.id },
    orderBy: { createdAt: 'asc' },
  });
  assert.deepEqual(audits.map((a) => a.action), ['received', 'auto_logged']);
  assert.equal(audits[0].actor, 'webhook');
  assert.equal(audits[1].actor, 'system');
  assert.match(audits[1].detail || '', /telebirr\.received/);
});

test('built-in CBE debit includes fees in the total, previews mismatch and snapshots the stated balance', async () => {
  const account = await seedAccount('CBE', 1000);
  const sms = {
    sender: 'CBE',
    message:
      'Dear Meron Solomon Tsegay A debit transaction of ETB 200.00 has occurred on your account 1********7897. Service charge of ETB 10.00 and VAT(15%) of ETB 1.50 and Disaster Recovery(5%) of 0.50 with total of ETB 212.00. Your current balance is ETB 19,815.26. Thanks for Banking with CBE. https://mbreciept.cbe.com.et/v2-ingtestABC',
    timestamp: '2026-11-18T10:00:00+03:00',
  };

  const preview = await ingestSms(sms, { preview: true });
  assert.equal(preview.status, 'preview');
  if (preview.status !== 'preview') return;
  assert.equal(preview.preview.formatId, 'cbe.debit');
  assert.equal(preview.preview.amount, 212);
  assert.equal(preview.preview.type, 'expense');
  assert.equal(preview.preview.smsBalance, 19815.26);
  assert.deepEqual(preview.preview.balanceMismatch, { expected: 1000, stated: 19815.26 });

  const receipt = await receiveSms(sms);
  assert.equal(receipt.status, 'processed');
  if (receipt.status !== 'processed') return;
  assert.equal(receipt.result.status, 'created');
  if (receipt.result.status !== 'created') return;
  const created = receipt.result;
  assert.equal(created.formatId, 'cbe.debit');
  assert.equal(created.transaction.amount, 212);
  assert.equal(created.transaction.account.short, 'CBE');
  assert.equal(created.balanceBefore, 1000);
  assert.equal(created.balanceAfter, 19815.26);
  assert.equal(created.smsBalance, 19815.26);

  const tx = await prisma.transaction.findUniqueOrThrow({
    where: { id: created.transaction.id },
  });
  assert.equal(tx.externalRef, 'v2-ingtestABC');
  assert.match(tx.note || '', /charge ETB 10\.00/);
  assert.match(tx.note || '', /VAT ETB 1\.50/);

  const freshAccount = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(freshAccount.balance, 19815.26);
  const snapshot = await prisma.balanceSnapshot.findFirstOrThrow({
    where: { accountId: account.id },
  });
  assert.equal(snapshot.balance, 19815.26);
  assert.equal(snapshot.observedAt.toISOString(), '2026-11-18T07:00:00.000Z');
});

test('built-in Telebirr paid deducts the balance when no snapshot covers it', async () => {
  const account = await seedAccount('Telebirr', 100);
  const sms = {
    sender: '127',
    message: telebirrPaidSms(70, 'Ride payment'),
    timestamp: '2026-11-16T08:15:00+03:00',
  };
  const receipt = await receiveSms(sms);
  assert.equal(receipt.status, 'processed');
  if (receipt.status !== 'processed' || receipt.result.status !== 'created') {
    assert.fail('Expected a created transaction');
  }
  assert.equal(receipt.result.formatId, 'telebirr.paid');
  assert.equal(receipt.result.transaction.amount, 70);
  assert.equal(receipt.result.transaction.type, 'expense');
  assert.equal(receipt.result.transaction.name, 'Ride payment');
  assert.equal(receipt.result.balanceBefore, 100);
  assert.equal(receipt.result.balanceAfter, 30);
  const fresh = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(fresh.balance, 30);
  assert.equal(await prisma.balanceSnapshot.count(), 0);
});

// ---------------------------------------------------------------------------
// Deduplication hierarchy
// ---------------------------------------------------------------------------

test('retries and a second delivery with the same provider reference are duplicates', async () => {
  const account = await seedAccount('Telebirr', 1000);
  const first = {
    sender: '127',
    message: telebirrReceivedSms('DLG0ML1F74', { balance: 451.38 }),
    timestamp: '2026-12-16T06:53:21+03:00',
  };
  const r1 = await receiveSms(first);
  assert.equal(r1.status, 'processed');
  if (r1.status !== 'processed' || r1.result.status !== 'created') {
    assert.fail('Expected created transaction');
  }
  const retry = await receiveSms(first);
  assert.equal(retry.status, 'already_received');
  const storedFirst = await prisma.smsMessage.findUniqueOrThrow({
    where: { deliveryKey: smsDeliveryKey(first) },
  });
  assert.equal(storedFirst.deliveryCount, 2);

  // Different wording/amount/date, same provider transaction number.
  const second = {
    sender: '127',
    message: telebirrReceivedSms('DLG0ML1F74', {
      amount: 99,
      name: 'Other Person',
      date: '17/12/2026',
      time: '07:00:00',
      balance: 400,
    }),
    timestamp: '2026-12-17T07:00:00+03:00',
  };
  const r2 = await receiveSms(second);
  assert.equal(r2.status, 'processed');
  if (r2.status !== 'processed') return;
  assert.equal(r2.result.status, 'duplicate');
  const storedSecond = await prisma.smsMessage.findUniqueOrThrow({
    where: { deliveryKey: smsDeliveryKey(second) },
  });
  assert.equal(storedSecond.status, 'duplicate');
  assert.match(storedSecond.processingNote || '', /already exists/i);

  assert.equal(await prisma.transaction.count(), 1);
  assert.equal(await prisma.balanceSnapshot.count(), 1);
  const fresh = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(fresh.balance, 451.38);

  const duplicates = await prisma.smsAudit.findMany({
    where: { messageId: storedSecond.id, action: 'duplicate' },
  });
  assert.equal(duplicates.length, 1);
});

test('normalised message fingerprint catches whitespace-only redeliveries', async () => {
  await seedAccount('Telebirr', 1000);
  const first = {
    sender: '127',
    message: telebirrPaidSms(70, 'Ride payment'),
    timestamp: '2026-11-16T08:15:00+03:00',
  };
  const second = {
    sender: '127',
    message: 'You have paid ETB  70.00  to Ride payment on 16/11/2026 08:15 AM.',
    timestamp: '2026-11-16T08:15:00+03:00',
  };
  assert.notEqual(smsDeliveryKey(first), smsDeliveryKey(second));

  const r1 = await receiveSms(first);
  assert.equal(r1.status, 'processed');
  if (r1.status !== 'processed' || r1.result.status !== 'created') {
    assert.fail('Expected first delivery to be created');
  }
  const r2 = await receiveSms(second);
  assert.equal(r2.status, 'processed');
  if (r2.status !== 'processed') return;
  assert.equal(r2.result.status, 'duplicate');

  assert.equal(await prisma.transaction.count(), 1);
  const stored = await prisma.smsMessage.findUniqueOrThrow({
    where: { deliveryKey: smsDeliveryKey(second) },
  });
  assert.equal(stored.status, 'duplicate');
  const account = await prisma.account.findFirstOrThrow({ where: { short: 'Telebirr' } });
  assert.equal(account.balance, 930);
});

test('similar-looking transactions with different provider references both log with a warning', async () => {
  const account = await seedAccount('Telebirr', 1000);
  const base = { sender: '127', balance: 451.38 };
  const first = {
    sender: base.sender,
    message: telebirrReceivedSms('DLG0ML1F74', { balance: base.balance }),
    timestamp: '2026-12-16T06:54:21+03:00',
  };
  const second = {
    sender: base.sender,
    message: telebirrReceivedSms('DLG0ML1F75', { balance: base.balance }),
    timestamp: '2026-12-16T06:54:22+03:00',
  };

  const r1 = await receiveSms(first);
  assert.equal(r1.status, 'processed');
  if (r1.status !== 'processed' || r1.result.status !== 'created') {
    assert.fail('Expected first transaction');
  }
  assert.equal(r1.result.similarWarning, undefined);

  const r2 = await receiveSms(second);
  assert.equal(r2.status, 'processed');
  if (r2.status !== 'processed') return;
  assert.equal(r2.result.status, 'created');
  if (r2.result.status !== 'created') return;
  assert.ok(r2.result.similarWarning);
  assert.match(r2.result.similarWarning || '', /same date, time, name, amount/i);

  const storedSecond = await prisma.smsMessage.findUniqueOrThrow({
    where: { deliveryKey: smsDeliveryKey(second) },
  });
  assert.equal(storedSecond.status, 'created');
  assert.match(storedSecond.processingNote || '', /possible duplicate/i);
  const audit = await prisma.smsAudit.findFirstOrThrow({
    where: { messageId: storedSecond.id, action: 'auto_logged' },
  });
  assert.match(audit.detail || '', /Warning/);

  assert.equal(await prisma.transaction.count(), 2);
  const fresh = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(fresh.balance, 451.38);
});

// ---------------------------------------------------------------------------
// Balance snapshots and transaction edits
// ---------------------------------------------------------------------------

test('out-of-order SMS never overwrites a newer balance; pre-snapshot edits/deletes leave balance alone', async () => {
  const account = await seedAccount('CBE', 1000);

  const newerSms = {
    sender: 'CBE',
    message: cbeDebitSms(100, 5000),
    timestamp: '2026-11-20T12:00:00+03:00',
  };
  const newer = await receiveSms(newerSms);
  assert.equal(newer.status, 'processed');
  if (newer.status !== 'processed' || newer.result.status !== 'created') {
    assert.fail('Expected newer snapshot transaction');
  }
  assert.equal(newer.result.balanceAfter, 5000);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );

  const olderPreview = await ingestSms(
    {
      sender: 'CBE',
      message: cbeDebitSms(200, 8000),
      timestamp: '2026-11-18T09:00:00+03:00',
    },
    { preview: true }
  );
  assert.equal(olderPreview.status, 'preview');
  if (olderPreview.status === 'preview') {
    assert.equal(olderPreview.preview.smsBalance, 8000);
    assert.equal(olderPreview.preview.balanceBefore, 5000);
    assert.equal(olderPreview.preview.balanceAfter, 5000);
  }

  const olderSms = {
    sender: 'CBE',
    message: cbeDebitSms(200, 8000),
    timestamp: '2026-11-18T09:00:00+03:00',
  };
  const older = await receiveSms(olderSms);
  assert.equal(older.status, 'processed');
  if (older.status !== 'processed' || older.result.status !== 'created') {
    assert.fail('Expected older transaction to still be logged');
  }
  assert.equal(older.result.smsBalance, 8000);
  assert.equal(older.result.balanceBefore, 5000);
  assert.equal(older.result.balanceAfter, 5000);

  // Both snapshots are stored, but the live balance stays at the newest one.
  const snapshots = await prisma.balanceSnapshot.findMany({
    where: { accountId: account.id },
    orderBy: { observedAt: 'desc' },
  });
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].balance, 5000);
  assert.equal(snapshots[1].balance, 8000);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );

  // Deleting the older (pre-snapshot) transaction does not move the balance.
  await deleteTransactionRecord(older.result.transaction.id);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );

  // Creating, editing and deleting a pre-snapshot transaction: balance untouched.
  const pre = await createTransactionRecord({
    date: '2026-11-19',
    time: '10:00 AM',
    account: 'CBE',
    name: 'Pre snapshot',
    amount: 50,
    type: 'expense',
  });
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );
  await updateTransactionRecord(pre.id, { amount: 80 });
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );
  await deleteTransactionRecord(pre.id);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );

  // Exactly at the snapshot time counts as covered; one minute later does not.
  const atSnapshot = await createTransactionRecord({
    date: '2026-11-20',
    time: '12:00 PM',
    account: 'CBE',
    name: 'At snapshot',
    amount: 10,
    type: 'expense',
  });
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );
  await deleteTransactionRecord(atSnapshot.id);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );

  const afterSnapshot = await createTransactionRecord({
    date: '2026-11-20',
    time: '12:01 PM',
    account: 'CBE',
    name: 'After snapshot',
    amount: 10,
    type: 'expense',
  });
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    4990
  );
  await updateTransactionRecord(afterSnapshot.id, { amount: 25 });
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    4975
  );
  await deleteTransactionRecord(afterSnapshot.id);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );

  // Equal/older snapshot timestamps never replace the current balance.
  const replaced = await recordBalanceSnapshot(prisma, {
    accountId: account.id,
    balance: 9999,
    observedAt: observedAt('2026-11-20', '12:00 PM'),
  });
  assert.equal(replaced, false);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    5000
  );
});

// ---------------------------------------------------------------------------
// Transfers and fees
// ---------------------------------------------------------------------------

test('approved transfer records the fee as its own expense row and nets balances correctly', async () => {
  const account = await seedAccount('CBE', 1000);
  const outSms = {
    sender: 'CBE',
    message:
      'CBE advisory: internal transfer request ETB 100.00 to Telebirr on 22/11/2026 02:00 PM.',
    timestamp: '2026-11-22T14:00:00+03:00',
  };
  const outReceipt = await receiveSms(outSms);
  assert.equal(outReceipt.status, 'processed');
  if (outReceipt.status !== 'processed') return;
  assert.equal(outReceipt.result.status, 'needs_review');

  const out = await approveSmsMessage(outReceipt.messageId, {
    name: 'Transfer to Telebirr',
    amount: 100,
    type: 'transfer',
    account: 'CBE',
    category: 'Internal transfer',
    date: '2026-11-22',
    time: '02:00 PM',
    feeAmount: 5,
    transferDirection: 'out',
    externalRef: 'TXFEE1234',
    learn: false,
  });
  assert.equal(out.result.status, 'created');
  if (out.result.status !== 'created') return;
  const outCreated = out.result;
  assert.equal(outCreated.transaction.amount, 100);
  assert.equal(outCreated.transaction.type, 'transfer');
  assert.equal(outCreated.balanceBefore, 1000);
  assert.equal(outCreated.balanceAfter, 895);
  assert.ok(outCreated.feeTransactionId);

  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    895
  );
  assert.equal(await prisma.transaction.count(), 2);
  const primary = await prisma.transaction.findUniqueOrThrow({
    where: { id: outCreated.transaction.id },
  });
  assert.equal(primary.type, 'transfer');
  assert.equal(primary.amount, 100);
  assert.equal(primary.dedupeKey, 'ref:cbe:txfee1234');
  assert.equal(primary.externalRef, 'TXFEE1234');
  const fee = await prisma.transaction.findUniqueOrThrow({
    where: { id: outCreated.feeTransactionId! },
  });
  assert.equal(fee.type, 'expense');
  assert.equal(fee.amount, 5);
  assert.equal(fee.name, BOA_TELEBIRR_FEE_NAME);
  assert.equal(fee.dedupeKey, 'ref:cbe:txfee1234:fee');
  assert.equal(fee.externalRef, 'TXFEE1234:fee');

  const inSms = {
    sender: 'CBE',
    message:
      'CBE advisory: incoming transfer ETB 200.00 from Telebirr on 23/11/2026 03:00 PM.',
    timestamp: '2026-11-23T15:00:00+03:00',
  };
  const inReceipt = await receiveSms(inSms);
  assert.equal(inReceipt.status, 'processed');
  if (inReceipt.status !== 'processed') return;
  assert.equal(inReceipt.result.status, 'needs_review');

  const incoming = await approveSmsMessage(inReceipt.messageId, {
    name: 'Transfer from Telebirr',
    amount: 200,
    type: 'transfer',
    account: 'CBE',
    category: 'Internal transfer',
    date: '2026-11-23',
    time: '03:00 PM',
    feeAmount: 10,
    transferDirection: 'in',
    externalRef: 'TXFEE5678',
    learn: false,
  });
  assert.equal(incoming.result.status, 'created');
  if (incoming.result.status !== 'created') return;
  assert.equal(incoming.result.transaction.type, 'transfer');
  assert.equal(incoming.result.transaction.amount, 200);
  assert.equal(incoming.result.balanceBefore, 895);
  assert.equal(incoming.result.balanceAfter, 1085);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    1085
  );
  assert.equal(await prisma.transaction.count(), 4);
  const inFee = await prisma.transaction.findUniqueOrThrow({
    where: { id: incoming.result.feeTransactionId! },
  });
  assert.equal(inFee.type, 'expense');
  assert.equal(inFee.amount, 10);
});

// ---------------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------------

test('concurrent deliveries of the same SMS create one transaction and one message', async () => {
  await seedAccount('Telebirr', 1000);
  const payload = {
    sender: '127',
    message: telebirrPaidSms(10, 'Concurrent Shop', '25/11/2026', '09:00 AM'),
    timestamp: '2026-11-25T09:00:00+03:00',
  };
  const results = await Promise.all(
    Array.from({ length: 4 }, () => receiveSms(payload))
  );
  let createdCount = 0;
  for (const result of results) {
    if (result.status !== 'processed') continue;
    if (result.result.status === 'created') createdCount++;
  }
  assert.equal(createdCount, 1);
  assert.equal(await prisma.transaction.count(), 1);
  assert.equal(await prisma.smsMessage.count(), 1);
  const stored = await prisma.smsMessage.findUniqueOrThrow({
    where: { deliveryKey: smsDeliveryKey(payload) },
  });
  assert.equal(stored.status, 'created');
  assert.equal(stored.deliveryCount, 4);
  const account = await prisma.account.findFirstOrThrow({ where: { short: 'Telebirr' } });
  assert.equal(account.balance, 990);
});

test('concurrent deliveries with the same provider reference respect the unique dedupe key', async () => {
  const account = await seedAccount('Telebirr', 1000);
  const first = {
    sender: '127',
    message: telebirrReceivedSms('DLGCONC0001', { amount: 50, balance: 500 }),
    timestamp: '2026-12-01T10:00:00+03:00',
  };
  const second = {
    sender: '127',
    message: telebirrReceivedSms('DLGCONC0001', { amount: 60, balance: 500 }),
    timestamp: '2026-12-02T10:00:00+03:00',
  };
  const results = await Promise.all([receiveSms(first), receiveSms(second)]);
  let createdCount = 0;
  let duplicateCount = 0;
  for (const result of results) {
    if (result.status !== 'processed') continue;
    if (result.result.status === 'created') createdCount++;
    if (result.result.status === 'duplicate') duplicateCount++;
  }
  assert.equal(createdCount, 1);
  assert.equal(duplicateCount, 1);
  assert.equal(await prisma.transaction.count(), 1);
  assert.equal(await prisma.smsMessage.count(), 2);
  assert.equal(
    (await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).balance,
    500
  );
});

// ---------------------------------------------------------------------------
// Webhook behaviour
// ---------------------------------------------------------------------------

test('webhook acknowledges ignored senders with 200 and queues unknown bank wording for review', async () => {
  const previousKey = process.env.SMS_WEBHOOK_API_KEY;
  process.env.SMS_WEBHOOK_API_KEY = 'test-webhook-key';
  const send = (payload: Record<string, unknown>) =>
    smsWebhook(
      new NextRequest('http://localhost/api/webhooks/sms', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'test-webhook-key',
        },
        body: JSON.stringify(payload),
      })
    );

  try {
    const ignored = await send({
      sender: '+251911234567',
      message: 'Good morning, see you at ten',
      timestamp: '2026-12-17T07:00:00+03:00',
    });
    assert.equal(ignored.status, 200);
    const ignoredBody = await ignored.json();
    assert.equal(ignoredBody.ignored, true);
    assert.equal(await prisma.smsMessage.count(), 0);

    const queued = await send({
      sender: 'CBE',
      message: 'CBE notice: a brand new kind of alert arrived.',
      timestamp: '2026-12-17T07:05:00+03:00',
    });
    assert.equal(queued.status, 202);
    const queuedBody = await queued.json();
    assert.equal(queuedBody.status, 'needs_review');
    assert.ok(queuedBody.messageId);
    const queuedRow = await prisma.smsMessage.findUniqueOrThrow({
      where: { id: queuedBody.messageId },
    });
    assert.equal(queuedRow.status, 'needs_review');

    await seedAccount('Telebirr', 100);
    const known = {
      sender: '127',
      message: telebirrPaidSms(7, 'Webhook Shop', '17/12/2026', '09:30 AM'),
      timestamp: '2026-12-17T09:30:00+03:00',
    };
    const created = await send(known);
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.amount, 7);
    assert.ok(createdBody.transactionId);

    const retried = await send(known);
    assert.equal(retried.status, 200);
    const retriedBody = await retried.json();
    assert.equal(retriedBody.duplicate, true);
    assert.equal(await prisma.transaction.count(), 1);
    const fresh = await prisma.account.findFirstOrThrow({ where: { short: 'Telebirr' } });
    assert.equal(fresh.balance, 93);
  } finally {
    if (previousKey === undefined) delete process.env.SMS_WEBHOOK_API_KEY;
    else process.env.SMS_WEBHOOK_API_KEY = previousKey;
  }
});

after(async () => {
  await prisma.$disconnect();
});
