import { createHash } from 'node:crypto';
import { Prisma, SmsPattern } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ingestSms, SmsIngestPayload, SmsOverride } from '@/lib/smsIngest';
import { detectSmsSource } from '@/lib/smsSource';
import {
  blankMessage,
  canWiden,
  defaultRoles,
  extractFields,
  Extraction,
  matchPattern,
  parseSpec,
  PatternFieldRole,
  PatternSpec,
  renderName,
  serializeSpec,
  templateKey,
  widenPattern,
} from '@/lib/smsPatterns';
import { SmsSource } from '@/types';

export class SmsActionError extends Error {}

export type SmsReceiveSource = 'webhook' | 'manual' | 'import';

export interface ReceiveSmsOptions {
  source?: SmsReceiveSource;
  actor?: string;
}

type IngestFinished = Extract<
  Awaited<ReturnType<typeof ingestSms>>,
  { status: 'created' | 'duplicate' }
>;

export type SmsOutcome =
  | IngestFinished
  | { status: 'needs_review'; message: string; patternId?: string }
  | { status: 'ignored'; message: string; patternId?: string };

export type SmsReceipt =
  | { status: 'ignored' }
  | { status: 'already_received'; messageId: string; messageStatus: string }
  | { status: 'processed'; messageId: string; result: SmsOutcome };

/** Identity of a delivery, not proof that two similar SMSes are one transaction.
 * The original timestamp distinguishes otherwise identical bank messages.
 * Forwarders must retain it when retrying a delivery.
 */
export function smsDeliveryKey(payload: SmsIngestPayload): string {
  return createHash('sha256')
    .update(JSON.stringify([payload.sender, payload.message, payload.timestamp]))
    .digest('hex');
}

async function audit(entry: {
  messageId?: string;
  patternId?: string;
  action: string;
  actor: string;
  detail?: string;
}) {
  await prisma.smsAudit.create({
    data: {
      messageId: entry.messageId ?? null,
      patternId: entry.patternId ?? null,
      action: entry.action,
      actor: entry.actor,
      detail: entry.detail ?? null,
    },
  });
}

async function updateMessage(
  id: string,
  from: string | string[],
  data: Prisma.SmsMessageUpdateManyMutationInput
): Promise<boolean> {
  const res = await prisma.smsMessage.updateMany({
    where: { id, status: Array.isArray(from) ? { in: from } : from },
    data,
  });
  return res.count > 0;
}

interface ActiveMatch {
  pattern: SmsPattern;
  spec: PatternSpec;
  groups: Record<string, string>;
  extraction: Extraction;
}

function safeParseSpec(pattern: SmsPattern): PatternSpec | null {
  try {
    return parseSpec(pattern.spec);
  } catch {
    return null;
  }
}

function isIgnoredByPattern(patterns: SmsPattern[], message: string): SmsPattern | null {
  for (const pattern of patterns) {
    if (pattern.status !== 'ignore') continue;
    const spec = safeParseSpec(pattern);
    if (spec && matchPattern(spec, message)) return pattern;
  }
  return null;
}

function matchActivePatterns(patterns: SmsPattern[], message: string): ActiveMatch[] {
  const matches: ActiveMatch[] = [];
  for (const pattern of patterns) {
    if (pattern.status !== 'review' && pattern.status !== 'auto') continue;
    const spec = safeParseSpec(pattern);
    if (!spec) continue;
    const matched = matchPattern(spec, message);
    if (!matched) continue;
    matches.push({
      pattern,
      spec,
      groups: matched.groups,
      extraction: extractFields(spec, matched.groups),
    });
  }
  return matches;
}

function overrideFromPattern(
  spec: PatternSpec,
  groups: Record<string, string>,
  ex: Extraction
): SmsOverride {
  return {
    name: renderName(spec.name, groups) || spec.name || 'SMS transaction',
    amount: ex.amount ?? 0,
    type: spec.type,
    account: spec.account,
    category: spec.category,
    date: ex.date,
    time: ex.time,
    feeAmount: ex.feeAmount > 0 ? ex.feeAmount : undefined,
    transferDirection: spec.transferDirection,
    externalRef: ex.ref ?? null,
  };
}

function actorForSource(options: ReceiveSmsOptions): string {
  if (options.actor) return options.actor;
  if (options.source === 'import') return 'import';
  if (options.source === 'manual') return 'owner';
  return 'webhook';
}

function systemActorForSource(options: ReceiveSmsOptions): string {
  return options.source === 'import' ? 'import' : 'system';
}

