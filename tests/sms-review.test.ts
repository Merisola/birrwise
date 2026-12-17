import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/lib/prisma';
import {
  approveSmsMessage,
  deleteSmsPattern,
  demoteSmsPattern,
  getSmsReviewDraft,
  ignoreSmsLikeThis,
  listSmsAudit,
  receiveSms,
  skipSmsMessage,
  SmsActionError,
  trustSmsPattern,
} from '../src/lib/smsMessage';
import {
  buildPatternSpec,
  parseSpec,
  serializeSpec,
} from '../src/lib/smsPatterns';
import {
  assertSmsTestDatabase,
  resetSmsTestDb,
  seedAccount,
  unknownSpendSms,
} from './sms-helpers';

assertSmsTestDatabase();

beforeEach(async () => {
  await resetSmsTestDb();
});

// ---------------------------------------------------------------------------
// Learning, confidence and per-transaction edits
// ---------------------------------------------------------------------------

test('a new expense format waits for review, promotes after 3 clean approvals, then auto-logs', async () => {
  await seedAccount('CBE', 1000);

  const sms1 = {
    sender: 'CBE',
    message: unknownSpendSms('Shop Alpha', 120.5, '20/11/2026', '09:30 AM'),
    timestamp: '2026-11-20T09:31:00+03:00',
  };
  const firstReceipt = await receiveSms(sms1);
  assert.equal(firstReceipt.status, 'processed');
  if (firstReceipt.status !== 'processed') return;
  assert.equal(firstReceipt.result.status, 'needs_review');

  const draft1 = await getSmsReviewDraft(firstReceipt.messageId);
  assert.equal(draft1.canLearn, true);
  assert.equal(draft1.learnDefault, true);
  assert.equal(draft1.pattern, null);
  assert.equal(draft1.draft.account, 'CBE');
  assert.equal(draft1.draft.date, '2026-11-20');
  assert.equal(draft1.draft.time, '09:31 AM');
  assert.equal(draft1.draft.amount, null);
  assert.deepEqual(draft1.similarPatterns, []);

  const approval1 = await approveSmsMessage(firstReceipt.messageId, {
    name: 'Shop spend',
    amount: 120.5,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    date: '2026-11-20',
    time: '09:30 AM',
    learn: true,
  });
  assert.equal(approval1.result.status, 'created');
  if (approval1.result.status !== 'created') return;
  assert.equal(approval1.result.transaction.category, 'Shopping');
  assert.equal(approval1.patternAction, 'created');
  assert.ok(approval1.patternId);
  assert.equal(approval1.cleanApproval, true);
  assert.equal(approval1.cleanApprovals, 1);
  assert.equal(approval1.promoted, false);
  const patternId = approval1.patternId!;

  let pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  assert.equal(pattern.status, 'review');
  assert.equal(pattern.origin, 'learned');
  assert.equal(pattern.version, 1);
  assert.equal(pattern.cleanApprovals, 1);
  const spec = parseSpec(pattern.spec);
  assert.equal(spec.category, 'Shopping');
  assert.equal(spec.type, 'expense');
  assert.equal(spec.account, 'CBE');
  assert.equal(spec.roles.m1, 'amount');
  assert.equal(spec.roles.d1, 'date');
  assert.equal(spec.roles.t1, 'time');
  assert.equal(
    await prisma.smsPatternVersion.count({ where: { patternId } }),
    1
  );

  // A matching message waits for review and is prefilled from the format.
  const sms2 = {
    sender: 'CBE',
    message: unknownSpendSms('Shop Alpha', 80, '21/11/2026', '10:15 AM'),
    timestamp: '2026-11-21T10:16:00+03:00',
  };
  const secondReceipt = await receiveSms(sms2);
  assert.equal(secondReceipt.status, 'processed');
  if (secondReceipt.status !== 'processed') return;
  assert.equal(secondReceipt.result.status, 'needs_review');
  if (secondReceipt.result.status !== 'needs_review') return;
  assert.equal(secondReceipt.result.patternId, patternId);

  const draft2 = await getSmsReviewDraft(secondReceipt.messageId);
  assert.equal(draft2.draft.amount, 80);
  assert.equal(draft2.draft.feeAmount, 0);
  assert.equal(draft2.draft.type, 'expense');
  assert.equal(draft2.draft.category, 'Shopping');
  assert.equal(draft2.draft.name, 'Shop spend');
  assert.equal(draft2.draft.date, '2026-11-21');
  assert.equal(draft2.draft.time, '10:15 AM');
  assert.equal(draft2.canLearn, true);
  assert.equal(draft2.learnDefault, false);
  assert.equal(draft2.pattern?.id, patternId);
  assert.equal(draft2.pattern?.cleanApprovals, 1);
  assert.equal(draft2.pattern?.autoPromotesAt, 3);

  // Category and name edits stay on this transaction and do not touch the format.
  const approval2 = await approveSmsMessage(secondReceipt.messageId, {
    name: 'Shop snack',
    amount: 80,
    type: 'expense',
    account: 'CBE',
    category: 'Food',
    date: '2026-11-21',
    time: '10:15 AM',
    patternId,
    learn: false,
  });
  assert.equal(approval2.result.status, 'created');
  if (approval2.result.status !== 'created') return;
  assert.equal(approval2.result.transaction.category, 'Food');
  assert.equal(approval2.patternAction, 'none');
  assert.equal(approval2.cleanApproval, true);
  assert.equal(approval2.cleanApprovals, 2);
  assert.equal(approval2.promoted, false);
  pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  const specAfterEdit = parseSpec(pattern.spec);
  assert.equal(specAfterEdit.category, 'Shopping');
  assert.equal(specAfterEdit.name, 'Shop spend');
  assert.equal(pattern.version, 1);
  assert.equal(pattern.cleanApprovals, 2);

  const sms3 = {
    sender: 'CBE',
    message: unknownSpendSms('Shop Alpha', 30, '22/11/2026', '11:15 AM'),
    timestamp: '2026-11-22T11:16:00+03:00',
  };
  const thirdReceipt = await receiveSms(sms3);
  assert.equal(thirdReceipt.status, 'processed');
  if (thirdReceipt.status !== 'processed') return;
  assert.equal(thirdReceipt.result.status, 'needs_review');
  const approval3 = await approveSmsMessage(thirdReceipt.messageId, {
    name: 'Shop spend',
    amount: 30,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    date: '2026-11-22',
    time: '11:15 AM',
    patternId,
    learn: true,
  });
  assert.equal(approval3.result.status, 'created');
  assert.equal(approval3.patternAction, 'none');
  assert.equal(approval3.cleanApproval, true);
  assert.equal(approval3.cleanApprovals, 3);
  assert.equal(approval3.promoted, true);
  pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  assert.equal(pattern.status, 'auto');
  assert.equal(pattern.cleanApprovals, 3);

  const promotedAudit = await prisma.smsAudit.findMany({
    where: { patternId, action: 'pattern_promoted' },
  });
  assert.equal(promotedAudit.length, 1);

  // The fourth matching message auto-logs without review.
  const sms4 = {
    sender: 'CBE',
    message: unknownSpendSms('Shop Alpha', 45, '23/11/2026', '12:15 PM'),
    timestamp: '2026-11-23T12:16:00+03:00',
  };
  const fourth = await receiveSms(sms4);
  assert.equal(fourth.status, 'processed');
  if (fourth.status !== 'processed') return;
  assert.equal(fourth.result.status, 'created');
  if (fourth.result.status !== 'created') return;
  assert.equal(fourth.result.transaction.amount, 45);
  assert.equal(fourth.result.transaction.name, 'Shop spend');
  assert.equal(fourth.result.transaction.category, 'Shopping');
  assert.equal(fourth.result.transaction.account.short, 'CBE');
  const fourthRow = await prisma.smsMessage.findUniqueOrThrow({
    where: { id: fourth.messageId },
  });
  assert.equal(fourthRow.status, 'created');
  assert.equal(fourthRow.patternId, patternId);
  assert.equal(fourthRow.processingNote, null);
  const fourthAudits = await prisma.smsAudit.findMany({
    where: { messageId: fourth.messageId },
  });
  assert.deepEqual(fourthAudits.map((a) => a.action).sort(), ['auto_logged', 'received']);

  const account = await prisma.account.findFirstOrThrow({ where: { short: 'CBE' } });
  assert.equal(Number(account.balance.toFixed(2)), 724.5);
});

