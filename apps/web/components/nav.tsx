'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Bell, Mail, MessagesSquare, Send, Settings } from 'lucide-react';
import { cn } from '@/lib/utils';

const ITEMS = [
  { href: '/tracker', label: 'Email tracker', icon: Mail },
  { href: '/applications', label: 'Applications', icon: Send },
  { href: '/recruiters', label: 'Recruiters', icon: MessagesSquare },
  { href: '/inbox', label: 'Needs you', icon: Bell },
  { href: '/settings', label: 'Settings', icon: Settings },
];

export function Nav({ openTasks = 0, awaitingApproval = 0 }: { openTasks?: number; awaitingApproval?: number }) {
  const path = usePathname();
  return (
    <nav className="sticky top-0 z-20 flex shrink-0 gap-1 overflow-x-auto border-b border-zinc-200 bg-white px-2 py-2 text-sm md:h-screen md:w-56 md:flex-col md:overflow-visible md:border-b-0 md:border-r md:px-3 md:py-4 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="hidden px-2 pb-4 md:block">
        <div className="text-base font-semibold tracking-tight">career-ops</div>
        <div className="text-xs text-zinc-500">your job agent</div>
      </div>
      {ITEMS.map(({ href, label, icon: Icon }) => {
        const active = path.startsWith(href);
        const badge = href === '/inbox' ? openTasks : href === '/applications' ? awaitingApproval : 0;
        return (
          <Link
            key={href}
            href={href}
            className={cn(
              'flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 no-underline text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100',
              active && 'bg-zinc-100 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100',
            )}
          >
            <Icon size={17} />
            {label}
            {badge > 0 && (
              <span aria-label={`${badge} waiting`} className={cn('ml-auto rounded-full px-2 text-xs font-semibold leading-5 text-white', href === '/inbox' ? 'bg-red-500' : 'bg-sky-500')}>
                {badge}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
