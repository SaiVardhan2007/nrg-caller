-- Book Distribution > Outward Stock > "Activity" button.
-- One call returns everything needed for a per-user activity PDF over an IST
-- date range: their outward entries (with the device/IP that saved each batch),
-- later edits/realised marks/deletes/reassignments of those entries, their
-- place reviews, page opens (activity_log), logins/app opens per device
-- (device_logins), every change their profile made on any table (audit_log),
-- and the details of each device involved.
--
-- activity_log, audit_log and device_logins cannot be read through the API
-- (insert-only / no policies), so this is SECURITY DEFINER, the same pattern
-- as device_report() in device-tracking.sql.
--
-- Retention to keep in mind: activity_log rows are deleted weekly by the
-- weekly-activity-report function (~7 days of page opens); audit_log and
-- device_logins keep 90 days.
--
-- Safe to re-run.

create index if not exists audit_log_table_rowpk_idx on audit_log (table_name, row_pk);

create or replace function user_activity_report(p_user text, p_from date, p_to date) returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid  text;
  v_role text;
  v_name text;
  v_from timestamptz;
  v_to   timestamptz;
  v_out  jsonb;
begin
  if p_user is null or p_from is null or p_to is null then
    raise exception 'user, from and to are required';
  end if;
  if p_to < p_from then
    raise exception 'To date is before From date';
  end if;
  if p_to - p_from > 92 then
    raise exception 'Please choose a range of at most 3 months';
  end if;

  select id::text, role, user_name into v_uid, v_role, v_name
  from users where lower(user_name) = lower(p_user) limit 1;
  v_name := coalesce(v_name, p_user);

  -- IST day boundaries
  v_from := (p_from::timestamp) at time zone 'Asia/Kolkata';
  v_to   := ((p_to + 1)::timestamp) at time zone 'Asia/Kolkata';

  with ent as (
    select o.id, o.created_at, o.name, o.language, o.sold_price, o.quantity,
           o.sold_area, o.event, o.realised,
           row_number() over (order by o.created_at, o.ctid) as seq
    from book_outward_stock o
    where lower(o.sold_by) = lower(v_name)
      and o.created_at >= v_from and o.created_at < v_to
  ),
  ent_ins as (
    select e.*, a.device_id, a.actor_ip
    from ent e
    left join lateral (
      select device_id, actor_ip from audit_log
      where table_name = 'book_outward_stock' and op = 'INSERT' and row_pk = e.id::text
      order by ts limit 1
    ) a on true
  ),
  chg as (
    select a.ts, a.op, a.row_pk, a.device_id, a.actor_ip, a.changes,
           u.user_name as actor_name
    from audit_log a
    left join users u on u.id::text = a.actor_id
    where a.table_name = 'book_outward_stock'
      and a.op in ('UPDATE', 'DELETE')
      and (
        a.row_pk in (select id::text from ent)
        or (a.ts >= v_from and a.ts < v_to and a.op = 'DELETE'
            and lower(a.changes ->> 'sold_by') = lower(v_name))
        or (a.ts >= v_from and a.ts < v_to and a.op = 'UPDATE'
            and (lower(a.changes -> 'sold_by' ->> 'old') = lower(v_name)
                 or lower(a.changes -> 'sold_by' ->> 'new') = lower(v_name)))
      )
  ),
  own as (
    select a.ts, a.table_name, a.op, a.row_pk, a.device_id, a.actor_ip
    from audit_log a
    where v_uid is not null and a.actor_id = v_uid
      and a.ts >= v_from and a.ts < v_to
  ),
  logins as (
    select l.ts, l.event, l.device_id, l.ip
    from device_logins l
    where lower(l.user_name) = lower(v_name)
      and l.ts >= v_from and l.ts < v_to
  ),
  acts as (
    select t.ts, t.action, t.section, t.target, t.meta, t.session_id
    from activity_log t
    where lower(t.user_name) = lower(v_name)
      and t.ts >= v_from and t.ts < v_to
  ),
  revs as (
    select r.created_at, r.review, p.name as place
    from book_place_reviews r
    left join book_places p on p.id = r.place_id
    where lower(r.user_name) = lower(v_name)
      and r.created_at >= v_from and r.created_at < v_to
  ),
  devs as (
    select d.device_id, d.name, d.model, d.platform, d.browser, d.screen,
           d.first_seen, d.last_seen, d.last_user
    from devices d
    where d.device_id in (
      select device_id from ent_ins where device_id is not null
      union select device_id from chg where device_id is not null
      union select device_id from own where device_id is not null
      union select device_id from logins where device_id is not null
    )
  )
  select jsonb_build_object(
    'user', jsonb_build_object('user_name', v_name, 'role', v_role, 'found', v_uid is not null),
    'from', p_from, 'to', p_to,
    'entries',  coalesce((select jsonb_agg(to_jsonb(x) - 'id' || jsonb_build_object('id', x.id) order by x.seq) from ent_ins x), '[]'::jsonb),
    'changes',  coalesce((select jsonb_agg(to_jsonb(x) order by x.ts) from chg x), '[]'::jsonb),
    'own_changes', coalesce((select jsonb_agg(to_jsonb(x) order by x.ts) from (select * from own order by ts limit 2000) x), '[]'::jsonb),
    'logins',   coalesce((select jsonb_agg(to_jsonb(x) order by x.ts) from logins x), '[]'::jsonb),
    'activity', coalesce((select jsonb_agg(to_jsonb(x) order by x.ts) from (select * from acts order by ts limit 3000) x), '[]'::jsonb),
    'reviews',  coalesce((select jsonb_agg(to_jsonb(x) order by x.created_at) from revs x), '[]'::jsonb),
    'devices',  coalesce((select jsonb_agg(to_jsonb(x)) from devs x), '[]'::jsonb),
    'activity_since', (select min(ts) from activity_log)
  ) into v_out;

  return v_out;
end;
$$;

grant execute on function user_activity_report(text, date, date) to anon, authenticated;