test('editing a learned format via Learn records a new version and returns it to review', async () => {
  await seedAccount('CBE', 1000);
  const sms1 = {
    sender: 'CBE',
    message: unknownSpendSms('Alpha', 100, '20/11/2026', '09:30 AM'),
    timestamp: '2026-11-20T09:31:00+03:00',
  };
  const r1 = await receiveSms(sms1);
  assert.equal(r1.status, 'processed');
  if (r1.status !== 'processed') return;
  assert.equal(r1.result.status, 'needs_review');
  const a1 = await approveSmsMessage(r1.messageId, {
    name: 'Format One',
    amount: 100,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    date: '2026-11-20',
    time: '09:30 AM',
    learn: true,
  });
  assert.equal(a1.patternAction, 'created');
  const patternId = a1.patternId!;

  const sms2 = {
    sender: 'CBE',
    message: unknownSpendSms('Alpha', 50, '21/11/2026', '10:00 AM'),
    timestamp: '2026-11-21T10:01:00+03:00',
  };
  const r2 = await receiveSms(sms2);
  assert.equal(r2.status, 'processed');
  if (r2.status !== 'processed') return;
  assert.equal(r2.result.status, 'needs_review');
  const a2 = await approveSmsMessage(r2.messageId, {
    name: 'Format Updated',
    amount: 50,
    type: 'expense',
    account: 'CBE',
    category: 'Other',
    date: '2026-11-21',
    time: '10:00 AM',
    patternId,
    learn: true,
  });
  assert.equal(a2.result.status, 'created');
  if (a2.result.status !== 'created') return;
  assert.equal(a2.result.transaction.category, 'Other');
  assert.equal(a2.patternAction, 'updated');
  assert.equal(a2.cleanApproval, true);
  assert.equal(a2.cleanApprovals, 1);

  const pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  const spec = parseSpec(pattern.spec);
  assert.equal(pattern.version, 2);
  assert.equal(pattern.status, 'review');
  assert.equal(spec.name, 'Format Updated');
  // Category edit stays per transaction; the format keeps its original default.
  assert.equal(spec.category, 'Shopping');
  const versions = await prisma.smsPatternVersion.findMany({
    where: { patternId },
    orderBy: { version: 'asc' },
  });
  assert.deepEqual(versions.map((v) => v.version), [1, 2]);
  assert.notEqual(versions[0].spec, versions[1].spec);
  const updatedAudits = await prisma.smsAudit.findMany({
    where: { patternId, action: 'pattern_updated' },
  });
  assert.equal(updatedAudits.length, 1);
});