/** Store before parsing; a successful response is only possible after this write. */
export async function receiveSms(
  payload: SmsIngestPayload,
  options: ReceiveSmsOptions = {}
): Promise<SmsReceipt> {
  const source = detectSmsSource(payload.sender, payload.message);
  // Nothing from other senders is written, not even the message text.
  if (!source) {
    return { status: 'ignored' };
  }

  const deliveryKey = smsDeliveryKey(payload);
  const record = await prisma.smsMessage.upsert({
    where: { deliveryKey },
    create: { deliveryKey, ...payload },
    update: { deliveryCount: { increment: 1 } },
  });

  if (record.status !== 'received') {
    return {
      status: 'already_received' as const,
      messageId: record.id,
      messageStatus: record.status,
    };
  }

  const stored: SmsIngestPayload = {
    sender: record.sender,
    message: record.message,
    timestamp: record.timestamp,
  };
  const sourceOption = options.source || 'webhook';
  const actor = actorForSource(options);
  const systemActor = systemActorForSource(options);

  await audit({
    messageId: record.id,
    action: 'received',
    actor,
    detail: `Stored via ${sourceOption}`,
  });

  const patterns = await prisma.smsPattern.findMany({ where: { source } });

  // 1. Formats the user chose to skip: message is still stored, as ignored.
  const ignoredBy = isIgnoredByPattern(patterns, stored.message);
  if (ignoredBy) {
    const note = 'Matches a format you chose to ignore.';
    const updated = await updateMessage(record.id, 'received', {
      status: 'ignored',
      patternId: ignoredBy.id,
      decidedAt: new Date(),
      processingNote: note,
    });
    if (updated) {
      await audit({
        messageId: record.id,
        patternId: ignoredBy.id,
        action: 'ignored',
        actor: systemActor,
        detail: `Matched ignore format "${ignoredBy.name}"`,
      });
    }
    return {
      status: 'processed',
      messageId: record.id,
      result: { status: 'ignored', message: note, patternId: ignoredBy.id },
    };
  }

  // 2. Saved (learned or overridden built-in) formats.
  const matches = matchActivePatterns(patterns, stored.message);
  if (matches.length > 1) {
    const note = 'Matches more than one saved format; needs your review.';
    await updateMessage(record.id, 'received', {
      status: 'needs_review',
      patternId: null,
      processingNote: note,
    });
    await audit({
      messageId: record.id,
      action: 'needs_review',
      actor: systemActor,
      detail: note,
    });
    return {
      status: 'processed',
      messageId: record.id,
      result: { status: 'needs_review', message: note },
    };
  }

  if (matches.length === 1) {
    const match = matches[0];
    const { pattern, spec, groups, extraction } = match;

    if (extraction.errors.length > 0) {
      const note = `Saved format "${pattern.name}" matched, but: ${extraction.errors.join(' ')}`;
      await updateMessage(record.id, 'received', {
        status: 'needs_review',
        patternId: pattern.id,
        processingNote: note,
      });
      await audit({
        messageId: record.id,
        patternId: pattern.id,
        action: 'needs_review',
        actor: systemActor,
        detail: note,
      });
      return {
        status: 'processed',
        messageId: record.id,
        result: { status: 'needs_review', message: note, patternId: pattern.id },
      };
    }

    if (pattern.status === 'review') {
      const note = `Matches saved format "${pattern.name}"; waiting for your approval.`;
      await updateMessage(record.id, 'received', {
        status: 'needs_review',
        patternId: pattern.id,
        processingNote: note,
      });
      await audit({
        messageId: record.id,
        patternId: pattern.id,
        action: 'needs_review',
        actor: systemActor,
        detail: `Matched review format "${pattern.name}" v${pattern.version}`,
      });
      return {
        status: 'processed',
        messageId: record.id,
        result: { status: 'needs_review', message: note, patternId: pattern.id },
      };
    }

    // Trusted / graduated format: log it without asking.
    const override = overrideFromPattern(spec, groups, extraction);
    const result = await ingestSms(stored, {
      override,
      source: sourceOption,
      smsMessageId: record.id,
    });
    if (result.status === 'created') {
      await updateMessage(record.id, ['received', 'duplicate'], {
        status: 'created',
        transactionId: result.transaction.id,
        patternId: pattern.id,
        decidedAt: new Date(),
        processingNote: result.similarWarning ?? null,
      });
      await audit({
        messageId: record.id,
        patternId: pattern.id,
        action: 'auto_logged',
        actor: systemActor,
        detail: `Format "${pattern.name}" v${pattern.version} → transaction ${result.transaction.id}${
          result.similarWarning ? ` · Warning: ${result.similarWarning}` : ''
        }`,
      });
      return { status: 'processed', messageId: record.id, result };
    }
    if (result.status === 'duplicate') {
      await updateMessage(record.id, 'received', {
        status: 'duplicate',
        patternId: pattern.id,
        decidedAt: new Date(),
        processingNote: 'Matching transaction already exists.',
      });
      await audit({
        messageId: record.id,
        patternId: pattern.id,
        action: 'duplicate',
        actor: systemActor,
        detail: `Format "${pattern.name}" matched an existing transaction`,
      });
      return { status: 'processed', messageId: record.id, result };
    }
    const note = 'message' in result ? result.message : 'Could not log this message.';
    await updateMessage(record.id, 'received', {
      status: 'needs_review',
      patternId: pattern.id,
      processingNote: note,
    });
    await audit({
      messageId: record.id,
      patternId: pattern.id,
      action: 'needs_review',
      actor: systemActor,
      detail: note,
    });
    return {
      status: 'processed',
      messageId: record.id,
      result: { status: 'needs_review', message: note, patternId: pattern.id },
    };
  }

  // 3. Built-in verified formats. Preview first: duplicates and parse errors
  //    do not touch balances.
  const preview = await ingestSms(stored, { preview: true, source: sourceOption });
  if (preview.status === 'invalid_timestamp' || preview.status === 'unparseable') {
    await updateMessage(record.id, 'received', {
      status: 'needs_review',
      processingNote: preview.message,
    });
    await audit({
      messageId: record.id,
      action: 'needs_review',
      actor: systemActor,
      detail: preview.message,
    });
    return {
      status: 'processed',
      messageId: record.id,
      result: { status: 'needs_review', message: preview.message },
    };
  }
  if (preview.status !== 'preview') {
    throw new Error('Unexpected SMS preview result');
  }
  const formatLabel = preview.preview.formatId ? ` (${preview.preview.formatId})` : '';

  if (preview.preview.duplicate) {
    const note = 'Matching transaction already exists.';
    await updateMessage(record.id, 'received', {
      status: 'duplicate',
      decidedAt: new Date(),
      processingNote: note,
    });
    await audit({
      messageId: record.id,
      action: 'duplicate',
      actor: systemActor,
      detail: `Built-in format${formatLabel} matched an existing transaction`,
    });
    return {
      status: 'processed',
      messageId: record.id,
      result: { status: 'duplicate' },
    };
  }

  const result = await ingestSms(stored, {
    source: sourceOption,
    smsMessageId: record.id,
  });
  if (result.status === 'created') {
    await updateMessage(record.id, ['received', 'duplicate'], {
      status: 'created',
      transactionId: result.transaction.id,
      decidedAt: new Date(),
      processingNote: result.similarWarning ?? null,
    });
    await audit({
      messageId: record.id,
      action: 'auto_logged',
      actor: systemActor,
      detail: `Built-in format${formatLabel} → transaction ${result.transaction.id}${
        result.similarWarning ? ` · Warning: ${result.similarWarning}` : ''
      }`,
    });
    return { status: 'processed', messageId: record.id, result };
  }
  if (result.status === 'duplicate') {
    await updateMessage(record.id, 'received', {
      status: 'duplicate',
      decidedAt: new Date(),
      processingNote: 'Matching transaction already exists.',
    });
    await audit({
      messageId: record.id,
      action: 'duplicate',
      actor: systemActor,
      detail: `Built-in format${formatLabel} matched an existing transaction`,
    });
    return { status: 'processed', messageId: record.id, result };
  }
  const note = 'message' in result ? result.message : 'Could not log this message.';
  await updateMessage(record.id, 'received', {
    status: 'needs_review',
    processingNote: note,
  });
  await audit({
    messageId: record.id,
    action: 'needs_review',
    actor: systemActor,
    detail: note,
  });
  return {
    status: 'processed',
    messageId: record.id,
    result: { status: 'needs_review', message: note },
  };
}

