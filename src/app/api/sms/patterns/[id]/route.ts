import { NextRequest, NextResponse } from 'next/server';
import {
  deleteSmsPattern,
  demoteSmsPattern,
  SmsActionError,
  trustSmsPattern,
} from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  let body: { action?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  try {
    if (body.action === 'trust') {
      const pattern = await trustSmsPattern(params.id, 'owner');
      return NextResponse.json({ ok: true, pattern });
    }
    if (body.action === 'demote') {
      const pattern = await demoteSmsPattern(params.id, 'owner');
      return NextResponse.json({ ok: true, pattern });
    }
    return NextResponse.json(
      { error: 'Unknown action. Use "trust" or "demote".' },
      { status: 400 }
    );
  } catch (error) {
    if (error instanceof SmsActionError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('Error updating SMS pattern:', error);
    return NextResponse.json({ error: 'Failed to update this format.' }, { status: 500 });
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const result = await deleteSmsPattern(params.id, 'owner');
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof SmsActionError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('Error deleting SMS pattern:', error);
    return NextResponse.json({ error: 'Failed to delete this format.' }, { status: 500 });
  }
}
