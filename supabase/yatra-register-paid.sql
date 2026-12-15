-- Register Links: amount the person actually paid (entered on the public form,
-- mandatory there). Older registrations stay blank. Safe to re-run.
alter table yatra_registrations add column if not exists paid numeric;
