import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  adminPriceChanged,
  isMissingPriceSourceColumn,
  linkedEventPricePatch,
} from "../../src/lib/priceSource.ts";
import { buildPublishedEventPayload } from "../../src/lib/publishDraft.ts";
import type { DraftEvent, DraftEventFormData } from "../../src/types/database.ts";

function form(price: string): DraftEventFormData {
  return {
    title: "Night",
    venue_id: null,
    event_date: "2026-12-18",
    start_time: "23:00",
    price,
    sold_out: false,
    genres: [],
    description: "",
    description_de: "",
    description_en: "",
    description_source_lang: null,
    lineup: "",
    image_url: "",
    ticket_url: "",
    ticketswap_url: "",
    external_url: "",
    is_promoted: false,
  };
}

describe("admin price changes", () => {
  it("treats a new number, a cleared price, and an unchanged price differently", () => {
    assert.equal(adminPriceChanged(18, "20"), true);
    assert.equal(adminPriceChanged("18.00", "18"), false);
    assert.equal(adminPriceChanged(18, ""), true);
    assert.equal(adminPriceChanged(null, ""), false);
    assert.equal(adminPriceChanged(null, "12"), true);
  });

  it("marks the linked event manual when the price changed, including a clear", () => {
    const changed = linkedEventPricePatch(form("20"), true);
    assert.equal(changed.price, 20);
    assert.equal(changed.price_source, "manual");

    const cleared = linkedEventPricePatch(form(""), true);
    assert.equal(cleared.price, null);
    assert.equal(cleared.price_source, "manual");

    const untouched = linkedEventPricePatch(form("18"), false);
    assert.equal("price" in untouched, false);
    assert.equal("price_source" in untouched, false);
  });

  it("copies a manual price source onto the published event", () => {
    const draft = {
      id: "draft-1",
      source_id: "source-1",
      venue_id: null,
      title: "Night",
      event_date: "2026-12-18",
      start_time: "23:00",
      price: 20,
      sold_out: false,
      genres: [],
      description: null,
      lineup: [],
      ticket_url: null,
      ticketswap_url: null,
      image_url: null,
      external_url: null,
      external_id: "ext-1",
      status: "published",
      confidence: 1,
      raw_data: null,
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
      price_source: "manual",
    } satisfies DraftEvent;

    const manual = buildPublishedEventPayload(draft);
    assert.equal(manual.price_source, "manual");
    assert.equal(manual.price, 20);

    const checkerOwned = buildPublishedEventPayload({
      ...draft,
      price_source: "checker",
    });
    assert.equal("price_source" in checkerOwned, false);
  });

  it("recognizes a missing price_source column", () => {
    assert.equal(
      isMissingPriceSourceColumn({
        code: "PGRST204",
        message: "Could not find the 'price_source' column of 'events' in the schema cache",
      }),
      true,
    );
    assert.equal(isMissingPriceSourceColumn({ code: "23514", message: "check constraint" }), false);
  });
});
