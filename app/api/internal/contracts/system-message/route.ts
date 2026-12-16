import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { sendContractSystemMessage } from '@/lib/actions/messages';
import { getAdminSupabaseClient } from '@/lib/supabase/admin';

const SystemMessagePayloadSchema = z.object({
  contractId: z.string().uuid('Valid contractId is required.'),
  senderId: z.string().uuid('Valid senderId is required.'),
  content: z.string().trim().min(1, 'Message content is required.').max(2000),
});

function isAuthorizedInternalCall(provided: string | null, expected: string | undefined): boolean {
  if (!expected || !expected.trim() || !provided || !provided.trim()) {
    return false;
  }
  const a = Buffer.from(expected.trim());
  const b = Buffer.from(provided.trim());
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function POST(request: NextRequest) {
  if (
    !isAuthorizedInternalCall(
      request.headers.get('x-internal-service-token'),
      process.env.INTERNAL_SERVICE_SECRET
    )
  ) {
    return NextResponse.json(
      { success: false, error: 'Unauthorized internal service call.' },
      { status: 401 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = SystemMessagePayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: parsed.error.issues[0]?.message || 'Validation failed.' },
      { status: 400 }
    );
  }

  const { contractId, senderId, content } = parsed.data;

  try {
    const admin = getAdminSupabaseClient();
    const { data: contract, error } = await admin
      .from('contracts')
      .select('id, client_id, freelancer_id')
      .eq('id', contractId)
      .maybeSingle();

    if (error || !contract) {
      return NextResponse.json(
        { success: false, error: 'Contract not found.' },
        { status: 404 }
      );
    }

    if (contract.client_id !== senderId && contract.freelancer_id !== senderId) {
      return NextResponse.json(
        { success: false, error: 'Sender is not a participant on this contract.' },
        { status: 403 }
      );
    }

    await sendContractSystemMessage({ contractId, content, senderId });
    return NextResponse.json({ success: true }, { status: 201 });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : 'Failed to emit contract system message.',
      },
      { status: 500 }
    );
  }
}