test('explicit widening changes only the differing word run and resets the format to review', async () => {
  await seedAccount('CBE', 1000);
  const smsA = {
    sender: 'CBE',
    message: unknownSpendSms('Alpha', 120.5, '20/11/2026', '09:30 AM'),
    timestamp: '2026-11-20T09:31:00+03:00',
  };
  const rA = await receiveSms(smsA);
  assert.equal(rA.status, 'processed');
  if (rA.status !== 'processed') return;
  assert.equal(rA.result.status, 'needs_review');
  const approvalA = await approveSmsMessage(rA.messageId, {
    name: 'Shop spend',
    amount: 120.5,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    date: '2026-11-20',
    time: '09:30 AM',
    learn: true,
  });
  assert.equal(approvalA.patternAction, 'created');
  const patternId = approvalA.patternId!;
  const trusted = await trustSmsPattern(patternId);
  assert.equal(trusted.status, 'auto');

  const smsB = {
    sender: 'CBE',
    message: unknownSpendSms('Beta', 75, '21/11/2026', '11:00 AM'),
    timestamp: '2026-11-21T11:01:00+03:00',
  };
  const rB = await receiveSms(smsB);
  assert.equal(rB.status, 'processed');
  if (rB.status !== 'processed') return;
  assert.equal(rB.result.status, 'needs_review');

  // No silent widening: the stored format is untouched until the user acts.
  const beforeWiden = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  const beforeSpec = parseSpec(beforeWiden.spec);
  assert.equal(beforeWiden.version, 1);
  assert.equal(beforeWiden.status, 'auto');
  assert.match(beforeSpec.template, /at Alpha on/);

  const draftB = await getSmsReviewDraft(rB.messageId);
  assert.equal(draftB.matchedPatterns.length, 0);
  assert.equal(draftB.similarPatterns.length, 1);
  assert.equal(draftB.similarPatterns[0].id, patternId);
  assert.equal(draftB.similarPatterns[0].wildcard, 'Beta');
  assert.equal(draftB.canLearn, true);
  assert.equal(draftB.learnDefault, true);

  const widened = await approveSmsMessage(rB.messageId, {
    name: 'Shop spend',
    amount: 75,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    date: '2026-11-21',
    time: '11:00 AM',
    widenPatternId: patternId,
  });
  assert.equal(widened.result.status, 'created');
  assert.equal(widened.patternId, patternId);
  assert.equal(widened.patternAction, 'widened');
  assert.equal(widened.cleanApproval, true);
  assert.equal(widened.cleanApprovals, 1);
  assert.equal(widened.promoted, false);

  const afterWiden = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  const widenedSpec = parseSpec(afterWiden.spec);
  assert.equal(afterWiden.version, 2);
  assert.equal(afterWiden.status, 'review');
  assert.equal(afterWiden.cleanApprovals, 1);
  assert.match(widenedSpec.template, /at \{\{w1\}\} on/);
  assert.doesNotMatch(widenedSpec.template, /Alpha/);
  assert.equal(widenedSpec.roles.w1, 'ignore');
  assert.equal(widenedSpec.roles.m1, 'amount');
  assert.equal(
    await prisma.smsPatternVersion.count({ where: { patternId } }),
    2
  );
  const widenedAudits = await prisma.smsAudit.findMany({
    where: { patternId, action: 'pattern_updated' },
  });
  assert.equal(widenedAudits.length, 1);
  assert.match(widenedAudits[0].detail || '', /Widened format/);

  // Future messages matching the widened format wait for review again.
  const smsC = {
    sender: 'CBE',
    message: unknownSpendSms('Gamma', 60, '22/11/2026', '12:00 PM'),
    timestamp: '2026-11-22T12:01:00+03:00',
  };
  const rC = await receiveSms(smsC);
  assert.equal(rC.status, 'processed');
  if (rC.status !== 'processed') return;
  assert.equal(rC.result.status, 'needs_review');
  if (rC.result.status !== 'needs_review') return;
  assert.equal(rC.result.patternId, patternId);
  const draftC = await getSmsReviewDraft(rC.messageId);
  assert.equal(draftC.draft.amount, 60);
  assert.equal(draftC.draft.name, 'Shop spend');
  assert.equal(draftC.matchedPatterns.length, 1);
  assert.equal(draftC.pattern?.version, 2);
  assert.equal(draftC.pattern?.status, 'review');
  assert.equal(await prisma.smsPattern.count(), 1);
});

