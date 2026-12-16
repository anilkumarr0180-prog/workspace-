import { NextRequest, NextResponse } from 'next/server';
import { scheduleMeetingAndSendEmail, ScheduleMeetingInput } from '@/lib/actions/meetings';
import { forwardToMessagingService } from '@/lib/messaging/proxy-helper';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    const input: ScheduleMeetingInput = {
      proposalId: body.proposalId,
      topic: body.topic,
      date: body.date,
      time: body.time,
      timezone: body.timezone,
      durationMinutes: body.durationMinutes,
      platform: body.platform,
      meetingLink: body.meetingLink,
      notes: body.notes,
      conversationId: body.conversationId,
    };

    const proxied = await forwardToMessagingService('/meetings/schedule', {
      method: 'POST',
      body: input,
      timeoutMs: 10000,
    });
    if (proxied) return proxied;

    const result = await scheduleMeetingAndSendEmail(input);

    if (!result.success) {
      const status = result.error?.includes('Authentication required') ? 401 : 400;
      return NextResponse.json({ error: result.error || 'Failed to schedule meeting' }, { status });
    }

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid request payload';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

