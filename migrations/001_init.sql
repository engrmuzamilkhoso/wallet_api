CREATE TABLE users (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('user_wallet', 'provider_clearing')),
  user_id    INTEGER REFERENCES users (id),
  currency   TEXT NOT NULL CHECK (currency IN ('NGN', 'USD')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'user_wallet') = (user_id IS NOT NULL))
);

CREATE UNIQUE INDEX accounts_one_wallet_per_user ON accounts (user_id) WHERE kind = 'user_wallet';
CREATE UNIQUE INDEX accounts_one_clearing_per_currency ON accounts (currency) WHERE kind = 'provider_clearing';

INSERT INTO accounts (kind, currency) VALUES ('provider_clearing', 'NGN'), ('provider_clearing', 'USD');

CREATE TABLE ledger_transactions (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('transfer', 'topup', 'refund')),
  reference  TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, reference)
);

CREATE TABLE ledger_entries (
  id             INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id INTEGER NOT NULL REFERENCES ledger_transactions (id),
  account_id     INTEGER NOT NULL REFERENCES accounts (id),
  direction      TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount_minor   BIGINT NOT NULL CHECK (amount_minor > 0),
  currency       TEXT NOT NULL CHECK (currency IN ('NGN', 'USD')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ledger_entries_account_id_idx ON ledger_entries (account_id);
CREATE INDEX ledger_entries_transaction_id_idx ON ledger_entries (transaction_id);

CREATE FUNCTION check_ledger_transaction_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  debit_count  INTEGER;
  credit_count INTEGER;
  debit_total  BIGINT;
  credit_total BIGINT;
  wrong_currency_count INTEGER;
BEGIN
  SELECT
    count(*) FILTER (WHERE e.direction = 'debit'),
    count(*) FILTER (WHERE e.direction = 'credit'),
    coalesce(sum(e.amount_minor) FILTER (WHERE e.direction = 'debit'), 0),
    coalesce(sum(e.amount_minor) FILTER (WHERE e.direction = 'credit'), 0),
    count(*) FILTER (WHERE e.currency <> a.currency)
  INTO debit_count, credit_count, debit_total, credit_total, wrong_currency_count
  FROM ledger_entries e
  JOIN accounts a ON a.id = e.account_id
  WHERE e.transaction_id = NEW.transaction_id;

  IF debit_count <> 1 OR credit_count <> 1 OR debit_total <> credit_total OR wrong_currency_count <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % is not balanced', NEW.transaction_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_ledger_transaction_balanced();

CREATE FUNCTION reject_ledger_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the ledger is append-only: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_change();

CREATE TRIGGER ledger_transactions_append_only
  BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_change();

CREATE TABLE idempotency_keys (
  key             TEXT PRIMARY KEY,
  request_hash    TEXT NOT NULL,
  response_status INTEGER,
  response_body   TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE topups (
  id                 INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id            INTEGER NOT NULL REFERENCES users (id),
  account_id         INTEGER NOT NULL REFERENCES accounts (id),
  amount_minor       BIGINT NOT NULL CHECK (amount_minor > 0),
  currency           TEXT NOT NULL CHECK (currency IN ('NGN', 'USD')),
  provider_reference TEXT NOT NULL UNIQUE,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded')),
  refunded_minor     BIGINT NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0 AND refunded_minor <= amount_minor),
  succeeded_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE topup_refunds (
  provider_refund_id TEXT PRIMARY KEY,
  topup_id           INTEGER NOT NULL REFERENCES topups (id),
  amount_minor       BIGINT NOT NULL CHECK (amount_minor > 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE webhook_events (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  payload      JSONB NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  outcome      TEXT CHECK (outcome IN ('applied', 'ignored', 'rejected')),
  note         TEXT
);

CREATE INDEX webhook_events_unprocessed_idx ON webhook_events (received_at) WHERE processed_at IS NULL;