// ---------------------------------------------------------------------------
// Review inbox actions
// ---------------------------------------------------------------------------

export interface ApproveSmsInput {
  name: string;
  amount: number;
  type: 'income' | 'expense' | 'transfer';
  account: string;
  category?: string;
  date?: string;
  time?: string;
  note?: string;
  feeAmount?: number;
  transferDirection?: 'in' | 'out';
  externalRef?: string | null;
  /** Teach or update the saved format from this message. */
  learn?: boolean;
  /** Format matched by the message, when one exists. */
  patternId?: string | null;
  /** Explicitly widen this existing format to cover the message's differing words. */
  widenPatternId?: string | null;
  /** Role corrections for the format's blanks (principal vs fee, etc.). */
  roles?: Record<string, PatternFieldRole>;
  /** Name for the saved format (defaults to the transaction name). */
  patternName?: string;
}

/**
 * Roles for a message's blanks, adjusted so the blank that holds the confirmed
 * amount is the principal and the blank holding the fee is the fee. Balance
 * blanks are never re-used as the amount.
 */
function rolesForMessage(
  message: string,
  input: { amount?: number | null; feeAmount?: number | null },
  baseRoles?: Record<string, PatternFieldRole>
): Record<string, PatternFieldRole> {
  const { template, slots } = blankMessage(message);
  const roles: Record<string, PatternFieldRole> = baseRoles
    ? { ...baseRoles }
    : { ...defaultRoles(template) };
  const moneySlots = Object.keys(slots).filter((s) => s.startsWith('m') && s in roles);
  if (moneySlots.length === 0) return roles;
  const valueOf = (slot: string) => Number(slots[slot].replace(/,/g, ''));
  const fee = input.feeAmount && input.feeAmount > 0 ? input.feeAmount : 0;
  const amount =
    input.amount !== undefined && input.amount !== null && Number.isFinite(input.amount)
      ? input.amount
      : null;

  if (fee > 0) {
    const feeSlot =
      moneySlots.find(
        (s) =>
          roles[s] !== 'amount' &&
          roles[s] !== 'balance' &&
          Math.abs(valueOf(s) - fee) < 0.005
      ) || moneySlots.find((s) => Math.abs(valueOf(s) - fee) < 0.005);
    if (feeSlot) roles[feeSlot] = 'fee';
  }
  if (amount !== null) {
    const amountSlot =
      moneySlots.find(
        (s) =>
          roles[s] !== 'balance' &&
          roles[s] !== 'fee' &&
          Math.abs(valueOf(s) - amount) < 0.005
      ) || moneySlots.find((s) => roles[s] !== 'balance' && Math.abs(valueOf(s) - amount) < 0.005);
    if (amountSlot) {
      for (const s of moneySlots) {
        if (s !== amountSlot && roles[s] === 'amount') roles[s] = 'ignore';
      }
      roles[amountSlot] = 'amount';
    }
  }
  return roles;
}

function transferDirectionFor(
  type: 'income' | 'expense' | 'transfer',
  input: 'in' | 'out' | undefined,
  existing?: 'in' | 'out'
): 'in' | 'out' | undefined {
  if (type !== 'transfer') return undefined;
  return input ?? existing;
}

function sameSpec(a: PatternSpec, b: PatternSpec): boolean {
  if (
    a.template !== b.template ||
    a.type !== b.type ||
    a.account !== b.account ||
    a.category !== b.category ||
    a.name !== b.name ||
    (a.transferDirection ?? null) !== (b.transferDirection ?? null)
  ) {
    return false;
  }
  const keysA = Object.keys(a.roles).sort();
  const keysB = Object.keys(b.roles).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && a.roles[k] === b.roles[k]);
}

