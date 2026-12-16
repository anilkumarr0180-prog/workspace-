import { NextRequest, NextResponse } from 'next/server';
import { getContracts } from '@/lib/actions/contracts';
import { ContractStatus } from '@/lib/types';
import { forwardToContractsService } from '@/lib/contracts/proxy-helper';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const qs = searchParams.toString();
    const proxied = await forwardToContractsService(`/contracts${qs ? `?${qs}` : ''}`);
    if (proxied) return proxied;
    const as = searchParams.get('as') as 'freelancer' | 'client' | null;
    const status = searchParams.get('status') as ContractStatus | null;
    const jobId = searchParams.get('jobId') || undefined;
    const proposalId = searchParams.get('proposalId') || undefined;

    const result = await getContracts({
      as: as || undefined,
      status: status || undefined,
      jobId,
      proposalId,
    });

    if (!result.success) {
      let statusCode = 400;
      if (result.code === 'UNAUTHENTICATED') statusCode = 401;
      return NextResponse.json({ error: result.error, code: result.code }, { status: statusCode });
    }

    return NextResponse.json({
      success: true,
      contracts: result.contracts,
      total: result.total,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid request';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
