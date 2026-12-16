import { NextRequest, NextResponse } from 'next/server';
import { getContractPaymentLedger } from '@/lib/actions/milestones';
import { forwardToBillingService } from '@/lib/billing/proxy-helper';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id || !id.trim()) {
      return NextResponse.json({ error: 'Contract ID is required' }, { status: 400 });
    }

    const proxied = await forwardToBillingService(
      `/contracts/${encodeURIComponent(id.trim())}/ledger`
    );
    if (proxied) return proxied;

    const result = await getContractPaymentLedger(id.trim());
    if (!result.success) {
      let statusCode = 400;
      if (result.code === 'UNAUTHENTICATED') statusCode = 401;
      return NextResponse.json({ error: result.error, code: result.code }, { status: statusCode });
    }

    return NextResponse.json({
      success: true,
      entries: result.entries,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid request';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
