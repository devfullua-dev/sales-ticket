# Ticket Sales: concert ticket service

Buyers pick seats on a live seat map of up to 10,000 places. They pay through a payment stub, get QR tickets and can transfer or return them. Organizers set up halls and events, promo codes, cancellations and payouts. Gate controllers scan QR codes, and the finance role sees reports, reconciliation and failed jobs. The UI is available in uk, en and pl.

```
apps/api        NestJS: REST + OpenAPI (/docs) + Socket.IO (Redis adapter). Two copies behind nginx.
                Also holds the payment stub entrypoint (src/stub/main.ts → service `paystub`).
apps/worker     NestJS standalone: BullMQ processors + Postgres-driven sweeper.
apps/web        Next.js 15 App Router, React 19, next-intl (uk/en/pl), TanStack Query, react-hook-form, Tailwind.
packages/shared Zod input schemas, rule constants, money, pricing, refund policy (no Node deps).
packages/core   Prisma schema + SQL migrations, seed, domain services shared by api and worker.
```

PostgreSQL 16 is the **source of truth**. Redis 7 holds only BullMQ queues, the Socket.IO adapter, the provider rate limiter and caches. Losing Redis loses no state.

---

## Running

```bash
cp .env.example .env && docker compose up --build
```

| What | Where |
| --- | --- |
| Web app | http://localhost:8080 (`/uk`, `/en`, `/pl`) |
| Swagger / OpenAPI | http://localhost:8080/docs (JSON: `/docs/openapi.json`) |
| Payment stub pages | http://localhost:8080/stub/pay/… (opened by checkout) |
| Mailbox (mailpit) | http://localhost:8025 |
| Postgres / Redis on the host | `localhost:15432` / `localhost:16379` (tests: `15433` / `16380`) |

Host ports are kept below 49152. On Windows, Hyper-V/WinNAT reserves random blocks of the dynamic range (49152–65535) at boot, so a port there can be refused after a restart.

The one-shot `migrate` container applies migrations, then runs the idempotent seed. Everything else waits for it, so no other manual steps are needed. The full seed (`SEED_SCALE=full`) takes a few minutes the first time. `SEED_SCALE=small` gives about 1% of the volume, which is useful for CI.

To force a socket onto one api copy, add `?node=a` or `?node=b` to any page URL. nginx routes `/node-a/socket.io` to `api1` and `/node-b/socket.io` to `api2`. This is how two browsers watch the same map through different copies.

Chaos mode for the payment stub: set `PAYSTUB_CHAOS=true` in `.env` and run `docker compose up -d`. It turns on lost, duplicated, delayed (≤ 60 s), reordered and badly signed webhooks, and a 503 on every 10th API request.

Refused refunds: set `PAYSTUB_REFUND_FAIL_RATE` (0–1, default 0) and the stub answers that share of refunds with `refund.failed`.

### Demo logins (password for all: `Passw0rd!`)

| Role | Logins |
| --- | --- |
| Buyer | `buyer1@tickets.local` … `buyer50000@tickets.local` |
| Organizer | `organizer1@tickets.local` … `organizer5@tickets.local` |
| Gate controller | `controller1@tickets.local` … `controller10@tickets.local` |
| Finance | `finance1@tickets.local`, `finance2@tickets.local` |

Seed volume:
- **Users:** 50,000.
- **Venues:** 30. One of them has 10,000 places: seated sectors plus a dance floor.
- **Events:** 2,000. 20 of them open sales 10 minutes after seeding, so the countdown and queue can be watched.
- **Tickets:** about 1,000,000 sold, with matching payments and ledger entries.
- **Promo code:** `DEMO10` (10%) on every event.

### Tests and checks

