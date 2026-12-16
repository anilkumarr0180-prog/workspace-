import { NextRequest, NextResponse } from 'next/server';
import { getProposals, submitProposal, SubmitProposalInput } from '@/lib/actions/proposals';
import { getValidatedAccessToken } from '@/lib/supabase/server';
import { ServiceHttpClient } from '@/packages/service-client/src/index';

async function getAccessToken(): Promise<string | null> {
  return getValidatedAccessToken();
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const proposalsServiceUrl = process.env.PROPOSALS_SERVICE_URL?.trim();
    if (proposalsServiceUrl) {
      const token = await getAccessToken();
      if (!token) {
        return NextResponse.json(
          { error: 'Authentication required', code: 'UNAUTHENTICATED' },
          { status: 401 }
        );
      }
      const client = new ServiceHttpClient({
        baseUrl: proposalsServiceUrl,
        timeoutMs: 3000,
        serviceName: 'workspace-web',
      });
      const qs = searchParams.toString();
      const remote = await client.requestJsonSafe<Record<string, unknown>>(
        `/proposals${qs ? `?${qs}` : ''}`,
        { bearerToken: token }
      );
      if (!remote.degraded || remote.status < 500) {
        return NextResponse.json(remote.ok ? remote.data : { error: remote.error }, {
          status: remote.status,
        });
      }
    }

    const jobId = searchParams.get('jobId') || undefined;
    const asRole = (searchParams.get('as') as 'freelancer' | 'client') || undefined;
    const statusParam = searchParams.get('status') || undefined;
    const pipelineTab = (searchParams.get('pipelineTab') as 'all' | 'shortlisted' | 'interviewing' | 'archived') || undefined;
    const isShortlisted = searchParams.has('isShortlisted')
      ? searchParams.get('isShortlisted') === 'true'
      : undefined;

    const result = await getProposals({
      jobId,
      as: asRole,
      status: statusParam,
      isShortlisted,
      pipelineTab,
    });

    if (result.code === 'UNAUTHENTICATED') {
      return NextResponse.json({ error: result.error, code: result.code }, { status: 401 });
    }

    if (result.code === 'FORBIDDEN') {
      return NextResponse.json({ error: result.error, code: result.code }, { status: 403 });
    }

    if (result.code === 'NOT_FOUND') {
      return NextResponse.json({ error: result.error, code: result.code }, { status: 404 });
    }

    return NextResponse.json(result);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to fetch proposals';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    const proposalsServiceUrl = process.env.PROPOSALS_SERVICE_URL?.trim();
    if (proposalsServiceUrl) {
      const token = await getAccessToken();
      if (!token) {
        return NextResponse.json(
          { error: 'Authentication required', code: 'UNAUTHENTICATED' },
          { status: 401 }
        );
      }
      const client = new ServiceHttpClient({
        baseUrl: proposalsServiceUrl,
        timeoutMs: 4000,
        serviceName: 'workspace-web',
      });
      const remote = await client.requestJsonSafe<Record<string, unknown>>('/proposals', {
        method: 'POST',
        body,
        bearerToken: token,
      });
      if (remote.timedOut) {
        return NextResponse.json(
          { error: 'Proposals service timed out; please refresh before retrying.' },
          { status: 504 }
        );
      }
      if (!remote.degraded || remote.status < 500) {
        return NextResponse.json(remote.ok ? remote.data : { error: remote.error }, {
          status: remote.status,
        });
      }
    }

    const input: SubmitProposalInput = {
      jobId: body.jobId,
      bidAmount: Number(body.bidAmount),
      rateType: body.rateType,
      deliveryDays: body.deliveryDays !== undefined ? Number(body.deliveryDays) : undefined,
      coverLetter: body.coverLetter,
    };

    const result = await submitProposal(input);

    if (!result.success) {
      let status = 400;
      if (result.code === 'UNAUTHENTICATED') status = 401;
      else if (result.code === 'FORBIDDEN' || result.code === 'SELF_APPLICATION_FORBIDDEN' || result.code === 'ACCOUNT_SUSPENDED' || result.code === 'FREELANCER_MODE_REQUIRED') status = 403;
      else if (result.code === 'JOB_NOT_FOUND') status = 404;
      else if (result.code === 'DUPLICATE_PROPOSAL') status = 409;
      else if (result.code === 'JOB_NOT_PUBLISHED') status = 422;

      return NextResponse.json(
        {
          error: result.error || 'Failed to submit proposal',
          code: result.code,
          fieldErrors: result.fieldErrors,
        },
        { status }
      );
    }

    return NextResponse.json(
      { success: true, proposal: result.proposal },
      { status: 201 }
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid request payload';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
