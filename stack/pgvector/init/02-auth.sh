psql -v ON_ERROR_STOP=1 -v pw="$(cat /run/secrets/pam_auth_db_password)" -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pam_auth') AS missing \gset
\if :missing
CREATE ROLE pam_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'pw';
\else
ALTER ROLE pam_auth PASSWORD :'pw';
\endif
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION pam_auth;
ALTER ROLE pam_auth SET search_path = auth, public;
SQL