```bash
pnpm install
pnpm typecheck && pnpm lint          # tsc --noEmit in every package, eslint
pnpm test:unit                       # shared rules/pricing + web plurals/money (no infrastructure)
pnpm infra:up                        # Postgres :15433 + Redis :16380 on tmpfs (docker-compose.test.yml)
pnpm test:integration                # 38 tests on real Postgres + Redis (fresh database per run)
pnpm openapi:check                   # regenerate openapi.json + web client types, fail on diff
cp .env.example .env && docker compose up --build -d
pnpm --filter @tickets/web exec playwright install chromium
pnpm test:e2e                        # Playwright against http://localhost:8080
```

The integration suite starts **two api copies, the payment stub and worker instances in one process**, against a real database (`apps/api/test`). Durations are shortened through env: hold 6 s, offer 4 s, payout delay 1 s. Each invariant and acceptance check maps to a test:

| File | Covers |
| --- | --- |
| `01-seats` | 200 concurrent holds of the same seats via both copies → exactly one; multi-seat hold all-or-nothing; DB unique index |
| `02-limits` | 10×2 tickets at limit 6 → 3 orders / 6 seats; dance floor never oversold; promo 150 vs limit 100 → 100, uses come back on expiry |
| `03-hold-expiry` | seats free by DB clock with no worker; late payment → tickets if seats free, full refund if taken; timer = server time |
| `04-money` | parallel refunds ≤ paid; payout = sales − refunds − commission; every transaction sums to 0; DB rejects an unbalanced one |
| `05-webhooks-idempotency` | bad signature 401; 5 duplicate webhooks in parallel → one capture; late "failed" ignored; lost webhook found by reconciliation; Idempotency-Key replay/reuse; provider limit respected; error envelope; access rules; OpenAPI error schema |
| `06-worker-resilience` | mass cancel: sales and transfers stop at once, worker "dies" mid-way, `FLUSHALL`, two fresh workers → each order refunded exactly once (also at the provider); repeated cancel is a no-op; holds still expire and the queue keeps its order after `FLUSHALL`; exhausted job stored and visible to finance |
| `07-queue-waitlist` | 1,000 joins via both copies → exactly 200 admitted, strictly in order; reload keeps position; racing admission ticks from two DB clients; waitlist offer → expiry → next |
| `08-tickets-realtime` | transfer: new QR admitted, old one rejected; forged QR; one QR at two gates → admitted once; refunded ticket rejected; hold via copy A seen on copy B < 1 s; replay by seq; private rooms; admin room only for the owner |
| `09-chaos-perf` | chaos stub: everything counted once, reconciliation finds lost webhooks; 10k-seat map < 200 ms, reports fast |
| `10-regressions` | a late payment cannot exceed the per-person limit (6 + late 6 → still 6 tickets, the late one refunded); cancellation after a partial refund returns 1 050 ₴, not 1 100 ₴, and the organizer owes 0; `refund.failed` and a lost refusal found by reconciliation → `failed`, visible to finance, retried once under a new key |
| `99-reconciliation` | after all suites: ledger sum 0, no unbalanced transactions, no discrepancies |

Playwright tests are in `apps/web/e2e`. They need the compose stack.
- **Two browsers on two copies:** the seat is selected **with the keyboard** in the first browser, and the second sees it as held without a reload. After the hold expires, both see it free again. The test shifts the stored deadline because real holds last 10 minutes.
- **Queue with capacity 1:** the second buyer waits, then enters seat selection after the first.
- **Full purchase:** seats, promo code, stub payment, ticket, transfer, then the controller admits the new QR and rejects the old one.

CI (`.github/workflows/ci.yml`) has three jobs:
- static checks, unit tests and `openapi:check`;
- integration tests with Postgres and Redis service containers;
- e2e on `docker compose`.

### Full-scale acceptance (checks 10, 11, 12)

The integration suite proves the mass cancellation logic on 40 orders inside one process. `pnpm test:acceptance` repeats it at the assignment's scale **against the running `docker compose` stack**, with real processes (`apps/api/acceptance/mass-cancel.acc.test.ts`):

