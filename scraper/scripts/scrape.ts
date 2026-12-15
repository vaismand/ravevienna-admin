import { createClient } from "@supabase/supabase-js";

import { loadScriptEnv } from "../../scripts/lib/loadEnv.ts";
import { isPastViennaDate } from "../../scripts/lib/dates.ts";
import { withoutPromotedFlag } from "../../src/lib/eventPromoted.ts";
import { isSoldOutManuallySet } from "../../src/lib/soldOutManual.ts";
import {
  buildDraftRow,
  EXISTING_DRAFT_COLUMNS,
  resetTranslationRun,
  rowUpdatingExistingDraft,
  translateStoredDescription,
  venueIdForDraft,
  type ExistingDraftRow,
} from "./draftRefresh.ts";
import {
  decideCrossSourceInsert,
  type StoredEvent,
} from "./scrapers/eventMatch.ts";
import { planPublishedSoldOutUpdate } from "./soldOutSync.ts";
import { runSourcesIsolated } from "./scrapeRun.ts";
import { scrapers } from "./scrapers";
import { scrapeResidentAdvisor } from "./scrapers/residentAdvisor.ts";
import type { VenueRow } from "./scrapers/eventMatch.ts";
import type { ScrapedEvent, ScrapeSource } from "./scrapers/types";

loadScriptEnv();

function getSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key);
}

/**
 * Draft statuses managed in Rave-Vienna-admin-panel (draftEventActions.ts):
 * pending → approved / rejected → published (writes to public.events).
 * Scraper must never reset approved/published/rejected review work.
 */
const PROTECTED_DRAFT_STATUSES = new Set([
  "approved",
  "published",
  "rejected",
]);

/* ----------------------------- DATABASE ----------------------------- */

type LiveEventRow = {
  id: string;
  external_id: string | null;
  title: string;
  event_date: string;
  venue_id: string;
  sold_out: boolean | null;
};

type SoldOutPatch = {
  eventId: string;
  draftExternalId: string | null;
  sold_out: boolean;
};

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function buildEventIdentityKey(
  venueId: string,
  title: string,
  eventDate: string | null
): string {
  return `${venueId}|${normalizeTitle(title)}|${eventDate ?? ""}`;
}

/** Skip events before today (Vienna calendar day). Events without a date are kept. */
function isPastEventDate(eventDate: string | null): boolean {
  return isPastViennaDate(eventDate);
}

type KnownEvent = StoredEvent;

const DRY_RUN_SOURCES: ScrapeSource[] = [
  { id: "dry-arena", name: "Arena Wien", url: "https://arena.wien", venue_id: "dry-arena" },
  {
    id: "dry-das-werk",
    name: "Das Werk",
    url: "https://www.daswerk.org/program",
    venue_id: "dry-das-werk",
  },
  { id: "dry-flex", name: "Flex", url: "https://flex.at/", venue_id: "dry-flex" },
  { id: "dry-flucc", name: "FLUCC", url: "https://flucc.at/", venue_id: "dry-flucc" },
  {
    id: "dry-grelle",
    name: "Grelle Forelle",
    url: "https://www.grelleforelle.com/",
    venue_id: "dry-grelle",
  },
  {
    id: "dry-ra",
    name: "Resident Advisor",
    url: "https://ra.co/events/at/vienna",
    venue_id: "",
  },
  {
    id: "dry-sass",
    name: "SASS Music Club",
    url: "https://sassvienna.com/en/events",
    venue_id: "dry-sass",
  },
  {
    id: "dry-loft",
    name: "The Loft",
    url: "https://www.theloft.at/programm/",
    venue_id: "dry-loft",
  },
];

function isDryRun(argv: string[]): boolean {
  return argv.includes("--dry-run");
}

function eventIdentity(source: ScrapeSource, event: ScrapedEvent): KnownEvent {
  const venueName =
    typeof event.raw_data.venue_name === "string"
      ? event.raw_data.venue_name
      : source.name === "Resident Advisor"
        ? null
        : source.name;
  return {
    title: event.title,
    event_date: event.event_date,
    venue_id: venueIdForDraft(source, event),
    venue_name: venueName,
    lineup: event.lineup ?? null,
    source_id: source.id,
    external_id: event.external_id,
    kind: "draft",
    status: "pending",
    record_id: null,
    sold_out: event.sold_out === true,
  };
}

function printDryRunEvent(action: string, source: ScrapeSource, event: ScrapedEvent) {
  const row = buildDraftRow(source, event, undefined);
  const lineup = Array.isArray(row.lineup) ? row.lineup.join(", ") : "";
  const venue =
    (typeof event.raw_data.venue_name === "string" && event.raw_data.venue_name) ||
    source.name;
  console.log(
    `[dry-run] ${action} | ${source.name} | ${row.event_date ?? "no-date"} ${row.start_time ?? ""} | ${venue} | ${row.title} | price ${row.price ?? "—"} | lineup ${lineup || "—"} | image ${row.image_url ? "yes" : "no"}`,
  );
}

