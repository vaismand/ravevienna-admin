import { readStructuredPrice } from "../../../scraper/scripts/scrapers/ticketOffers.ts";
import type {
  EventPriceRow,
  Ownership,
  PricePhaseColumns,
  PriceWrite,
  ShopReading,
} from "./types.ts";

export function columnsReady(columns: PricePhaseColumns): boolean {
  return columns.priceTier && columns.priceCheckedAt && columns.priceSource;
}

export function normalizeStoredPrice(value: unknown): number | null {
  return readStructuredPrice(value);
}

export function pricesEqual(left: number | null, right: number | null): boolean {
  if (left == null || right == null) return left == null && right == null;
  return Math.round(left * 100) === Math.round(right * 100);
}

/**
 * A stored price is manual unless this checker wrote it, or it is empty.
 * With `price_source`, only `checker` is owned by the script. `manual` stays
 * put even when the price cell is empty (someone cleared it on purpose).
 * Before that column exists, a non-null price is manual unless
 * `price_checked_at` is set, which is the same rule without the source flag.
 */
export function priceOwnership(row: EventPriceRow, columns: PricePhaseColumns): Ownership {
  const price = normalizeStoredPrice(row.price);
  if (columns.priceSource) {
    if (row.price_source === "checker") return "checker";
    if (row.price_source === "manual") return "manual";
    return price == null ? "empty" : "manual";
  }
  if (price == null) return "empty";
  if (columns.priceCheckedAt && row.price_checked_at) return "checker";
  return "manual";
}

export function sqlLiteral(value: unknown): string {
  if (value == null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  return `'${String(value).replace(/'/g, "''")}'`;
}

export type PlannedUpdate = {
  ownership: Ownership;
  write: PriceWrite | null;
  note: string;
};

/**
 * Build the row patch. `sold_out` is included only to set true.
 * A manual price produces no patch, even when the shop price differs.
 */
export function planEventUpdate(input: {
  row: EventPriceRow;
  reading: ShopReading;
  columns: PricePhaseColumns;
  now: string;
}): PlannedUpdate {
  const ownership = priceOwnership(input.row, input.columns);
  const currentPrice = normalizeStoredPrice(input.row.price);
  const nextPrice = input.reading.price;
  const nextTier = input.reading.allSoldOut ? null : input.reading.tierName;
  const priceChanges = nextPrice != null && !pricesEqual(nextPrice, currentPrice);
  const tierChanges =
    input.columns.priceTier &&
    (input.row.price_tier ?? null) !== nextTier &&
    (priceChanges || input.reading.allSoldOut || nextTier != null);
  const soldOutChanges = input.reading.allSoldOut && input.row.sold_out !== true;

  if (!priceChanges && !tierChanges && !soldOutChanges) {
    return { ownership, write: null, note: "Shop price already matches." };
  }

  if (ownership === "manual") {
    return {
      ownership,
      write: null,
      note: "Price was not set by this checker, so it is left unchanged.",
    };
  }

  if (!columnsReady(input.columns)) {
    return {
      ownership,
      write: null,
      note: "Migration is not applied, so nothing can be written.",
    };
  }

  const write: PriceWrite = {
    updated_at: input.now,
    price_checked_at: input.now,
    price_source: "checker",
  };
  if (priceChanges && nextPrice != null) write.price = nextPrice;
  if (input.columns.priceTier) write.price_tier = nextTier;
  if (soldOutChanges) write.sold_out = true;

  return { ownership, write, note: "" };
}

type RollbackRow = {
  table: "events" | "draft_events";
  id: string;
  price: number | null;
  sold_out: boolean;
  price_tier: string | null;
  price_checked_at: string | null;
  price_source: string | null;
  updated_at: string | null;
};

export function renderRollbackSql(rows: RollbackRow[], generatedAt: string): string {
  const statements = rows.map((row) => {
    return [
      `update public.${row.table}`,
      "set",
      `  price = ${sqlLiteral(row.price)},`,
      `  sold_out = ${sqlLiteral(row.sold_out)},`,
      `  price_tier = ${sqlLiteral(row.price_tier)},`,
      `  price_checked_at = ${sqlLiteral(row.price_checked_at)},`,
      `  price_source = ${sqlLiteral(row.price_source)},`,
      `  updated_at = ${sqlLiteral(row.updated_at)}`,
      `where id = ${sqlLiteral(row.id)};`,
    ].join("\n");
  });

  return [
    `-- Restore rows written by npm run prices:check at ${generatedAt}.`,
    "-- Run in the Supabase SQL editor. This file is not applied automatically.",
    "",
    ...statements,
    "",
  ].join("\n");
}

export function rollbackRow(
  table: RollbackRow["table"],
  row: EventPriceRow,
): RollbackRow {
  return {
    table,
    id: row.id,
    price: normalizeStoredPrice(row.price),
    sold_out: row.sold_out === true,
    price_tier: row.price_tier ?? null,
    price_checked_at: row.price_checked_at ?? null,
    price_source: row.price_source ?? null,
    updated_at: row.updated_at ?? null,
  };
}