1. It switches the payment stub to chaos mode (`docker/compose.chaos.yml`, no `.env` edit) and scales `worker` to 3.
2. It creates an event in the 10,000-place arena with **10,000 paid orders**: real provider payments and balanced ledger entries.
3. The organizer cancels. A new hold and a transfer are refused at once (`409`).
4. When 30% of the refunds exist, every worker container gets **`docker kill --signal KILL`** and Redis gets **`FLUSHALL`**. Three workers come back, and the cancel request is repeated.
5. When 30% of the refunds are settled at the provider, the same crash happens again.
6. It waits until everything is settled, then checks:
   - each order has exactly one refund, at 100% including the fee, both in our database and in the stub's;
   - the stub never accepted more than 20 requests in a second;
   - no ticket is valid any more;
   - progress grew monotonically to 10,000;
   - each refund has exactly one e-mail, counted in the database and in mailpit;
   - the whole ledger sums to 0, and there are no unbalanced transactions or reconciliation issues.

Afterwards it puts the stack back (chaos off, one worker). The run takes 15–25 minutes, because 10,000 refunds go through a provider limited to 20 requests per second. That is why it is not part of CI. `ACCEPTANCE_ORDERS=300 pnpm test:acceptance` runs the same scenario in ~5 minutes.

```bash
docker compose up -d && pnpm test:acceptance
```

A few `429`s can appear right after `FLUSHALL`, because the shared rate-limit window lives in Redis and is wiped with it. They are retried with backoff under the same idempotency key, so nothing is lost or doubled. The test asserts exactly that.

---

## How seat holds work

- **Lock order.** A hold runs in one transaction:
  1. `SELECT … FOR SHARE` on the event row, so a cancellation (`FOR UPDATE`) cannot interleave with a sale.
  2. The queue admission check.
  3. `pg_advisory_xact_lock(user, event)`, which serializes one buyer's parallel requests so the per-person limit is exact.
  4. `SELECT … FROM event_seats WHERE id = ANY($seats) ORDER BY id FOR UPDATE`, which locks the requested seats in id order (no deadlocks between overlapping requests). Each row reports whether it is holdable right now: `state = 'free' AND NOT reserved_for_waitlist AND (hold_order_id IS NULL OR hold_expires_at <= now())`.
  5. Only if **every** requested seat is holdable: `UPDATE event_seats SET hold_order_id, hold_expires_at` for them.

  If any seat is taken, nothing is written and the transaction rolls back. A multi-seat hold succeeds completely or not at all, and the buyer gets `SEATS_UNAVAILABLE` with the list of taken seats. A concurrent request for the same seats waits on the row locks and then sees them held.
- **Dance floor.** Each place on the floor is a row. `SELECT … WHERE kind = 'ga' AND <holdable> ORDER BY id LIMIT N FOR UPDATE SKIP LOCKED` picks N free places that no one else is locking; if fewer than N come back, the hold fails with `GA_CAPACITY_EXCEEDED`. The floor can never be oversold.
- **Expiry needs no worker.** A seat is "held" only while `hold_expires_at > now()`, using the Postgres clock. Once the time passes, the next hold simply takes the seat. The `order-expiry` job and the sweeper only tidy up: they mark the order `expired`, return the promo use, close the queue slot and push live updates.
- **Database guarantees:**
  - `CHECK ((hold_order_id IS NULL) = (hold_expires_at IS NULL))`;
  - unique `tickets(event_seat_id) WHERE status='valid'`, so a seat can never have two valid tickets;
  - unique `orders(user_id, event_id) WHERE status='holding'`, so two tabs share one cart;
  - `promo_codes.used_count <= max_uses`.
- **Late payment.** A payment can arrive after the hold ended, because the stub page stays open. In that case:
  - if every seat is still free **and the buyer is still within the per-person limit**, the seats are taken and tickets are issued. The limit is checked again because an expired order stops counting towards it, so the buyer may have bought more in the meantime. The check takes the same per-buyer advisory lock as holds;
  - otherwise the payment is recorded as `payment_unfulfilled` and a full `unfulfilled` refund is created automatically. At most one per payment is allowed, enforced by a unique index.