async function upsertDraftEvents(
  source: ScrapeSource,
  events: ScrapedEvent[],
  options: {
    dryRun: boolean;
    known: KnownEvent[];
    supabase: ReturnType<typeof createClient> | null;
  },
) {
  const upcomingEvents = events.filter(
    (event) => !isPastEventDate(event.event_date)
  );
  const skippedPast = events.length - upcomingEvents.length;
  const supabase = options.supabase;

  if (upcomingEvents.length === 0) {
    console.log(
      `No upcoming events for ${source.name}${skippedPast > 0 ? ` (${skippedPast} past skipped)` : ""}`
    );
    return;
  }

  const externalIds = upcomingEvents.map((event) => event.external_id);

  const existingRowsResult = supabase
    ? await supabase
        .from("draft_events")
        .select(EXISTING_DRAFT_COLUMNS)
        .eq("source_id", source.id)
        .in("external_id", externalIds)
    : { data: [], error: null };
  const liveEventsResult = supabase
    ? await supabase
        .from("events")
        // is_promoted is manual. Do not select it into a row that gets written back.
        .select("id, external_id, title, event_date, venue_id, sold_out")
        .eq("source_id", source.id)
    : { data: [], error: null };
  const { data: existingRows, error: existingError } = existingRowsResult;
  const { data: liveEvents, error: liveEventsError } = liveEventsResult;

  if (existingError) {
    throw new Error(
      `Could not load existing drafts for ${source.name}: ${existingError.message}`,
    );
  }

  if (liveEventsError) {
    throw new Error(
      `Could not load live events for ${source.name}: ${liveEventsError.message}`,
    );
  }

  const existingByExternalId = new Map<string, ExistingDraftRow>(
    ((existingRows ?? []) as ExistingDraftRow[]).map((row) => [row.external_id, row])
  );

  const liveRows = (liveEvents ?? []) as LiveEventRow[];
  const liveByExternalId = new Map<string, LiveEventRow>();
  const liveByIdentity = new Map<string, LiveEventRow>();
  for (const row of liveRows) {
    if (row.external_id) liveByExternalId.set(row.external_id, row);
    liveByIdentity.set(
      buildEventIdentityKey(row.venue_id, row.title, row.event_date),
      row
    );
  }

  const rowsToUpsert: ReturnType<typeof buildDraftRow>[] = [];
  const rowsToFill: ReturnType<typeof buildDraftRow>[] = [];
  const soldOutPatches: SoldOutPatch[] = [];
  let skippedProtected = 0;
  let skippedAlreadyLive = 0;
  let skippedNonPending = 0;
  let keptManualSoldOut = 0;
  let skippedDuplicate = 0;
  let filledExisting = 0;

  for (const event of upcomingEvents) {
    const identity = eventIdentity(source, event);
    const crossSource = decideCrossSourceInsert(source.name, identity, options.known);
    if (crossSource.action !== "insert") {
      skippedDuplicate += 1;
      options.known.push(identity);
      if (crossSource.action === "skip") {
        if (options.dryRun) {
          printDryRunEvent(
            `SKIP duplicate of "${crossSource.title}"`,
            source,
            event,
          );
        }
        continue;
      }

      if (options.dryRun) {
        filledExisting += 1;
        printDryRunEvent(
          `FILL empty fields on "${crossSource.title}"`,
          source,
          event,
        );
        continue;
      }

      if (!supabase) continue;

      const { data: matched, error: matchedError } = await supabase
        .from("draft_events")
        .select(`${EXISTING_DRAFT_COLUMNS}, venue_id, confidence`)
        .eq("source_id", crossSource.sourceId)
        .eq("external_id", crossSource.externalId)
        .maybeSingle();

      if (matchedError) {
        throw new Error(
          `Could not load matched draft ${crossSource.externalId}: ${matchedError.message}`,
        );
      }

      const matchedRow = matched as
        | (ExistingDraftRow & {
            venue_id: string | null;
            confidence: number | null;
          })
        | null;
      if (!matchedRow || matchedRow.status !== "pending") continue;

      const translated = await translateStoredDescription(event, matchedRow);
      rowsToFill.push(
        rowUpdatingExistingDraft(
          source,
          event,
          matchedRow,
          {
            source_id: crossSource.sourceId,
            venue_id: matchedRow.venue_id,
            confidence: matchedRow.confidence,
          },
          translated,
        ),
      );
      filledExisting += 1;
      continue;
    }

    const existing = existingByExternalId.get(event.external_id);
    const identityKey = buildEventIdentityKey(
      identity.venue_id ?? source.venue_id,
      event.title,
      event.event_date
    );
    const live =
      liveByExternalId.get(event.external_id) ?? liveByIdentity.get(identityKey);

    if (live) {
      const manual = isSoldOutManuallySet(existing?.raw_data);
      const patch = planPublishedSoldOutUpdate({
        eventId: live.id,
        scrapedSoldOut: event.sold_out === true,
        currentSoldOut: live.sold_out,
        draftRawData: existing?.raw_data,
      });
      if (patch) {
        soldOutPatches.push({
          eventId: patch.id,
          draftExternalId: existing?.external_id ?? null,
          sold_out: patch.sold_out,
        });
      } else if (manual) {
        keptManualSoldOut += 1;
      }
    }

    if (existing && PROTECTED_DRAFT_STATUSES.has(existing.status)) {
      skippedProtected += 1;
      continue;
    }

    if (live) {
      skippedAlreadyLive += 1;
      continue;
    }

    if (existing && existing.status !== "pending") {
      skippedNonPending += 1;
      continue;
    }

    const translated = options.dryRun
      ? null
      : await translateStoredDescription(event, existing);
    const row = buildDraftRow(source, event, existing, translated);
    rowsToUpsert.push(row);
    options.known.push(identity);
    if (options.dryRun) {
      printDryRunEvent(existing ? "UPDATE" : "CREATE", source, event);
    }
  }

  if (options.dryRun) {
    console.log(
      `[dry-run] ${source.name}: ${rowsToUpsert.length} would write, ${filledExisting} would fill (past skipped ${skippedPast}, duplicate ${skippedDuplicate}, protected ${skippedProtected}, already live ${skippedAlreadyLive})`,
    );
    return;
  }

  if (!supabase) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required unless --dry-run is set.");
  }

  for (const patch of soldOutPatches) {
    const { error: eventSoldOutError } = await supabase
      .from("events")
      .update(withoutPromotedFlag({ sold_out: patch.sold_out }))
      .eq("id", patch.eventId);

    if (eventSoldOutError) {
      console.error(
        `Could not update sold_out for live event ${patch.eventId}:`,
        eventSoldOutError
      );
      continue;
    }

    if (!patch.draftExternalId) continue;

    const { error: draftSoldOutError } = await supabase
      .from("draft_events")
      .update({ sold_out: patch.sold_out })
      .eq("source_id", source.id)
      .eq("external_id", patch.draftExternalId);

    if (draftSoldOutError) {
      console.error(
        `Could not update sold_out for draft ${patch.draftExternalId}:`,
        draftSoldOutError
      );
    }
  }

  if (rowsToFill.length > 0) {
    const { error: fillError } = await supabase
      .from("draft_events")
      .upsert(
        rowsToFill.map((row) => withoutPromotedFlag(row)),
        { onConflict: "source_id,external_id" },
      );

    if (fillError) {
      throw new Error(
        `Could not fill matched drafts from ${source.name}: ${fillError.message}`,
      );
    }
  }

  if (rowsToUpsert.length === 0) {
    console.log(
      `No draft changes for ${source.name} (filled ${filledExisting}, protected ${skippedProtected}, already live ${skippedAlreadyLive}, other status ${skippedNonPending}, manual sold out kept ${keptManualSoldOut}, sold out updated ${soldOutPatches.length})`
    );
    return;
  }

  const { error } = await supabase
    .from("draft_events")
    .upsert(
      rowsToUpsert.map((row) => withoutPromotedFlag(row)),
      { onConflict: "source_id,external_id" },
    );

  if (error) {
    throw new Error(`Upsert failed for ${source.name}: ${error.message}`);
  }

  const inserted = rowsToUpsert.filter(
    (row) => !existingByExternalId.has(row.external_id)
  ).length;
  const updated = rowsToUpsert.length - inserted;

  console.log(
    `Draft sync for ${source.name}: ${inserted} new, ${updated} pending updated, ${filledExisting} matched drafts filled (past skipped ${skippedPast}, duplicate ${skippedDuplicate}, protected ${skippedProtected}, already live ${skippedAlreadyLive}, other status ${skippedNonPending}, manual sold out kept ${keptManualSoldOut}, sold out updated ${soldOutPatches.length})`
  );
}

