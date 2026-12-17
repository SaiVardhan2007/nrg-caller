-- Book Distribution > Distribution Places: new free-text "Location" field
-- (area/cluster a place belongs to, e.g. "BHEL", "Gachibowli"). The Book
-- Allocation page uses these locations as its columns. Safe to re-run.
alter table book_places add column if not exists location text;
