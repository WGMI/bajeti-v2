-- Run before deploying the monthly ledger totals.
-- One row per scope (personal user or group) and calendar month. `totals_encrypted`
-- holds that month's sums by account, category, type and transfer leg, encrypted like
-- the transaction amounts it summarises. A trigger marks a month stale whenever any
-- transaction in it changes; the server recomputes only stale months.
CREATE TABLE IF NOT EXISTS ledger_months (
  scope_key text NOT NULL,
  month date NOT NULL,
  stale boolean NOT NULL DEFAULT true,
  version bigint NOT NULL DEFAULT 1,
  totals_encrypted text,
  computed_at timestamptz,
  PRIMARY KEY (scope_key, month)
);
CREATE INDEX IF NOT EXISTS ledger_months_stale_idx ON ledger_months (scope_key) WHERE stale;
CREATE INDEX IF NOT EXISTS transactions_group_date_idx ON transactions (group_id, date) WHERE group_id IS NOT NULL;

CREATE OR REPLACE FUNCTION mark_ledger_month_stale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    INSERT INTO ledger_months (scope_key, month)
    VALUES (
      CASE WHEN OLD.group_id IS NULL THEN 'u:' || OLD.user_id ELSE 'g:' || OLD.group_id::text END,
      date_trunc('month', OLD.date)::date
    )
    ON CONFLICT (scope_key, month) DO UPDATE SET stale = true, version = ledger_months.version + 1;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO ledger_months (scope_key, month)
    VALUES (
      CASE WHEN NEW.group_id IS NULL THEN 'u:' || NEW.user_id ELSE 'g:' || NEW.group_id::text END,
      date_trunc('month', NEW.date)::date
    )
    ON CONFLICT (scope_key, month) DO UPDATE SET stale = true, version = ledger_months.version + 1;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS transactions_ledger_insert_delete ON transactions;
CREATE TRIGGER transactions_ledger_insert_delete
  AFTER INSERT OR DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION mark_ledger_month_stale();
DROP TRIGGER IF EXISTS transactions_ledger_update ON transactions;
CREATE TRIGGER transactions_ledger_update
  AFTER UPDATE OF amount_encrypted, transaction_charges, transaction_charges_encrypted,
    account_id, category_id, type, transfer_leg, date, user_id, group_id
  ON transactions
  FOR EACH ROW EXECUTE FUNCTION mark_ledger_month_stale();

-- Every existing month starts stale; the first request per scope computes it.
INSERT INTO ledger_months (scope_key, month)
SELECT DISTINCT
  CASE WHEN group_id IS NULL THEN 'u:' || user_id ELSE 'g:' || group_id::text END,
  date_trunc('month', date)::date
FROM transactions
ON CONFLICT (scope_key, month) DO UPDATE SET stale = true, version = ledger_months.version + 1;
