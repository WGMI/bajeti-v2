-- Run before deploying the lighter SMS inbox queries.
-- Stores keyed fingerprints of saved transfer SMS so the inbox can match pending
-- messages with an index lookup instead of reading and decrypting every transfer.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS sms_message_fingerprint text;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS sms_confirmation_key text;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS sms_keys_indexed boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS transactions_user_sms_message_fingerprint_idx
  ON transactions (user_id, sms_message_fingerprint) WHERE sms_message_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS transactions_user_sms_confirmation_key_idx
  ON transactions (user_id, sms_confirmation_key) WHERE sms_confirmation_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS transactions_user_sms_keys_pending_idx
  ON transactions (user_id) WHERE type = 'transfer' AND group_id IS NULL AND NOT sms_keys_indexed;
CREATE INDEX IF NOT EXISTS transactions_user_personal_date_idx
  ON transactions (user_id, date) WHERE group_id IS NULL;

-- Any change that could alter a transfer's match keys makes the server recompute them.
CREATE OR REPLACE FUNCTION reset_transaction_sms_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sms_message IS DISTINCT FROM OLD.sms_message
    OR NEW.type IS DISTINCT FROM OLD.type
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.group_id IS DISTINCT FROM OLD.group_id THEN
    NEW.sms_keys_indexed := false;
    NEW.sms_message_fingerprint := NULL;
    NEW.sms_confirmation_key := NULL;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS transactions_reset_sms_keys ON transactions;
CREATE TRIGGER transactions_reset_sms_keys
  BEFORE UPDATE ON transactions
  FOR EACH ROW EXECUTE FUNCTION reset_transaction_sms_keys();

-- Pending inbox messages carry their M-PESA confirmation key, computed on upload.
ALTER TABLE sms_inbox ADD COLUMN IF NOT EXISTS confirmation_key text;
ALTER TABLE sms_inbox ADD COLUMN IF NOT EXISTS keys_indexed boolean NOT NULL DEFAULT false;
-- Lets phones fetch only the inbox rows that changed since their last sync.
CREATE INDEX IF NOT EXISTS sms_inbox_user_updated_idx ON sms_inbox (user_id, updated_at);