function rolesHaveAmount(roles: Record<string, PatternFieldRole>): boolean {
  return Object.values(roles).includes('amount');
}

function learnedSpecFromMessage(message: string, input: ApproveSmsInput): PatternSpec {
  const { template } = blankMessage(message);
  const roles = rolesForMessage(message, input, {
    ...defaultRoles(template),
    ...(input.roles || {}),
  });
  const direction = transferDirectionFor(
    input.type,
    input.transferDirection,
    undefined
  );
  return {
    template,
    roles,
    type: input.type,
    account: input.account,
    category: input.category || 'Uncategorized',
    name: input.patternName?.trim() || input.name.trim(),
    ...(direction ? { transferDirection: direction } : {}),
  };
}

function updatedSpecFromExisting(
  existing: PatternSpec,
  message: string,
  input: ApproveSmsInput
): PatternSpec {
  const roles = rolesForMessage(message, input, {
    ...existing.roles,
    ...(input.roles || {}),
  });
  const direction = transferDirectionFor(
    input.type,
    input.transferDirection,
    existing.transferDirection
  );
  const next: PatternSpec = {
    ...existing,
    roles,
    type: input.type,
    account: input.account,
    // Category edits stay per transaction; the format keeps its default category.
    category: existing.category,
    name: input.patternName?.trim() || input.name.trim(),
  };
  delete next.transferDirection;
  if (direction) next.transferDirection = direction;
  return next;
}

function widenedSpecFromExisting(
  existing: PatternSpec,
  widenedTemplateSpec: PatternSpec,
  message: string,
  input: ApproveSmsInput
): PatternSpec {
  const roles = rolesForMessage(message, input, {
    ...widenedTemplateSpec.roles,
    ...(input.roles || {}),
  });
  const direction = transferDirectionFor(
    input.type,
    input.transferDirection,
    existing.transferDirection
  );
  const next: PatternSpec = {
    ...existing,
    template: widenedTemplateSpec.template,
    roles,
    type: input.type,
    account: input.account,
    category: existing.category,
    name: input.patternName?.trim() || existing.name,
  };
  delete next.transferDirection;
  if (direction) next.transferDirection = direction;
  return next;
}

function cleanApprovalCheck(
  spec: PatternSpec,
  message: string,
  input: ApproveSmsInput
): boolean {
  const matched = matchPattern(spec, message);
  if (!matched) return false;
  const ex = extractFields(spec, matched.groups);
  if (ex.errors.length > 0 || ex.amount === null) return false;
  if (spec.type !== input.type) return false;
  if (spec.account.trim().toLowerCase() !== input.account.trim().toLowerCase()) {
    return false;
  }
  if (Math.abs(ex.amount - input.amount) > 0.005) return false;
  if (Math.abs((ex.feeAmount || 0) - (input.feeAmount || 0)) > 0.005) return false;
  if (spec.type === 'transfer') {
    if ((spec.transferDirection || null) !== (input.transferDirection || null)) {
      return false;
    }
  }
  if (ex.date && input.date && ex.date !== input.date.slice(0, 10)) return false;
  if (ex.time && input.time) {
    if (ex.time.trim().toUpperCase() !== input.time.trim().toUpperCase()) return false;
  }
  // Name and category are per-transaction choices and do not make an approval
  // "dirty" — the format's defaults stay unchanged unless Learn is checked.
  return true;
}

async function writePatternVersion(patternId: string, version: number, spec: string) {
  await prisma.smsPatternVersion.create({
    data: { patternId, version, spec },
  });
}

async function updatePatternRecord(
  existing: SmsPattern,
  newSpec: PatternSpec,
  opts: { resetToReview: boolean; auditDetail: string; actor: string }
): Promise<SmsPattern> {
  const version = existing.version + 1;
  const isBuiltin = existing.origin === 'builtin';
  const status = opts.resetToReview && !isBuiltin ? 'review' : existing.status;
  const cleanApprovals = opts.resetToReview && !isBuiltin ? 0 : existing.cleanApprovals;
  const updated = await prisma.smsPattern.update({
    where: { id: existing.id },
    data: {
      spec: serializeSpec(newSpec),
      version,
      status,
      cleanApprovals,
    },
  });
  await writePatternVersion(existing.id, version, serializeSpec(newSpec));
  await audit({
    patternId: existing.id,
    action: 'pattern_updated',
    actor: opts.actor,
    detail: `${opts.auditDetail} (v${existing.version} → v${version})`,
  });
  return updated;
}

export interface ApproveSmsResult {
  messageId: string;
  result: IngestFinished;
  patternId: string | null;
  patternAction: 'none' | 'created' | 'updated' | 'widened';
  cleanApproval: boolean;
  cleanApprovals: number;
  promoted: boolean;
}

