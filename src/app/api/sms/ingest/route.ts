import { NextRequest, NextResponse } from 'next/server';
import { ingestSms } from '@/lib/smsIngest';
import { receiveSms } from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

const MAX_MESSAGE_LEN = 5000;
const MAX_SENDER_LEN = 200;

/**
 * Manual SMS recovery ("Add a missed SMS").
 *
 * Unlike the webhook (X-API-Key), this route is protected by the app session
 * cookie via middleware. Preview uses the built-in parser without writing
 * anything; confirming goes through the same storage, filtering, format
 * learning and review pipeline as the live webhook.
 */
export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Body must be a JSON object.' }, { status: 400 });
  }

  const { sender, message, timestamp, preview } = body as Record<string, unknown>;

  if (typeof sender !== 'string' || !sender.trim()) {
    return NextResponse.json({ error: 'Missing or invalid "sender".' }, { status: 400 });
  }
  if (sender.length > MAX_SENDER_LEN) {
    return NextResponse.json({ error: '"sender" is too long.' }, { status: 400 });
  }
  if (typeof message !== 'string' || !message.trim()) {
    return NextResponse.json({ error: 'Missing or invalid "message".' }, { status: 400 });
  }
  if (message.length > MAX_MESSAGE_LEN) {
    return NextResponse.json({ error: '"message" is too long.' }, { status: 400 });
  }
  const timestampStr =
    typeof timestamp === 'string' && timestamp.trim()
      ? timestamp.trim()
      : new Date().toISOString();
  const payload = { sender: sender.trim(), message: message.trim(), timestamp: timestampStr };

  if (preview === true) {
    const result = await ingestSms(payload, { preview: true, source: 'manual' });
    switch (result.status) {
      case 'invalid_timestamp':
        return NextResponse.json({ error: result.message }, { status: 400 });
      case 'unparseable':
        return NextResponse.json({ error: result.message }, { status: 422 });
      case 'preview':
        return NextResponse.json({ ok: true, preview: result.preview });
      default:
        return NextResponse.json({ error: 'Could not preview this SMS.' }, { status: 400 });
    }
  }

  const receipt = await receiveSms(payload, { source: 'manual', actor: 'owner' });
  if (receipt.status === 'ignored') {
    return NextResponse.json(
      {
        ok: true,
        ignored: true,
        message: 'Sender is not CBE, BOA or Telebirr; nothing was stored.',
      },
      { status: 200 }
    );
  }
  if (receipt.status === 'already_received') {
    return NextResponse.json(
      {
        ok: true,
        duplicate: true,
        messageId: receipt.messageId,
        status: receipt.messageStatus,
        message: 'This SMS was already received.',
      },
      { status: 200 }
    );
  }

  const { result, messageId } = receipt;
  switch (result.status) {
    case 'created':
      return NextResponse.json(
        {
          ok: true,
          messageId,
          created: result.transaction,
          balanceBefore: result.balanceBefore,
          balanceAfter: result.balanceAfter,
          ...(result.smsBalance !== undefined ? { smsBalance: result.smsBalance } : {}),
        },
        { status: 201 }
      );
    case 'duplicate':
      return NextResponse.json(
        { ok: true, messageId, duplicate: true, message: 'This SMS is already in your ledger.' },
        { status: 200 }
      );
    case 'needs_review':
      return NextResponse.json(
        {
          ok: true,
          messageId,
          queued: true,
          status: 'needs_review',
          message: result.message,
          ...(result.patternId ? { patternId: result.patternId } : {}),
        },
        { status: 202 }
      );
    case 'ignored':
      return NextResponse.json(
        {
          ok: true,
          messageId,
          status: 'ignored',
          ignored: true,
          ignoredByFormat: true,
          message: result.message,
          ...(result.patternId ? { patternId: result.patternId } : {}),
        },
        { status: 200 }
      );
  }
}
