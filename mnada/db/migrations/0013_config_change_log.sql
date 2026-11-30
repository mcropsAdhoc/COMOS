-- M18: the configuration tables that have no API and no two-person control (route costs, pool minimums, partners, memberships and limits, corridors,
-- feature flags) can still be changed with direct database access. That access is trusted, but it must not be silent: every change is written to an
-- append-only log with who did it and what it was, and an unacknowledged change raises an alert until an administrator records that it was expected.

CREATE TABLE config_change (
  id            bigserial PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  table_name    text NOT NULL,
  operation     text NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
  row_data_old  jsonb,
  row_data_new  jsonb,
  db_user       text NOT NULL DEFAULT current_user,
  session_user_ text NOT NULL DEFAULT session_user,
  application   text NOT NULL DEFAULT COALESCE(current_setting('application_name', true), ''),
  client_addr   text DEFAULT inet_client_addr()::text
);
CREATE TRIGGER config_change_append_only BEFORE UPDATE OR DELETE ON config_change FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TABLE config_change_ack (
  id             bigserial PRIMARY KEY,
  up_to_change   bigint NOT NULL,                    -- every change up to and including this one
  acknowledged_by text NOT NULL,
  note           text NOT NULL CHECK (length(note) >= 10),
  at             timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER config_change_ack_append_only BEFORE UPDATE OR DELETE ON config_change_ack FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE FUNCTION log_config_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO config_change (table_name, operation, row_data_old, row_data_new)
  VALUES (TG_TABLE_NAME, TG_OP, CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END, CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END);
  RETURN NULL;
END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['rail_cost','pool_account','partner','membership','membership_limit','corridor','feature_flag'] LOOP
    EXECUTE format('CREATE TRIGGER config_change_log AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION log_config_change()', t);
  END LOOP;
END $$;

DO $$ DECLARE s text := current_schema(); BEGIN
  EXECUTE format('GRANT SELECT, INSERT ON %I.config_change, %I.config_change_ack TO mnada_staff', s, s);
  EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.config_change_id_seq, %I.config_change_ack_id_seq TO mnada_staff', s, s);
  -- tenant code updates payments, not configuration, but it fires no config trigger; membership inserts made by staff code are logged
END $$;
