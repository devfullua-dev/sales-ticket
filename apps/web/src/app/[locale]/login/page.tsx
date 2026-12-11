'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { LoginInput } from '@tickets/shared';
import { api, call } from '@/api/client';
import { applyFieldErrors, Button, Card, ErrorBox, Field, Input } from '@/components/ui';
import { Link, useRouter } from '@/i18n/navigation';
import { useAuth } from '@/lib/auth';

type Form = z.input<typeof LoginInput>;
const HOME: Record<string, string> = { buyer: '/', organizer: '/organizer', controller: '/checkin', finance: '/finance' };

export default function LoginPage() {
  const t = useTranslations('auth');
  const { login } = useAuth();
  const router = useRouter();
  const next = useSearchParams().get('next');
  const form = useForm<Form>({ resolver: zodResolver(LoginInput) });
  const m = useMutation({
    mutationFn: (body: Form) => call(api.POST('/api/auth/login', { body: body as z.output<typeof LoginInput> })),
    onSuccess: (r) => {
      login(r.token, r.user);
      router.replace(next && next.startsWith('/') ? next : (HOME[r.user.role] ?? '/'));
    },
    onError: (e) => applyFieldErrors(e, form.setError),
  });
  const err = form.formState.errors;
  return (
    <div className="mx-auto max-w-md">
      <Card title={t('loginTitle')}>
        <form onSubmit={form.handleSubmit((v) => m.mutate(v))} className="space-y-4" noValidate>
          <Field id="email" label={t('email')} error={err.email && t('invalidEmail')}>
            <Input id="email" type="email" autoComplete="username" invalid={!!err.email} {...form.register('email')} />
          </Field>
          <Field id="password" label={t('password')} error={err.password && t('required')}>
            <Input id="password" type="password" autoComplete="current-password" invalid={!!err.password} {...form.register('password')} />
          </Field>
          <ErrorBox error={m.error} />
          <Button type="submit" loading={m.isPending} className="w-full">
            {t('login')}
          </Button>
        </form>
        <p className="mt-4 text-sm text-slate-600">
          {t('noAccount')}{' '}
          <Link className="text-indigo-700 underline" href="/register">
            {t('register')}
          </Link>
        </p>
        <p className="mt-2 text-xs text-slate-500">{t('demoHint')}</p>
      </Card>
    </div>
  );
}
