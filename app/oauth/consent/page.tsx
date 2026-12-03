import React, { Suspense } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { createClient } from '@/lib/supabase/server';
import AuthHeader from '@/components/auth/auth-header';
import AuthFooter from '@/components/auth/auth-footer';
import ConsentCard from '@/components/oauth/consent-card';

interface ConsentPageProps {
  searchParams: Promise<{ authorization_id?: string | string[] }>;
}

function ErrorState({
  title,
  message,
}: {
  title: string;
  message: string;
}) {
  return (
    <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 shadow-sm p-6 sm:p-8 text-center">
      <div className="w-12 h-12 rounded-full bg-amber-50 border border-amber-200 text-amber-600 flex items-center justify-center mx-auto mb-4">
        <AlertTriangle className="w-6 h-6" />
      </div>
      <h1 className="text-lg font-bold text-slate-900 mb-2">{title}</h1>
      <p className="text-sm text-slate-600 mb-6 leading-relaxed">{message}</p>
      <Link
        href="/"
        className="inline-flex items-center justify-center px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold transition-colors"
      >
        Return to Workspace
      </Link>
    </div>
  );
}

function extractRedirectHostname(redirectUri: string): string {
  try {
    return new URL(redirectUri).hostname || redirectUri;
  } catch {
    return 'Unknown callback host';
  }
}

async function ConsentContent({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string | string[] }>;
}) {
  await connection();
  const params = await searchParams;
  const rawAuthId = params?.authorization_id;
  const authorizationId =
    typeof rawAuthId === 'string' ? rawAuthId.trim() : '';

  if (!authorizationId) {
    return (
      <ErrorState
        title="Missing Authorization Request"
        message="No authorization_id parameter was provided. Please restart the connection from your AI assistant."
      />
    );
  }

  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    const returnTo = `/oauth/consent?authorization_id=${encodeURIComponent(authorizationId)}`;
    redirect(`/login?redirect=${encodeURIComponent(returnTo)}`);
  }

  const { data, error } =
    await supabase.auth.oauth.getAuthorizationDetails(authorizationId);

  if (error || !data) {
    return (
      <ErrorState
        title="Invalid or Expired Authorization"
        message={
          error?.message ||
          'This authorization request could not be found or has expired. Please try connecting again.'
        }
      />
    );
  }

  if ('redirect_url' in data && data.redirect_url) {
    redirect(data.redirect_url);
  }

  if (!('authorization_id' in data)) {
    return (
      <ErrorState
        title="Unexpected Authorization State"
        message="Unable to load authorization details. Please restart the connection."
      />
    );
  }

  const scopes = (data.scope || 'openid profile email')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  return (
    <ConsentCard
      authorizationId={data.authorization_id}
      clientName={data.client?.name || 'External Application'}
      clientId={data.client?.id || 'unknown'}
      redirectHostname={extractRedirectHostname(data.redirect_uri || '')}
      userEmail={data.user?.email || user.email || 'Authenticated User'}
      scopes={scopes}
    />
  );
}

export default function OAuthConsentPage({ searchParams }: ConsentPageProps) {
  return (
    <div className="min-h-screen flex flex-col bg-slate-50">
      <AuthHeader
        rightText="Workspace Account"
        actionText="Dashboard"
        actionHref="/"
      />
      <main className="flex-1 flex items-center justify-center px-4 py-10 sm:py-16">
        <Suspense
          fallback={
            <div className="w-full max-w-xl bg-white rounded-2xl border border-slate-200 shadow-sm p-10 flex flex-col items-center justify-center gap-3 text-slate-500">
              <Loader2 className="w-6 h-6 animate-spin text-[#14a800]" />
              <p className="text-sm font-medium">
                Loading authorization details...
              </p>
            </div>
          }
        >
          <ConsentContent searchParams={searchParams} />
        </Suspense>
      </main>
      <AuthFooter />
    </div>
  );
}

