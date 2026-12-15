import { isSoldOutManuallySet } from "../../src/lib/soldOutManual.ts";

/**
 * Sold-out value to store on a draft the scraper is allowed to upsert.
 * A manual admin value is kept, including the lock in raw_data.
 * A scrape may set sold_out to true. It must never turn true back into false
 * when a later page simply does not say sold out.
 */
export function scrapedSoldOutForDraft(input: {
  scrapedSoldOut: boolean;
  existingRawData: unknown;
  existingSoldOut: boolean | null | undefined;
}): { soldOut: boolean; preserveManual: boolean } {
  if (isSoldOutManuallySet(input.existingRawData)) {
    return {
      soldOut: input.existingSoldOut === true,
      preserveManual: true,
    };
  }
  if (input.existingSoldOut === true) {
    return { soldOut: true, preserveManual: false };
  }
  return { soldOut: input.scrapedSoldOut === true, preserveManual: false };
}

/**
 * Update for a published `events` row. Null means do not write: either there
 * is no live row, the value already matches, an admin set sold_out, or the
 * scrape would clear a sold-out flag. Only a source that says sold out
 * writes true.
 */
export function planPublishedSoldOutUpdate(input: {
  eventId: string | null;
  scrapedSoldOut: boolean;
  currentSoldOut: boolean | null | undefined;
  draftRawData: unknown;
}): { id: string; sold_out: boolean } | null {
  if (!input.eventId) return null;
  if (isSoldOutManuallySet(input.draftRawData)) return null;
  if (input.currentSoldOut === true) return null;
  if (input.scrapedSoldOut !== true) return null;
  return { id: input.eventId, sold_out: true };
}
