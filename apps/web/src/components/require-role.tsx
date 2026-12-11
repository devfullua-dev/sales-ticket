'use client';
import { useTranslations } from 'next-intl';
import { useEffect, type ReactNode } from 'react';
import { useRouter } from '@/i18n/navigation';
import { useAuth } from '@/lib/auth';
import { Empty, Spinner } from './ui';

type Role = 'buyer' | 'organizer' | 'controller' | 'finance';

export function RequireRole({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const { user, ready } = useAuth();
  const router = useRouter();
  const t = useTranslations('common');
  useEffect(() => {
    if (ready && !user) router.replace(`/login?next=${encodeURIComponent(window.location.pathname.replace(/^\/(uk|en|pl)/, ''))}`);
  }, [ready, user, router]);
  if (!ready || !user) return <Spinner label={t('loading')} />;
  if (!roles.includes(user.role)) return <Empty>{t('forbidden')}</Empty>;
  return <>{children}</>;
}
