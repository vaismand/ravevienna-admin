import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { addCalendarDays, getViennaDateKey, toDateKey } from "../dates.ts";
import { loadScriptEnv } from "../loadEnv.ts";
import { RequestPacer } from "../responseCache.ts";
import { fetchTicketPage } from "./fetchTicketPage.ts";
import {
  columnsReady,
  normalizeStoredPrice,
  planEventUpdate,
  priceOwnership,
  pricesEqual,
  renderRollbackSql,
  rollbackRow,
} from "./plan.ts";
import { parseShopHtml } from "./parseShop.ts";
import { isTicketIoIndex, shopForUrl } from "./shops.ts";
import type {
  EventPriceRow,
  PriceCheckReport,
  PriceCheckRow,
  PricePhaseColumns,
  PriceWrite,
  ReportStatus,
  ShopId,
} from "./types.ts";

const EVENT_BASE =
  "id, title, event_date, price, sold_out, ticket_url, draft_event_id, updated_at";
const DRAFT_BASE = "id, price, sold_out, updated_at";
const PHASE_COLUMNS = "price_tier, price_checked_at, price_source";

const READY_COLUMNS: PricePhaseColumns = {
  priceTier: true,
  priceCheckedAt: true,
  priceSource: true,
};

const MISSING_COLUMNS: PricePhaseColumns = {
  priceTier: false,
  priceCheckedAt: false,
  priceSource: false,
};

type QueryError = { message?: string; code?: string } | null;

function isMissingPhaseColumn(error: QueryError): boolean {
  if (!error?.message) return false;
  const mentions = ["price_tier", "price_checked_at", "price_source"].some((column) =>
    error.message?.includes(column),
  );
  if (!mentions) return false;
  return (
    error.code === "PGRST204" ||
    error.code === "42703" ||
    /schema cache|does not exist|could not find/i.test(error.message)
  );
}

async function selectPages(
  supabase: SupabaseClient,
  table: "events" | "draft_events",
  columns: string,
  filter: (query: ReturnType<SupabaseClient["from"]>) => ReturnType<SupabaseClient["from"]>,
): Promise<{ rows: Record<string, unknown>[]; error: QueryError }> {
  const pageSize = 500;
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += pageSize) {
    const query = filter(supabase.from(table).select(columns)).range(from, from + pageSize - 1);
    const { data, error } = await query;
    if (error) return { rows, error };
    const batch = (data ?? []) as Record<string, unknown>[];
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return { rows, error: null };
}

function asEventRow(raw: Record<string, unknown>): EventPriceRow {
  return {
    id: String(raw.id),
    title: typeof raw.title === "string" ? raw.title : "",
    event_date: raw.event_date == null ? null : String(raw.event_date),
    price: (raw.price as number | string | null) ?? null,
    sold_out: raw.sold_out === true,
    ticket_url: raw.ticket_url == null ? null : String(raw.ticket_url),
    draft_event_id: raw.draft_event_id == null ? null : String(raw.draft_event_id),
    price_tier: raw.price_tier == null ? null : String(raw.price_tier),
    price_checked_at: raw.price_checked_at == null ? null : String(raw.price_checked_at),
    price_source: raw.price_source == null ? null : String(raw.price_source),
    updated_at: raw.updated_at == null ? null : String(raw.updated_at),
  };
}

async function loadEvents(
  supabase: SupabaseClient,
  options: { today: string; ids: string[] },
): Promise<{ rows: EventPriceRow[]; columns: PricePhaseColumns }> {
  const filter = (query: ReturnType<SupabaseClient["from"]>) => {
    let next = query;
    if (options.ids.length > 0) {
      next = next.in("id", options.ids);
    } else {
      next = next.gte("event_date", options.today);
    }
    return next.not("ticket_url", "is", null).order("event_date", { ascending: true });
  };

  const withPhase = await selectPages(
    supabase,
    "events",
    `${EVENT_BASE}, ${PHASE_COLUMNS}`,
    filter,
  );
  if (!withPhase.error) {
    return { rows: withPhase.rows.map(asEventRow), columns: READY_COLUMNS };
  }
  if (!isMissingPhaseColumn(withPhase.error)) {
    throw new Error(withPhase.error.message ?? "Could not read events");
  }

  const plain = await selectPages(supabase, "events", EVENT_BASE, filter);
  if (plain.error) throw new Error(plain.error.message ?? "Could not read events");
  return { rows: plain.rows.map(asEventRow), columns: MISSING_COLUMNS };
}

