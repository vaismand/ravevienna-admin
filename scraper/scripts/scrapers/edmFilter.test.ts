import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildDraftRow } from "../draftRefresh.ts";
import type { ScrapeSource } from "./types.ts";
import {
  classifyEdmEvent,
  confidenceForEdmDecision,
  draftStatusForEdmDecision,
  EDM_KEYWORDS,
  NON_EDM_KEYWORDS,
} from "./edmFilter.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

const source: ScrapeSource = {
  id: "source",
  name: "Grelle Forelle",
  url: "https://www.grelleforelle.com/",
  venue_id: "venue",
};

describe("non-EDM filter", () => {
  it("keeps the keyword lists editable as plain arrays", () => {
    assert.ok(EDM_KEYWORDS.includes("techno"));
    assert.ok(EDM_KEYWORDS.includes("hardstyle"));
    assert.ok(EDM_KEYWORDS.includes("dubstep"));
    assert.ok(NON_EDM_KEYWORDS.includes("schlager"));
    assert.ok(NON_EDM_KEYWORDS.includes("karaoke"));
    assert.ok(NON_EDM_KEYWORDS.includes("reggaeton"));
    assert.equal(NON_EDM_KEYWORDS.includes("rock"), false);
    assert.equal(NON_EDM_KEYWORDS.includes("indie"), false);
  });

  it("keeps electronic nights and rejects clear non-EDM nights", () => {
    for (const title of [
      "Techno Obsence",
      "House night",
      "Drum and Bass",
      "Trance classics",
      "Hardstyle",
      "Minimal House",
      "Electro",
      "Breaks",
      "Dubstep",
    ]) {
      assert.equal(classifyEdmEvent({ title, description: "", genres: [] }).decision, "keep", title);
    }

    for (const title of [
      "80er Party",
      "90s Night",
      "2000s Party",
      "Pop Night",
      "Schlagerfest",
      "Austropop Abend",
      "Karaoke",
      "Hip-Hop Night",
      "RnB only",
      "Reggaeton Night",
      "Indie Rock",
    ]) {
      assert.equal(
        classifyEdmEvent({ title, description: "", genres: [] }).decision,
        "reject",
        title,
      );
    }
  });

  it("keeps FLASHBACK when rock only appears inside a track title", () => {
    const text = readFileSync(join(fixtures, "grelle-flashback.txt"), "utf8");
    const decision = classifyEdmEvent({
      title: "FLASHBACK w/ THOMAS SCHUMACHER",
      description: text,
      genres: [],
    });
    assert.equal(decision.decision, "keep");
    assert.equal(
      classifyEdmEvent({ title: "When I Rock", description: "", genres: [] }).decision,
      "review",
    );
    assert.equal(
      classifyEdmEvent({ title: "rocking the floor", description: "techno", genres: [] }).decision,
      "keep",
    );
  });

  it("rejects a real rock genre and reviews mixed or borderline bills", () => {
    assert.equal(
      classifyEdmEvent({
        title: "Indie Rock night at the club",
        description: "DJs all night.",
        genres: [],
      }).decision,
      "reject",
    );
    assert.equal(
      classifyEdmEvent({ title: "Rock Night", description: "live band", genres: [] }).decision,
      "reject",
    );
    assert.equal(
      classifyEdmEvent({ title: "Tuesday", description: "", genres: ["Rock"] }).decision,
      "reject",
    );
    assert.equal(
      classifyEdmEvent({
        title: "Friday",
        description: "A review called it an indie rock night, but the floor is techno. Thomas Schumacher.",
        genres: [],
      }).decision,
      "keep",
    );
    assert.equal(
      classifyEdmEvent({ title: "90s Techno", description: "warehouse rave", genres: [] }).decision,
      "review",
    );
    assert.equal(
      classifyEdmEvent({ title: "Hip-Hop x Techno", description: "", genres: ["Hip-Hop", "Techno"] })
        .decision,
      "review",
    );
    assert.equal(
      classifyEdmEvent({ title: "The Tunegirl Live", description: "club night", genres: [] }).decision,
      "review",
    );
    assert.equal(classifyEdmEvent({ title: "Disco", description: "", genres: [] }).decision, "review");
    assert.equal(
      classifyEdmEvent({ title: "Mystery Session", description: "", genres: [] }).decision,
      "review",
    );

    const borderline = classifyEdmEvent({ title: "90s Techno", description: "", genres: [] });
    assert.equal(draftStatusForEdmDecision(borderline.decision), "pending");
    assert.equal(confidenceForEdmDecision(borderline.decision, "2026-10-03"), 0.45);

    const rejected = classifyEdmEvent({ title: "Schlagerfest", description: "", genres: [] });
    assert.equal(draftStatusForEdmDecision(rejected.decision), "rejected");
    assert.equal(confidenceForEdmDecision(rejected.decision, "2026-10-03"), 0.2);

    const row = buildDraftRow(
      source,
      {
        title: "Rock Night",
        event_date: "2026-11-27",
        start_time: "23:00:00",
        price: null,
        genres: [],
        description: "live band",
        ticket_url: null,
        image_url: null,
        external_url: "https://example.test/rock",
        external_id: "rock",
        raw_data: {},
      },
      undefined,
    );
    assert.equal(row.status, "rejected");
    assert.equal(row.raw_data.edm_decision, "reject");
  });
});