async function loadKnownEvents(
  supabase: ReturnType<typeof createClient>,
  venues: VenueRow[],
): Promise<KnownEvent[]> {
  const venueName = new Map(venues.map((venue) => [venue.id, venue.name]));
  const [drafts, events] = await Promise.all([
    supabase
      .from("draft_events")
      .select("id, source_id, external_id, title, event_date, venue_id, lineup, status, sold_out"),
    supabase
      .from("events")
      .select("id, source_id, external_id, title, event_date, venue_id, lineup, sold_out"),
  ]);

  if (drafts.error) throw drafts.error;
  if (events.error) throw events.error;

  const draftRows = ((drafts.data ?? []) as Array<Record<string, unknown>>).map((row) =>
    toStoredEvent(row, "draft", venueName),
  );
  const publishedRows = ((events.data ?? []) as Array<Record<string, unknown>>).map((row) =>
    toStoredEvent(row, "published", venueName),
  );

  return [...draftRows, ...publishedRows].filter(
    (row) => !isPastEventDate(row.event_date),
  );
}

function lineupFromRow(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names = value.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
  return names.length > 0 ? names : null;
}

function toStoredEvent(
  row: Record<string, unknown>,
  kind: "draft" | "published",
  venueName: Map<string, string>,
): KnownEvent {
  const venueId = typeof row.venue_id === "string" ? row.venue_id : null;
  return {
    title: String(row.title ?? ""),
    event_date: typeof row.event_date === "string" ? row.event_date : null,
    venue_id: venueId,
    venue_name: venueId ? (venueName.get(venueId) ?? null) : null,
    lineup: lineupFromRow(row.lineup),
    source_id: typeof row.source_id === "string" ? row.source_id : null,
    external_id: typeof row.external_id === "string" ? row.external_id : null,
    kind,
    status: kind === "draft" && typeof row.status === "string" ? row.status : null,
    record_id: typeof row.id === "string" ? row.id : null,
    sold_out: row.sold_out === true,
  };
}

