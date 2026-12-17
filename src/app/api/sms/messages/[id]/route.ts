import { NextRequest, NextResponse } from 'next/server';
import { getSmsReviewDraft, SmsActionError } from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const data = await getSmsReviewDraft(params.id);
    return NextResponse.json(data);
  } catch (error) {
    if (error instanceof SmsActionError) {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }
    console.error('Error loading SMS review draft:', error);
    return NextResponse.json({ error: 'Failed to load this message.' }, { status: 500 });
  }
}