async function loadDrafts(
  supabase: SupabaseClient,
  ids: string[],
  columns: PricePhaseColumns,
): Promise<Map<string, EventPriceRow>> {
  const found = new Map<string, EventPriceRow>();
  if (ids.length === 0) return found;
  const selectList = columnsReady(columns) ? `${DRAFT_BASE}, ${PHASE_COLUMNS}` : DRAFT_BASE;
  const { rows, error } = await selectPages(supabase, "draft_events", selectList, (query) =>
    query.in("id", ids),
  );
  if (error) throw new Error(error.message ?? "Could not read draft events");
  for (const raw of rows) {
    const row = asEventRow({ ...raw, title: "", ticket_url: null, event_date: null });
    found.set(row.id, row);
  }
  return found;
}

function emptySummary(): PriceCheckReport["summary"] {
  return {
    scanned: 0,
    update: 0,
    protected: 0,
    unchanged: 0,
    skipped: 0,
    error: 0,
    noSale: 0,
    soldOut: 0,
    written: 0,
  };
}

function bump(summary: PriceCheckReport["summary"], status: ReportStatus): void {
  summary.scanned += 1;
  if (status === "update") summary.update += 1;
  else if (status === "protected") summary.protected += 1;
  else if (status === "unchanged") summary.unchanged += 1;
  else if (status === "skipped") summary.skipped += 1;
  else if (status === "error") summary.error += 1;
  else summary.noSale += 1;
}

function baseRow(row: EventPriceRow, ticketUrl: string): PriceCheckRow {
  return {
    id: row.id,
    title: row.title,
    eventDate: row.event_date,
    ticketUrl,
    shop: null,
    currentPrice: normalizeStoredPrice(row.price),
    currentTier: row.price_tier ?? null,
    currentSoldOut: row.sold_out === true,
    detectedPrice: null,
    tierName: null,
    allSoldOut: false,
    ownership: null,
    status: "error",
    proposed: null,
    note: "",
    draftEventId: row.draft_event_id ?? null,
    write: null,
  };
}

