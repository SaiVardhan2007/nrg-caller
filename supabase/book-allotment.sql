-- Book Distribution > Allotment. Planning sheet only: how many of each book
-- we have set aside for each distribution place. NOT outward stock — real
-- stock (inward - outward) is never touched by these numbers.
-- Safe to re-run.

-- One row per place column added to the Allotment page.
create table if not exists book_allotment_places (
  id          uuid primary key default gen_random_uuid(),
  place_name  text not null unique,
  created_at  timestamptz not null default now()
);

-- One row per book + place holding the allotted quantity.
create table if not exists book_allotments (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  language    text not null default '',
  place_name  text not null,
  quantity    integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (name, language, place_name)
);

drop trigger if exists trg_book_allotments_touch on book_allotments;
create trigger trg_book_allotments_touch before update on book_allotments
  for each row execute function touch_updated_at();

alter table book_allotment_places enable row level security;
drop policy if exists app_all on book_allotment_places;
create policy app_all on book_allotment_places for all to anon, authenticated using (true) with check (true);

alter table book_allotments enable row level security;
drop policy if exists app_all on book_allotments;
create policy app_all on book_allotments for all to anon, authenticated using (true) with check (true);
