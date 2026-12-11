import { defineRouting } from 'next-intl/routing';
import { LOCALES } from '@tickets/shared';

export const routing = defineRouting({ locales: [...LOCALES], defaultLocale: 'uk', localePrefix: 'always' });
export type Locale = (typeof routing.locales)[number];