export async function approveSmsMessage(
  messageId: string,
  input: ApproveSmsInput,
  actor = 'owner'
): Promise<ApproveSmsResult> {
  const message = await prisma.smsMessage.findUnique({ where: { id: messageId } });
  if (!message) throw new SmsActionError('Message not found.');
  if (message.status !== 'needs_review') {
    throw new SmsActionError(
      message.status === 'created'
        ? 'This message is already in the ledger.'
        : `This message is ${message.status.replace('_', ' ')} and cannot be approved.`
    );
  }
  if (!input || typeof input.name !== 'string' || !input.name.trim()) {
    throw new SmsActionError('Give the transaction a name.');
  }
  if (!Number.isFinite(Number(input.amount)) || Number(input.amount) <= 0) {
    throw new SmsActionError('The amount must be above zero.');
  }
  if (!['income', 'expense', 'transfer'].includes(input.type)) {
    throw new SmsActionError('Choose income, expense or transfer.');
  }
  if (typeof input.account !== 'string' || !input.account.trim()) {
    throw new SmsActionError('Choose an account.');
  }
  const feeAmount =
    input.feeAmount !== undefined && Number.isFinite(Number(input.feeAmount))
      ? Math.max(0, Number(input.feeAmount))
      : 0;
  const amount = Number(input.amount);
  const normalizedInput: ApproveSmsInput = {
    ...input,
    name: input.name.trim(),
    amount,
    feeAmount,
    account: input.account.trim(),
    category: input.category?.trim() || 'Uncategorized',
    externalRef: input.externalRef ? input.externalRef.trim() : null,
    transferDirection:
      input.type === 'transfer'
        ? input.transferDirection === 'in' || input.transferDirection === 'out'
          ? input.transferDirection
          : 'out'
        : undefined,
  };

  const source = detectSmsSource(message.sender, message.message) as SmsSource;
  const payload: SmsIngestPayload = {
    sender: message.sender,
    message: message.message,
    timestamp: message.timestamp,
  };

  let patternRow: SmsPattern | null = input.patternId
    ? await prisma.smsPattern.findUnique({ where: { id: input.patternId } })
    : null;
  if (patternRow && (patternRow.source !== source || patternRow.status === 'ignore')) {
    patternRow = null;
  }
  let patternAction: ApproveSmsResult['patternAction'] = 'none';
  let patternId: string | null = patternRow?.id ?? null;

  // --- Explicit widening -------------------------------------------------
  if (input.widenPatternId) {
    const base = await prisma.smsPattern.findUnique({ where: { id: input.widenPatternId } });
    if (!base || base.status === 'ignore') {
      throw new SmsActionError('The format to widen was not found.');
    }
    const baseSpec = safeParseSpec(base);
    if (!baseSpec) throw new SmsActionError('That format could not be read.');
    const widened = widenPattern(baseSpec, message.message);
    if (!widened) {
      throw new SmsActionError('This message cannot be widened from that format.');
    }
    const newSpec = widenedSpecFromExisting(
      baseSpec,
      widened.spec,
      message.message,
      normalizedInput
    );
    if (!rolesHaveAmount(newSpec.roles)) {
      throw new SmsActionError('The widened format needs an amount field.');
    }
    patternRow = await updatePatternRecord(base, newSpec, {
      resetToReview: true,
      auditDetail: `Widened format to accept "${widened.wildcard}"`,
      actor,
    });
    patternId = patternRow.id;
    patternAction = 'widened';
  } else if (normalizedInput.learn) {
    if (patternRow) {
      const existingSpec = safeParseSpec(patternRow);
      if (!existingSpec) throw new SmsActionError('That format could not be read.');
      const newSpec = updatedSpecFromExisting(
        existingSpec,
        message.message,
        normalizedInput
      );
      if (!rolesHaveAmount(newSpec.roles)) {
        throw new SmsActionError('The format needs an amount field.');
      }
      if (!sameSpec(existingSpec, newSpec)) {
        patternRow = await updatePatternRecord(patternRow, newSpec, {
          resetToReview: true,
          auditDetail: `Updated defaults/roles for "${newSpec.name}"`,
          actor,
        });
        patternAction = 'updated';
      }
    } else {
      const newSpec = learnedSpecFromMessage(message.message, normalizedInput);
      if (!rolesHaveAmount(newSpec.roles)) {
        throw new SmsActionError(
          'This message contains no amount to learn a format from. Uncheck Learn to add it just this once.'
        );
      }
      // Reuse an existing format with the same wording instead of duplicating it.
      const siblings = await prisma.smsPattern.findMany({ where: { source } });
      const key = templateKey(newSpec);
      const existing = siblings.find((p) => {
        if (p.status === 'ignore') return false;
        const spec = safeParseSpec(p);
        return spec ? templateKey(spec) === key : false;
      });
      if (existing) {
        patternRow = await updateExistingSibling(existing, newSpec, actor);
        patternId = patternRow.id;
        patternAction = patternRow.version === existing.version ? 'none' : 'updated';
      } else {
        const created = await prisma.smsPattern.create({
          data: {
            source,
            name: newSpec.name,
            spec: serializeSpec(newSpec),
            status: 'review',
            origin: 'learned',
            version: 1,
            cleanApprovals: 0,
          },
        });
        await writePatternVersion(created.id, 1, created.spec);
        await audit({
          patternId: created.id,
          action: 'pattern_created',
          actor,
          detail: `Learned new format "${newSpec.name}" from a message`,
        });
        patternRow = created;
        patternId = created.id;
        patternAction = 'created';
      }
    }
  }

  // --- Write the transaction using the confirmed values ------------------
  const override: SmsOverride = {
    name: normalizedInput.name,
    amount: normalizedInput.amount,
    type: normalizedInput.type,
    account: normalizedInput.account,
    category: normalizedInput.category,
    date: normalizedInput.date,
    time: normalizedInput.time,
    note: normalizedInput.note,
    feeAmount: feeAmount > 0 ? feeAmount : undefined,
    transferDirection: normalizedInput.transferDirection,
    externalRef: normalizedInput.externalRef ?? null,
  };
  const result = await ingestSms(payload, {
    override,
    source: 'review',
    smsMessageId: message.id,
  });
  if (result.status === 'invalid_timestamp' || result.status === 'unparseable' || result.status === 'preview') {
    throw new SmsActionError(
      'message' in result ? result.message : 'Could not log this message.'
    );
  }

  if (result.status === 'duplicate') {
    await updateMessage(message.id, 'needs_review', {
      status: 'duplicate',
      patternId,
      decidedAt: new Date(),
      processingNote: 'Matching transaction already exists.',
    });
    await audit({
      messageId: message.id,
      patternId: patternId ?? undefined,
      action: 'approved',
      actor,
      detail: `Duplicate — matching transaction already exists${patternId ? ` (format ${patternId})` : ''}`,
    });
    return {
      messageId: message.id,
      result,
      patternId,
      patternAction,
      cleanApproval: false,
      cleanApprovals: patternRow?.cleanApprovals ?? 0,
      promoted: false,
    };
  }

  await updateMessage(message.id, 'needs_review', {
    status: 'created',
    transactionId: result.transaction.id,
    patternId,
    decidedAt: new Date(),
    processingNote: null,
  });
  await audit({
    messageId: message.id,
    patternId: patternId ?? undefined,
    action: 'approved',
    actor,
    detail: `Approved → transaction ${result.transaction.id}${
      patternAction !== 'none' ? `; format ${patternAction}` : ''
    }${result.similarWarning ? ` · Warning: ${result.similarWarning}` : ''}`,
  });

  // --- Clean-approval counting & promotion -------------------------------
  let clean = false;
  let cleanApprovals = patternRow?.cleanApprovals ?? 0;
  let promoted = false;
  if (patternRow) {
    const currentSpec = safeParseSpec(patternRow) || parseSpec(patternRow.spec);
    clean = cleanApprovalCheck(currentSpec, message.message, normalizedInput);
    if (clean && patternRow.origin === 'learned') {
      cleanApprovals = patternRow.cleanApprovals + 1;
      const promote =
        patternRow.status === 'review' &&
        currentSpec.type === 'expense' &&
        cleanApprovals >= 3;
      await prisma.smsPattern.update({
        where: { id: patternRow.id },
        data: {
          cleanApprovals,
          ...(promote ? { status: 'auto' } : {}),
        },
      });
      await audit({
        patternId: patternRow.id,
        action: 'pattern_clean_approval',
        actor,
        detail: `Clean approval ${cleanApprovals} of 3 for "${
          patternRow.name
        }"${promote ? ' — now auto-logging' : ''}`,
      });
      if (promote) {
        promoted = true;
        await audit({
          patternId: patternRow.id,
          action: 'pattern_promoted',
          actor: 'system',
          detail: `Expense format "${patternRow.name}" will log matching messages automatically`,
        });
      }
    }
  }

  return {
    messageId: message.id,
    result,
    patternId,
    patternAction,
    cleanApproval: clean,
    cleanApprovals,
    promoted,
  };
}

