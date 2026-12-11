'use client';
import { useLocale, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { Link, usePathname, useRouter } from '@/i18n/navigation';
import { routing } from '@/i18n/routing';
import { useAuth } from '@/lib/auth';
import { cx } from './ui';

export function Header() {
  const t = useTranslations('nav');
  const { user, logout, ready } = useAuth();
  const locale = useLocale();
  const pathname = usePathname();
  const router = useRouter();
  const search = useSearchParams();
  const links: { href: string; label: string; show: boolean }[] = [
    { href: '/', label: t('events'), show: true },
    { href: '/account', label: t('account'), show: user?.role === 'buyer' },
    { href: '/organizer', label: t('organizer'), show: user?.role === 'organizer' },
    { href: '/checkin', label: t('checkin'), show: user?.role === 'controller' || user?.role === 'organizer' },
    { href: '/finance', label: t('finance'), show: user?.role === 'finance' },
  ];
  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/90 backdrop-blur">
      <nav aria-label={t('main')} className="mx-auto flex max-w-7xl flex-wrap items-center gap-2 px-4 py-3">
        <Link href="/" className="mr-4 text-lg font-bold text-indigo-700">
          🎫 {t('brand')}
        </Link>
        {links
          .filter((l) => l.show)
          .map((l) => (
            <Link
              key={l.href}
              href={l.href}
              aria-current={pathname === l.href ? 'page' : undefined}
              className={cx('rounded-md px-3 py-1.5 text-sm', pathname === l.href ? 'bg-indigo-50 font-semibold text-indigo-700' : 'text-slate-700 hover:bg-slate-100')}
            >
              {l.label}
            </Link>
          ))}
        <div className="ml-auto flex items-center gap-2">
          <label className="sr-only" htmlFor="locale">
            {t('language')}
          </label>
          <select
            id="locale"
            value={locale}
            onChange={(e) => router.replace(`${pathname}${search.size ? `?${search.toString()}` : ''}`, { locale: e.target.value })}
            className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
          >
            {routing.locales.map((l) => (
              <option key={l} value={l}>
                {l.toUpperCase()}
              </option>
            ))}
          </select>
          {ready &&
            (user ? (
              <>
                <span className="hidden text-sm text-slate-600 sm:inline" data-testid="whoami">
                  {user.name} · {t(`roles.${user.role}`)}
                </span>
                <button onClick={logout} className="rounded-md px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100">
                  {t('logout')}
                </button>
              </>
            ) : (
              <Link href="/login" className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-indigo-500">
                {t('login')}
              </Link>
            ))}
        </div>
      </nav>
    </header>
  );
}