test('learned income stays in review after 3 clean approvals until trusted, then auto-logs and can be demoted', async () => {
  await seedAccount('CBE', 1000);
  const incomeSms = (amount: number, date: string, time: string) =>
    `CBE alert: ETB ${amount.toFixed(2)} was received from Client Beta on ${date} at ${time}.`;

  const r1 = await receiveSms({
    sender: 'CBE',
    message: incomeSms(500, '20/11/2026', '10:15 AM'),
    timestamp: '2026-11-20T10:16:00+03:00',
  });
  assert.equal(r1.status, 'processed');
  if (r1.status !== 'processed') return;
  assert.equal(r1.result.status, 'needs_review');
  const a1 = await approveSmsMessage(r1.messageId, {
    name: 'Client payment',
    amount: 500,
    type: 'income',
    account: 'CBE',
    category: 'Income',
    date: '2026-11-20',
    time: '10:15 AM',
    learn: true,
  });
  assert.equal(a1.patternAction, 'created');
  assert.equal(a1.cleanApprovals, 1);
  assert.equal(a1.promoted, false);
  const patternId = a1.patternId!;
  let pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  assert.equal(pattern.status, 'review');
  assert.equal(parseSpec(pattern.spec).type, 'income');
  assert.equal(parseSpec(pattern.spec).roles.m1, 'amount');

  const r2 = await receiveSms({
    sender: 'CBE',
    message: incomeSms(150, '21/11/2026', '11:10 AM'),
    timestamp: '2026-11-21T11:11:00+03:00',
  });
  assert.equal(r2.status, 'processed');
  if (r2.status !== 'processed' || r2.result.status !== 'needs_review') {
    assert.fail('Income message should wait for review');
  }
  assert.equal(r2.result.patternId, patternId);
  const a2 = await approveSmsMessage(r2.messageId, {
    name: 'Client payment',
    amount: 150,
    type: 'income',
    account: 'CBE',
    category: 'Income',
    date: '2026-11-21',
    time: '11:10 AM',
    patternId,
    learn: true,
  });
  assert.equal(a2.cleanApprovals, 2);
  assert.equal(a2.promoted, false);

  const r3 = await receiveSms({
    sender: 'CBE',
    message: incomeSms(250, '22/11/2026', '12:05 PM'),
    timestamp: '2026-11-22T12:06:00+03:00',
  });
  assert.equal(r3.status, 'processed');
  if (r3.status !== 'processed' || r3.result.status !== 'needs_review') {
    assert.fail('Income message should wait for review');
  }
  const a3 = await approveSmsMessage(r3.messageId, {
    name: 'Client payment',
    amount: 250,
    type: 'income',
    account: 'CBE',
    category: 'Income',
    date: '2026-11-22',
    time: '12:05 PM',
    patternId,
    learn: true,
  });
  assert.equal(a3.cleanApprovals, 3);
  assert.equal(a3.promoted, false);
  pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  assert.equal(pattern.status, 'review');
  assert.equal(pattern.cleanApprovals, 3);

  // Even with 3 clean approvals, income still waits for review.
  const r4 = await receiveSms({
    sender: 'CBE',
    message: incomeSms(75, '23/11/2026', '01:05 PM'),
    timestamp: '2026-11-23T13:06:00+03:00',
  });
  assert.equal(r4.status, 'processed');
  if (r4.status !== 'processed' || r4.result.status !== 'needs_review') {
    assert.fail('Income format must not auto-promote');
  }
  assert.equal(r4.result.patternId, patternId);

  const trusted = await trustSmsPattern(patternId);
  assert.equal(trusted.status, 'auto');
  const trustAudit = await prisma.smsAudit.findMany({
    where: { patternId, action: 'pattern_trusted' },
  });
  assert.equal(trustAudit.length, 1);
  assert.equal(trustAudit[0].actor, 'owner');

  const r5 = await receiveSms({
    sender: 'CBE',
    message: incomeSms(90, '24/11/2026', '02:05 PM'),
    timestamp: '2026-11-24T14:06:00+03:00',
  });
  assert.equal(r5.status, 'processed');
  if (r5.status !== 'processed' || r5.result.status !== 'created') {
    assert.fail('Trusted income format should auto-log');
  }
  assert.equal(r5.result.transaction.amount, 90);
  assert.equal(r5.result.transaction.type, 'income');
  assert.equal(r5.result.transaction.category, 'Income');
  assert.equal(r5.result.transaction.account.short, 'CBE');
  const r5Row = await prisma.smsMessage.findUniqueOrThrow({ where: { id: r5.messageId } });
  assert.equal(r5Row.status, 'created');
  assert.equal(r5Row.patternId, patternId);
  const r5Audit = await prisma.smsAudit.findFirstOrThrow({
    where: { messageId: r5.messageId, action: 'auto_logged' },
  });
  assert.match(r5Audit.detail || '', /Client payment/);
  let account = await prisma.account.findFirstOrThrow({ where: { short: 'CBE' } });
  assert.equal(account.balance, 1990);

  const demoted = await demoteSmsPattern(patternId);
  assert.equal(demoted.status, 'review');
  assert.equal(demoted.cleanApprovals, 0);
  const demoteAudit = await prisma.smsAudit.findMany({
    where: { patternId, action: 'pattern_demoted' },
  });
  assert.equal(demoteAudit.length, 1);

  const r6 = await receiveSms({
    sender: 'CBE',
    message: incomeSms(40, '25/11/2026', '03:05 PM'),
    timestamp: '2026-11-25T15:06:00+03:00',
  });
  assert.equal(r6.status, 'processed');
  if (r6.status !== 'processed' || r6.result.status !== 'needs_review') {
    assert.fail('Demoted format should wait for review');
  }

  const versionsBeforeDelete = await prisma.smsPatternVersion.count({
    where: { patternId },
  });
  assert.equal(versionsBeforeDelete, 1);
  await deleteSmsPattern(patternId);
  assert.equal(await prisma.smsPattern.findUnique({ where: { id: patternId } }), null);
  assert.equal(
    await prisma.smsPatternVersion.count({ where: { patternId } }),
    0
  );
  const deleteAudit = await prisma.smsAudit.findMany({
    where: { patternId, action: 'pattern_deleted' },
  });
  assert.equal(deleteAudit.length, 1);

  account = await prisma.account.findFirstOrThrow({ where: { short: 'CBE' } });
  assert.equal(account.balance, 1990);
});