/** Update used when an identical template already exists. */
async function updateExistingSibling(
  existing: SmsPattern,
  newSpec: PatternSpec,
  actor: string
): Promise<SmsPattern> {
  const existingSpec = safeParseSpec(existing);
  if (existingSpec && sameSpec(existingSpec, newSpec)) return existing;
  const merged: PatternSpec = {
    ...newSpec,
    // Preserve per-format default category when it already had one.
    category: existingSpec?.category || newSpec.category,
  };
  return updatePatternRecord(existing, merged, {
    resetToReview: true,
    auditDetail: `Updated defaults/roles for "${merged.name}"`,
    actor,
  });
}

// ---------------------------------------------------------------------------
// Skip / ignore this message or every message like it
// ---------------------------------------------------------------------------

export async function skipSmsMessage(messageId: string, actor = 'owner') {
  const message = await prisma.smsMessage.findUnique({ where: { id: messageId } });
  if (!message) throw new SmsActionError('Message not found.');
  if (message.status !== 'needs_review') {
    throw new SmsActionError('Only messages waiting for review can be skipped.');
  }
  await prisma.smsMessage.update({
    where: { id: messageId },
    data: {
      status: 'skipped',
      decidedAt: new Date(),
      processingNote: 'Skipped; not added to the ledger.',
    },
  });
  await audit({
    messageId,
    action: 'skipped',
    actor,
    detail: 'Skipped from the review inbox',
  });
  return { ok: true };
}

export async function ignoreSmsLikeThis(messageId: string, actor = 'owner') {
  const message = await prisma.smsMessage.findUnique({ where: { id: messageId } });
  if (!message) throw new SmsActionError('Message not found.');
  if (message.status !== 'needs_review' && message.status !== 'skipped') {
    throw new SmsActionError('Only messages waiting for review can be ignored.');
  }
  const source = detectSmsSource(message.sender, message.message);
  if (!source) throw new SmsActionError('Unknown message source.');
  const { template } = blankMessage(message.message);
  const key = templateKey({ template });
  const siblings = await prisma.smsPattern.findMany({ where: { source, status: 'ignore' } });
  let ignorePattern = siblings.find((p) => {
    const spec = safeParseSpec(p);
    return spec ? templateKey(spec) === key : false;
  });
  if (!ignorePattern) {
    const spec: PatternSpec = {
      template,
      roles: {},
      type: 'expense',
      account: source,
      category: '',
      name: `Ignored: ${message.message.slice(0, 48)}`,
    };
    ignorePattern = await prisma.smsPattern.create({
      data: {
        source,
        name: spec.name,
        spec: serializeSpec(spec),
        status: 'ignore',
        origin: 'learned',
        version: 1,
        cleanApprovals: 0,
      },
    });
    await writePatternVersion(ignorePattern.id, 1, ignorePattern.spec);
    await audit({
      patternId: ignorePattern.id,
      action: 'pattern_created',
      actor,
      detail: 'Created an ignore format from "Skip messages like this"',
    });
  }
  await prisma.smsMessage.update({
    where: { id: messageId },
    data: {
      status: 'ignored',
      patternId: ignorePattern.id,
      decidedAt: new Date(),
      processingNote: 'Ignored; future messages of this format will also be ignored.',
    },
  });
  await audit({
    messageId,
    patternId: ignorePattern.id,
    action: 'ignored',
    actor,
    detail: `Ignored this message and messages like it (format ${ignorePattern.id})`,
  });
  return { ok: true, patternId: ignorePattern.id };
}