- **Server time.** The timer is based on the server clock: every hold, order and socket subscription returns `serverNow`. The client keeps an offset (`syncServerTime`), so a computer clock that is 5 minutes off still shows the right countdown.

## Ledger

Double entry in `ledger_transactions` / `ledger_entries`.
- **Signs:** debit is positive, credit is negative, and **every transaction sums to 0**. A deferred constraint trigger enforces this at commit.
- **Append-only:** UPDATE and DELETE are forbidden by trigger. Balances and daily aggregates are kept by trigger.
- **Idempotent posting:** `postLedger()` takes an idempotency key that is unique per business operation, so re-posting is a no-op.

Accounts: `provider_cash` (asset), `refunds_payable` (liability), `service_fees` (revenue), `commission` (revenue), `org_payable:<organizer>` (liability per organizer).

| Operation | Entries |
| --- | --- |
| Payment captured | `provider_cash +total` / `org_payable −(tickets − discount)` / `service_fees −fee` |
| Payment after hold, seats gone | `provider_cash +total` / `refunds_payable −total`, then the refund |
| Refund approved (buyer, finance, cancellation) | `org_payable +ticket part` / `service_fees +fee part` / `refunds_payable −amount` |
| Refund settled (provider confirmed) | `refunds_payable +amount` / `provider_cash −amount` |
| Commission (at payout) | `org_payable +commission` / `commission −commission` |
| Payout to organizer | `org_payable +payout` / `provider_cash −payout` |

Rules:
- **Service fee:** 5% of the ticket price, minimum 20 ₴, paid by the buyer. A promo code never discounts it. The fee goes back to the buyer only when the event is cancelled or the payment could not be fulfilled.
- **Commission and payout:** commission is 8% of net ticket revenue, rounded down. **Payout = sales − refunds − commission.** It is computed once per event three days after the event finishes; this delay is set by env. The `payout_<event>` job and the idempotency key `payout:<event>` make it happen exactly once.
- **Refund total:** the total of refunds per order is capped by `CHECK (refunded_amount <= paid_amount)` and by the order row lock.

Reconciliation (finance → Reconciliation, `GET /api/finance/reconciliation`) checks:
- the sum of all entries is 0;
- no transaction is unbalanced;
- stored balances match the entries;
- `refunds_payable` equals the refunds still owed to buyers (`pending` plus `failed`);
- the provider issues found by the minute-by-minute reconciliation are listed.

## Background jobs

Every job id is deterministic, so a duplicate enqueue is a no-op. Every handler is idempotent on Postgres state: it uses conditional UPDATEs, unique keys and ledger idempotency keys.

| Job (queue) | Enqueued when | Retries | Duplicate protection |
| --- | --- | --- | --- |
| `order-expiry` (orders) | on hold, delayed to the expiry | 10, exponential | `order-expiry_<order>`; re-delays itself if run early; conditional `holding → expired` |
| `waitlist-next` / `waitlist-offer-expiry` (waitlist) | seat returned to a sold-out event / offer made | 10, exponential | per event / per entry; advisory lock per event; one live offer (unique index) |
| `mass-cancel` (cancellation) | event cancelled | 1000, every 5 s | `cancel_<event>`; picks orders with no `event_cancelled` refund (unique per order); heartbeat in `cancellations` |
| `refund-send` (refunds) | refund approved | 12, exponential | `refund_<refund>`; the provider call uses the refund id as its Idempotency-Key |
| `payout` (payouts) | sweeper finds finished events past the delay | 10, exponential | `payout_<event>`; ledger key; conditional `finished → paid_out` |
| `email-send` (emails) | any outbox e-mail (tickets with PDF, refunds, offers) | 8, exponential | outbox row `pending → sending → sent`; a stale `sending` row is checked in mailpit by Message-ID before it is resent |

