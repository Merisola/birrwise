import { NextRequest, NextResponse } from 'next/server';
import { skipSmsMessage, SmsActionError } from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

export async function POST(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const result = await skipSmsMessage(params.id, 'owner');
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof SmsActionError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('Error skipping SMS message:', error);
    return NextResponse.json({ error: 'Failed to skip this message.' }, { status: 500 });
  }
}
