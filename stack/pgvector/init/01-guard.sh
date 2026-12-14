psql -v ON_ERROR_STOP=1 -v pw="$(cat /run/secrets/postgres_password)" -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
CREATE EXTENSION IF NOT EXISTS vector;
CREATE ROLE memory LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'pw';
GRANT CREATE, USAGE ON SCHEMA public TO memory;

CREATE FUNCTION pam_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'TRUNCATE is disabled on %', TG_TABLE_NAME;
END $$;

CREATE FUNCTION pam_guard_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
        RAISE EXCEPTION '% is disabled for %', tg_tag, session_user;
    END IF;
END $$;

CREATE FUNCTION pam_guard_truncate() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE obj record;
BEGIN
    FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands() WHERE command_tag = 'CREATE TABLE' LOOP
        EXECUTE format('CREATE TRIGGER pam_no_truncate BEFORE TRUNCATE ON %s EXECUTE FUNCTION pam_no_truncate()', obj.object_identity);
    END LOOP;
END $$;

CREATE EVENT TRIGGER pam_guard_ddl ON ddl_command_start
    WHEN TAG IN ('DROP TABLE', 'DROP INDEX', 'DROP SCHEMA', 'DROP EXTENSION', 'DROP TRIGGER', 'DROP FUNCTION', 'ALTER TABLE')
    EXECUTE FUNCTION pam_guard_ddl();
CREATE EVENT TRIGGER pam_guard_truncate ON ddl_command_end
    WHEN TAG IN ('CREATE TABLE')
    EXECUTE FUNCTION pam_guard_truncate();
SQL