Provider calls go through a **Redis sliding-window limiter shared by all api and worker processes**, set to 15 rps against the stub's 20. A 429 or 503 is retried with backoff and is safe because of the idempotency keys.

When the attempts are exhausted, the job lands in **`job_failures` in Postgres**. Finance sees it in the Jobs panel together with stuck refunds, e-mails and cancellations, and can retry it from there.

**Recovery after Redis loss.** The **sweeper** in the worker is driven by Postgres only. It runs under `pg_try_advisory_xact_lock`, so with several workers only one runs each pass. Every pass rebuilds the needed work from database state:
- **every 2 s:** queue admission;
- **every 5 s:** expire overdue holds, move waitlist offers on, re-enqueue pending refunds and e-mails, re-enqueue cancellations whose heartbeat is older than 20 s, finish events, run payouts;
- **every 60 s:** reconcile with the provider, up to 300 payments and 600 refunds per pass. Each provider call that gets a `503`, a `429` or a network error is retried with backoff. An item that still fails is skipped until the next pass and does not stop the rest of the pass. A refund listed as stuck (pending for more than 10 minutes) leaves the list as soon as it completes;
- **every 3 s:** a Redis marker key; when it disappears (`FLUSHALL` or a restart with no data), a full sweep runs at once.

Because job ids are deterministic and handlers idempotent, re-enqueueing everything is harmless. `kill -9` of a worker mid-job works the same way: BullMQ re-delivers the stalled job, or the sweeper re-creates it, and progress is read from Postgres.

## Queue and mass cancellation

**Virtual queue** (`queue_entries`, ordered by a bigserial id):
- **Joining.** Every buyer who opens seat selection joins. Joining is idempotent: `UNIQUE(event_id, user_id)`, so a reload or a second tab keeps the same place.
- **Engagement.** While demand stays at or below the event's threshold, everyone is admitted at once. Above it the queue becomes "engaged", and this is sticky. From then on, at most `queue_capacity` buyers (200 by default) hold an admission slot.
  - **Switching on mid-sale.** "More than 500 at the same time" is counted as admitted plus waiting. When sales are already open and buyers arrive one by one, up to 500 can be choosing seats before the queue switches on. Their slots are not taken away. Instead, nobody new is admitted until fewer than 200 are choosing; after that the limit of 200 holds strictly.
  - **At sales start.** Everyone who arrived early joins while sales are still closed. The first admission tick then sees the full demand, so with more than 500 waiting it admits exactly 200 by join order. This is the scenario of acceptance check 13.
- **Admission.** New buyers are let in **strictly by id** under `pg_advisory_xact_lock('queue:<event>')`. Joining takes the same lock, so an id is never skipped while it is in flight, and two api copies cannot over-admit.
- **Slots.** A slot lasts 5 minutes until the first hold, then as long as the hold. A hold without a live slot gets `QUEUE_NOT_ADMITTED`. Positions and ETA reach only their owner, through the private socket room `user:<id>`.

**Mass cancellation:**
1. `POST /organizer/events/:id/cancel` sets the event to `cancelled` under `FOR UPDATE`. From that moment every hold, checkout and transfer is refused, because they all lock the event row first.
2. It ends live holds and creates the `cancellations` row with the total, then enqueues `mass-cancel`.
3. The job walks the paid orders that still have valid tickets, in batches. For each order it runs one short transaction that returns **every still-valid ticket in full, price plus its service fee**, invalidates those tickets and enqueues `refund-send`. Money returned earlier is not counted again. For example, a ticket the buyer returned before the cancellation got its price back and its fee stayed, so that fee is not refunded a second time out of the organizer's account. An order whose tickets were all returned earlier is not part of the cancellation.
4. Progress, counted from `refunds`, goes to the organizer's admin socket room and to `GET …/cancellation`.

