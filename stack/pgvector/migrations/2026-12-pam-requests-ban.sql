ALTER TABLE pam_requests DROP CONSTRAINT IF EXISTS pam_requests_kind_check, ADD CONSTRAINT pam_requests_kind_check CHECK (kind IN ('password', 'ban-lift', 'un-kick', 'ban', 'wrong-ban'));
