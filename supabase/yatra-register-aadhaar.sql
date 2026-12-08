-- Register Links: Aadhaar photo uploaded on the public form. Safe to re-run.
alter table yatra_registrations add column if not exists aadhar_path text;  -- file in storage bucket yatra-registrations (aadhaar/…)