A repeated cancel only re-enqueues the same job id. A crash resumes from the database. A second worker cannot create a duplicate, because of the unique `refunds(order_id) WHERE reason='event_cancelled'`.

## Live updates through two api copies

```
browser ──ws──► nginx ──► api1 ─┐                      ┌─► api2 ──► other browsers
                                └─ Socket.IO Redis adapter (pub/sub) ─┘
worker ── @socket.io/redis-emitter ────────────────────┘
```

- **Publishing changes.** Every seat change is written in the same transaction to `seat_changes` with a per-event monotonic `seq` (bigserial). After commit it is emitted to room `event:<id>`. The Redis adapter delivers it to sockets on the other copy; the worker emits through the Redis emitter.
- **Reconnecting.** A client remembers the last `seq` it applied. On reconnect it subscribes with `lastSeq` and receives the missed changes from `seat_changes`, at most 2,000. Beyond that it gets `seats:resync` and reloads the map. Stale or duplicate changes are dropped by `seq`, so an old status never overwrites a newer one.
- **Rooms and access.** Rooms are `event:<id>` (public seat map), `event-admin:<id>` (only the owning organizer, checked at subscribe) and `user:<id>` (joined from the JWT in the handshake: order updates, queue position, notifications).

## Status tables

**Order**

| From | To | When |
| --- | --- | --- |
| — | `holding` | first hold (or waitlist offer) |
| `holding` | `awaiting_payment` | checkout created a provider payment |
| `holding` / `awaiting_payment` | `expired` | hold time passed (sweeper / job / lazily); payment failed |
| `holding` / `awaiting_payment` / `expired` | `paid` | payment succeeded (an expired order only if its seats are still free) |
| `paid` | `partially_refunded` | some tickets refunded |
| `paid` / `partially_refunded` | `refunded` | everything paid has been refunded |

**Event**

| From | To | When |
| --- | --- | --- |
| `draft` | `on_sale` | published (sales open at `sales_start_at`) |
| `on_sale` | `sold_out` | last seat sold; back to `on_sale` when seats return and nobody waits |
| `on_sale` / `sold_out` | `rescheduled` | new date (buyers may get 100% back for 14 days) |
| `draft` / `on_sale` / `sold_out` / `rescheduled` | `cancelled` | organizer cancels → mass refund |
| `on_sale` / `sold_out` / `rescheduled` | `finished` | 6 h after start |
| `finished` | `paid_out` | payout done (3 days later) |

Ticket: `valid → transferred` (a new valid ticket is created for the recipient), `valid → refunded`, `valid → cancelled` (event cancelled). Check-in sets `checked_in_at` once, using a conditional UPDATE.
Payment: `pending → succeeded | failed`. A late `failed` never overrides `succeeded`.
Refund: `pending → succeeded`, or `pending → failed` when the provider refuses it.
- **How a refusal arrives:** through a `refund.failed` webhook or, if that notice is lost, through the reconciliation.
- **What it changes:** a refused refund moves no money, so the ledger is untouched and the amount stays owed in `refunds_payable`. It appears in the finance Jobs panel and as a `refund_failed` reconciliation issue.
- **Retry:** `failed → pending` happens only when finance retries the refund. The retry goes to the provider under a new key (`<refund id>_r<round>`), because the provider would otherwise just replay the stored refusal. A stale notice about an earlier round is ignored.

## Indexes and constraints

- **Money:**
  - non-negative amounts: `orders`, `order_items`, `refunds`, `tickets`;
  - `refunded_amount <= paid_amount`;
  - `refund.amount = ticket_part + fee_part`;
  - the discount never exceeds the price.
- **Seats:**
  - hold pair consistency;
  - partial index on free seats per event and zone;
  - unique valid ticket per seat.
- **Orders:** one `holding` order per user and event; index on `paid_at` for reports.
- **Refunds:**
  - one `event_cancelled` refund per order;
  - one automatic (`unfulfilled` / `duplicate_payment`) refund per payment.
