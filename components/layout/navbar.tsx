'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import NextLink from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMarketplace } from '@/lib/context/marketplace-context';
import WorkspaceLogo from '@/components/layout/workspace-logo';
import { createClient } from '@/lib/supabase/client';
import type { User } from '@supabase/supabase-js';
import type { Contract } from '@/lib/types';
import Image from 'next/image';
import {
  ChevronDown,
  Menu,
  X,
  Search,
  Bookmark,
  Briefcase,
  Users,
  Sparkles,
  Layers,
  ArrowRight,
  HelpCircle,
  MessageSquare,
  LogOut,
  User as UserIcon,
  Moon,
  Sun,
  DollarSign,
  FileText,
  Repeat,
  Loader2,
  Clock,
  CreditCard,
  Edit3
} from 'lucide-react';
import { switchActiveRole } from '@/lib/actions/profile';
import NotificationPopover from '@/components/layout/notification-popover';
import ProfileEditModal from '@/components/profile/profile-edit-modal';
import NavbarSearch from '@/components/layout/navbar-search';
import GlobalTimerPill from '@/components/layout/global-timer-pill';

interface UserProfile {
  id?: string;
  full_name?: string;
  username?: string;
  avatar_url?: string;
  active_mode?: 'freelancer' | 'client';
  can_hire?: boolean;
  can_work?: boolean;
}

