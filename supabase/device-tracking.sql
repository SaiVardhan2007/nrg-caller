-- Device tracking — gives every phone/browser a permanent unique id so we can
-- tell WHICH DEVICE made a change, independent of Wi-Fi / mobile IP (IPs are
-- shared by everyone on the same Wi-Fi and rotate on mobile data, so they
-- can't identify a device on their own).
--
-- How it works:
--   * The app (app/js/device.js) creates a random id the first time it runs
--     on a device and stores it in localStorage + a cookie + IndexedDB, so it
--     survives logout/login and switching accounts.
--   * Every request carries it as the `x-app-device` header; the audit
--     trigger below saves it into audit_log.device_id next to actor/IP.
--   * On every login and app open, the app inserts a row into device_logins
--     (device id + profile + phone model/browser). A trigger fills the real IP
--     server-side and keeps the `devices` table (one row per device) updated.
--   * Admins name devices later from Admin → Devices (only the `name` column
--     is editable through the API).
--
-- Retention: audit_log and device_logins are kept for 90 days (was 10 days
-- for audit_log). The `devices` table (id + name + model) is kept forever.
--
-- Safe to re-run.

-- ============ TABLES ============

create table if not exists devices (
  device_id  text primary key,
  name       text,                      -- set later by admin, e.g. "Narendra's Redmi"
  model      text,                      -- e.g. "SM-A515F" (Android Chrome only)
  platform   text,                      -- e.g. "Android 13", "iOS"
  browser    text,                      -- e.g. "Chrome 131", "Safari"
  screen     text,                      -- e.g. "393x873@2.75"
  user_agent text,
  first_seen timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  last_user  text,
  last_ip    text,
  updated_at timestamptz not null default now()
);

create table if not exists device_logins (
  id        bigint generated always as identity primary key,
  ts        timestamptz not null default now(),
  device_id text not null,
  user_id   text,
  user_name text,
  event     text,                        -- 'login' | 'app_open'
  ip        text,                        -- filled server-side from x-forwarded-for
  info      jsonb                        -- model/platform/browser/screen/ua snapshot
);

create index if not exists device_logins_device_ts_idx on device_logins (device_id, ts);
create index if not exists device_logins_user_ts_idx   on device_logins (user_name, ts);
create index if not exists device_logins_ts_idx        on device_logins (ts);

alter table audit_log add column if not exists device_id text;
create index if not exists audit_log_device_ts_idx on audit_log (device_id, ts);

-- ============ device_logins INSERT TRIGGER ============
-- Overwrites ts/ip with server values (client can't fake its IP) and upserts
-- the devices row. SECURITY DEFINER so it can write `devices` even though the
-- API can't insert there directly.

create or replace function device_logins_before_insert() returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  headers jsonb;
begin
  if new.device_id is null or length(new.device_id) < 8 or length(new.device_id) > 64 then
    raise exception 'invalid device_id';
  end if;

  headers    := nullif(current_setting('request.headers', true), '')::jsonb;
  new.ts     := now();
  new.ip     := nullif(trim(split_part(coalesce(headers ->> 'x-forwarded-for', ''), ',', 1)), '');
  new.event  := left(coalesce(new.event, 'app_open'), 20);
  new.user_name := left(new.user_name, 100);
  new.user_id   := left(new.user_id, 64);

  insert into devices as d (device_id, model, platform, browser, screen, user_agent,
                            first_seen, last_seen, last_user, last_ip, updated_at)
  values (new.device_id,
          left(new.info ->> 'model', 100), left(new.info ->> 'platform', 100),
          left(new.info ->> 'browser', 100), left(new.info ->> 'screen', 50),
          left(new.info ->> 'ua', 400),
          now(), now(), new.user_name, new.ip, now())
  on conflict (device_id) do update set
    model      = coalesce(excluded.model, d.model),
    platform   = coalesce(excluded.platform, d.platform),
    browser    = coalesce(excluded.browser, d.browser),
    screen     = coalesce(excluded.screen, d.screen),
    user_agent = coalesce(excluded.user_agent, d.user_agent),
    last_seen  = now(),
    last_user  = excluded.last_user,
    last_ip    = excluded.last_ip,
    updated_at = now();

  return new;
end;
$$;

drop trigger if exists trg_device_logins_before_insert on device_logins;
create trigger trg_device_logins_before_insert before insert on device_logins
  for each row execute function device_logins_before_insert();

-- ============ ACCESS (RLS + column grants) ============
-- device_logins: the app may only INSERT (no read/edit/delete through the API)
--                — reading happens via the device_report()/device_history() RPCs.
-- devices:       the app may READ, and UPDATE only the `name` column.

alter table device_logins enable row level security;
drop policy if exists device_logins_insert_only on device_logins;
create policy device_logins_insert_only on device_logins
  for insert to anon, authenticated with check (true);
revoke select, update, delete on device_logins from anon, authenticated;
grant insert on device_logins to anon, authenticated;

alter table devices enable row level security;
drop policy if exists devices_read on devices;
create policy devices_read on devices for select to anon, authenticated using (true);
drop policy if exists devices_rename on devices;
create policy devices_rename on devices for update to anon, authenticated using (true) with check (true);
revoke insert, update, delete on devices from anon, authenticated;
grant select on devices to anon, authenticated;
grant update (name) on devices to anon, authenticated;

-- ============ AUDIT TRIGGER: also capture device id ============
-- Same as supabase/audit-log.sql, plus device_id from the x-app-device header.

create or replace function audit_log_capture() returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  headers  jsonb;
  hdr_user text;
  hdr_ip   text;
  hdr_dev  text;
  old_j    jsonb;
  new_j    jsonb;
  diff     jsonb := '{}'::jsonb;
  k        text;
  pk       text;
begin
  headers  := nullif(current_setting('request.headers', true), '')::jsonb;
  hdr_user := headers ->> 'x-app-user';
  hdr_ip   := nullif(trim(split_part(coalesce(headers ->> 'x-forwarded-for', ''), ',', 1)), '');
  hdr_dev  := left(nullif(headers ->> 'x-app-device', ''), 64);

  if TG_OP = 'DELETE' then
    old_j := to_jsonb(old);
    if TG_TABLE_NAME = 'users' then old_j := old_j - 'login_pw'; end if;
    pk := coalesce(old_j ->> 'id', old_j ->> 'code', old_j ->> 'key');
    insert into audit_log (table_name, op, row_pk, actor_id, actor_ip, device_id, changes)
    values (TG_TABLE_NAME, TG_OP, pk, hdr_user, hdr_ip, hdr_dev, old_j);
    return old;

  elsif TG_OP = 'INSERT' then
    new_j := to_jsonb(new);
    if TG_TABLE_NAME = 'users' then new_j := new_j - 'login_pw'; end if;
    pk := coalesce(new_j ->> 'id', new_j ->> 'code', new_j ->> 'key');
    insert into audit_log (table_name, op, row_pk, actor_id, actor_ip, device_id, changes)
    values (TG_TABLE_NAME, TG_OP, pk, hdr_user, hdr_ip, hdr_dev, new_j);
    return new;

  else -- UPDATE
    old_j := to_jsonb(old);
    new_j := to_jsonb(new);
    if TG_TABLE_NAME = 'users' then
      old_j := old_j - 'login_pw';
      new_j := new_j - 'login_pw';
    end if;
    pk := coalesce(new_j ->> 'id', new_j ->> 'code', new_j ->> 'key');

    for k in select jsonb_object_keys(new_j) loop
      if old_j -> k is distinct from new_j -> k then
        diff := diff || jsonb_build_object(k, jsonb_build_object('old', old_j -> k, 'new', new_j -> k));
      end if;
    end loop;

    if diff = '{}'::jsonb then
      return new;
    end if;

    insert into audit_log (table_name, op, row_pk, actor_id, actor_ip, device_id, changes)
    values (TG_TABLE_NAME, TG_OP, pk, hdr_user, hdr_ip, hdr_dev, diff);
    return new;
  end if;
end;
$$;

-- ============ REPORT RPCs (for Admin → Devices) ============

-- One row per device with every profile seen on it.
create or replace function device_report() returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(r order by r.last_seen desc), '[]'::jsonb) from (
    select d.device_id, d.name, d.model, d.platform, d.browser, d.screen,
           d.first_seen, d.last_seen, d.last_user, d.last_ip,
           (select count(distinct l.ip) from device_logins l where l.device_id = d.device_id) as ip_count,
           (select coalesce(jsonb_agg(u order by u.last desc), '[]'::jsonb) from (
              select l.user_name, count(*) as opens, min(l.ts) as first, max(l.ts) as last,
                     (select count(*) from audit_log a
                       where a.device_id = d.device_id
                         and a.actor_id = l.user_id) as changes
              from device_logins l
              where l.device_id = d.device_id
              group by l.user_name, l.user_id
           ) u) as users
    from devices d
  ) r;
$$;

-- Timeline for one device: last 300 logins/app-opens.
create or replace function device_history(p_device_id text) returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(h order by h.ts desc), '[]'::jsonb) from (
    select ts, user_name, event, ip, info ->> 'model' as model
    from device_logins
    where device_id = p_device_id
    order by ts desc
    limit 300
  ) h;
$$;

grant execute on function device_report() to anon, authenticated;
grant execute on function device_history(text) to anon, authenticated;

-- ============ 90-DAY RETENTION ============

do $$
begin
  perform cron.unschedule('audit_log_purge');
exception when others then null;
end $$;

select cron.schedule(
  'audit_log_purge',
  '0 3 * * *', -- daily, 03:00 UTC
  $$delete from audit_log where ts < now() - interval '90 days';
    delete from device_logins where ts < now() - interval '90 days'$$
);
