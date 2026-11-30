-- M19: advisory intelligence. An insight is something the system noticed or worked out FOR A PERSON: a monitoring score, with its signals and inputs. It never
-- changes a payment, the ledger or any approval. The record is append-only: the score that was shown is the score that was kept, with the model version that made it.
CREATE TABLE insight (
  id            bigserial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('monitoring')),
  subject_type  text NOT NULL CHECK (subject_type IN ('payment')),
  subject_id    text NOT NULL,
  score         integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  band          text NOT NULL CHECK (band IN ('none','review')),
  reasons       jsonb NOT NULL,                 -- the signals: rule, weight, detail, numbers
  inputs        jsonb NOT NULL,                 -- what the score was computed from (counts and limits, never names or account details)
  model_version text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, subject_type, subject_id, model_version)
);
CREATE TRIGGER insight_append_only BEFORE UPDATE OR DELETE ON insight FOR EACH ROW EXECUTE FUNCTION reject_mutation();
DO $$ DECLARE s text := current_schema(); BEGIN
  EXECUTE format('GRANT SELECT, INSERT ON %I.insight TO mnada_staff', s);
  EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.insight_id_seq TO mnada_staff', s);
END $$;