- **Waitlist:** one active entry per user, one live offer per event. **Queue:** `UNIQUE(event_id, user_id)`, partial index on admitted slots.
- **Promo:** `0 <= used_count <= max_uses`; percent ≤ 100.
- **Ledger:** non-zero entries, a deferred balance trigger, append-only triggers, maintained balances and a daily aggregate table (`ledger_daily`), so 90-day reports avoid scanning a million entries.
- **Search:** trigram GIN on `lower(title)`, plus price and date indexes; webhooks are unique by `provider_event_id`; idempotency keys are unique per user, method and path.

## Decisions

- **Postgres clocks and locks, not Redis TTLs.** Every deadline is a column compared with `now()`, so correctness never depends on a job firing on time.
- **Effects after commit.** Domain functions collect jobs and socket emits in an `Effects` object, which is dispatched only after the transaction commits. Nothing is announced that did not happen. If a dispatch is lost, the sweeper re-derives it.
- **Seat map as columns.** The API returns arrays (`ids`, `x`, `y`, `status`, `holdUntil`, …) instead of 10,000 objects. The client draws on `<canvas>` with a spatial hit test. That keeps a 10k map under 200 ms and smooth to pan and zoom. Arrow keys move between seats, Home/End jump to the first/last seat, Enter selects, and an `aria-live` region reads the focused seat.
- **Idempotency.** `Idempotency-Key` on hold, checkout, refund and transfer. The first response is stored per user, method and path. The same key with a different body gives `422 IDEMPOTENCY_KEY_REUSED`; a parallel duplicate gets `409 IDEMPOTENCY_IN_PROGRESS`.
- **Waitlist.** A buyer who already has an open cart for the event is skipped by the waitlist (marked `left`) rather than given a second order.
- **Refund policy:**
  - more than 7 days before the event: 100% of the ticket price;
  - 2–7 days before: 50%;
  - less than 2 days: no refund.

  The fee is not returned. A rescheduled event allows 100% for 14 days. A cancelled event returns 100% plus the fee. Received (transferred) tickets cannot be refunded by the recipient.
- **Transfers** close 1 hour before the start. The old QR becomes invalid immediately because QR codes are HMAC-signed over ticket id, nonce and event, and a transfer issues a new ticket and nonce.
- **Transfer recipient needs an account.** A ticket can only be sent to the e-mail of a registered user (`RECIPIENT_NOT_FOUND` otherwise). The new ticket then appears in that user's account right away. There is no ownerless "claim by link" ticket that could leak through a forwarded e-mail. The recipient also gets an e-mail with the new QR. Sending to your own address gives `TRANSFER_TO_SELF`.
- **URL state.** Event search (text, city, dates, category, price, "has seats", sort, page) and the finance report period (`/finance?from=YYYY-MM-DD&to=YYYY-MM-DD`) live in the URL. A reload restores them. Back from an event page returns to the same search results. Search filters replace the URL entry while you type. Each change of the report period adds a history entry, so Back steps through the previous periods.
- **Gate control.** The chosen event lives in the URL (`/checkin?event=<id>`). The organizer's event page links straight to it, and a reload keeps the event. The dropdown lists the controller's events from 12 hours ago onward, nearest first (up to 100). Any other assigned event still opens by its link, so a controller with hundreds of assignments is never locked out of one. The counter shows who has entered and how many are still expected.
- **Venue upload.** The organizer pastes the JSON layout. It is validated as they type (errors are shown per field path) and drawn on a canvas preview before saving: seats as dots in their zone colour, dance floors as rectangles.
- **Errors.** One envelope everywhere, `{ error: { code, message, details? }, requestId }`, described in OpenAPI as `ErrorEnvelope`. Unknown errors are logged with the request id and returned as `INTERNAL_ERROR`.
- **No external services.** Payments go to `paystub`, which shares the database and lives in its own tables, and mail goes to `mailpit`.
