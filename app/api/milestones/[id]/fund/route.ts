import { NextRequest, NextResponse } from 'next/server';
import { fundMilestone } from '@/lib/actions/milestones';
import { forwardToBillingService } from '@/lib/billing/proxy-helper';

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id || !id.trim()) {
      return NextResponse.json({ error: 'Milestone ID is required' }, { status: 400 });
    }

    const proxied = await forwardToBillingService(
      `/milestones/${encodeURIComponent(id.trim())}/fund`,
      { method: 'POST' }
    );
    if (proxied) return proxied;

    const result = await fundMilestone(id.trim());
    if (!result.success) {
      let statusCode = 400;
      if (result.code === 'UNAUTHENTICATED') statusCode = 401;
      else if (result.code === '42501') statusCode = 403;
      return NextResponse.json({ error: result.error, code: result.code }, { status: statusCode });
    }

    return NextResponse.json({
      success: true,
      milestone: result.milestone,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid request';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
