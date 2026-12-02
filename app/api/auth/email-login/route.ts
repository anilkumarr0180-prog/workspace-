import { NextRequest, NextResponse } from 'next/server';
import { getAdminSupabaseClient } from '@/lib/supabase/admin';
import { dispatchVerificationEmail } from '@/lib/email/dispatch-verification';

function isSafeInternalPath(path: string | null | undefined): path is string {
  return Boolean(
    path &&
      path.startsWith('/') &&
      !path.startsWith('//') &&
      !path.startsWith('/login') &&
      path !== '/'
  );
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const rawEmail = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const rawNext = typeof body?.next === 'string' ? body.next.trim() : null;

    if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return NextResponse.json(
        { error: 'Please enter a valid email address.' },
        { status: 400 }
      );
    }

    let adminClient;
    try {
      adminClient = getAdminSupabaseClient();
    } catch {
      return NextResponse.json(
        { error: 'Authentication service is temporarily unavailable.' },
        { status: 503 }
      );
    }

    // Look up existing user so login never silently creates unverified accounts
    const { data: listData, error: listError } = await adminClient.auth.admin.listUsers();
    if (listError) {
      return NextResponse.json(
        { error: 'Unable to verify account status. Please try again.' },
        { status: 500 }
      );
    }

    const existing = listData?.users?.find(
      (u) => u.email?.toLowerCase() === rawEmail
    );

    if (!existing) {
      return NextResponse.json(
        { error: 'No Workspace account was found for this email address. Please sign up first.' },
        { status: 404 }
      );
    }

    const forwardedHost = request.headers.get('x-forwarded-host');
    const forwardedProto = request.headers.get('x-forwarded-proto');
    const host = forwardedHost || request.headers.get('host');
    const protocol = forwardedProto || (host?.includes('localhost') ? 'http' : 'https');
    const origin = host ? `${protocol}://${host}` : new URL(request.url).origin;

    const safeNext = isSafeInternalPath(rawNext) ? rawNext : null;
    const role = (existing.user_metadata?.role as 'client' | 'freelancer') || 'freelancer';

    const callbackUrl = new URL('/auth/callback', origin);
    callbackUrl.searchParams.set('role', role);
    if (safeNext) {
      callbackUrl.searchParams.set('next', safeNext);
    }

    const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email: rawEmail,
      options: {
        redirectTo: callbackUrl.toString(),
      },
    });

    if (linkError || !linkData?.properties) {
      return NextResponse.json(
        { error: linkError?.message || 'Could not generate sign-in code. Please try again.' },
        { status: 400 }
      );
    }

    const otp = linkData.properties.email_otp || '';
    const actionLink = linkData.properties.hashed_token
      ? `${origin}/auth/callback?token_hash=${encodeURIComponent(linkData.properties.hashed_token)}&type=magiclink&role=${role}${safeNext ? `&next=${encodeURIComponent(safeNext)}` : ''}`
      : linkData.properties.action_link || `${origin}/login`;

    const fullName = (existing.user_metadata?.full_name as string) || 'there';

    const dispatchResult = await dispatchVerificationEmail({
      recipientName: fullName,
      email: rawEmail,
      otp,
      actionLink,
      role,
    });

    if (!dispatchResult.success) {
      return NextResponse.json(
        {
          error:
            dispatchResult.error ||
            'Failed to send sign-in email. Please check email delivery configuration or use your password.',
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      provider: dispatchResult.provider,
      message: `We sent a 6-digit sign-in code and link to ${rawEmail}.`,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