test('learned transfer fees are teachable roles, recorded as a separate row, and stay in review until trusted', async () => {
  const account = await seedAccount('CBE', 1000);
  const transferSms = (amount: number, fee: number, date: string, time: string) =>
    `CBE alert: ETB ${amount.toFixed(2)} transfer to Savings on ${date} at ${time}. Service fee ETB ${fee.toFixed(2)}.`;

  const r1 = await receiveSms({
    sender: 'CBE',
    message: transferSms(100, 5, '22/11/2026', '02:00 PM'),
    timestamp: '2026-11-22T14:01:00+03:00',
  });
  assert.equal(r1.status, 'processed');
  if (r1.status !== 'processed' || r1.result.status !== 'needs_review') {
    assert.fail('Unknown transfer format should wait for review');
  }
  const a1 = await approveSmsMessage(r1.messageId, {
    name: 'Transfer to Savings',
    amount: 100,
    type: 'transfer',
    account: 'CBE',
    category: 'Internal transfer',
    date: '2026-11-22',
    time: '02:00 PM',
    feeAmount: 5,
    transferDirection: 'out',
    learn: true,
  });
  assert.equal(a1.result.status, 'created');
  if (a1.result.status !== 'created') return;
  assert.equal(a1.result.transaction.type, 'transfer');
  assert.equal(a1.result.transaction.amount, 100);
  assert.ok(a1.result.feeTransactionId);
  assert.equal(a1.result.balanceBefore, 1000);
  assert.equal(a1.result.balanceAfter, 895);
  assert.equal(a1.patternAction, 'created');
  assert.equal(a1.cleanApproval, true);
  assert.equal(a1.cleanApprovals, 1);
  assert.equal(a1.promoted, false);
  const patternId = a1.patternId!;

  let pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  let spec = parseSpec(pattern.spec);
  assert.equal(spec.type, 'transfer');
  assert.equal(spec.transferDirection, 'out');
  assert.equal(spec.roles.m1, 'amount');
  assert.equal(spec.roles.m2, 'fee');
  assert.equal(spec.roles.d1, 'date');
  assert.equal(spec.roles.t1, 'time');
  assert.equal(pattern.status, 'review');

  let feeRow = await prisma.transaction.findUniqueOrThrow({
    where: { id: a1.result.feeTransactionId! },
  });
  assert.equal(feeRow.type, 'expense');
  assert.equal(feeRow.amount, 5);
  assert.equal(feeRow.accountId, account.id);
  assert.equal(await prisma.transaction.count(), 2);

  const r2 = await receiveSms({
    sender: 'CBE',
    message: transferSms(200, 10, '23/11/2026', '03:00 PM'),
    timestamp: '2026-11-23T15:01:00+03:00',
  });
  assert.equal(r2.status, 'processed');
  if (r2.status !== 'processed' || r2.result.status !== 'needs_review') {
    assert.fail('Transfer message should wait for review');
  }
  assert.equal(r2.result.patternId, patternId);
  const draft2 = await getSmsReviewDraft(r2.messageId);
  assert.equal(draft2.draft.amount, 200);
  assert.equal(draft2.draft.feeAmount, 10);
  assert.equal(draft2.draft.type, 'transfer');
  assert.equal(draft2.draft.transferDirection, 'out');
  assert.equal(draft2.draft.account, 'CBE');
  assert.equal(draft2.draft.name, 'Transfer to Savings');
  assert.equal(draft2.pattern?.status, 'review');
  assert.equal(draft2.pattern?.cleanApprovals, 1);
  assert.equal(draft2.learnDefault, false);

  const a2 = await approveSmsMessage(r2.messageId, {
    name: 'Transfer to Savings',
    amount: 200,
    type: 'transfer',
    account: 'CBE',
    category: 'Internal transfer',
    date: '2026-11-23',
    time: '03:00 PM',
    feeAmount: 10,
    transferDirection: 'out',
    patternId,
    learn: false,
  });
  assert.equal(a2.cleanApproval, true);
  assert.equal(a2.cleanApprovals, 2);

  const r3 = await receiveSms({
    sender: 'CBE',
    message: transferSms(300, 15, '24/11/2026', '04:00 PM'),
    timestamp: '2026-11-24T16:01:00+03:00',
  });
  assert.equal(r3.status, 'processed');
  if (r3.status !== 'processed' || r3.result.status !== 'needs_review') {
    assert.fail('Transfer message should wait for review');
  }
  const a3 = await approveSmsMessage(r3.messageId, {
    name: 'Transfer to Savings',
    amount: 300,
    type: 'transfer',
    account: 'CBE',
    category: 'Internal transfer',
    date: '2026-11-24',
    time: '04:00 PM',
    feeAmount: 15,
    transferDirection: 'out',
    patternId,
    learn: false,
  });
  assert.equal(a3.cleanApprovals, 3);
  assert.equal(a3.promoted, false);
  pattern = await prisma.smsPattern.findUniqueOrThrow({ where: { id: patternId } });
  assert.equal(pattern.status, 'review');
  assert.equal(pattern.cleanApprovals, 3);
  assert.equal(await prisma.transaction.count(), 6);
  let fresh = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(fresh.balance, 370);

  const r4 = await receiveSms({
    sender: 'CBE',
    message: transferSms(50, 2, '25/11/2026', '05:00 PM'),
    timestamp: '2026-11-25T17:01:00+03:00',
  });
  assert.equal(r4.status, 'processed');
  if (r4.status !== 'processed' || r4.result.status !== 'needs_review') {
    assert.fail('Transfer format must stay in review until trusted');
  }

  await trustSmsPattern(patternId);
  const r5 = await receiveSms({
    sender: 'CBE',
    message: transferSms(40, 4, '26/11/2026', '06:00 PM'),
    timestamp: '2026-11-26T18:01:00+03:00',
  });
  assert.equal(r5.status, 'processed');
  if (r5.status !== 'processed' || r5.result.status !== 'created') {
    assert.fail('Trusted transfer format should auto-log');
  }
  assert.equal(r5.result.transaction.type, 'transfer');
  assert.equal(r5.result.transaction.amount, 40);
  assert.equal(r5.result.transaction.transferDirection, 'out');
  assert.ok(r5.result.feeTransactionId);
  feeRow = await prisma.transaction.findUniqueOrThrow({
    where: { id: r5.result.feeTransactionId! },
  });
  assert.equal(feeRow.amount, 4);
  assert.equal(feeRow.type, 'expense');
  assert.equal(await prisma.transaction.count(), 8);
  fresh = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(fresh.balance, 326);
  const r5Row = await prisma.smsMessage.findUniqueOrThrow({ where: { id: r5.messageId } });
  assert.equal(r5Row.status, 'created');
  assert.equal(r5Row.patternId, patternId);
});