async function main() {
  const dryRun = isDryRun(process.argv);
  resetTranslationRun();
  const supabase = getSupabase();
  if (!supabase && !dryRun) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required unless --dry-run is set.",
    );
  }

  let sources: ScrapeSource[] = DRY_RUN_SOURCES;
  let venues: VenueRow[] = [];
  const known: KnownEvent[] = [];

  if (supabase) {
    const [{ data, error }, venueResult] = await Promise.all([
      supabase
        .from("event_sources")
        .select("*")
        .eq("is_active", true)
        .eq("source_type", "website"),
      supabase.from("venues").select("id, name"),
    ]);
    if (error) throw error;
    if (venueResult.error) throw venueResult.error;

    venues = ((venueResult.data ?? []) as VenueRow[]).filter(
      (venue) => venue.id && venue.name,
    );
    sources = (data ?? []) as ScrapeSource[];
    known.push(...(await loadKnownEvents(supabase, venues)));

    if (!sources.some((source) => source.name === "Resident Advisor")) {
      const { data: raSource, error: raError } = await supabase
        .from("event_sources")
        .select("*")
        .eq("name", "Resident Advisor")
        .maybeSingle();
      if (raError) throw raError;
      if (raSource) {
        sources.push(raSource as ScrapeSource);
      } else if (dryRun) {
        sources.push(DRY_RUN_SOURCES.find((source) => source.name === "Resident Advisor")!);
      } else {
        console.log(
          "No event_sources row named \"Resident Advisor\". Add one (source_type website, is_active true) to store RA drafts. Skipping RA writes.",
        );
      }
    }
  }

  if (dryRun) {
    console.log(
      "[dry-run] No database writes. Showing what each source would create or update. Description translation is skipped.",
    );
  }

  sources.sort((left, right) => {
    if (left.name === "Resident Advisor") return 1;
    if (right.name === "Resident Advisor") return -1;
    return left.name.localeCompare(right.name);
  });

  const results = await runSourcesIsolated(
    sources,
    async (source) => {
      const scrape = scrapers[source.name];
      if (!scrape) {
        console.log(`No scraper implemented yet for ${source.name}`);
        return { status: "skipped" as const, eventCount: 0 };
      }

      console.log(`Scraping ${source.name}...`);

      const events =
        source.name === "Resident Advisor"
          ? await scrapeResidentAdvisor(source, venues)
          : await scrape(source);

      await upsertDraftEvents(source, events, { dryRun, known, supabase });

      if (!dryRun && supabase && !source.id.startsWith("dry-")) {
        const { error: updateError } = await supabase
          .from("event_sources")
          .update({ last_checked_at: new Date().toISOString() })
          .eq("id", source.id);
        if (updateError) throw updateError;
      }

      return { status: "ok" as const, eventCount: events.length };
    },
    { name: (source) => source.name },
  );

  const failed = results.filter((result) => result.status === "failed");
  if (failed.length > 0) {
    throw new Error(
      `Scrape finished with ${failed.length} failing source(s): ${failed
        .map((result) => result.sourceName)
        .join(", ")}`,
    );
  }
}

export async function runScrape(): Promise<void> {
  await main();
}
