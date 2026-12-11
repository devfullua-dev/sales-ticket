# CLAUDE.md — Ticket Sales (тестове завдання 14)

Сервіс продажу квитків на концерти. Монорепозиторій pnpm.

## ⛔ Git

- **Ніколи не виконувати `git push`** і не завантажувати код на GitHub/інші remotes. Тільки локальні комміти.
- Комміти — осмислені, за етапами роботи. Перед коммітом: `pnpm typecheck && pnpm lint && pnpm test:unit`.
- Не коммітити `.env`, `node_modules`, `.next`, `dist`, `coverage`, `playwright-report`, секрети.

## Архітектура

```
apps/api        NestJS: REST + OpenAPI (/docs) + Socket.IO (Redis-адаптер). 2 копії за nginx.
                Також містить окремий entrypoint платіжної заглушки (src/stub/main.ts → сервіс `paystub`).
apps/worker     NestJS standalone: обробники BullMQ + DB-sweeper (відновлення після втрати Redis).
apps/web        Next.js 15 App Router, React 19, next-intl (uk/en/pl), TanStack Query, RHF, Tailwind.
                API-клієнт генерується з OpenAPI: src/api/openapi.json → src/api/schema.d.ts (openapi-typescript + openapi-fetch).
packages/shared Zod-схеми вводу, константи правил, гроші, ціни, повернення, плюралізація. Без node-залежностей.
packages/core   Prisma-схема, міграції, сід, доменні сервіси, спільні для api та worker
                (проводки, утримання, оплата, повернення, лист очікування, черга, outbox листів, QR).
```

Джерело правди — Postgres. Redis — лише BullMQ, кеш рангу черги, Socket.IO-адаптер, rate-limit.
Усі таймінги (утримання, пропозиції, дедлайни) рахуються за `now()` Postgres, а не за чергами.

## Команди

```bash
pnpm install
pnpm build                     # shared → core → api/worker → web
pnpm typecheck                 # tsc --noEmit у всіх пакетах
pnpm lint                      # eslint
pnpm test:unit                 # vitest без інфраструктури (shared, чисті функції)
pnpm infra:up                  # postgres:55432 + redis:56379 + mailpit для тестів (docker-compose.test.yml)
pnpm test:integration          # vitest на справжніх Postgres/Redis (потрібен infra:up)
pnpm test:e2e                  # Playwright проти `docker compose up` (http://localhost:8080)
pnpm db:migrate                # prisma migrate deploy (packages/core)
pnpm db:seed                   # ідемпотентний сід (SEED_SCALE=full|small)
pnpm openapi                   # згенерувати openapi.json з api та типи клієнта web
pnpm openapi:check             # те саме + git diff --exit-code (CI)
cp .env.example .env && docker compose up --build   # повний стек
```

Порти на хості: nginx `8080` (web + `/api` + `/socket.io` + `/stub`), mailpit UI `8025`,
postgres `55432`, redis `56379`.

## Правила проєкту

- TypeScript strict. Без `any` і без `@ts-ignore`/`@ts-expect-error` без коментаря-обґрунтування.
- Типи відповідей API у web — лише з `src/api/schema.d.ts` (генерується). Не писати їх руками.
- Вхід валідувати Zod-схемами з `@tickets/shared`; відповіді описувати Zod-схемами в api (`ApiZodResponse`).
- Помилки — тільки `AppError(code, status, message)`; формат `{ error: { code, message, details? }, requestId }`.
- Гроші — копійки, цілі числа. Кожна фінансова операція — `postLedger()` з сумою проводок 0.
- Блокування та ліміти — сирим SQL у транзакції (`FOR UPDATE`, `pg_advisory_xact_lock`, умовні UPDATE).
- Фонові задачі ідемпотентні по стану в БД; jobId детермінований; повтори безпечні.
- Час у правилах береться з env (`HOLD_TTL_SECONDS` тощо) — тести його підміняють.
- Зовнішніх сервісів немає: платежі — `paystub`, пошта — `mailpit`.
