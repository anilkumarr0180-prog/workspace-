import { NextRequest, NextResponse } from 'next/server';
import { answerCallSession } from '@/lib/actions/calls';
import { forwardToMessagingService } from '@/lib/messaging/proxy-helper';

export async function POST(
  _request: NextRequest,
  context: { params: Promise<{ callId: string }> }
) {
  try {
    const { callId } = await context.params;
    const proxied = await forwardToMessagingService(`/calls/${callId}/answer`, {
      method: 'POST',
    });
    if (proxied) return proxied;

    const result = await answerCallSession(callId);

    if (!result.success) {
      const status = result.error?.includes('Authentication')
        ? 401
        : result.error?.includes('Unauthorized')
        ? 403
        : 400;
      return NextResponse.json({ error: result.error }, { status });
    }

    return NextResponse.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
