import { NextResponse, type NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';

export async function proxy(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  });

  const url =
    process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !publishableKey) {
    return supabaseResponse;
  }

  let cookieName: string | undefined;
  try {
    const publicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || url;
    const hostPrefix = new URL(publicUrl).hostname.split('.')[0];
    cookieName = hostPrefix ? `sb-${hostPrefix}-auth-token` : undefined;
  } catch {
    cookieName = undefined;
  }

  const supabase = createServerClient(url, publishableKey, {
    ...(cookieName ? { cookieOptions: { name: cookieName } } : {}),
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        supabaseResponse = NextResponse.next({
          request,
        });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        );
      },
    },
  });

  // IMPORTANT: getUser() authenticates with the Supabase server
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;

  const isClientRoute = pathname === '/client' || pathname.startsWith('/client/');
  const isFreelancerRoute = pathname === '/freelancer' || pathname.startsWith('/freelancer/');
  const isMessagesRoute = pathname === '/messages' || pathname.startsWith('/messages/');

  const copyCookies = (from: NextResponse, to: NextResponse) => {
    from.cookies.getAll().forEach((cookie) => {
      to.cookies.set(cookie.name, cookie.value, cookie);
    });
  };

  // 1. Unauthenticated users cannot access protected routes
  if (!user && (isClientRoute || isFreelancerRoute || isMessagesRoute)) {
    const redirectUrl = new URL('/login', request.url);
    redirectUrl.searchParams.set('redirect', pathname);
    const redirectResponse = NextResponse.redirect(redirectUrl);
    copyCookies(supabaseResponse, redirectResponse);
    return redirectResponse;
  }

  // 2. Authenticated role-based access control
  if (user) {
    // Authoritative role derives from public.profiles.active_mode in the database
    const { data: profile } = await supabase
      .from('profiles')
      .select('active_mode, can_hire, can_work')
      .eq('id', user.id)
      .maybeSingle();

    const role =
      profile?.active_mode ||
      (user.user_metadata?.role as 'client' | 'freelancer') ||
      'freelancer';

    // Authenticated Freelancer attempting to access Client-only routes
    if (role === 'freelancer' && isClientRoute) {
      const redirectResponse = NextResponse.redirect(new URL('/freelancer', request.url));
      copyCookies(supabaseResponse, redirectResponse);
      return redirectResponse;
    }

    // Authenticated Client attempting to access Freelancer-only routes
    if (role === 'client' && isFreelancerRoute) {
      const redirectResponse = NextResponse.redirect(new URL('/client', request.url));
      copyCookies(supabaseResponse, redirectResponse);
      return redirectResponse;
    }

    // If authenticated user visits login page or root homepage, redirect to their role dashboard.
    // Exception: If visiting /login with an error or error_description parameter, do NOT redirect to dashboard
    // so the user can see the error message rather than being trapped in a stale/colliding session.
    const hasAuthError =
      request.nextUrl.searchParams.has('error') ||
      request.nextUrl.searchParams.has('error_description');

    if ((pathname === '/login' && !hasAuthError) || pathname === '/') {
      const redirectParam = request.nextUrl.searchParams.get('redirect');
      const isSafeRedirect =
        pathname === '/login' &&
        redirectParam &&
        redirectParam.startsWith('/') &&
        !redirectParam.startsWith('//') &&
        !redirectParam.startsWith('/login') &&
        redirectParam !== '/';

      const targetPath = isSafeRedirect
        ? redirectParam
        : role === 'client'
        ? '/client'
        : '/freelancer';
      const redirectResponse = NextResponse.redirect(new URL(targetPath, request.url));
      copyCookies(supabaseResponse, redirectResponse);
      return redirectResponse;
    }
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - mcp and .well-known endpoints (Bearer-authenticated / OAuth discovery)
     * - public asset extensions (svg, png, jpg, etc.)
     */
    '/((?!_next/static|_next/image|favicon.ico|mcp(?:/|$)|\\.well-known/|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
