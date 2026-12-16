import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

function getSupabaseEnv() {
  const url =
    process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || url.trim() === '') {
    throw new Error(
      'Missing or empty environment variable: NEXT_PUBLIC_SUPABASE_URL. Please configure it in .env.local for local development or in your Vercel Project Settings -> Environment Variables for deployment.'
    );
  }

  if (!publishableKey || publishableKey.trim() === '') {
    throw new Error(
      'Missing or empty environment variable: NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (or NEXT_PUBLIC_SUPABASE_ANON_KEY). Please configure it in .env.local for local development or in your Vercel Project Settings -> Environment Variables for deployment.'
    );
  }

  return {
    url,
    publicUrl: (process.env.NEXT_PUBLIC_SUPABASE_URL || url).trim(),
    publishableKey,
  };
}

function deriveSupabaseCookieName(publicUrl: string): string | undefined {
  try {
    const hostPrefix = new URL(publicUrl).hostname.split('.')[0];
    return hostPrefix ? `sb-${hostPrefix}-auth-token` : undefined;
  } catch {
    return undefined;
  }
}

export async function createClient() {
  const { url, publicUrl, publishableKey } = getSupabaseEnv();
  const cookieName = deriveSupabaseCookieName(publicUrl);
  const cookieStore = await cookies();

  return createServerClient(url, publishableKey, {
    ...(cookieName ? { cookieOptions: { name: cookieName } } : {}),
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          );
        } catch (error) {
          // In Next.js, invoking cookieStore.set() from a Server Component throws ReadonlyRequestCookiesError
          // because response headers cannot be mutated during component rendering.
          // Supabase documentation notes this can be safely ignored in Server Components
          // when sessions are managed by proxy/middleware.
          // We only suppress this known limitation; unrelated errors are re-thrown.
          if (
            error instanceof Error &&
            error.message.includes('Cookies can only be modified')
          ) {
            return;
          }
          throw error;
        }
      },
    },
  });
}

/**
 * Returns a fresh Bearer access token for BFF-to-microservice forwarding.
 * If the cookie-stored access token is expired or within 30s of expiry,
 * invokes getUser() so @supabase/ssr refreshes the session first.
 */
export async function getValidatedAccessToken(): Promise<string | null> {
  const supabase = await createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();

  if (!session?.access_token) {
    return null;
  }

  const expiresAtMs = session.expires_at ? session.expires_at * 1000 : 0;
  if (expiresAtMs > 0 && expiresAtMs <= Date.now() + 30_000) {
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();
    if (error || !user) {
      return null;
    }
    const {
      data: { session: refreshed },
    } = await supabase.auth.getSession();
    return refreshed?.access_token || null;
  }

  return session.access_token;
}
