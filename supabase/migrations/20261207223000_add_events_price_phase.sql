-- Run this in the Supabase SQL editor. This PR does not apply it.
--
-- Ticket phase checker columns. The checker sets price_source to 'checker'
-- when it writes a price. A hand-set price stays price_source null (or
-- 'manual') and must not be overwritten. Existing rows are left null, so a
-- price that is already filled is treated as hand-set.
--
-- sold_out is not added here. The checker may set it true later, and it
-- never clears it.

alter table public.events
  add column if not exists price_tier text,
  add column if not exists price_checked_at timestamptz,
  add column if not exists price_source text;

alter table public.draft_events
  add column if not exists price_tier text,
  add column if not exists price_checked_at timestamptz,
  add column if not exists price_source text;

comment on column public.events.price_tier is
  'Name of the cheapest ticket tier currently on sale. Set by the price checker.';

comment on column public.events.price_checked_at is
  'When the price checker last wrote this row. A hand edit does not set it.';

comment on column public.events.price_source is
  'checker: last price write was the price checker. manual: a person set or cleared it. null with a price: hand-set before this column existed.';

comment on column public.draft_events.price_tier is
  'Mirrors events.price_tier for the linked draft.';

comment on column public.draft_events.price_checked_at is
  'Mirrors events.price_checked_at for the linked draft.';

comment on column public.draft_events.price_source is
  'Mirrors events.price_source. checker or manual.';

-- Postgres has no ADD CONSTRAINT IF NOT EXISTS.
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'events_price_source_check'
      and conrelid = 'public.events'::regclass
  ) then
    alter table public.events
      add constraint events_price_source_check
      check (price_source is null or price_source in ('checker', 'manual'));
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'draft_events_price_source_check'
      and conrelid = 'public.draft_events'::regclass
  ) then
    alter table public.draft_events
      add constraint draft_events_price_source_check
      check (price_source is null or price_source in ('checker', 'manual'));
  end if;
end $$;

-- No new index. The checker reads upcoming rows by event_date, and that
-- table is small. Privileges stay as they are: table GRANTs already cover
-- columns added later, and RLS policies are row-level, so they include
-- these columns. anon can read them and still cannot update events.
