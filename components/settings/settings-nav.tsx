'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { User, Sparkles } from 'lucide-react';

const SETTINGS_TABS = [
  {
    href: '/settings/profile',
    label: 'Profile & Account',
    icon: User,
  },
  {
    href: '/settings/ai-connections',
    label: 'AI Connections',
    icon: Sparkles,
  },
];

export default function SettingsNav() {
  const pathname = usePathname();

  return (
    <nav
      aria-label="Settings sections"
      className="flex items-center gap-2 border-b border-slate-200 pb-3 mb-6 overflow-x-auto"
    >
      {SETTINGS_TABS.map((tab) => {
        const isActive =
          pathname === tab.href || pathname.startsWith(`${tab.href}/`);
        const Icon = tab.icon;
        return (
          <Link
            key={tab.href}
            href={tab.href}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold whitespace-nowrap transition-colors ${
              isActive
                ? 'bg-[#14a800]/10 text-[#108a00] border border-[#14a800]/25'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 border border-transparent'
            }`}
          >
            <Icon className="w-4 h-4" />
            <span>{tab.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
