import { NextRequest, NextResponse } from 'next/server';
import { listSmsAudit } from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const limit = Number(request.nextUrl.searchParams.get('limit') || 200);
  try {
    const entries = await listSmsAudit(Number.isFinite(limit) ? limit : 200);
    return NextResponse.json({ entries });
  } catch (error) {
    console.error('Error loading SMS audit history:', error);
    return NextResponse.json({ error: 'Failed to load audit history.' }, { status: 500 });
  }
}
