import { NextRequest, NextResponse } from 'next/server';
import { approveSmsMessage, SmsActionError } from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  try {
    const outcome = await approveSmsMessage(
      params.id,
      body as Parameters<typeof approveSmsMessage>[1],
      'owner'
    );
    const created = outcome.result.status === 'created' ? outcome.result : null;
    return NextResponse.json({
      ok: true,
      messageId: outcome.messageId,
      status: outcome.result.status,
      transaction: created ? created.transaction : null,
      duplicate: outcome.result.status === 'duplicate',
      balanceBefore: created?.balanceBefore,
      balanceAfter: created?.balanceAfter,
      patternId: outcome.patternId,
      patternAction: outcome.patternAction,
      cleanApproval: outcome.cleanApproval,
      cleanApprovals: outcome.cleanApprovals,
      promoted: outcome.promoted,
    });
  } catch (error) {
    if (error instanceof SmsActionError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('Error approving SMS message:', error);
    return NextResponse.json({ error: 'Failed to approve this message.' }, { status: 500 });
  }
}
