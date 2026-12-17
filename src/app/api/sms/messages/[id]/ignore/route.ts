import { NextRequest, NextResponse } from 'next/server';
import { ignoreSmsLikeThis, SmsActionError } from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

export async function POST(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const result = await ignoreSmsLikeThis(params.id, 'owner');
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof SmsActionError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('Error ignoring SMS message:', error);
    return NextResponse.json({ error: 'Failed to ignore this message.' }, { status: 500 });
  }
}