// ---------------------------------------------------------------------------
// Saved formats
// ---------------------------------------------------------------------------

export interface SmsPatternView {
  id: string;
  source: string;
  name: string;
  status: string;
  origin: string;
  builtinId: string | null;
  version: number;
  cleanApprovals: number;
  spec: PatternSpec;
  createdAt: string;
  updatedAt: string;
}

function patternView(p: SmsPattern): SmsPatternView {
  return {
    id: p.id,
    source: p.source,
    name: p.name,
    status: p.status,
    origin: p.origin,
    builtinId: p.builtinId,
    version: p.version,
    cleanApprovals: p.cleanApprovals,
    spec: parseSpec(p.spec),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export async function listSmsPatterns(): Promise<SmsPatternView[]> {
  const rows = await prisma.smsPattern.findMany({ orderBy: { createdAt: 'desc' } });
  return rows.map(patternView);
}

export async function trustSmsPattern(id: string, actor = 'owner'): Promise<SmsPatternView> {
  const existing = await prisma.smsPattern.findUnique({ where: { id } });
  if (!existing) throw new SmsActionError('Format not found.');
  if (existing.status === 'ignore') throw new SmsActionError('Ignored formats cannot be trusted.');
  const updated = await prisma.smsPattern.update({
    where: { id },
    data: { status: 'auto' },
  });
  await audit({
    patternId: id,
    action: 'pattern_trusted',
    actor,
    detail: `Trusted "${existing.name}" — matching messages log automatically`,
  });
  return patternView(updated);
}

export async function demoteSmsPattern(id: string, actor = 'owner'): Promise<SmsPatternView> {
  const existing = await prisma.smsPattern.findUnique({ where: { id } });
  if (!existing) throw new SmsActionError('Format not found.');
  if (existing.status === 'ignore') throw new SmsActionError('Ignored formats cannot be edited here.');
  const updated = await prisma.smsPattern.update({
    where: { id },
    data: { status: 'review', cleanApprovals: 0 },
  });
  await audit({
    patternId: id,
    action: 'pattern_demoted',
    actor,
    detail: `Moved "${existing.name}" back to review for correction`,
  });
  return patternView(updated);
}

export async function deleteSmsPattern(id: string, actor = 'owner') {
  const existing = await prisma.smsPattern.findUnique({ where: { id } });
  if (!existing) throw new SmsActionError('Format not found.');
  await audit({
    patternId: id,
    action: 'pattern_deleted',
    actor,
    detail: `Deleted ${existing.status === 'ignore' ? 'ignore ' : ''}format "${existing.name}"`,
  });
  await prisma.smsPatternVersion.deleteMany({ where: { patternId: id } });
  await prisma.smsPattern.delete({ where: { id } });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Review draft for the modal
// ---------------------------------------------------------------------------

function timestampFallback(raw: string): { date: string; time: string } {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?/.exec(raw.trim());
  if (iso) {
    const date = `${iso[1]}-${iso[2]}-${iso[3]}`;
    if (!iso[4]) return { date, time: '12:00 PM' };
    const h24 = Number(iso[4]);
    const ampm = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return { date, time: `${String(h12).padStart(2, '0')}:${iso[5]} ${ampm}` };
  }
  const bank = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})(?:\s+(\d{1,2}):(\d{2})\s*(AM|PM))?/i.exec(
    raw.trim()
  );
  if (bank) {
    const date = `${bank[3]}-${bank[2].padStart(2, '0')}-${bank[1].padStart(2, '0')}`;
    const time = bank[4] ? `${bank[4].padStart(2, '0')}:${bank[5]} ${bank[6].toUpperCase()}` : '12:00 PM';
    return { date, time };
  }
  return { date: today, time: '12:00 PM' };
}

function accountForSource(source: SmsSource): string {
  return source;
}

export async function getSmsReviewDraft(messageId: string) {
  const message = await prisma.smsMessage.findUnique({ where: { id: messageId } });
  if (!message) throw new SmsActionError('Message not found.');
  const source = (detectSmsSource(message.sender, message.message) || 'CBE') as SmsSource;
  const sourcePatterns = await prisma.smsPattern.findMany({
    where: { source },
    orderBy: { createdAt: 'asc' },
  });
  const matches = matchActivePatterns(sourcePatterns, message.message);
  const similarPatterns: Array<{
    id: string;
    name: string;
    version: number;
    wildcard: string;
  }> = [];
  for (const p of sourcePatterns) {
    if (p.status !== 'review' && p.status !== 'auto') continue;
    const spec = safeParseSpec(p);
    if (!spec) continue;
    if (!canWiden(spec, message.message)) continue;
    const widened = widenPattern(spec, message.message);
    if (widened) {
      similarPatterns.push({
        id: p.id,
        name: p.name,
        version: p.version,
        wildcard: widened.wildcard,
      });
    }
  }

  const fallback = timestampFallback(message.timestamp);
  const blank = blankMessage(message.message);
  const canLearnNew = Object.values(defaultRoles(blank.template)).includes('amount');

  let draft = {
    name: 'SMS transaction',
    amount: null as number | null,
    type: 'expense' as 'income' | 'expense' | 'transfer',
    account: accountForSource(source),
    category: 'Uncategorized',
    date: fallback.date,
    time: fallback.time,
    feeAmount: 0,
    transferDirection: null as 'in' | 'out' | null,
    note: '',
    externalRef: '',
  };
  let formatId: string | undefined;
  let smsBalance: number | undefined;
  let balanceMismatch: { expected: number; stated: number } | undefined;
  let similarWarning: string | undefined;
  let canLearn = canLearnNew;
  let learnDefault = canLearnNew;
  let matchedPattern: SmsPattern | null = null;

  if (matches.length === 1) {
    const match = matches[0];
    matchedPattern = match.pattern;
    const ex = match.extraction;
    const spec = match.spec;
    const fallbackOverride = overrideFromPattern(spec, match.groups, ex);
    draft = {
      name: fallbackOverride.name,
      amount: ex.amount ?? null,
      type: spec.type,
      account: spec.account || accountForSource(source),
      category: spec.category || 'Uncategorized',
      date: ex.date || fallback.date,
      time: ex.time || fallback.time,
      feeAmount: ex.feeAmount || 0,
      transferDirection: spec.transferDirection || null,
      note: '',
      externalRef: ex.ref || '',
    };
    if (ex.balance !== undefined) smsBalance = ex.balance;
    canLearn = true;
    learnDefault = false;
  } else if (matches.length === 0) {
    const preview = await ingestSms(
      { sender: message.sender, message: message.message, timestamp: message.timestamp },
      { preview: true }
    );
    if (preview.status === 'preview') {
      draft = {
        name: preview.preview.name,
        amount: preview.preview.amount,
        type: preview.preview.type,
        account: preview.preview.account.short,
        category: preview.preview.category,
        date: preview.preview.date,
        time: preview.preview.time,
        feeAmount: preview.preview.feeAmount || 0,
        transferDirection: preview.preview.transferDirection || null,
        note: '',
        externalRef: '',
      };
      formatId = preview.preview.formatId;
      smsBalance = preview.preview.smsBalance;
      balanceMismatch = preview.preview.balanceMismatch;
      similarWarning = preview.preview.similarWarning;
      // Built-in formats already auto-log; only teach when not built-in.
      canLearn = !formatId && canLearnNew;
      learnDefault = canLearn;
    }
  } else {
    // Ambiguous: more than one saved format matches. Show the first match's
    // defaults but let the user decide without crediting either format.
    const match = matches[0];
    const ex = match.extraction;
    const spec = match.spec;
    const fallbackOverride = overrideFromPattern(spec, match.groups, ex);
    draft = {
      name: fallbackOverride.name,
      amount: ex.amount ?? null,
      type: spec.type,
      account: spec.account || accountForSource(source),
      category: spec.category || 'Uncategorized',
      date: ex.date || fallback.date,
      time: ex.time || fallback.time,
      feeAmount: ex.feeAmount || 0,
      transferDirection: spec.transferDirection || null,
      note: '',
      externalRef: ex.ref || '',
    };
    canLearn = false;
    learnDefault = false;
  }

  return {
    message: {
      id: message.id,
      sender: message.sender,
      message: message.message,
      timestamp: message.timestamp,
      source,
      status: message.status,
      processingNote: message.processingNote,
      receivedAt: message.createdAt.toISOString(),
      deliveryCount: message.deliveryCount,
    },
    draft,
    pattern: matchedPattern
      ? {
          id: matchedPattern.id,
          name: matchedPattern.name,
          version: matchedPattern.version,
          status: matchedPattern.status,
          origin: matchedPattern.origin,
          cleanApprovals: matchedPattern.cleanApprovals,
          type: safeParseSpec(matchedPattern)?.type || 'expense',
          autoPromotesAt:
            matchedPattern.origin === 'learned' &&
            safeParseSpec(matchedPattern)?.type === 'expense'
              ? 3
              : undefined,
        }
      : null,
    matchedPatterns: matches.map((m) => ({
      id: m.pattern.id,
      name: m.pattern.name,
      status: m.pattern.status,
      version: m.pattern.version,
    })),
    similarPatterns,
    canLearn,
    learnDefault,
    ...(formatId ? { formatId } : {}),
    ...(smsBalance !== undefined ? { smsBalance } : {}),
    ...(balanceMismatch ? { balanceMismatch } : {}),
    ...(similarWarning ? { similarWarning } : {}),
    ...(matches.some((m) => m.extraction.errors.length > 0)
      ? { extractionErrors: matches.flatMap((m) => m.extraction.errors) }
      : {}),
  };
}

export async function listSmsAudit(limit = 200) {
  const rows = await prisma.smsAudit.findMany({
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(1, limit), 500),
  });
  return rows.map((r) => ({
    id: r.id,
    messageId: r.messageId,
    patternId: r.patternId,
    action: r.action,
    actor: r.actor,
    detail: r.detail,
    createdAt: r.createdAt.toISOString(),
  }));
}
