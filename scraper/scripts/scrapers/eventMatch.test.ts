import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decideCrossSourceInsert,
  eventDateKey,
  isSameEvent,
  type StoredEvent,
} from "./eventMatch.ts";

function stored(overrides: Partial<StoredEvent> = {}): StoredEvent {
  return {
    title: "Night",
    event_date: "2026-12-19",
    venue_id: "venue-flucc",
    venue_name: "FLUCC",
    lineup: null,
    source_id: "source-flucc",
    external_id: "flucc-event",
    kind: "published",
    status: null,
    record_id: "event-1",
    sold_out: false,
    ...overrides,
  };
}

describe("event dates in Vienna", () => {
  it("keeps a date-only day and converts a UTC timestamp to the Vienna day", () => {
    assert.equal(eventDateKey("2026-12-19"), "2026-12-19");
    assert.equal(eventDateKey("2026-12-19T23:00:00"), "2026-12-19");
    assert.equal(eventDateKey("2026-12-18T23:00:00.000Z"), "2026-12-19");
  });
});

describe("Resident Advisor duplicates", () => {
  it("matches Nachtschub at FLUCC on the same Vienna day", () => {
    assert.equal(
      isSameEvent(
        stored({
          title: "NACHTSCHUB - Last Dance of the Year",
          venue_name: "Flucc",
          source_id: "source-ra",
          external_id: "ra-2609486",
          kind: "draft",
          status: "pending",
        }),
        stored({
          title: "Gesindel der Nacht pres. Nachtschub - Last Dance of the year",
          event_date: "2026-12-18T23:00:00.000Z",
        }),
      ),
      true,
    );
  });

  it("matches 15 YRS with MALUGI to the Grelle Forelle anniversary", () => {
    assert.equal(
      isSameEvent(
        stored({
          title: "15 YRS with MALUGI",
          venue_id: "venue-grelle",
          venue_name: "Grelle Forelle",
          source_id: "source-ra",
          external_id: "ra-2609598",
        }),
        stored({
          title: "15YRS Grelle Forelle | MALUGI",
          venue_id: "venue-grelle",
          venue_name: "Grelle Forelle",
          source_id: "source-grelle",
          external_id: "grelle-15yrs",
        }),
      ),
      true,
    );
  });

  it("does not match a different bill at the same venue and date", () => {
    assert.equal(
      isSameEvent(
        stored({
          title: "15 YRS with MALUGI",
          venue_id: "venue-grelle",
          venue_name: "Grelle Forelle",
        }),
        stored({
          title: "NYE Grelle Forelle",
          venue_id: "venue-grelle",
          venue_name: "Grelle Forelle",
        }),
      ),
      false,
    );
  });

  it("matches on lineup overlap when the titles do not", () => {
    assert.equal(
      isSameEvent(
        stored({
          title: "Room 1",
          lineup: ["Alpha", "Beta (live)"],
        }),
        stored({
          title: "Room 2",
          lineup: ["[MAINFLOOR]", "Alpha", "Beta"],
        }),
      ),
      true,
    );
    assert.equal(
      isSameEvent(
        stored({
          title: "Room 1",
          lineup: ["Alpha", "Beta", "Gamma", "Delta"],
        }),
        stored({
          title: "Room 2",
          lineup: ["Alpha", "Other", "Third", "Fourth"],
        }),
      ),
      false,
    );
  });

  it("fills a pending club draft and skips a published event", () => {
    const ra = stored({
      title: "15 YRS with MALUGI",
      venue_id: "venue-grelle",
      venue_name: "Grelle Forelle",
      source_id: "source-ra",
      external_id: "ra-2609598",
      kind: "draft",
      status: "pending",
      record_id: null,
    });
    const published = stored({
      title: "15YRS Grelle Forelle | MALUGI",
      venue_id: "venue-grelle",
      venue_name: "Grelle Forelle",
      kind: "published",
      record_id: "published-1",
    });
    const draft = stored({
      title: "15YRS Grelle Forelle | MALUGI",
      venue_id: "venue-grelle",
      venue_name: "Grelle Forelle",
      source_id: "source-grelle",
      external_id: "grelle-15yrs",
      kind: "draft",
      status: "pending",
      record_id: "draft-1",
    });

    assert.deepEqual(decideCrossSourceInsert("Resident Advisor", ra, [published]), {
      action: "skip",
      title: published.title,
    });
    assert.deepEqual(decideCrossSourceInsert("Resident Advisor", ra, [published, draft]), {
      action: "fill-draft",
      sourceId: "source-grelle",
      externalId: "grelle-15yrs",
      title: draft.title,
    });
    assert.deepEqual(decideCrossSourceInsert("Grelle Forelle", ra, [published]), {
      action: "insert",
    });
  });
});
