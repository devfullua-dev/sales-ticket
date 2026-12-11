'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { RegisterInput } from '@tickets/shared';
import { api, call } from '@/api/client';
import { applyFieldErrors, Button, Card, ErrorBox, Field, Input } from '@/components/ui';
import { useRouter } from '@/i18n/navigation';
import { useAuth } from '@/lib/auth';

type Form = z.input<typeof RegisterInput>;

export default function RegisterPage() {
  const t = useTranslations('auth');
  const { login } = useAuth();
  const router = useRouter();
  const form = useForm<Form>({ resolver: zodResolver(RegisterInput) });
  const m = useMutation({
    mutationFn: (body: Form) => call(api.POST('/api/auth/register', { body: body as z.output<typeof RegisterInput> })),
    onSuccess: (r) => {
      login(r.token, r.user);
      router.replace('/');
    },
    onError: (e) => applyFieldErrors(e, form.setError),
  });
  const err = form.formState.errors;
  return (
    <div className="mx-auto max-w-md">
      <Card title={t('registerTitle')}>
        <form onSubmit={form.handleSubmit((v) => m.mutate(v))} className="space-y-4" noValidate>
          <Field id="name" label={t('name')} error={err.name && t('required')}>
            <Input id="name" autoComplete="name" invalid={!!err.name} {...form.register('name')} />
          </Field>
          <Field id="email" label={t('email')} error={err.email && t('invalidEmail')}>
            <Input id="email" type="email" autoComplete="email" invalid={!!err.email} {...form.register('email')} />
          </Field>
          <Field id="password" label={t('password')} error={err.password && t('passwordMin')} hint={t('passwordMin')}>
            <Input id="password" type="password" autoComplete="new-password" invalid={!!err.password} {...form.register('password')} />
          </Field>
          <ErrorBox error={m.error} />
          <Button type="submit" loading={m.isPending} className="w-full">
            {t('register')}
          </Button>
        </form>
      </Card>
    </div>
  );
}