// ---------------------------------------------------------------------------
// Skip, ignore patterns and ambiguity/invalid formats
// ---------------------------------------------------------------------------

test('skipping a message is distinct from ignoring every message like it; future matches are logged as ignored', async () => {
  await seedAccount('CBE', 1000);

  const smsA = {
    sender: 'CBE',
    message: unknownSpendSms('Kiosk One', 15, '24/11/2026', '08:00 AM'),
    timestamp: '2026-11-24T08:01:00+03:00',
  };
  const rA = await receiveSms(smsA);
  assert.equal(rA.status, 'processed');
  if (rA.status !== 'processed' || rA.result.status !== 'needs_review') {
    assert.fail('Message A should wait for review');
  }
  await skipSmsMessage(rA.messageId);
  const storedA = await prisma.smsMessage.findUniqueOrThrow({ where: { id: rA.messageId } });
  assert.equal(storedA.status, 'skipped');
  assert.ok(storedA.decidedAt);
  assert.match(storedA.processingNote || '', /Skipped/i);
  const skipAudit = await prisma.smsAudit.findMany({
    where: { messageId: rA.messageId, action: 'skipped' },
  });
  assert.equal(skipAudit.length, 1);
  assert.equal(skipAudit[0].actor, 'owner');
  await assert.rejects(() => skipSmsMessage(rA.messageId), SmsActionError);
  await assert.rejects(
    () =>
      approveSmsMessage(rA.messageId, {
        name: 'Nope',
        amount: 1,
        type: 'expense',
        account: 'CBE',
      }),
    SmsActionError
  );
  assert.equal(await prisma.transaction.count(), 0);

  const smsB = {
    sender: 'CBE',
    message: unknownSpendSms('Kiosk Two', 25, '25/11/2026', '08:00 AM'),
    timestamp: '2026-11-25T08:01:00+03:00',
  };
  const rB = await receiveSms(smsB);
  assert.equal(rB.status, 'processed');
  if (rB.status !== 'processed' || rB.result.status !== 'needs_review') {
    assert.fail('Message B should wait for review');
  }
  const ignored = await ignoreSmsLikeThis(rB.messageId);
  assert.equal(ignored.ok, true);
  assert.ok(ignored.patternId);
  assert.equal(await prisma.smsPattern.count({ where: { status: 'ignore' } }), 1);
  const ignorePattern = await prisma.smsPattern.findUniqueOrThrow({
    where: { id: ignored.patternId },
  });
  assert.equal(ignorePattern.status, 'ignore');
  assert.equal(ignorePattern.origin, 'learned');
  const storedB = await prisma.smsMessage.findUniqueOrThrow({ where: { id: rB.messageId } });
  assert.equal(storedB.status, 'ignored');
  assert.equal(storedB.patternId, ignored.patternId);
  const patternCreated = await prisma.smsAudit.findMany({
    where: { patternId: ignored.patternId, action: 'pattern_created' },
  });
  assert.equal(patternCreated.length, 1);
  assert.equal(patternCreated[0].actor, 'owner');

  const smsC = {
    sender: 'CBE',
    message: unknownSpendSms('Kiosk Two', 35, '26/11/2026', '08:00 AM'),
    timestamp: '2026-11-26T08:01:00+03:00',
  };
  const rC = await receiveSms(smsC);
  assert.equal(rC.status, 'processed');
  if (rC.status !== 'processed') return;
  assert.equal(rC.result.status, 'ignored');
  if (rC.result.status === 'ignored') {
    assert.equal(rC.result.patternId, ignored.patternId);
  }
  const storedC = await prisma.smsMessage.findUniqueOrThrow({ where: { id: rC.messageId } });
  assert.equal(storedC.status, 'ignored');
  assert.equal(storedC.patternId, ignored.patternId);
  assert.ok(storedC.decidedAt);
  assert.match(storedC.processingNote || '', /ignore/i);
  const ignoreAudit = await prisma.smsAudit.findFirstOrThrow({
    where: { messageId: rC.messageId, action: 'ignored' },
  });
  assert.equal(ignoreAudit.actor, 'system');
  assert.equal(await prisma.transaction.count(), 0);

  // Different wording does not match the ignore format.
  const smsD = {
    sender: 'CBE',
    message: unknownSpendSms('Kiosk Three', 40, '26/11/2026', '09:00 AM'),
    timestamp: '2026-11-26T09:01:00+03:00',
  };
  const rD = await receiveSms(smsD);
  assert.equal(rD.status, 'processed');
  if (rD.status !== 'processed') return;
  assert.equal(rD.result.status, 'needs_review');
  assert.equal(await prisma.transaction.count(), 0);
});

