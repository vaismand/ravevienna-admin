# RaveVienna Admin

Web admin panel for reviewing scraped event data before it goes live in the RaveVienna mobile app.

## What it does

- Sign in with Supabase Auth (admin role only via `profiles.role`)
- Two review queues: **Scraped drafts** (`draft_events`) and **User submissions** (`event_submissions`)
- Browse each by status: **Pending**, **Approved**, **Rejected**, **Published** (upcoming), **Passed** (past published events by date)
- Filter by venue, genre, source, and search
- Edit draft fields (title, venue, date, genres, ticket and TicketSwap URLs, etc.)
- **Add events manually** (not only from the scraper)
- Approve, reject, or publish to the public `events` table
- Bulk approve / reject / delete / publish

Publishing copies approved drafts into `events` (matched on `source_id` + `external_id`) and marks the draft as published.

## Tech stack

- [Vite](https://vitejs.dev/)
- [React](https://react.dev/) + [TypeScript](https://www.typescriptlang.org/)
- [Supabase](https://supabase.com/) client (anon key only — no service role in the frontend)
- Plain CSS modules (no UI framework)

## Setup

```bash
cp .env.example .env.local
```

Set in `.env.local`:

```env
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-key
```

Create an admin user in Supabase Auth and set `profiles.role = 'admin'` for that user.

Row Level Security policies for admin access are in `supabase/admin-rls.sql` — run that in the Supabase SQL Editor if reads or writes fail.

## Deploying on Vercel

The admin UI and script buttons share one deployment. Add these in **Vercel → Project → Settings → Environment Variables** (Production and Preview):

| Variable | Required for | Notes |
|----------|--------------|-------|
| `VITE_SUPABASE_URL` | Admin UI | Browser-safe |
| `VITE_SUPABASE_ANON_KEY` | Admin UI | Browser-safe |
| `SUPABASE_URL` | Script buttons | Same project URL as above; **no** `VITE_` prefix |
| `SUPABASE_SERVICE_ROLE_KEY` | Script buttons | Server-only secret; never prefix with `VITE_` |
| `SPOTIFY_CLIENT_ID` | Spotify enrichment | Server-only |
| `SPOTIFY_CLIENT_SECRET` | Spotify enrichment | Server-only |
| `DEEPL_API_KEY` | Scraper description translation | Server-only DeepL free key. Not a `VITE_` variable. The scrape still runs if it is missing. |

After adding or changing server env vars, **redeploy** the project.

Script buttons call Vercel serverless functions (`/api/scripts/run`). The venue scraper can take several minutes — on **Pro**, functions are configured for up to **300s**. Hobby plan timeouts are much shorter and may kill long scrapes early.

For local development, keep secrets in `.env.scripts` instead (see below).

## Scripts

```bash
npm install
npm run dev      # local dev server
npm run build    # production build
npm run preview  # preview production build
```

### Server-side CLI (admin tools)

These use the **service role key** — keep them in `.env.scripts` locally (see `.env.scripts.example`). On Vercel, set the same values as project env vars (see **Deploying on Vercel** above). Never put the service role in `VITE_*` vars.

```bash
cp .env.scripts.example .env.scripts   # then fill in keys

npm run scrape                        # scrape venue sites → draft_events
npm run scrape:restore-drafts         # fix draft status after bad scrape run
npm run scrape:publish-approved       # publish approved drafts to events
npm run discover:ticketswap           # preview TicketSwap links (no writes)
npm run discover:ticketswap -- --write
```

`npm run scrape` fills empty `description_de` and `description_en` through DeepL when `DEEPL_API_KEY` is set. The key is a DeepL free-plan key (`https://api-free.deepl.com`). Put it in `.env.scripts` locally and in the Vercel project environment for the scrape button. Do not prefix it with `VITE_`. The GitHub Actions price-check workflow does not run the scraper, so it does not need this secret. If the key is missing or the quota is used up, the scrape continues and leaves those columns unchanged. A column that already has text is never replaced.

`discover:ticketswap` looks up upcoming drafts and published events on TicketSwap's public event sitemap and proposes a link when the date, venue, and title agree. The default is a dry run. `--write` stores a link only when the row is still empty and an admin has not set or cleared it. `--sold-out-only` limits the run to sold-out events. See [docs/ticketswap.md](docs/ticketswap.md).

```bash
npm run enrich:djs -- --dry-run       # Spotify enrichment (bulk)
npm run enrich:dj:ra -- --url "…" --name "…" --dry-run   # RA enrichment (single DJ)
npm run search:enrich:djs -- --dry-run --limit 10       # SoundCloud + RA search (preview)
```

`search:enrich:djs` looks up each DJ on SoundCloud (public API v2, no login) and Resident Advisor. A dry run is the default and writes `scripts/output/dj-search-enrich.json` plus `.md`. It does not update the database. Pass `--write` to apply only auto-confident matches; ambiguous names stay in the review section. `--force` is required to replace fields that already have a value. `--active --linked` limits the run to active DJs that are on events, highest event count first. `--slug` and `--only-empty` limit the run further. A saved `soundcloud_url` is fetched directly and treated as that DJ's SoundCloud account; a different account is not chosen. A single exact non-generic name is accepted even when the profile is outside Austria. Location (Austria, then neighbours including Liechtenstein, then elsewhere) only ranks similar names. Short names, common first names, and ordinary words stay in review unless a saved SoundCloud URL or a SoundCloud/RA link agrees. `--only-empty` writes only empty fields, including when `--force` is also set. `--fix-default-location` proposes replacing a Vienna/Austria default when the accepted profile has a real city somewhere else. A location saved in the DJ form sets `location_locked`, and enrichment then leaves city and country unchanged, including with `--force` and `--fix-default-location`. A junk or missing city, such as `Tsunami`, does not clear Vienna or change the country. Nothing is replaced unless that flag is set.

See [docs/enrich-dj-ra.md](docs/enrich-dj-ra.md) for single-URL RA enrichment.

### Ticket price phases

When an early tier sells out, the event price should move to the next phase (Phase 1, Phase 2, and so on). Ticket shops do not push that change, so `npm run prices:check` polls the ticket page.

```bash
npm run prices:check
npm run prices:check -- --limit 10
npm run prices:check -- --url https://zuckerwatt.ticket.io/8EYfX8ZC/
npm run prices:check -- --apply
npm run prices:check -- --apply --within-days 7
```

A dry run is the default. It writes `scripts/output/price-check.json` and `price-check.md`. It does not update the database. `--apply` first writes a snapshot and a rollback SQL file under `scripts/output/`, then updates rows.

The checker looks at upcoming rows in `events` that have a `ticket_url`. It fetches each page with a normal browser user agent, a small concurrency limit, a timeout, and one retry. ticket.io shows a short public security check before the ticket list; the script solves that check the same way a browser does, then reads the page.

Supported shops:

- `*.ticket.io` event URLs (for example `sass.ticket.io`, `exil.ticket.io`, `zuckerwatt.ticket.io`). A venue home such as `https://sass.ticket.io/?hideHolder=1` is skipped, because it lists many nights.
- Eventjet: `shop.eventjet.at`, and `events.eventjet.at` when that page links to a shop event.
- Tickethead: `events.tickethead.io`.
- Eventbrite (`eventbrite.com`, `eventbrite.at`, and the other Eventbrite hosts). The event page's "from" price can still be a phase that has sold out, so the checker reads Eventbrite's public availability API and stores `available_minimum_ticket_price`. That response has no phase name, so `price_tier` stays empty. A price range on the page alone, without that availability price, is skipped instead of guessed. Sold out does not keep the last price and is never stored as €0.
- oeticket (`oeticket.com`, `oeticket.at`). Named schema.org offers are used when the page has them. Otherwise the checker uses the in-stock "from" price (`ab €` / `from €`) and ignores a €0 booking-fee line. A sold-out offer does not keep its old price. A bot-check or access-denied page is skipped.

Any other host is skipped and listed in the report. Parsers prefer embedded ticket data (ticket.io tier rows, Eventjet `serverSideItems`, Tickethead `ticketConfig`) and fall back to schema.org Offer JSON-LD. The price stored is the cheapest public tier the shop still sells. A later phase that is not on sale yet is ignored, and it is not treated as sold out. A ticket.io tier that is still selectable, including a time-window ticket such as "Early Raver - 23:59", counts. Tiers that require a newsletter signup, a membership, or a guest list are skipped (`Newsletter`, `bei Anmeldung des Newsletters`, `Member`, `Mitglied`, `Gästeliste`, `guest list`). A tier that says "ohne Newsletter" or "without newsletter" is the public price and is kept. Student and student-ID tiers are kept. On F*PLUS that means €20 ("VVK - Regulär (ohne Newsletter)"), not the €18 newsletter tier. A tier whose sale has ended is finished, the same as sold out, so the next phase is used. `sold_out` is set true only when every public tier is sold out, and it is never set back to false. A missing price stays null. It is not stored as 0, and the app does not show null as Free.

`price_tier` is internal. The app shows only "from €X" and does not show the phase name. The column is still filled so a dry run can be checked.

#### Manual prices

`--apply` writes a price only when this checker owns it, or the price cell is empty.

- `price_source = 'checker'` — the checker may move the price to the next phase.
- `price_source = 'manual'` — left alone, even if the price cell is empty.
- `price_source` is null and `price` is filled in — treated as hand-set (that is every price that existed before the migration). Not overwritten.
- `price_source` is null and `price` is null — the checker may fill it.

Saving a draft or published event with a different price, including clearing it, sets `price_source` to `manual` on that row and on the linked event or draft. The same save mirrors the new price, the way sold out and TicketSwap are already mirrored. A save that does not change the price leaves `price_source` as it was, so a checker-owned price stays checker-owned. Creating an event with a price also marks it `manual`. Republish copies `price_source = manual` onto the live event. The checker never overwrites `manual`, and it never overwrites a filled price whose source is still null.

Before the new columns exist, the same idea uses `price_checked_at`: a filled-in price is hand-set unless that timestamp is already set. `--apply` refuses to write until `supabase/migrations/20261207223000_add_events_price_phase.sql` has been run in the Supabase SQL editor. The matching rollback is `supabase/rollbacks/20261207223000_add_events_price_phase.sql`. This repo does not apply that SQL.

Writes go to `events` and to the linked draft (`draft_events.id = events.draft_event_id`). The rollback file restores `price`, `sold_out`, `price_tier`, `price_checked_at`, `price_source`, and `updated_at`.

#### Adding a shop parser

1. Teach `shopForUrl` in `scripts/lib/priceCheck/shops.ts` to recognize the host.
2. Add a reader in `scripts/lib/priceCheck/parseShop.ts` that returns tiers with `on_sale`, `sold_out`, or `waiting`, a numeric price, and the tier name. Use JSON-LD when the page has Offer data, and the shop's embedded JSON or HTML when that is what carries the phase name.
3. Save a trimmed HTML fixture under `scripts/lib/priceCheck/fixtures/` and cover it in `scripts/lib/priceCheck.test.ts`.
4. Unknown hosts stay skipped until that parser exists.

`.github/workflows/price-check.yml` runs every hour in UTC. On hours 0, 3, 6, 9, 12, 15, 18, and 21 it applies to every upcoming event. On the other hours it applies only to events from today through 7 days ahead (`--within-days 7`). The manual "Run workflow" button is a dry run unless "dry_run" is turned off. The job uploads `scripts/output/price-check*` (the report, and the snapshot and rollback SQL when `--apply` wrote any). It needs repository secrets `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (the same values as `.env.scripts`). If either secret is missing, the job prints that and skips without failing. `--within-days N` is also available on the CLI.

## Database tables used

- `draft_events` — scraped and manual drafts for review
- `event_submissions` — events submitted by app users
- `events` — published events for the app
- `venues`, `event_sources` — reference data
- `profiles` — admin role check
