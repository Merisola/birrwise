import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/prisma';
import { receiveSms, smsDeliveryKey } from '../src/lib/smsMessage';
import { detectSmsSource } from '../src/lib/smsSource';

// Run only against the dedicated test database described in README.md.
if (!process.env.DATABASE_URL?.includes('birrwise-sms-test')) {
  throw new Error('SMS tests require a dedicated birrwise-sms-test database');
}

test('delivery identity retains timestamp and raw content', () => {
  const sms = { sender: '127', message: 'Hello', timestamp: '123' };
  assert.equal(smsDeliveryKey(sms), smsDeliveryKey({ ...sms }));
  assert.notEqual(smsDeliveryKey(sms), smsDeliveryKey({ ...sms, timestamp: '124' }));
  assert.notEqual(smsDeliveryKey(sms), smsDeliveryKey({ ...sms, message: 'Hello ' }));
});

test('unreadable messages and invalid timestamps survive retries', async () => {
  const sms = { sender: '127', message: `Unrecognised ${randomUUID()}`, timestamp: 'invalid' };
  const first = await receiveSms(sms);
  assert.equal(first.status, 'processed');
  const second = await receiveSms(sms);
  assert.equal(second.status, 'already_received');
  const stored = await prisma.smsMessage.findUniqueOrThrow({ where: { deliveryKey: smsDeliveryKey(sms) } });
  assert.equal(stored.status, 'needs_review');
  assert.equal(stored.message, sms.message);
  assert.equal(stored.deliveryCount, 2);
  assert.match(stored.processingNote || '', /timestamp/i);
});

test('known format is logged once and the original delivery is retained', async () => {
  const account = await prisma.account.upsert({
    where: { short: 'Telebirr' },
    create: { name: 'Telebirr', short: 'Telebirr', type: 'Mobile wallet', balance: 100, icon: 'T' },
    update: {},
  });
  const sms = { sender: '127', message: `You have paid ETB 7.00 to ${randomUUID()} on 16/11/2026 08:15 AM.`, timestamp: '2026-11-16T08:15:00+03:00' };
  const first = await receiveSms(sms);
  assert.equal(first.status, 'processed');
  if (first.status !== 'processed' || first.result.status !== 'created') assert.fail('Expected transaction');
  const second = await receiveSms(sms);
  assert.equal(second.status, 'already_received');
  const stored = await prisma.smsMessage.findUniqueOrThrow({ where: { deliveryKey: smsDeliveryKey(sms) } });
  assert.equal(stored.transactionId, first.result.transaction.id);
  assert.equal(stored.status, 'created');
  assert.equal((await prisma.transaction.findUniqueOrThrow({ where: { id: stored.transactionId! } })).accountId, account.id);
});

test('only CBE, BOA and Telebirr are recognised as sources', () => {
  const cases: Array<[string, string, string | null]> = [
    ['127', 'Anything', 'Telebirr'],
    ['Telebirr', 'Anything', 'Telebirr'],
    ['900', 'Your telebirr balance is low', 'Telebirr'],
    ['CBE', 'Anything', 'CBE'],
    ['900', 'Dear X A debit transaction. Thanks for Banking with CBE. https://mbreciept.cbe.com.et/v2-abc', 'CBE'],
    ['900', 'From Commercial Bank of Ethiopia', 'CBE'],
    ['BOA', 'Anything', 'BOA'],
    ['900', 'Dear X, Bank of Abyssinia. Receipt: https://cs.bankofabyssinia.com/slip/?trx=FT1', 'BOA'],
    ['+251911234567', 'Good morning, see you at 10', null],
    ['+251911234567', 'Your code is 123456', null],
    ['Mom', 'Call me when you are free', null],
  ];
  for (const [sender, message, expected] of cases) {
    assert.equal(detectSmsSource(sender, message), expected, `${sender}: ${message}`);
  }
});

test('a personal text is discarded and never written', async () => {
  const marker = randomUUID();
  const sms = { sender: '+251911234567', message: `Good morning ${marker}`, timestamp: '2026-12-17T07:00:00+03:00' };
  const receipt = await receiveSms(sms);
  assert.equal(receipt.status, 'ignored');
  assert.equal(await prisma.smsMessage.count({ where: { message: { contains: marker } } }), 0);
  assert.equal(await prisma.transaction.count({ where: { note: { contains: marker } } }), 0);
});

test('a bank message with unrecognised wording is kept, not dropped', async () => {
  const marker = randomUUID();
  const sms = { sender: 'CBE', message: `New kind of alert ${marker}`, timestamp: '2026-12-17T07:00:00+03:00' };
  const receipt = await receiveSms(sms);
  assert.equal(receipt.status, 'processed');
  const stored = await prisma.smsMessage.findUniqueOrThrow({ where: { deliveryKey: smsDeliveryKey(sms) } });
  assert.equal(stored.status, 'needs_review');
  assert.equal(stored.message, sms.message);
});

test.after(async () => { await prisma.$disconnect(); });
