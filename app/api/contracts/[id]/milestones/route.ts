import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { getContractMilestones, createMilestone } from '@/lib/actions/milestones';
import { forwardToContractsService } from '@/lib/contracts/proxy-helper';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id || !id.trim()) {
      return NextResponse.json({ error: 'Contract ID is required' }, { status: 400 });
    }

    const proxied = await forwardToContractsService(
      `/contracts/${encodeURIComponent(id.trim())}/milestones`
    );
    if (proxied) return proxied;

    const result = await getContractMilestones(id.trim());
    if (!result.success) {
      let statusCode = 400;
      if (result.code === 'UNAUTHENTICATED') statusCode = 401;
      return NextResponse.json({ error: result.error, code: result.code }, { status: statusCode });
    }

    return NextResponse.json({
      success: true,
      milestones: result.milestones,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid request';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id || !id.trim()) {
      return NextResponse.json({ error: 'Contract ID is required' }, { status: 400 });
    }

    const body = await request.json();
    if (!body?.expandContractBudget) {
      const proxied = await forwardToContractsService(
        `/contracts/${encodeURIComponent(id.trim())}/milestones`,
        { method: 'POST', body }
      );
      if (proxied) {
        if (proxied.status === 201) {
          revalidatePath(`/contracts/${id.trim()}`);
          revalidatePath('/contracts');
          revalidatePath('/freelancer');
          revalidatePath('/client');
        }
        return proxied;
      }
    }

    const result = await createMilestone(id.trim(), {
      title: body.title,
      description: body.description,
      amount: body.amount,
      dueDate: body.dueDate,
      expandContractBudget: Boolean(body.expandContractBudget),
    });

    if (!result.success) {
      let statusCode = 400;
      if (result.code === 'UNAUTHENTICATED') statusCode = 401;
      else if (result.code === '42501') statusCode = 403;
      return NextResponse.json({ error: result.error, code: result.code }, { status: statusCode });
    }

    return NextResponse.json({
      success: true,
      milestone: result.milestone,
    }, { status: 201 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid request';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
