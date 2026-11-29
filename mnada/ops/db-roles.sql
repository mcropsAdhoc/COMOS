-- Database logins for a deployed environment. Run once, as a database administrator, AFTER the migrations (which create the
-- NOLOGIN roles mnada_app and mnada_staff). Replace the placeholders; never commit real passwords.
--
-- The point: the tenant login is a member of mnada_app ONLY and the staff login of mnada_staff ONLY, so even a bug that runs
-- attacker-chosen SQL inside a tenant transaction cannot `SET ROLE mnada_staff`. The system login (migrations, worker) owns the
-- schema and is never given to the API.
CREATE ROLE mnada_api_tenant LOGIN PASSWORD :'tenant_password' NOINHERIT;
CREATE ROLE mnada_api_staff  LOGIN PASSWORD :'staff_password'  NOINHERIT;
GRANT mnada_app   TO mnada_api_tenant;
GRANT mnada_staff TO mnada_api_staff;
-- NOINHERIT: the login itself holds no table privileges; they apply only after SET LOCAL ROLE, which the API issues per transaction.
ALTER ROLE mnada_api_tenant SET search_path = public;
ALTER ROLE mnada_api_staff  SET search_path = public;
