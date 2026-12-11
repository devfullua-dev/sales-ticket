-- Constraints, partial indexes and ledger triggers that Prisma's schema language cannot express.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------- money is never negative, refunds never exceed what was paid ----------
ALTER TABLE orders
  ADD CONSTRAINT orders_amounts_nonneg CHECK (subtotal >= 0 AND discount >= 0 AND service_fee >= 0 AND total >= 0 AND paid_amount >= 0 AND refunded_amount >= 0),
  ADD CONSTRAINT orders_refund_le_paid CHECK (refunded_amount <= paid_amount),
  ADD CONSTRAINT orders_discount_le_subtotal CHECK (discount <= subtotal);

ALTER TABLE refunds
  ADD CONSTRAINT refunds_amount_positive CHECK (amount > 0 AND ticket_part >= 0 AND fee_part >= 0 AND amount = ticket_part + fee_part);

ALTER TABLE tickets ADD CONSTRAINT tickets_money_nonneg CHECK (paid_price >= 0 AND fee >= 0);
ALTER TABLE order_items ADD CONSTRAINT order_items_money CHECK (price > 0 AND discount >= 0 AND discount <= price AND fee >= 0);

-- ---------- promo usage never exceeds its limit ----------
ALTER TABLE promo_codes
  ADD CONSTRAINT promo_used_in_range CHECK (used_count >= 0 AND used_count <= max_uses),
  ADD CONSTRAINT promo_value_positive CHECK (value > 0 AND (kind <> 'percent' OR value <= 100));

-- ---------- seat holds are consistent ----------
ALTER TABLE event_seats
  ADD CONSTRAINT seat_hold_pair CHECK ((hold_order_id IS NULL) = (hold_expires_at IS NULL)),
  ADD CONSTRAINT seat_price_positive CHECK (price > 0);
-- fast "any free seat?" and free-seat counting per event
CREATE INDEX event_seats_free_idx ON event_seats (event_id, zone_key, id) WHERE state = 'free';

ALTER TABLE events
  ADD CONSTRAINT events_limits CHECK (per_user_limit >= 1 AND queue_capacity >= 1 AND queue_threshold >= 0 AND sold_count >= 0),
  ADD CONSTRAINT events_sales_before_start CHECK (sales_start_at < starts_at);
CREATE INDEX events_title_trgm ON events USING gin (lower(title) gin_trgm_ops);
CREATE INDEX events_min_price_idx ON events (min_price);

-- ---------- one valid ticket per seat (after transfer/refund the old one is not valid) ----------
CREATE UNIQUE INDEX tickets_one_valid_per_seat ON tickets (event_seat_id) WHERE status = 'valid';
CREATE INDEX tickets_checked_in_idx ON tickets (event_id) WHERE checked_in_at IS NOT NULL;

-- ---------- one open hold per buyer per event (two tabs cannot create two orders) ----------
CREATE UNIQUE INDEX orders_one_holding_per_user ON orders (user_id, event_id) WHERE status = 'holding';
CREATE INDEX orders_paid_at_idx ON orders (paid_at) WHERE paid_at IS NOT NULL;

-- ---------- refunds: at most one automatic refund per reason ----------
CREATE UNIQUE INDEX refunds_one_cancellation_per_order ON refunds (order_id) WHERE reason = 'event_cancelled';
CREATE UNIQUE INDEX refunds_one_auto_per_payment ON refunds (payment_id) WHERE reason IN ('unfulfilled', 'duplicate_payment');

-- ---------- waitlist: one active entry per user, one live offer per event ----------
CREATE UNIQUE INDEX waitlist_one_active_per_user ON waitlist_entries (event_id, user_id) WHERE status IN ('waiting', 'offered');
CREATE UNIQUE INDEX waitlist_one_offer_per_event ON waitlist_entries (event_id) WHERE status = 'offered';

-- ---------- queue: admitted slots by expiry ----------
CREATE INDEX queue_admitted_idx ON queue_entries (event_id, slot_expires_at) WHERE status = 'admitted';

-- ---------- ledger: append-only, balanced, with maintained balances and daily aggregates ----------
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entry_nonzero CHECK (amount <> 0);
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_account_fk FOREIGN KEY (account_id) REFERENCES ledger_accounts(id);

CREATE OR REPLACE FUNCTION ledger_entry_apply() RETURNS trigger AS $$
BEGIN
  UPDATE ledger_accounts SET balance = balance + NEW.amount WHERE id = NEW.account_id;
  INSERT INTO ledger_daily (day, account_id, kind, amount)
  VALUES ((NEW.created_at AT TIME ZONE 'UTC')::date, NEW.account_id, NEW.kind, NEW.amount)
  ON CONFLICT (day, account_id, kind) DO UPDATE SET amount = ledger_daily.amount + EXCLUDED.amount;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entry_apply AFTER INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_apply();

CREATE OR REPLACE FUNCTION ledger_check_balanced() RETURNS trigger AS $$
DECLARE s bigint;
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO s FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF s <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced (sum=%)', NEW.transaction_id, s USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();

CREATE OR REPLACE FUNCTION ledger_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only' USING ERRCODE = '42501';
END $$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
CREATE TRIGGER ledger_transactions_append_only BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();

-- fixed system accounts
INSERT INTO ledger_accounts (code, kind) VALUES
  ('provider_cash', 'asset'),
  ('refunds_payable', 'liability'),
  ('service_fees', 'revenue'),
  ('commission', 'revenue')
ON CONFLICT (code) DO NOTHING;
