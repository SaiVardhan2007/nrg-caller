-- Register Links: short public link  /r/<5 chars>  instead of the long id. Safe to re-run.
alter table yatras add column if not exists reg_slug text;

create or replace function make_reg_slug() returns text language plpgsql as $$
declare
  chars constant text := 'abcdefghjkmnpqrstuvwxyz23456789';   -- no look-alikes (i l o 0 1)
  s text;
begin
  loop
    s := '';
    for i in 1..5 loop s := s || substr(chars, 1 + floor(random() * length(chars))::int, 1); end loop;
    exit when not exists (select 1 from yatras where reg_slug = s);
  end loop;
  return s;
end $$;

update yatras set reg_slug = make_reg_slug() where reg_slug is null;
create unique index if not exists yatras_reg_slug_uniq on yatras(reg_slug);

create or replace function yatras_set_reg_slug() returns trigger language plpgsql as $$
begin
  if new.reg_slug is null then new.reg_slug := make_reg_slug(); end if;
  return new;
end $$;
drop trigger if exists yatras_reg_slug_trg on yatras;
create trigger yatras_reg_slug_trg before insert on yatras for each row execute function yatras_set_reg_slug();
