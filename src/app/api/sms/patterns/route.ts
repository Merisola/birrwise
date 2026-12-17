import { NextResponse } from 'next/server';
import { listSmsPatterns } from '@/lib/smsMessage';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const patterns = await listSmsPatterns();
    return NextResponse.json({ patterns });
  } catch (error) {
    console.error('Error listing SMS patterns:', error);
    return NextResponse.json({ error: 'Failed to load saved formats.' }, { status: 500 });
  }
}
