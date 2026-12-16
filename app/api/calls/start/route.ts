import { NextRequest, NextResponse } from 'next/server';
import { startCallSession } from '@/lib/actions/calls';
import { forwardToMessagingService } from '@/lib/messaging/proxy-helper';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const proxied = await forwardToMessagingService('/calls/start', {
      method: 'POST',
      body: {
        conversationId: body.conversationId,
        callType: body.callType,
      },
    });
    if (proxied) return proxied;

    const result = await startCallSession({
      conversationId: body.conversationId,
      callType: body.callType,
    });

    if (!result.success) {
      const status = result.error?.includes('Authentication')
        ? 401
        : result.error?.includes('Unauthorized')
        ? 403
        : result.error?.includes('another call')
        ? 409
        : result.error?.includes('temporarily unavailable')
        ? 503
        : 400;
      return NextResponse.json({ error: result.error }, { status });
    }

    return NextResponse.json(result, { status: 201 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