export default function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { savedJobIds } = useMarketplace();

  const activeTabParam = searchParams?.get('tab');
  const isAllJobsActive =
    pathname === '/client' && (!activeTabParam || activeTabParam === 'published');
  const isContractsActive = pathname === '/contracts' || pathname.startsWith('/contracts/');

  // Navigation State
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [activeDropdown, setActiveDropdown] = useState<string | null>(null);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  // Authentication & Profile State
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [authLoaded, setAuthLoaded] = useState(false);
  const [switchingRole, setSwitchingRole] = useState(false);
  const [roleSwitchError, setRoleSwitchError] = useState<string | null>(null);
  const [isEditProfileModalOpen, setIsEditProfileModalOpen] = useState(false);

  const profileDropdownRef = useRef<HTMLDivElement>(null);
  const navDropdownRef = useRef<HTMLDivElement>(null);

  // Close all open dropdowns on route changes (adjusting state during render)
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    setActiveDropdown(null);
    setProfileMenuOpen(false);
    setMobileMenuOpen(false);
    setMobileSearchOpen(false);
  }

  // Real-time Unread Messages Count & In-App Toast
  const [unreadMessageCount, setUnreadMessageCount] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      try {
        const cached = sessionStorage.getItem('workspace_unread_msg_count');
        if (cached !== null) {
          const parsed = parseInt(cached, 10);
          return isNaN(parsed) ? 0 : parsed;
        }
      } catch {
        // fallback
      }
    }
    return 0;
  });

  const updateUnreadCount = useCallback((countOrFn: number | ((prev: number) => number)) => {
    setUnreadMessageCount((prev) => {
      const next = typeof countOrFn === 'function' ? countOrFn(prev) : countOrFn;
      const safe = Math.max(0, next);
      try {
        sessionStorage.setItem('workspace_unread_msg_count', safe.toString());
      } catch {
        // non-blocking
      }
      return safe;
    });
  }, []);

  const [messageToast, setMessageToast] = useState<{
    id: string;
    title: string;
    message: string;
    link: string;
  } | null>(null);

  // Dynamic Active Contracts State
  const [activeContracts, setActiveContracts] = useState<Contract[]>([]);
  const [activeContractsCount, setActiveContractsCount] = useState<number>(0);

  // Immediate parallel fetch on mount without waiting for client auth waterfall
  useEffect(() => {
    let isMounted = true;

    const fetchImmediate = async () => {
      try {
        const res = await fetch('/api/messages?unreadCount=true', {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache' },
        });
        if (res.ok) {
          const data = await res.json();
          if (isMounted && typeof data.count === 'number') {
            updateUnreadCount(data.count);
          }
        }
      } catch {
        // silent fallback
      }
    };

    fetchImmediate();

    return () => {
      isMounted = false;
    };
  }, [updateUnreadCount]);

  useEffect(() => {
    if (!user) return;

    let isMounted = true;
    const supabase = createClient();

    // Authenticate Supabase Realtime WebSocket with active JWT
    (async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (session?.access_token) {
          await supabase.realtime.setAuth(session.access_token);
        }
      } catch {
        // non-blocking
      }
    })();

    const fetchUnread = async () => {
      try {
        const res = await fetch('/api/messages?unreadCount=true', {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache' },
        });
        if (res.ok) {
          const data = await res.json();
          if (isMounted && typeof data.count === 'number') {
            updateUnreadCount(data.count);
          }
        }
      } catch {
        // silent fallback
      }
    };

    const fetchContracts = async () => {
      try {
        const res = await fetch('/api/contracts?status=active');
        if (res.ok) {
          const data = await res.json();
          if (isMounted && Array.isArray(data.contracts)) {
            setActiveContracts(data.contracts);
            setActiveContractsCount(data.contracts.length);
          }
        }
      } catch {
        // silent fallback
      }
    };

    fetchUnread();
    fetchContracts();
    const interval = setInterval(fetchUnread, 4000);
    const contractsInterval = setInterval(fetchContracts, 10000);

    const onWindowFocus = () => {
      fetchUnread();
      fetchContracts();
    };
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('workspace:unread-messages-refresh', fetchUnread);
    window.addEventListener('workspace:contracts-refresh', fetchContracts);

    const handleCrossNotification = (e: Event) => {
      const customEvent = e as CustomEvent<{
        type?: string;
        metadata?: { conversationId?: string };
      }>;
      const convId = customEvent.detail?.metadata?.conversationId;
      if (convId && pathname.includes(convId)) {
        return; // Already viewing this conversation in live chat: do not increment or refresh
      }
      if (customEvent.detail?.type === 'new_message') {
        fetchUnread();
      }
    };
    window.addEventListener('workspace-notification-received', handleCrossNotification);

    // Global Presence: Broadcast that current user is online across the entire application
    const presenceChannel = supabase.channel('global-presence', {
      config: { presence: { key: user.id } },
    });

    presenceChannel
      .on('presence', { event: 'sync' }, () => {
        const state = presenceChannel.presenceState();
        const ids = Object.keys(state);
        window.dispatchEvent(new CustomEvent('workspace:presence-sync', { detail: ids }));
      })
      .on('presence', { event: 'join' }, ({ newPresences }: { newPresences: unknown[] }) => {
        const ids = (newPresences as Array<{ userId?: string }>).map((p) => p.userId).filter(Boolean);
        window.dispatchEvent(new CustomEvent('workspace:presence-join', { detail: ids }));
      })
      .on('presence', { event: 'leave' }, ({ leftPresences }: { leftPresences: unknown[] }) => {
        const ids = (leftPresences as Array<{ userId?: string }>).map((p) => p.userId).filter(Boolean);
        window.dispatchEvent(new CustomEvent('workspace:presence-leave', { detail: ids }));
      });

    presenceChannel.subscribe(async (status: string) => {
      if (status === 'SUBSCRIBED') {
        await presenceChannel.track({
          userId: user.id,
          userName: profile?.full_name || user.email || 'User',
          onlineAt: new Date().toISOString(),
        });
      }
    });

    // Realtime notification channel for instant message alerts & unread badge
    const notifChannel = supabase
      .channel(`realtime-navbar-${user.id}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${user.id}`,
        },
        (payload: { new: Record<string, unknown> }) => {
          const row = payload.new as unknown as {
            id: string;
            type: string;
            title?: string;
            message?: string;
            link?: string;
            metadata?: { conversationId?: string };
          };
          if (row.type === 'new_message') {
            const convId = row.metadata?.conversationId;
            const isCurrentlyInConversation = convId && pathname.includes(convId);
            if (!isCurrentlyInConversation) {
              updateUnreadCount((prev: number) => prev + 1);
              // If not currently inside this conversation, trigger in-app toast alert
              setMessageToast({
                id: row.id,
                title: row.title || 'New Message',
                message: row.message || '',
                link: row.link || '/messages',
              });
            }
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'conversation_participants',
          filter: `user_id=eq.${user.id}`,
        },
        () => {
          fetchUnread();
        }
      )
      .subscribe();

    return () => {
      isMounted = false;
      clearInterval(interval);
      clearInterval(contractsInterval);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('workspace:unread-messages-refresh', fetchUnread);
      window.removeEventListener('workspace:contracts-refresh', fetchContracts);
      window.removeEventListener('workspace-notification-received', handleCrossNotification);
      presenceChannel.unsubscribe();
      notifChannel.unsubscribe();
    };
  }, [user, profile?.full_name, pathname, updateUnreadCount]);

  // Subscribe to Supabase Auth State
  useEffect(() => {
    let isMounted = true;
    try {
      const supabase = createClient();

      const fetchProfile = async (userId: string) => {
        try {
          const { data } = await supabase
            .from('profiles')
            .select('*')
            .eq('id', userId)
            .maybeSingle();
          if (isMounted && data) {
            setProfile(data as UserProfile);
          }
        } catch {
          // Fallback to user metadata
        }
      };

      supabase.auth.getUser().then((res: { data: { user: User | null } }) => {
        if (!isMounted) return;
        const currentUser = res.data.user;
        setUser(currentUser);
        setAuthLoaded(true);

        if (currentUser) {
          fetchProfile(currentUser.id);
        }
      }).catch(() => {
        if (isMounted) setAuthLoaded(true);
      });

      const { data: authListener } = supabase.auth.onAuthStateChange(
        (_event: unknown, session: { user: User } | null) => {
          if (!isMounted) return;
          const sessionUser = session?.user ?? null;
          setUser(sessionUser);
          setAuthLoaded(true);

          if (sessionUser) {
            fetchProfile(sessionUser.id);
          } else {
            setProfile(null);
          }
        }
      );

      return () => {
        isMounted = false;
        authListener?.subscription.unsubscribe();
      };
    } catch {
      // In case of unconfigured env or offline, gracefully stay in public mode
      setTimeout(() => {
        if (isMounted) setAuthLoaded(true);
      }, 0);
    }
  }, []);

  // Sync profile changes triggered anywhere across the app (avatar upload, name edit, etc.)
  useEffect(() => {
    const handleProfileUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ avatarUrl?: string | null; fullName?: string }>).detail;
      setProfile((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          ...(detail?.avatarUrl !== undefined && { avatar_url: detail.avatarUrl || undefined }),
          ...(detail?.fullName && { full_name: detail.fullName }),
        };
      });
    };

    window.addEventListener('workspace:profile-updated', handleProfileUpdated);
    return () => {
      window.removeEventListener('workspace:profile-updated', handleProfileUpdated);
    };
  }, []);

  // Handle outside click & Escape key for dropdowns (uses click instead of mousedown to avoid swallowing links)
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        profileDropdownRef.current &&
        !profileDropdownRef.current.contains(target)
      ) {
        setProfileMenuOpen(false);
      }
      if (
        navDropdownRef.current &&
        !navDropdownRef.current.contains(target)
      ) {
        setActiveDropdown(null);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setProfileMenuOpen(false);
        setActiveDropdown(null);
        setMobileMenuOpen(false);
      }
    };

    document.addEventListener('click', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('click', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);


  // Derived user details
  const displayName =
    profile?.full_name ||
    (user?.user_metadata?.full_name as string) ||
    user?.email?.split('@')[0] ||
    'User';

  // Authoritative role source is database profiles.active_mode
  const currentMode =
    profile?.active_mode ||
    (user?.user_metadata?.role as 'client' | 'freelancer') ||
    'freelancer';

  const isClientMode = currentMode === 'client';

  const displayRole = isClientMode ? 'Client' : 'Freelancer';

  const initials = displayName
    .split(' ')
    .map((part) => part[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase() || 'U';

  const profileHref = profile?.username
    ? `/freelancers/${profile.username}`
    : isClientMode
    ? '/client'
    : '/freelancer';

  // Role switcher handler with persistent database update
  const handleRoleSwitch = async () => {
    if (switchingRole) return;
    const nextRole: 'client' | 'freelancer' = isClientMode ? 'freelancer' : 'client';
    setSwitchingRole(true);
    setRoleSwitchError(null);

    try {
      const res = await switchActiveRole(nextRole);
      if (res.success) {
        setProfile((prev) => (prev ? { ...prev, active_mode: nextRole } : null));
        setProfileMenuOpen(false);
        setMobileMenuOpen(false);
        try {
          sessionStorage.removeItem('workspace_client_dashboard_cache');
        } catch {
          // ignore
        }
        window.location.href = nextRole === 'client' ? '/client' : '/freelancer';
      } else {
        setRoleSwitchError(res.error || 'Failed to switch role.');
      }
    } catch {
      setRoleSwitchError('Network error while switching role.');
    } finally {
      setSwitchingRole(false);
    }
  };

  // Logout handler
  const handleLogout = async () => {
    setProfileMenuOpen(false);
    try {
      const supabase = createClient();
      await supabase.auth.signOut();
    } catch {
      // Fallback
    }
    setUser(null);
    setProfile(null);
    router.push('/login');
  };

  // Reset job form handler
  const handlePostJobClick = () => {
    setActiveDropdown(null);
    setMobileMenuOpen(false);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('workspace:reset-post-job-form'));
    }
    if (pathname === '/client/jobs/new' && typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  // Hide Navbar completely on auth flows (after all hooks)
  if (pathname === '/login' || pathname.startsWith('/signup') || pathname.includes('/popout')) {
    return null;
  }

  return (
    <header className="sticky top-0 z-50 bg-white border-b border-slate-200/80 shadow-2xs w-full">
      <div className="w-full px-4 sm:px-6 lg:px-6 xl:px-10 2xl:px-12">
        <div className="flex items-center justify-between h-16 gap-3 xl:gap-4">
          {/* ================= LEFT: Brand & Navigation ================= */}
          <div className="flex items-center gap-3 lg:gap-4 xl:gap-7 min-w-0">
            <NextLink
              href={user ? (isClientMode ? '/client' : '/freelancer') : '/'}
              className="flex items-center shrink-0 mr-1"
              aria-label="Workspace Home"
            >
              <WorkspaceLogo />
            </NextLink>

            {/* ---------- NAVIGATION (UPWORK MARKETING NAV WHEN LOGGED OUT) ---------- */}
            {!user ? (
              /* Upwork Marketing Navigation matching Screenshot 2 */
              <nav
                ref={navDropdownRef}
                className="hidden lg:flex items-center gap-0.5 xl:gap-2 2xl:gap-4 text-[13.5px] xl:text-[14.5px] 2xl:text-[15px] font-medium text-[#001e00] whitespace-nowrap"
              >
                {/* 1. Hire talent Dropdown */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveDropdown('hire')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <button
                    type="button"
                    onClick={() => setActiveDropdown(activeDropdown === 'hire' ? null : 'hire')}
                    aria-expanded={activeDropdown === 'hire'}
                    className="px-2 xl:px-3.5 py-2 rounded-full hover:text-[#14a800] hover:bg-slate-50 transition-colors flex items-center gap-1 xl:gap-1.5 cursor-pointer font-medium"
                  >
                    <span>Hire talent</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </button>

                  {activeDropdown === 'hire' && (
                    <div className="absolute top-full left-0 w-64 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-2xl border border-slate-200/90 p-2 shadow-xl space-y-1">
                        <NextLink
                          href="/client/jobs/new"
                          onClick={handlePostJobClick}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <Briefcase className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Post a Job
                            </div>
                            <div className="text-xs text-slate-500">Find talent and hire fast</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/freelancers"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Users className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Explore Freelancers
                            </div>
                            <div className="text-xs text-slate-500">Browse verified specialist profiles</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/client"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Layers className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Client Dashboard
                            </div>
                            <div className="text-xs text-slate-500">Manage posted jobs and hires</div>
                          </div>
                        </NextLink>
                      </div>
                    </div>
                  )}
                </div>

                {/* 2. Get outcomes Dropdown */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveDropdown('outcomes')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <button
                    type="button"
                    onClick={() => setActiveDropdown(activeDropdown === 'outcomes' ? null : 'outcomes')}
                    aria-expanded={activeDropdown === 'outcomes'}
                    className="px-2 xl:px-3.5 py-2 rounded-full hover:text-[#14a800] hover:bg-slate-50 transition-colors flex items-center gap-1 xl:gap-1.5 cursor-pointer font-medium"
                  >
                    <span>Get outcomes</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </button>

                  {activeDropdown === 'outcomes' && (
                    <div className="absolute top-full left-0 w-64 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-2xl border border-slate-200/90 p-2 shadow-xl space-y-1">
                        <NextLink
                          href="/jobs?category=AI+%26+Machine+Learning"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <Sparkles className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              AI & Machine Learning
                            </div>
                            <div className="text-xs text-slate-500">Generative AI, LLMs, Computer Vision</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/jobs?category=Development+%26+IT"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Layers className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Development & IT
                            </div>
                            <div className="text-xs text-slate-500">Web, Mobile, Cloud, DevOps</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/jobs?category=Design+%26+Creative"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Briefcase className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Design & Creative
                            </div>
                            <div className="text-xs text-slate-500">UI/UX, Product, Branding</div>
                          </div>
                        </NextLink>
                      </div>
                    </div>
                  )}
                </div>

                {/* 3. Find work Dropdown */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveDropdown('work')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <button
                    type="button"
                    onClick={() => setActiveDropdown(activeDropdown === 'work' ? null : 'work')}
                    aria-expanded={activeDropdown === 'work'}
                    className="px-2 xl:px-3.5 py-2 rounded-full hover:text-[#14a800] hover:bg-slate-50 transition-colors flex items-center gap-1 xl:gap-1.5 cursor-pointer font-medium"
                  >
                    <span>Find work</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </button>

                  {activeDropdown === 'work' && (
                    <div className="absolute top-full left-0 w-64 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-2xl border border-slate-200/90 p-2 shadow-xl space-y-1">
                        <NextLink
                          href="/jobs"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <Briefcase className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Browse All Jobs
                            </div>
                            <div className="text-xs text-slate-500">Search high-budget contracts</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/freelancer"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Sparkles className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Freelancer Hub
                            </div>
                            <div className="text-xs text-slate-500">Track submitted proposals and bids</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/saved"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Bookmark className="w-4 h-4" />
                          </div>
                          <div className="flex-1">
                            <div className="flex items-center justify-between">
                              <span className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                                Saved Jobs
                              </span>
                              {savedJobIds.length > 0 && (
                                <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[11px] font-bold rounded-full">
                                  {savedJobIds.length}
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-slate-500">Your bookmarked opportunities</div>
                          </div>
                        </NextLink>
                      </div>
                    </div>
                  )}
                </div>

                {/* 4. Why Upwork Dropdown */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveDropdown('why_upwork')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <button
                    type="button"
                    onClick={() => setActiveDropdown(activeDropdown === 'why_upwork' ? null : 'why_upwork')}
                    aria-expanded={activeDropdown === 'why_upwork'}
                    className="px-2 xl:px-3.5 py-2 rounded-full hover:text-[#14a800] hover:bg-slate-50 transition-colors flex items-center gap-1 xl:gap-1.5 cursor-pointer font-medium"
                  >
                    <span>Why Workspace</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </button>

                  {activeDropdown === 'why_upwork' && (
                    <div className="absolute top-full left-0 w-64 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-2xl border border-slate-200/90 p-2 shadow-xl space-y-1">
                        <NextLink
                          href="/freelancers"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <Users className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              How to Hire
                            </div>
                            <div className="text-xs text-slate-500">Learn the hiring workflow</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/jobs"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Briefcase className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              How to Find Work
                            </div>
                            <div className="text-xs text-slate-500">Build your freelance career</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/client"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Layers className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Trust & Security
                            </div>
                            <div className="text-xs text-slate-500">Escrow milestone protection</div>
                          </div>
                        </NextLink>
                      </div>
                    </div>
                  )}
                </div>

                {/* 5. Pricing Direct Link */}
                <NextLink
                  href="/jobs"
                  className="px-2 xl:px-3.5 py-2 rounded-full hover:text-[#14a800] hover:bg-slate-50 transition-colors font-medium text-[#001e00]"
                >
                  Pricing
                </NextLink>

                {/* 6. Enterprise Direct Link */}
                <NextLink
                  href="/client"
                  className="px-2 xl:px-3.5 py-2 rounded-full hover:text-[#14a800] hover:bg-slate-50 transition-colors font-medium text-[#001e00]"
                >
                  Enterprise
                </NextLink>
              </nav>
            ) : user && !isClientMode ? (
              /* ---------- AUTHENTICATED FREELANCER NAVIGATION (ON DASHBOARDS) ---------- */
              <nav
                ref={navDropdownRef}
                className="hidden lg:flex items-center gap-1 xl:gap-2.5 2xl:gap-4 text-[14px] xl:text-[14.5px] 2xl:text-[15px] font-medium text-slate-800 whitespace-nowrap"
              >
                {/* Find Work Dropdown */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveDropdown('freelancer_find_work')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setActiveDropdown(
                        activeDropdown === 'freelancer_find_work' ? null : 'freelancer_find_work'
                      )
                    }
                    aria-expanded={activeDropdown === 'freelancer_find_work'}
                    className="px-3 py-2 rounded-lg hover:text-[#14a800] hover:bg-slate-50 transition-colors flex items-center gap-1 cursor-pointer font-medium"
                  >
                    <span>Find work</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </button>

                  {activeDropdown === 'freelancer_find_work' && (
                    <div className="absolute top-full left-0 w-64 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-xl border border-slate-200 p-2 shadow-lg space-y-1">
                        <NextLink
                          href="/jobs"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <Briefcase className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Find Work
                            </div>
                            <div className="text-xs text-slate-500">Search high-budget contracts</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/saved"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <Bookmark className="w-4 h-4" />
                          </div>
                          <div className="flex-1">
                            <div className="flex items-center justify-between">
                              <span className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                                Saved Jobs
                              </span>
                              {savedJobIds.length > 0 && (
                                <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[11px] font-bold rounded-full">
                                  {savedJobIds.length}
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-slate-500">Your bookmarked opportunities</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/freelancer#proposals"
                          onClick={() => {
                            setActiveDropdown(null);
                            if (pathname === '/freelancer') {
                              const el = document.getElementById('proposals');
                              el?.scrollIntoView({ behavior: 'smooth' });
                              window.dispatchEvent(new CustomEvent('refresh-freelancer-proposals'));
                            }
                          }}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <FileText className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Proposals & Offers
                            </div>
                            <div className="text-xs text-slate-500">Review pending client proposals</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href={profileHref}
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <UserIcon className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Profile
                            </div>
                            <div className="text-xs text-slate-500">Edit skills, rate, and portfolio</div>
                          </div>
                        </NextLink>
                      </div>
                    </div>
                  )}
                </div>

                {/* Deliver Work Dropdown */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveDropdown('freelancer_deliver_work')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setActiveDropdown(
                        activeDropdown === 'freelancer_deliver_work' ? null : 'freelancer_deliver_work'
                      )
                    }
                    aria-expanded={activeDropdown === 'freelancer_deliver_work'}
                    className="px-3 py-2 rounded-lg hover:text-[#14a800] hover:bg-slate-50 transition-colors flex items-center gap-1 cursor-pointer font-medium"
                  >
                    <span>Deliver work</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </button>

                  {activeDropdown === 'freelancer_deliver_work' && (
                    <div className="absolute top-full left-0 w-64 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-xl border border-slate-200 p-2 shadow-lg space-y-1">
                        <NextLink
                          href="/contracts"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <Layers className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Your Active Contracts
                            </div>
                            <div className="text-xs text-slate-500">Track milestones and deadlines</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/freelancer/time-tracking"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <Clock className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Time Tracker
                            </div>
                            <div className="text-xs text-slate-500">Log hours and track active sessions</div>
                          </div>
                        </NextLink>
                      </div>
                    </div>
                  )}
                </div>

                {/* Manage Finances Dropdown */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveDropdown('freelancer_finances')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setActiveDropdown(
                        activeDropdown === 'freelancer_finances' ? null : 'freelancer_finances'
                      )
                    }
                    aria-expanded={activeDropdown === 'freelancer_finances'}
                    className="px-3 py-2 rounded-lg hover:text-[#14a800] hover:bg-slate-50 transition-colors flex items-center gap-1 cursor-pointer font-medium"
                  >
                    <span>Manage finances</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </button>

                  {activeDropdown === 'freelancer_finances' && (
                    <div className="absolute top-full left-0 w-64 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-xl border border-slate-200 p-2 shadow-lg space-y-1">
                        <NextLink
                          href="/freelancer"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700">
                            <DollarSign className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Reports & Earnings
                            </div>
                            <div className="text-xs text-slate-500">Overview of paid and in-review funds</div>
                          </div>
                        </NextLink>

                        <NextLink
                          href="/freelancer"
                          onClick={() => setActiveDropdown(null)}
                          className="flex items-start gap-3 p-2.5 rounded-lg hover:bg-slate-50 transition-colors group"
                        >
                          <div className="p-1.5 rounded-md bg-slate-100 text-slate-700">
                            <FileText className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-slate-900 group-hover:text-emerald-700">
                              Billings & Invoices
                            </div>
                            <div className="text-xs text-slate-500">Download payout receipts and taxes</div>
                          </div>
                        </NextLink>
                      </div>
                    </div>
                  )}
                </div>

                {/* Messages Link */}
                <NextLink
                  href="/messages"
                  onClick={() => setActiveDropdown(null)}
                  className={`px-3 py-2 rounded-lg transition-colors flex items-center gap-1.5 ${
                    pathname.startsWith('/messages')
                      ? 'text-[#14a800] bg-emerald-50/80 font-semibold'
                      : 'hover:text-[#14a800] hover:bg-slate-50'
                  }`}
                >
                  <span>Messages</span>
                  {unreadMessageCount > 0 && (
                    <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[10px] font-bold rounded-full">
                      {unreadMessageCount}
                    </span>
                  )}
                </NextLink>
              </nav>
            ) : (
              /* ---------- AUTHENTICATED CLIENT NAVIGATION (ON DASHBOARDS) ---------- */
              <nav className="hidden lg:flex items-center gap-1 xl:gap-2 2xl:gap-3 text-[14px] xl:text-[14.5px] font-medium text-slate-800 whitespace-nowrap">
                <NextLink
                  href="/client/jobs/new"
                  onClick={handlePostJobClick}
                  className={`px-2.5 xl:px-3 py-1.5 rounded-lg transition-colors font-semibold shrink-0 ${
                    pathname === '/client/jobs/new'
                      ? 'text-[#14a800] bg-emerald-50/80'
                      : 'text-[#14a800] hover:bg-slate-50'
                  }`}
                >
                  Post a Job
                </NextLink>
                <NextLink
                  href="/client"
                  className={`px-2.5 xl:px-3 py-1.5 rounded-lg transition-colors shrink-0 ${
                    isAllJobsActive
                      ? 'text-[#14a800] bg-emerald-50/80 font-semibold'
                      : 'hover:text-[#14a800] hover:bg-slate-50'
                  }`}
                >
                  <span className="hidden xl:inline">All Job Posts</span>
                  <span className="inline xl:hidden">Job Posts</span>
                </NextLink>
                <div
                  className="relative shrink-0"
                  onMouseEnter={() => setActiveDropdown('client_contracts')}
                  onMouseLeave={() => setActiveDropdown(null)}
                >
                  <NextLink
                    href="/contracts"
                    onClick={() => setActiveDropdown(null)}
                    className={`px-2.5 xl:px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 shrink-0 ${
                      isContractsActive
                        ? 'text-[#14a800] bg-emerald-50/80 font-semibold'
                        : 'hover:text-[#14a800] hover:bg-slate-50'
                    }`}
                  >
                    <span className="hidden xl:inline">All Contracts</span>
                    <span className="inline xl:hidden">Contracts</span>
                    {activeContractsCount > 0 && (
                      <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[10px] font-bold rounded-full">
                        {activeContractsCount}
                      </span>
                    )}
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                  </NextLink>

                  {activeDropdown === 'client_contracts' && (
                    <div className="absolute top-full left-0 w-80 pt-2 shadow-xl z-50">
                      <div className="bg-white rounded-xl border border-slate-200 p-2 shadow-lg space-y-1">
                        <div className="px-2.5 py-1.5 flex items-center justify-between border-b border-slate-100 mb-1">
                          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                            Active Contracts ({activeContractsCount})
                          </span>
                          <NextLink
                            href="/contracts"
                            onClick={() => setActiveDropdown(null)}
                            className="text-xs font-semibold text-[#14a800] hover:underline"
                          >
                            View all
                          </NextLink>
                        </div>

                        {activeContracts.length === 0 ? (
                          <div className="px-3 py-3 text-center text-xs text-slate-500">
                            No active contracts found.
                          </div>
                        ) : (
                          activeContracts.slice(0, 4).map((c) => (
                            <NextLink
                              key={c.id}
                              href={`/contracts/${c.id}`}
                              onClick={() => setActiveDropdown(null)}
                              className="flex items-start gap-2.5 p-2 rounded-lg hover:bg-slate-50 transition-colors group"
                            >
                              <div className="p-1.5 rounded-md bg-emerald-50 text-emerald-700 shrink-0 mt-0.5">
                                <FileText className="w-3.5 h-3.5" />
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="text-xs font-semibold text-slate-900 group-hover:text-emerald-700 truncate">
                                  {c.title || c.jobTitle}
                                </div>
                                <div className="text-[11px] text-slate-500 flex items-center justify-between mt-0.5">
                                  <span>{c.freelancerName || 'Freelancer'}</span>
                                  <span className="font-medium text-slate-700">
                                    {c.contractType === 'hourly' ? `$${c.hourlyRate || 0}/hr` : `$${c.fixedPrice || 0}`}
                                  </span>
                                </div>
                              </div>
                            </NextLink>
                          ))
                        )}

                        <div className="pt-1 border-t border-slate-100">
                          <NextLink
                            href="/contracts"
                            onClick={() => setActiveDropdown(null)}
                            className="flex items-center justify-between p-2 rounded-lg text-xs font-semibold text-[#14a800] hover:bg-emerald-50/50 transition-colors"
                          >
                            <span>Manage all contracts & timesheets</span>
                            <ArrowRight className="w-3.5 h-3.5" />
                          </NextLink>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
                <NextLink
                  href="/freelancers"
                  className={`px-2.5 xl:px-3 py-1.5 rounded-lg transition-colors shrink-0 ${
                    pathname === '/freelancers' || pathname.startsWith('/freelancers/')
                      ? 'text-[#14a800] bg-emerald-50/80 font-semibold'
                      : 'hover:text-[#14a800] hover:bg-slate-50'
                  }`}
                >
                  <span className="hidden xl:inline">Discover Talent</span>
                  <span className="inline xl:hidden">Talent</span>
                </NextLink>
                <NextLink
                  href="/client/billing"
                  className={`px-2.5 xl:px-3 py-1.5 rounded-lg transition-colors shrink-0 ${
                    pathname === '/client/billing' || pathname.startsWith('/client/billing')
                      ? 'text-[#14a800] bg-emerald-50/80 font-semibold'
                      : 'hover:text-[#14a800] hover:bg-slate-50'
                  }`}
                >
                  <span className="hidden xl:inline">Billing & Payments</span>
                  <span className="inline xl:hidden">Billing</span>
                </NextLink>
                <NextLink
                  href="/client/reports"
                  className={`px-2.5 xl:px-3 py-1.5 rounded-lg transition-colors shrink-0 ${
                    pathname === '/client/reports' || pathname.startsWith('/client/reports')
                      ? 'text-[#14a800] bg-emerald-50/80 font-semibold'
                      : 'hover:text-[#14a800] hover:bg-slate-50'
                  }`}
                >
                  Reports
                </NextLink>
                <NextLink
                  href="/messages"
                  className={`px-2.5 xl:px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 shrink-0 ${
                    pathname.startsWith('/messages')
                      ? 'text-[#14a800] bg-emerald-50/80 font-semibold'
                      : 'hover:text-[#14a800] hover:bg-slate-50'
                  }`}
                >
                  <span>Messages</span>
                  {unreadMessageCount > 0 && (
                    <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[10px] font-bold rounded-full">
                      {unreadMessageCount}
                    </span>
                  )}
                </NextLink>
              </nav>
            )}
          </div>

          {/* ================= RIGHT: Search, Notifications & Profile ================= */}
          <div className="flex items-center gap-2 sm:gap-2.5 xl:gap-3.5 shrink-0">
            {/* Global Active Timer Indicator (Freelancer mode only) */}
            {authLoaded && user && !isClientMode && (
              <GlobalTimerPill userId={user.id} isFreelancer={!isClientMode} />
            )}

            {/* Unified Upwork Search Component on tablet & desktop (ONLY WHEN AUTHENTICATED) */}
            {user && (
              <NavbarSearch className="hidden sm:block w-40 md:w-48 lg:w-40 xl:w-56 2xl:w-72 shrink-0" />
            )}

            {/* Mobile Search Toggle on screens < sm (ONLY WHEN AUTHENTICATED) */}
            {user && (
              <button
                type="button"
                onClick={() => setMobileSearchOpen(!mobileSearchOpen)}
                aria-label="Toggle search bar"
                aria-expanded={mobileSearchOpen}
                className="p-2 sm:hidden text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer shrink-0"
              >
                <Search className="w-5 h-5" />
              </button>
            )}

            {/* Quick Saved Jobs only on authenticated dashboard routes */}
            {user && (
              <NextLink
                href="/saved"
                className="relative p-2 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-full transition-colors hidden sm:block shrink-0"
                title="Saved jobs"
              >
                <Bookmark className="w-5 h-5" />
                {savedJobIds.length > 0 && (
                  <span className="absolute top-0.5 right-0.5 w-4 h-4 bg-[#14a800] text-white text-[10px] font-bold rounded-full flex items-center justify-center">
                    {savedJobIds.length}
                  </span>
                )}
              </NextLink>
            )}

            {/* ---------- AUTHENTICATED OR MARKETING RIGHT ELEMENTS ---------- */}
            {!authLoaded ? (
              <div className="h-9 w-20 sm:w-28" />
            ) : user ? (
              <>
                {/* Help Icon */}
                <NextLink
                  href="/jobs"
                  className="p-2 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-full transition-colors hidden sm:block shrink-0"
                  title="Help & Support"
                >
                  <HelpCircle className="w-5 h-5" />
                </NextLink>

                {/* Real-time Notifications Popover */}
                <NotificationPopover userId={user?.id} />

                {/* Direct Messages / Chat Link (shown on sm/md when center nav is hidden; hidden on lg+ to prevent redundancy with nav Messages link) */}
                <NextLink
                  href="/messages"
                  className={`relative p-2 rounded-full transition-colors hidden sm:block lg:hidden shrink-0 ${
                    pathname.startsWith('/messages')
                      ? 'text-[#14a800] bg-emerald-50'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                  }`}
                  title="Messages"
                >
                  <MessageSquare className="w-5 h-5" />
                  {unreadMessageCount > 0 && (
                    <span
                      id="navbar-unread-messages-badge"
                      className="absolute top-0.5 right-0.5 w-4 h-4 bg-[#14a800] text-white text-[10px] font-bold rounded-full flex items-center justify-center"
                    >
                      {unreadMessageCount > 9 ? '9+' : unreadMessageCount}
                    </span>
                  )}
                </NextLink>

                {/* Profile Avatar & Dark Upwork-Style Dropdown */}
                <div className="relative shrink-0" ref={profileDropdownRef}>
                  <button
                    type="button"
                    onClick={() => setProfileMenuOpen(!profileMenuOpen)}
                    aria-expanded={profileMenuOpen}
                    aria-haspopup="true"
                    className="flex items-center p-0.5 rounded-full hover:ring-2 hover:ring-[#14a800]/30 transition-all cursor-pointer select-none"
                    title="Account profile & settings"
                  >
                    <div className="relative">
                      {profile?.avatar_url ? (
                        <Image
                          src={profile.avatar_url}
                          alt={displayName}
                          width={40}
                          height={40}
                          unoptimized
                          className="w-9 h-9 sm:w-10 sm:h-10 rounded-full object-cover border border-slate-200 shadow-xs"
                        />
                      ) : (
                        <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-gradient-to-tr from-emerald-600 to-[#14a800] text-white font-bold flex items-center justify-center text-xs sm:text-sm shadow-xs border border-emerald-400">
                          {initials}
                        </div>
                      )}
                      <span className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-[#14a800] border-2 border-white rounded-full" />
                    </div>
                  </button>

                  {/* ================= DARK PROFILE DROPDOWN (UPWORK STYLE) ================= */}
                  {profileMenuOpen && (
                    <div
                      className="absolute right-0 top-full mt-2 w-72 sm:w-80 rounded-2xl bg-[#141b24] text-slate-100 border border-slate-700/80 shadow-2xl py-2 z-50 text-sm animate-fadeIn"
                      role="menu"
                      aria-orientation="vertical"
                    >
                      {/* 1. User Info Header */}
                      <div className="px-4 py-3 border-b border-slate-800 flex items-center gap-3">
                        <div className="relative shrink-0">
                          {profile?.avatar_url ? (
                            <Image
                              src={profile.avatar_url}
                              alt={displayName}
                              width={44}
                              height={44}
                              unoptimized
                              className="w-11 h-11 rounded-full object-cover border border-emerald-500"
                            />
                          ) : (
                            <div className="w-11 h-11 rounded-full bg-emerald-600 text-white font-bold flex items-center justify-center text-sm shadow-xs border border-emerald-400">
                              {initials}
                            </div>
                          )}
                          <span className="absolute bottom-0 right-0 w-3 h-3 bg-[#14a800] border-2 border-[#141b24] rounded-full" />
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="font-semibold text-white truncate text-[15px]">
                            {displayName}
                          </div>
                          <div className="text-xs text-slate-400 flex items-center gap-1.5 mt-0.5">
                            <span className="inline-block w-2 h-2 rounded-full bg-[#14a800]" />
                            <span className="font-medium text-emerald-400">{displayRole}</span>
                          </div>
                          <div className="text-[11px] text-slate-500 truncate mt-0.5">
                            {user.email}
                          </div>
                        </div>
                      </div>

                      {/* 2. Primary Profile Action */}
                      <div className="p-2 border-b border-slate-800/80 space-y-0.5">
                        <NextLink
                          href={profileHref}
                          onClick={() => setProfileMenuOpen(false)}
                          className="flex items-center justify-between px-3 py-2 rounded-xl text-slate-200 hover:text-white hover:bg-slate-800/80 transition-colors"
                        >
                          <div className="flex items-center gap-2.5">
                            <UserIcon className="w-4 h-4 text-emerald-400" />
                            <span>Your profile</span>
                          </div>
                          <span className="text-[11px] text-[#14a800] font-semibold bg-emerald-950/80 px-2 py-0.5 rounded-full border border-emerald-800/40">
                            Active
                          </span>
                        </NextLink>

                        <button
                          type="button"
                          onClick={() => {
                            setProfileMenuOpen(false);
                            setIsEditProfileModalOpen(true);
                          }}
                          className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-slate-200 hover:text-white hover:bg-slate-800/80 transition-colors text-left cursor-pointer"
                        >
                          <div className="flex items-center gap-2.5">
                            <Edit3 className="w-4 h-4 text-emerald-400" />
                            <span>Edit profile</span>
                          </div>
                          <span className="text-[11px] text-slate-400">Customise</span>
                        </button>

                        <NextLink
                          href="/settings/ai-connections"
                          onClick={() => setProfileMenuOpen(false)}
                          className="flex items-center justify-between px-3 py-2 rounded-xl text-slate-200 hover:text-white hover:bg-slate-800/80 transition-colors"
                        >
                          <div className="flex items-center gap-2.5">
                            <Sparkles className="w-4 h-4 text-emerald-400" />
                            <span>AI Connections</span>
                          </div>
                          <span className="text-[11px] text-slate-400">MCP</span>
                        </NextLink>

                        <NextLink
                          href="/saved"
                          onClick={() => setProfileMenuOpen(false)}
                          className="flex items-center justify-between px-3 py-2 rounded-xl text-slate-200 hover:text-white hover:bg-slate-800/80 transition-colors"
                        >
                          <div className="flex items-center gap-2.5">
                            <Bookmark className="w-4 h-4 text-slate-400" />
                            <span>Saved jobs</span>
                          </div>
                          {savedJobIds.length > 0 && (
                            <span className="text-xs font-bold text-slate-400">
                              {savedJobIds.length}
                            </span>
                          )}
                        </NextLink>

                        <NextLink
                          href={isClientMode ? '/client' : '/freelancer'}
                          onClick={() => setProfileMenuOpen(false)}
                          className="flex items-center gap-2.5 px-3 py-2 rounded-xl text-slate-200 hover:text-white hover:bg-slate-800/80 transition-colors"
                        >
                          <FileText className="w-4 h-4 text-slate-400" />
                          <span>{isClientMode ? 'Manage jobs' : 'Proposals & stats'}</span>
                        </NextLink>

                        <NextLink
                          href={isClientMode ? '/client/billing' : '/contracts'}
                          onClick={() => setProfileMenuOpen(false)}
                          className="flex items-center gap-2.5 px-3 py-2 rounded-xl text-slate-200 hover:text-white hover:bg-slate-800/80 transition-colors"
                        >
                          <CreditCard className="w-4 h-4 text-slate-400" />
                          <span>{isClientMode ? 'Billing & Payments' : 'Contracts & Escrow'}</span>
                        </NextLink>
                      </div>

                      {/* 3. Role Switcher (Client / Freelancer) */}
                      <div className="p-2 border-b border-slate-800/80">
                        <button
                          type="button"
                          onClick={handleRoleSwitch}
                          disabled={switchingRole}
                          className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-slate-200 hover:text-white hover:bg-slate-800/80 transition-colors group cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed text-left"
                        >
                          <div className="flex items-center gap-2.5">
                            {switchingRole ? (
                              <Loader2 className="w-4 h-4 text-emerald-400 animate-spin" />
                            ) : (
                              <Repeat className="w-4 h-4 text-emerald-400 group-hover:rotate-180 transition-transform duration-300" />
                            )}
                            <span>
                              {isClientMode ? 'Switch to Freelancer' : 'Switch to Client'}
                            </span>
                          </div>
                          <span className="text-[11px] text-slate-400">
                            {isClientMode ? 'Find work' : 'Hire'}
                          </span>
                        </button>
                        {roleSwitchError && (
                          <div className="px-3 pt-1 text-[11px] text-rose-400">
                            {roleSwitchError}
                          </div>
                        )}
                      </div>

                      {/* 4. Appearance & Preferences */}
                      <div className="p-2 border-b border-slate-800/80 space-y-0.5">
                        <button
                          type="button"
                          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
                          className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors text-left cursor-pointer"
                        >
                          <div className="flex items-center gap-2.5">
                            {theme === 'dark' ? (
                              <Moon className="w-4 h-4 text-slate-400" />
                            ) : (
                              <Sun className="w-4 h-4 text-amber-400" />
                            )}
                            <span>Theme</span>
                          </div>
                          <span className="text-xs text-slate-400 capitalize">
                            {theme} mode
                          </span>
                        </button>
                      </div>

                      {/* 5. Logout */}
                      <div className="p-2">
                        <button
                          type="button"
                          onClick={handleLogout}
                          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-rose-300 hover:text-rose-200 hover:bg-rose-950/40 transition-colors text-left font-medium cursor-pointer"
                        >
                          <LogOut className="w-4 h-4 text-rose-400" />
                          <span>Log out</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </>
            ) : (
              /* ---------- LOGGED OUT PUBLIC BUTTONS (UPWORK STYLE) ---------- */
              <>
                <NextLink
                  href="/login"
                  className="hidden sm:inline-flex items-center justify-center px-3 xl:px-4 h-9 sm:h-[40px] rounded-full text-[13.5px] xl:text-[14.5px] font-medium text-[#141414] hover:text-[#14a800] hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap"
                >
                  Log in
                </NextLink>

                <NextLink
                  href="/signup"
                  className="inline-flex items-center justify-center px-4 sm:px-5 xl:px-6 h-9 sm:h-[40px] rounded-full text-[13.5px] xl:text-[14.5px] font-semibold text-white bg-[#14a800] hover:bg-[#108a00] active:scale-[0.98] transition-all shadow-xs shrink-0 cursor-pointer whitespace-nowrap"
                >
                  <span>Sign up</span>
                </NextLink>
              </>
            )}

            {/* Mobile Hamburger Button */}
            <button
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              type="button"
              className="p-1.5 sm:p-2 lg:hidden text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer shrink-0"
              aria-label="Toggle navigation menu"
            >
              {mobileMenuOpen ? <X className="w-5 h-5 sm:w-6 sm:h-6" /> : <Menu className="w-5 h-5 sm:w-6 sm:h-6" />}
            </button>
          </div>
        </div>
      </div>

      {/* ================= MOBILE EXPANDABLE SEARCH BAR (< sm) (ONLY WHEN AUTHENTICATED) ================= */}
      {user && mobileSearchOpen && (
        <div className="sm:hidden px-4 py-2.5 bg-white border-t border-slate-100 shadow-sm animate-in fade-in-0 duration-150">
          <NavbarSearch
            className="w-full"
            autoFocus
            onSearchSubmit={() => setMobileSearchOpen(false)}
          />
        </div>
      )}

      {/* ================= MOBILE DRAWER MENU ================= */}
      {mobileMenuOpen && (
        <div className="lg:hidden border-t border-slate-200 bg-white px-4 pt-3 pb-6 space-y-3 shadow-lg">
          {/* Mobile Search inside Drawer (ONLY WHEN AUTHENTICATED) */}
          {user && (
            <div className="pt-1 pb-1">
              <NavbarSearch
                className="w-full"
                onSearchSubmit={() => setMobileMenuOpen(false)}
              />
            </div>
          )}
          {/* Authenticated Mobile User Header */}
          {user ? (
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 space-y-2.5">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-[#14a800] text-white font-bold flex items-center justify-center text-sm">
                  {initials}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-slate-900 truncate">{displayName}</div>
                  <div className="text-xs text-emerald-700 font-medium">{displayRole}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={handleRoleSwitch}
                disabled={switchingRole}
                className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 active:bg-slate-100 transition-colors cursor-pointer disabled:opacity-60"
              >
                {switchingRole ? (
                  <Loader2 className="w-3.5 h-3.5 text-[#14a800] animate-spin" />
                ) : (
                  <Repeat className="w-3.5 h-3.5 text-[#14a800]" />
                )}
                <span>{isClientMode ? 'Switch to Freelancer Mode' : 'Switch to Client Mode'}</span>
              </button>
              {roleSwitchError && (
                <div className="text-[11px] text-rose-600 font-medium text-center">
                  {roleSwitchError}
                </div>
              )}
            </div>
          ) : null}

          {/* Nav Links */}
          <div className="space-y-1">
            <NextLink
              href="/jobs"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <span>Find work (Jobs)</span>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/freelancers"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <span>Find talent (Freelancers)</span>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/messages"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <div className="flex items-center gap-2">
                <span>Messages</span>
                {unreadMessageCount > 0 && (
                  <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[10px] font-bold rounded-full">
                    {unreadMessageCount}
                  </span>
                )}
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/freelancer#proposals"
              onClick={() => {
                setMobileMenuOpen(false);
                if (pathname === '/freelancer') {
                  const el = document.getElementById('proposals');
                  el?.scrollIntoView({ behavior: 'smooth' });
                  window.dispatchEvent(new CustomEvent('refresh-freelancer-proposals'));
                }
              }}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <span>Freelancer Hub & Proposals</span>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/freelancer/time-tracking"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <span>Time Tracker &amp; Work Diary</span>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/client/jobs/new"
              onClick={handlePostJobClick}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <div className="flex items-center gap-2">
                <Briefcase className="w-4 h-4 text-[#14a800]" />
                <span>Post a Job</span>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/client"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <span>Client Dashboard & Jobs</span>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/contracts"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <div className="flex items-center gap-2">
                <span>All Contracts</span>
                {activeContractsCount > 0 && (
                  <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[11px] font-bold rounded-full">
                    {activeContractsCount}
                  </span>
                )}
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/client/billing"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <span>Billing & Payments</span>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/client/reports"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <span>Reports & Timesheets</span>
              <ArrowRight className="w-4 h-4 text-slate-400" />
            </NextLink>

            <NextLink
              href="/saved"
              onClick={() => setMobileMenuOpen(false)}
              className="flex items-center justify-between p-2.5 rounded-lg text-slate-800 font-medium hover:bg-slate-50"
            >
              <div className="flex items-center gap-2">
                <span>Saved Jobs</span>
                {savedJobIds.length > 0 && (
                  <span className="px-1.5 py-0.2 bg-[#14a800] text-white text-[11px] font-bold rounded-full">
                    {savedJobIds.length}
                  </span>
                )}
              </div>
              <Bookmark className="w-4 h-4 text-slate-400" />
            </NextLink>
          </div>

          {/* Action buttons on mobile */}
          <div className="pt-3 border-t border-slate-100 flex flex-col gap-2">
            {user ? (
              <button
                type="button"
                onClick={handleLogout}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-full text-sm font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 transition-colors"
              >
                <LogOut className="w-4 h-4" />
                <span>Log out</span>
              </button>
            ) : (
              <>
                <NextLink
                  href="/signup"
                  onClick={() => setMobileMenuOpen(false)}
                  className="w-full flex items-center justify-center gap-2 py-3 rounded-full text-sm font-semibold text-white bg-[#14a800] hover:bg-[#108a00] shadow-sm"
                >
                  <span>Sign up</span>
                  <ArrowRight className="w-4 h-4" />
                </NextLink>

                <NextLink
                  href="/login"
                  onClick={() => setMobileMenuOpen(false)}
                  className="w-full flex items-center justify-center py-2.5 rounded-full text-sm font-semibold text-slate-800 hover:bg-slate-100"
                >
                  Log in
                </NextLink>
              </>
            )}
          </div>
        </div>
      )}

      {/* Real-time Floating In-App Message Toast Notification */}
      {messageToast && (
        <div className="fixed bottom-5 right-5 z-50 animate-in fade-in slide-in-from-bottom-4 duration-300">
          <div className="bg-slate-900 text-white rounded-2xl p-4 shadow-2xl border border-slate-700/80 flex items-start gap-3 max-w-sm">
            <div className="w-9 h-9 rounded-xl bg-[#14a800] text-white flex items-center justify-center shrink-0 shadow-xs">
              <MessageSquare className="w-4.5 h-4.5" />
            </div>
            <div className="flex-1 min-w-0">
              <h4 className="text-xs font-bold text-white truncate">{messageToast.title}</h4>
              <p className="text-xs text-slate-300 mt-0.5 line-clamp-2">{messageToast.message}</p>
              <div className="flex items-center gap-3 mt-2.5">
                <NextLink
                  href={messageToast.link}
                  onClick={() => setMessageToast(null)}
                  className="text-xs font-semibold text-[#14a800] hover:text-emerald-400 hover:underline"
                >
                  Open Chat →
                </NextLink>
                <button
                  type="button"
                  onClick={() => setMessageToast(null)}
                  className="text-xs text-slate-400 hover:text-white"
                >
                  Dismiss
                </button>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setMessageToast(null)}
              className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
      {/* Profile Customization & Edit Modal */}
      <ProfileEditModal
        isOpen={isEditProfileModalOpen}
        onClose={() => setIsEditProfileModalOpen(false)}
        initialRole={isClientMode ? 'client' : 'freelancer'}
        onProfileUpdated={() => {
          router.refresh();
        }}
      />
    </header>
  );
}