test('static promotional wording can be ignored and later copies are stored as ignored', async () => {
  const body = 'CBE branches will be closed on Sunday for system maintenance.';
  const first = await receiveSms({
    sender: 'CBE',
    message: body,
    timestamp: '2026-12-01T08:00:00+03:00',
  });
  assert.equal(first.status, 'processed');
  if (first.status !== 'processed' || first.result.status !== 'needs_review') {
    assert.fail('Promo message should wait for review');
  }
  const result = await ignoreSmsLikeThis(first.messageId);
  const pattern = await prisma.smsPattern.findUniqueOrThrow({
    where: { id: result.patternId },
  });
  const spec = parseSpec(pattern.spec);
  assert.equal(spec.template, body);
  assert.deepEqual(spec.roles, {});

  const second = await receiveSms({
    sender: 'CBE',
    message: body,
    timestamp: '2026-12-02T08:00:00+03:00',
  });
  assert.equal(second.status, 'processed');
  if (second.status !== 'processed') return;
  assert.equal(second.result.status, 'ignored');
  if (second.result.status === 'ignored') {
    assert.equal(second.result.patternId, result.patternId);
  }
  const stored = await prisma.smsMessage.findUniqueOrThrow({ where: { id: second.messageId } });
  assert.equal(stored.status, 'ignored');
  assert.equal(stored.patternId, result.patternId);
});