function renderReport(report: PriceCheckReport): string {
  const lines: string[] = [
    "# Ticket price check",
    "",
    report.dryRun
      ? "Dry run. No database writes."
      : `Apply mode. Rows written: ${report.summary.written}.`,
    "",
    `Generated: ${report.generatedAt}`,
    "",
    "## Summary",
    "",
    `- Scanned: ${report.summary.scanned}`,
    `- Proposed updates: ${report.summary.update}`,
    `- Protected hand prices: ${report.summary.protected}`,
    `- Unchanged: ${report.summary.unchanged}`,
    `- Nothing on sale: ${report.summary.noSale}`,
    `- Skipped: ${report.summary.skipped}`,
    `- Errors: ${report.summary.error}`,
    `- Newly sold out among updates: ${report.summary.soldOut}`,
    "",
  ];

  if (!columnsReady(report.columns)) {
    lines.push(
      "Price columns are missing (`price_tier`, `price_checked_at`, `price_source`).",
      "`--apply` will not write until `supabase/migrations/20261207223000_add_events_price_phase.sql` has been run.",
      "",
    );
  }

  lines.push(
    "Manual-price rule: a price is updated only when `price_source` is `checker` or the price is empty and `price_source` is not `manual`. A non-null price with an empty `price_source` was set outside this checker and is left alone. `sold_out` is set true only when every tier is sold out, and it is never cleared.",
    "",
  );

  const sections: { title: string; status: ReportStatus }[] = [
    { title: "Proposed updates", status: "update" },
    { title: "Protected", status: "protected" },
    { title: "Errors", status: "error" },
    { title: "Skipped", status: "skipped" },
    { title: "Nothing on sale", status: "no_sale" },
    { title: "Unchanged", status: "unchanged" },
  ];

  for (const section of sections) {
    const rows = report.rows.filter((row) => row.status === section.status);
    lines.push(`## ${section.title}`, "");
    if (rows.length === 0) {
      lines.push("None.", "");
      continue;
    }
    for (const row of rows) {
      const detected =
        row.detectedPrice == null
          ? "none"
          : `${row.detectedPrice}${row.tierName ? ` (${row.tierName})` : ""}`;
      lines.push(`### ${row.title}`);
      lines.push(`- id: \`${row.id}\``);
      lines.push(`- ticket: ${row.ticketUrl}`);
      lines.push(`- shop: ${row.shop ?? "n/a"}`);
      lines.push(`- current price: ${row.currentPrice == null ? "empty" : row.currentPrice}`);
      lines.push(`- detected: ${detected}`);
      lines.push(`- all tiers sold out: ${row.allSoldOut ? "yes" : "no"}`);
      if (row.proposed) {
        const parts = [
          row.proposed.price == null ? null : `price ${row.proposed.price}`,
          row.proposed.priceTier ? `tier ${row.proposed.priceTier}` : null,
          row.proposed.soldOut ? "sold_out true" : null,
        ].filter(Boolean);
        lines.push(`- proposed: ${parts.join("; ") || "no field change"}`);
      }
      if (row.note) lines.push(`- note: ${row.note}`);
      lines.push("");
    }
  }

  return `${lines.join("\n")}\n`;
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

export type RunPriceCheckOptions = {
  dryRun?: boolean;
  limit?: number | null;
  /** Include events from today through this many days ahead, inclusive. */
  withinDays?: number | null;
  ids?: string[];
  outputDir?: string | null;
  concurrency?: number;
  minIntervalMs?: number;
  today?: string;
  now?: string;
  columns?: PricePhaseColumns;
  events?: EventPriceRow[];
  fetchImpl?: typeof fetch;
  supabase?: SupabaseClient;
};

export async function runPriceCheck(options: RunPriceCheckOptions = {}): Promise<PriceCheckReport> {
  const dryRun = options.dryRun !== false;
  const now = options.now ?? new Date().toISOString();
  const today = options.today ?? getViennaDateKey();
  let columns = options.columns ?? READY_COLUMNS;
  let supabase = options.supabase;

  let sourceRows = options.events;
  if (!sourceRows) {
    loadScriptEnv();
    const supabaseUrl = process.env.SUPABASE_URL?.trim();
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!supabaseUrl || !serviceKey) {
      throw new Error(
        "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. Put them in .env.scripts (they are not printed).",
      );
    }
    supabase =
      supabase ??
      createClient(supabaseUrl, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    const loaded = await loadEvents(supabase, { today, ids: options.ids ?? [] });
    sourceRows = loaded.rows;
    if (!options.columns) columns = loaded.columns;
  }

  let events = sourceRows.filter((row) => row.ticket_url?.trim());
  if (options.withinDays != null && (options.ids ?? []).length === 0) {
    const end = addCalendarDays(today, options.withinDays);
    events = events.filter((row) => {
      if (!row.event_date) return false;
      const key = toDateKey(row.event_date);
      return key >= today && key <= end;
    });
  }
  events.sort((left, right) => {
    const byDate = (left.event_date ?? "").localeCompare(right.event_date ?? "");
    if (byDate !== 0) return byDate;
    return left.title.localeCompare(right.title);
  });
  if (options.limit != null) events = events.slice(0, options.limit);

  const summary = emptySummary();
  const pacer = new RequestPacer(options.minIntervalMs ?? 400);
  const originals = new Map(events.map((row) => [row.id, row]));

  const rows = await mapPool(events, options.concurrency ?? 3, async (row) => {
    const ticketUrl = row.ticket_url?.trim() ?? "";
    const reportRow = baseRow(row, ticketUrl);
    const shop = shopForUrl(ticketUrl);
    reportRow.shop = shop;

    if (shop === "unknown") {
      let host: string;
      try {
        host = new URL(ticketUrl).hostname;
      } catch {
        host = "invalid url";
      }
      reportRow.status = "skipped";
      reportRow.note = `Unknown shop ${host}. Add a parser before this URL is checked.`;
      bump(summary, reportRow.status);
      console.log(`[skipped] ${row.title}: ${reportRow.note}`);
      return reportRow;
    }

    if (shop === "ticket.io" && isTicketIoIndex(ticketUrl)) {
      reportRow.status = "skipped";
      reportRow.note = "Ticket.io venue index, not a single event. Use the event URL.";
      bump(summary, reportRow.status);
      console.log(`[skipped] ${row.title}: ${reportRow.note}`);
      return reportRow;
    }

    try {
      const page = await fetchTicketPage(ticketUrl, {
        fetchImpl: options.fetchImpl,
        pacer,
      });
      const reading = parseShopHtml(shop as ShopId, page.html);
      reportRow.detectedPrice = reading.price;
      reportRow.tierName = reading.tierName;
      reportRow.allSoldOut = reading.allSoldOut;
      if (page.finalUrl !== ticketUrl) {
        reportRow.note = `Read tiers from ${page.finalUrl}. `;
      }

      if (!reading.parsed) {
        reportRow.status = "error";
        reportRow.note += "No ticket tiers found.";
      } else if (reading.price == null && !reading.allSoldOut) {
        reportRow.status = "no_sale";
        reportRow.ownership = priceOwnership(row, columns);
        reportRow.note += "No tier is on sale yet.";
      } else {
        const planned = planEventUpdate({ row, reading, columns, now });
        reportRow.ownership = planned.ownership;
        reportRow.write = planned.write;
        reportRow.note += planned.note;
        const current = normalizeStoredPrice(row.price);
        const priceChanges = reading.price != null && !pricesEqual(reading.price, current);
        const soldOutChanges = reading.allSoldOut && row.sold_out !== true;
        if (planned.write) {
          reportRow.status = "update";
          reportRow.proposed = {
            price: planned.write.price ?? current,
            priceTier: planned.write.price_tier ?? null,
            soldOut: planned.write.sold_out ?? null,
          };
          if (soldOutChanges) summary.soldOut += 1;
        } else if (planned.ownership === "manual" && (priceChanges || soldOutChanges || planned.note.includes("left unchanged"))) {
          reportRow.status = "protected";
          reportRow.proposed = {
            price: reading.allSoldOut ? current : reading.price,
            priceTier: reading.allSoldOut ? null : reading.tierName,
            soldOut: soldOutChanges ? true : null,
          };
        } else if (!columnsReady(columns) && (priceChanges || soldOutChanges)) {
          reportRow.status = "update";
          reportRow.proposed = {
            price: reading.allSoldOut ? current : reading.price,
            priceTier: reading.allSoldOut ? null : reading.tierName,
            soldOut: soldOutChanges ? true : null,
          };
          if (soldOutChanges) summary.soldOut += 1;
        } else {
          reportRow.status = "unchanged";
        }
      }
    } catch (error) {
      reportRow.status = "error";
      reportRow.note = error instanceof Error ? error.message : String(error);
    }

    bump(summary, reportRow.status);
    const detectedLabel =
      reportRow.detectedPrice == null ? "none" : String(reportRow.detectedPrice);
    console.log(
      `[${reportRow.status}] ${row.title}: ${reportRow.currentPrice ?? "empty"} -> ${detectedLabel}${
        reportRow.tierName ? ` (${reportRow.tierName})` : ""
      }`,
    );
    return reportRow;
  });

  const report: PriceCheckReport = {
    dryRun,
    generatedAt: now,
    columns,
    summary,
    rows,
  };

  try {
    if (!dryRun) {
      if (!columnsReady(columns)) {
        throw new Error(
          "Refusing to write. Run supabase/migrations/20261207223000_add_events_price_phase.sql first.",
        );
      }
      if (!supabase) {
        throw new Error("Refusing to write without a Supabase client.");
      }
      await applyWrites(supabase, rows, originals, columns, now, options.outputDir ?? null);
      report.summary.written = rows.filter((row) => row.write).length;
    }
  } finally {
    if (options.outputDir) {
      await mkdir(options.outputDir, { recursive: true });
      await writeFile(join(options.outputDir, "price-check.json"), `${JSON.stringify(report, null, 2)}\n`);
      await writeFile(join(options.outputDir, "price-check.md"), renderReport(report));
    }
  }

  return report;
}

async function applyWrites(
  supabase: SupabaseClient,
  rows: PriceCheckRow[],
  originals: Map<string, EventPriceRow>,
  columns: PricePhaseColumns,
  now: string,
  outputDir: string | null,
): Promise<void> {
  const pending = rows.filter((row) => row.write);
  if (pending.length === 0) return;

  const draftIds = pending
    .map((row) => row.draftEventId)
    .filter((id): id is string => Boolean(id));
  const drafts = await loadDrafts(supabase, draftIds, columns);
  const stamp = now.replace(/:/g, "-");
  const rollback = [];
  const snapshot: { events: EventPriceRow[]; drafts: EventPriceRow[] } = {
    events: [],
    drafts: [],
  };

  for (const row of pending) {
    const original = originals.get(row.id);
    if (!original) continue;
    snapshot.events.push(original);
    rollback.push(rollbackRow("events", original));
    if (row.draftEventId && drafts.has(row.draftEventId)) {
      const draft = drafts.get(row.draftEventId) as EventPriceRow;
      snapshot.drafts.push(draft);
      rollback.push(rollbackRow("draft_events", draft));
    }
  }

  if (outputDir) {
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      join(outputDir, `price-check-snapshot-${stamp}.json`),
      `${JSON.stringify({ generatedAt: now, ...snapshot }, null, 2)}\n`,
    );
    await writeFile(
      join(outputDir, `price-check-rollback-${stamp}.sql`),
      renderRollbackSql(rollback, now),
    );
  }

  for (const row of pending) {
    const patch = row.write as PriceWrite;
    const { error } = await supabase.from("events").update(patch).eq("id", row.id);
    if (error) throw new Error(`Could not update ${row.title}: ${error.message}`);
    if (row.draftEventId) {
      if (!drafts.has(row.draftEventId)) {
        console.log(`[draft] ${row.title}: no draft_events row for ${row.draftEventId}`);
        continue;
      }
      const { error: draftError } = await supabase
        .from("draft_events")
        .update(patch)
        .eq("id", row.draftEventId);
      if (draftError) {
        throw new Error(
          `Updated event ${row.id} but not draft ${row.draftEventId}: ${draftError.message}. Rollback SQL is in scripts/output.`,
        );
      }
    }
  }
}
