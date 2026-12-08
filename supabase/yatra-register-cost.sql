-- Register Links v2: one trip cost + a discounted price for coordinators
-- (replaces the separate Working / Student costs). Safe to re-run.
alter table yatras add column if not exists reg_cost          numeric;
alter table yatras add column if not exists reg_discount_cost numeric;   -- price shown to coordinators
alter table yatras add column if not exists reg_discount_msg  text;      -- pop-up message shown to coordinators

-- carry over what was already set (the old Working cost becomes the cost)
update yatras set reg_cost = reg_working_cost where reg_cost is null and reg_working_cost is not null;

-- registrations no longer ask Working / Student
alter table yatra_registrations alter column category drop not null;
alter table yatra_registrations add column if not exists is_coordinator boolean not null default false;

-- A person counts as a coordinator if Master Contacts tags them "Coordinator"
-- or their number is a Coordinator login in the app. Returns only booleans/names.
create or replace function register_lookup(p_phone text, p_yatra uuid)
returns jsonb language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'name',        coalesce(c.name, r.name),
    'dob',         coalesce(c.dob, r.dob),
    'in_master',   c.id is not null,
    'coordinator', coalesce(c.admin_tag_to_users = 'Coordinator', false)
                   or exists (select 1 from users u where u.role = 'Coordinator' and u.login_pw = p_phone),
    'registered',  exists (select 1 from yatra_registrations x where x.yatra_id = p_yatra and x.phone = p_phone)
  )
  from (select 1) d
  left join contacts c on c.mob_no = p_phone
  left join lateral (
    select name, dob from yatra_registrations where phone = p_phone order by created_at desc limit 1
  ) r on true;
$$;
grant execute on function register_lookup(text, uuid) to anon, authenticated;