test('messages matching several saved formats wait for review instead of guessing', async () => {
  await seedAccount('CBE', 1000);
  const sample = unknownSpendSms('Duplicate Shop', 50, '27/11/2026', '09:00 AM');
  const spec = buildPatternSpec({
    message: sample,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    name: 'Dup One',
  });
  assert.equal(spec.roles.m1, 'amount');
  for (const name of ['Dup One', 'Dup Two']) {
    await prisma.smsPattern.create({
      data: {
        source: 'CBE',
        name,
        spec: serializeSpec({ ...spec, name }),
        status: 'auto',
        origin: 'learned',
        version: 1,
        cleanApprovals: 3,
      },
    });
  }
  const receipt = await receiveSms({
    sender: 'CBE',
    message: sample,
    timestamp: '2026-11-27T09:01:00+03:00',
  });
  assert.equal(receipt.status, 'processed');
  if (receipt.status !== 'processed') return;
  assert.equal(receipt.result.status, 'needs_review');
  if (receipt.result.status === 'needs_review') {
    assert.match(receipt.result.message, /more than one saved format/i);
  }
  const stored = await prisma.smsMessage.findUniqueOrThrow({ where: { id: receipt.messageId } });
  assert.equal(stored.status, 'needs_review');
  assert.equal(stored.patternId, null);
  assert.match(stored.processingNote || '', /more than one saved format/i);
  assert.equal(await prisma.transaction.count(), 0);
  const audit = await prisma.smsAudit.findFirstOrThrow({
    where: { messageId: receipt.messageId, action: 'needs_review' },
  });
  assert.equal(audit.actor, 'system');

  const draft = await getSmsReviewDraft(receipt.messageId);
  assert.equal(draft.matchedPatterns.length, 2);
  assert.equal(draft.pattern, null);
  assert.equal(draft.canLearn, false);
  assert.equal(draft.learnDefault, false);
});

test('saved formats that extract invalid fields send the message to review with validation errors', async () => {
  await seedAccount('CBE', 1000);
  const zeroMessage = unknownSpendSms('Zero Shop', 0, '27/11/2026', '09:00 AM');
  const spec = buildPatternSpec({
    message: zeroMessage,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    name: 'Zero format',
  });
  const pattern = await prisma.smsPattern.create({
    data: {
      source: 'CBE',
      name: 'Zero format',
      spec: serializeSpec(spec),
      status: 'auto',
      origin: 'learned',
      version: 1,
      cleanApprovals: 3,
    },
  });
  const receipt = await receiveSms({
    sender: 'CBE',
    message: zeroMessage,
    timestamp: '2026-11-27T09:01:00+03:00',
  });
  assert.equal(receipt.status, 'processed');
  if (receipt.status !== 'processed') return;
  assert.equal(receipt.result.status, 'needs_review');
  if (receipt.result.status === 'needs_review') {
    assert.equal(receipt.result.patternId, pattern.id);
    assert.match(receipt.result.message, /matched, but/i);
  }
  const stored = await prisma.smsMessage.findUniqueOrThrow({ where: { id: receipt.messageId } });
  assert.equal(stored.status, 'needs_review');
  assert.equal(stored.patternId, pattern.id);
  assert.match(stored.processingNote || '', /above zero/i);
  assert.equal(await prisma.transaction.count(), 0);

  const draft = await getSmsReviewDraft(receipt.messageId);
  assert.equal(draft.pattern?.status, 'auto');
  assert.equal(draft.draft.amount, null);
  assert.ok((draft.extractionErrors || []).some((e) => /above zero/i.test(e)));
});

// ---------------------------------------------------------------------------
// Audit history
// ---------------------------------------------------------------------------

test('audit history lists message and format actions with actor and detail', async () => {
  await seedAccount('CBE', 1000);
  const receipt = await receiveSms({
    sender: 'CBE',
    message: unknownSpendSms('Audit Shop', 20, '28/11/2026', '09:00 AM'),
    timestamp: '2026-11-28T09:01:00+03:00',
  });
  assert.equal(receipt.status, 'processed');
  if (receipt.status !== 'processed') return;
  assert.equal(receipt.result.status, 'needs_review');
  const approved = await approveSmsMessage(receipt.messageId, {
    name: 'Audit Shop',
    amount: 20,
    type: 'expense',
    account: 'CBE',
    category: 'Shopping',
    date: '2026-11-28',
    time: '09:00 AM',
    learn: true,
  });
  assert.equal(approved.patternAction, 'created');
  const patternId = approved.patternId!;
  await trustSmsPattern(patternId);
  await demoteSmsPattern(patternId);
  await deleteSmsPattern(patternId);

  const entries = await listSmsAudit(200);
  const actions = new Set(entries.map((e) => e.action));
  for (const expected of [
    'received',
    'needs_review',
    'approved',
    'pattern_created',
    'pattern_clean_approval',
    'pattern_trusted',
    'pattern_demoted',
    'pattern_deleted',
  ]) {
    assert.ok(actions.has(expected), `missing audit action ${expected}`);
  }
  const approvedEntry = entries.find((e) => e.action === 'approved');
  assert.ok(approvedEntry);
  assert.equal(approvedEntry.actor, 'owner');
  assert.equal(approvedEntry.messageId, receipt.messageId);
  assert.ok(approvedEntry.detail);
  assert.ok(entries.every((e) => !Number.isNaN(Date.parse(e.createdAt))));
  const limited = await listSmsAudit(3);
  assert.equal(limited.length, 3);
});

after(async () => {
  await prisma.$disconnect();
});
