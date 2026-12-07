-- Roll back supabase/migrations/20261207223000_add_events_price_phase.sql.
-- Run in the Supabase SQL editor. Dropping the columns deletes every stored
-- phase name, check time, and price source.

alter table public.events
  drop constraint if exists events_price_source_check;

alter table public.draft_events
  drop constraint if exists draft_events_price_source_check;

alter table public.events
  drop column if exists price_source,
  drop column if exists price_checked_at,
  drop column if exists price_tier;

alter table public.draft_events
  drop column if exists price_source,
  drop column if exists price_checked_at,
  drop column if exists price_tier;
