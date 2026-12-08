-- FOLK Yatras → "Register Links": a public (no login) registration page per
-- yatra (app/register.html?y=<yatra id>). Registrations land here and the
-- admin adds them to the Dashboard (and Master Contacts) by hand.
-- Safe to re-run.

-- Per-yatra registration settings, set on the Register Links page.
alter table yatras add column if not exists reg_working_cost numeric;
alter table yatras add column if not exists reg_student_cost numeric;
alter table yatras add column if not exists reg_upi_id       text;
alter table yatras add column if not exists reg_poster_path text;   -- poster image shown at the top of the public page
alter table yatras add column if not exists reg_open         boolean not null default true;

-- Master Contacts had no date of birth; the public form collects one.
alter table contacts add column if not exists dob date;

create table if not exists yatra_registrations (
  id                 uuid primary key default gen_random_uuid(),
  yatra_id           uuid not null references yatras(id) on delete cascade,
  phone              text not null check (phone ~ '^[0-9]{10}$'),
  name               text not null,
  dob                date,
  category           text not null check (category in ('Working','Student')),
  amount             numeric,                     -- trip cost shown to them when they registered
  payment_type       text not null check (payment_type in ('Complete','Partial')),
  photo_path         text,                        -- file in storage bucket yatra-registrations
  payment_path       text,                        -- payment screenshot, same bucket
  status             text not null default 'pending' check (status in ('pending','added')),
  added_at           timestamptz,
  media_backed_up_at timestamptz,                 -- set by the daily backup once the files were emailed
  created_at         timestamptz not null default now()
);
create unique index if not exists yatra_registrations_phone_uniq on yatra_registrations(yatra_id, phone);
create index if not exists yatra_registrations_yatra_idx on yatra_registrations(yatra_id);

alter table yatra_registrations enable row level security;
drop policy if exists app_all on yatra_registrations;
create policy app_all on yatra_registrations for all to anon, authenticated using (true) with check (true);

-- Public lookup used while the person types their phone number: returns only
-- what the form pre-fills (never the whole contact row).
create or replace function register_lookup(p_phone text, p_yatra uuid)
returns jsonb language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'name',       coalesce(c.name, r.name),
    'ws',         c.ws,
    'dob',        coalesce(c.dob, r.dob),
    'in_master',  c.id is not null,
    'registered', exists (select 1 from yatra_registrations x where x.yatra_id = p_yatra and x.phone = p_phone)
  )
  from (select 1) d
  left join contacts c on c.mob_no = p_phone
  left join lateral (
    select name, dob from yatra_registrations where phone = p_phone order by created_at desc limit 1
  ) r on true;
$$;
grant execute on function register_lookup(text, uuid) to anon, authenticated;

-- Storage for the photo + payment screenshot. Public bucket, random file
-- names (so a link can't be guessed), images only, 8 MB each.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('yatra-registrations', 'yatra-registrations', true, 8388608, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists yatra_reg_insert on storage.objects;
create policy yatra_reg_insert on storage.objects for insert to anon, authenticated with check (bucket_id = 'yatra-registrations');
drop policy if exists yatra_reg_delete on storage.objects;
create policy yatra_reg_delete on storage.objects for delete to anon, authenticated using (bucket_id = 'yatra-registrations');
