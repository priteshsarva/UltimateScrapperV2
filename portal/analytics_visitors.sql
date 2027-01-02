-- Audience analytics: WHO visited (a persistent visitor, and the logged-in customer
-- when there is one), from WHERE (city-level location from Cloudflare's edge — no
-- IP address is stored), on WHAT device. Powers the portal's Visitors / Users / Map
-- views. Old rows keep these columns NULL and are counted one-visitor-per-session.
-- Additive & idempotent — apply by hand in the Supabase SQL editor.
-- The backend works without it (tracking falls back to the old columns and the
-- new views say "run the migration"), so deploy order doesn't matter.

alter table store_events add column if not exists visitor_id  text;          -- persistent anonymous id (localStorage)
alter table store_events add column if not exists customer_id uuid;          -- logged-in storefront customer, if any
alter table store_events add column if not exists country     text;          -- ISO-2, e.g. IN
alter table store_events add column if not exists region      text;          -- state, e.g. Gujarat
alter table store_events add column if not exists city        text;
alter table store_events add column if not exists lat         numeric(8,4);
alter table store_events add column if not exists lon         numeric(8,4);
alter table store_events add column if not exists device      text;          -- mobile | tablet | desktop

create index if not exists idx_store_events_visitor  on store_events(enrollment_id, visitor_id, created_at);
create index if not exists idx_store_events_customer on store_events(enrollment_id, customer_id) where customer_id is not null;
