-- Development / simulator seed (plan §5 starting position, to be confirmed by counsel).
-- Corridors exist for the four launch countries; only Uganda <-> Kenya is enabled (plan §13 default).
-- No stablecoin approvals, no licensed VASP partners, no approved tokens: stablecoin is blocked everywhere (R2, R3).
-- Partner rows are SIMULATED placeholders. Licence references are fake. Limits are placeholders for operations to set.

INSERT INTO partner (name, country, type, licence_ref, licence_expiry, adapter_key, rails) VALUES
  ('Simulated Bank UG',  'UG', 'bank', 'SIM-UG-001', '2099-12-31', 'sim-bank-ug', '{local_netting,bank}'),
  ('Simulated Bank KE',  'KE', 'bank', 'SIM-KE-001', '2099-12-31', 'sim-bank-ke', '{local_netting,bank}'),
  ('Simulated Bank RW',  'RW', 'bank', 'SIM-RW-001', '2099-12-31', 'sim-bank-rw', '{local_netting,bank}'),
  ('Simulated Bank TZ',  'TZ', 'bank', 'SIM-TZ-001', '2099-12-31', 'sim-bank-tz', '{local_netting,bank}')
ON CONFLICT DO NOTHING;

INSERT INTO corridor (source_country, destination_country, source_currency, destination_currency, enabled, min_amount, max_amount)
SELECT s.c, d.c, s.cur, d.cur,
       (s.c, d.c) IN (('UG','KE'),('KE','UG')),
       1,
       CASE s.cur WHEN 'UGX' THEN 1000000000 WHEN 'KES' THEN 500000000 WHEN 'TZS' THEN 500000000 ELSE 1000000000 END
  FROM (VALUES ('UG','UGX'),('KE','KES'),('RW','RWF'),('TZ','TZS')) AS s(c, cur)
  CROSS JOIN (VALUES ('UG','UGX'),('KE','KES'),('RW','RWF'),('TZ','TZS')) AS d(c, cur)
 WHERE s.c <> d.c
ON CONFLICT DO NOTHING;

-- Default fee: 35 bps (plan §6 planning assumption; 15 bps is the stress case). Fees are configuration, changed by two people.
INSERT INTO fee_schedule (bps, valid_from, entered_by, confirmed_by, confirmed_at)
SELECT 35, '2026-01-01', 'seed-entered', 'seed-confirmed', now()
 WHERE NOT EXISTS (SELECT 1 FROM fee_schedule WHERE source_country IS NULL);

-- Residual transfer routes and their cost (configuration). Whether a rail may be USED is decided by the policy engine, not by this table:
-- stablecoin is listed here only so it competes on cost IF policy ever allows it; on seed data it never does.
INSERT INTO rail_cost (rail, bps, fixed) VALUES ('bank', 25, 0), ('papss', 10, 0), ('stablecoin', 5, 0) ON CONFLICT DO NOTHING;
