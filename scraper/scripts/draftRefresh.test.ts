import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildDraftRow,
  createTranslationRun,
  rowUpdatingExistingDraft,
  translateStoredDescription,
  translateText,
  type ExistingDraftRow,
} from "./draftRefresh.ts";
import type { ScrapedEvent, ScrapeSource } from "./scrapers/types.ts";

const source: ScrapeSource = {
  id: "source-das-werk",
  name: "Das Werk",
  url: "https://daswerk.org/program",
  venue_id: "venue-das-werk",
};

function scraped(overrides: Partial<ScrapedEvent> = {}): ScrapedEvent {
  return {
    title: "Synergy",
    event_date: "2026-11-20",
    start_time: "23:00:00",
    price: 16,
    genres: ["Techno"],
    description: "Club night at Das Werk.",
    ticket_url: "https://tickets.example/synergy",
    image_url: "https://cdn.daswerk.org/flyers/synergy.jpg",
    external_url: "https://daswerk.org/program",
    external_id: "synergy-2026-11-20",
    raw_data: { venue: "Das Werk" },
    ...overrides,
  };
}

function existing(overrides: Partial<ExistingDraftRow> = {}): ExistingDraftRow {
  return {
    external_id: "synergy-2026-11-20",
    title: "Synergy",
    event_date: "2026-11-20",
    start_time: "23:30:00",
    price: 14,
    genres: ["Techno", "Hard Techno"],
    description: "Filled from Resident Advisor.",
    lineup: ["DJ One", "DJ Two"],
    ticket_url: "https://ra.co/events/synergy",
    image_url: "https://img.ra.co/synergy-flyer.jpg",
    external_url: "https://ra.co/events/synergy",
    status: "pending",
    raw_data: { ticketswap_url_manual: true },
    sold_out: false,
    ...overrides,
  };
}

describe("pending draft refresh", () => {
  it("keeps existing values when the scrape leaves those fields empty", () => {
    const row = buildDraftRow(
      source,
      scraped({
        title: "   ",
        event_date: null,
        start_time: null,
        price: null,
        genres: [],
        description: null,
        ticket_url: null,
        image_url: null,
        external_url: "",
        raw_data: { flyerUrl: null },
      }),
      existing(),
    );

    assert.equal(row.title, "Synergy");
    assert.equal(row.event_date, "2026-11-20");
    assert.equal(row.start_time, "23:30:00");
    assert.equal(row.price, 14);
    assert.deepEqual(row.genres, ["Techno", "Hard Techno"]);
    assert.equal(row.description, "Filled from Resident Advisor.");
    assert.deepEqual(row.lineup, ["DJ One", "DJ Two"]);
    assert.equal(row.ticket_url, "https://ra.co/events/synergy");
    assert.equal(row.image_url, "https://img.ra.co/synergy-flyer.jpg");
    assert.equal(row.external_url, "https://ra.co/events/synergy");
    assert.equal(row.confidence, 0.8);
    assert.equal(row.raw_data.ticketswap_url_manual, true);
    assert.equal("ticketswap_url" in row, false);
    assert.equal(Object.hasOwn(row, "price"), true);
    assert.equal(Object.hasOwn(row, "image_url"), true);
  });

  it("keeps a Das Werk price and flyer the venue page did not return", () => {
    const deadEnd = buildDraftRow(
      source,
      scraped({
        title: "Dead End Showcase X GDN",
        event_date: "2026-11-28",
        price: null,
        image_url: null,
        external_id: "dead-end-2026-11-28",
      }),
      existing({
        external_id: "dead-end-2026-11-28",
        title: "Dead End Showcase X GDN",
        event_date: "2026-11-28",
        price: 14,
        image_url: "https://img.ra.co/dead-end-flyer.jpg",
      }),
    );

    assert.equal(deadEnd.price, 14);
    assert.equal(deadEnd.image_url, "https://img.ra.co/dead-end-flyer.jpg");

    const synergy = buildDraftRow(
      source,
      scraped({
        title: "Synergy",
        event_date: "2026-11-20",
        price: null,
        image_url: null,
      }),
      existing({
        image_url: "https://img.ra.co/synergy-flyer.jpg",
        price: 14,
      }),
    );

    assert.equal(synergy.image_url, "https://img.ra.co/synergy-flyer.jpg");
    assert.equal(synergy.price, 14);
  });

  it("replaces a favicon placeholder when the scrape finds a real flyer", () => {
    const row = buildDraftRow(
      source,
      scraped({
        image_url: "https://cdn.daswerk.org/flyers/synergy.jpg",
        price: null,
      }),
      existing({
        image_url: "https://daswerk.org/favicon.ico",
        price: 14,
      }),
    );

    assert.equal(row.image_url, "https://cdn.daswerk.org/flyers/synergy.jpg");
    assert.equal(row.price, 14);
  });

  it("does not replace a real flyer with a favicon", () => {
    const row = buildDraftRow(
      source,
      scraped({
        image_url: "https://daswerk.org/wp-content/uploads/cropped-favicon-32x32.png",
      }),
      existing({
        image_url: "https://img.ra.co/synergy-flyer.jpg",
      }),
    );

    assert.equal(row.image_url, "https://img.ra.co/synergy-flyer.jpg");
  });

  it("fills empty fields and does not overwrite stored ones", () => {
    const kept = buildDraftRow(
      source,
      scraped({
        title: "Synergy (late show)",
        price: 18,
        start_time: "00:30:00",
        genres: ["Hard Techno"],
        description: "Lineup:\nDJ Three",
        lineup: ["DJ One (live)", "DJ Two (SK)"],
        ticket_url: "https://tickets.example/synergy-late",
      }),
      existing(),
    );

    assert.equal(kept.title, "Synergy");
    assert.equal(kept.price, 14);
    assert.equal(kept.start_time, "23:30:00");
    assert.deepEqual(kept.genres, ["Techno", "Hard Techno"]);
    assert.deepEqual(kept.lineup, ["DJ One", "DJ Two"]);
    assert.equal(kept.ticket_url, "https://ra.co/events/synergy");
    assert.equal(kept.description, "Filled from Resident Advisor.");

    const filled = buildDraftRow(
      source,
      scraped({
        title: "Synergy (late show)",
        price: 18,
        start_time: "00:30:00",
        genres: ["Hard Techno"],
        description: "Lineup:\nDJ Three",
        ticket_url: "https://tickets.example/synergy-late",
        image_url: "https://cdn.daswerk.org/flyers/synergy.jpg",
      }),
      existing({
        title: "   ",
        price: null,
        start_time: null,
        genres: [],
        description: null,
        lineup: [],
        ticket_url: null,
        image_url: null,
      }),
    );

    assert.equal(filled.title, "Synergy (late show)");
    assert.equal(filled.price, 18);
    assert.equal(filled.start_time, "00:30:00");
    assert.deepEqual(filled.genres, ["Hard Techno"]);
    assert.deepEqual(filled.lineup, ["DJ Three"]);
    assert.equal(filled.ticket_url, "https://tickets.example/synergy-late");
    assert.equal(filled.image_url, "https://cdn.daswerk.org/flyers/synergy.jpg");
  });

  it("stores a free price of 0 and does not treat it as missing", () => {
    const created = buildDraftRow(source, scraped({ price: 0 }), undefined);
    assert.equal(created.price, 0);

    const filled = buildDraftRow(
      source,
      scraped({ price: 0 }),
      existing({ price: null }),
    );
    assert.equal(filled.price, 0);

    const kept = buildDraftRow(
      source,
      scraped({ price: null }),
      existing({ price: 0 }),
    );
    assert.equal(kept.price, 0);

    const notOverwritten = buildDraftRow(
      source,
      scraped({ price: 0 }),
      existing({ price: 14 }),
    );
    assert.equal(notOverwritten.price, 14);
  });

  it("still stores nulls when the draft is new", () => {
    const row = buildDraftRow(
      source,
      scraped({
        event_date: null,
        start_time: null,
        price: null,
        genres: [],
        description: null,
        ticket_url: null,
        image_url: null,
      }),
      undefined,
    );

    assert.equal(row.event_date, null);
    assert.equal(row.start_time, null);
    assert.equal(row.price, null);
    assert.deepEqual(row.genres, []);
    assert.equal(row.description, null);
    assert.deepEqual(row.lineup, []);
    assert.equal(row.ticket_url, null);
    assert.equal(row.image_url, null);
    assert.equal(row.confidence, 0.45);
    assert.equal(row.status, "pending");
    assert.equal(row.raw_data.edm_decision, "review");
  });

  it("saves a clear non-EDM night as rejected and keeps FLASHBACK pending", () => {
    const rejected = buildDraftRow(
      source,
      scraped({
        title: "Schlagerfest",
        genres: [],
        description: "Austropop all night",
        external_id: "schlager",
      }),
      undefined,
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.confidence, 0.2);
    assert.equal(rejected.raw_data.edm_decision, "reject");

    const kept = buildDraftRow(
      source,
      scraped({
        title: "FLASHBACK w/ THOMAS SCHUMACHER",
        genres: ["Techno"],
        description: "Track „When I Rock“ on a techno night",
        external_id: "flashback",
      }),
      undefined,
    );
    assert.equal(kept.status, "pending");
    assert.equal(kept.raw_data.edm_decision, "keep");
  });

  it("keeps a manual sold-out lock and its raw_data flag", () => {
    const row = buildDraftRow(
      source,
      scraped({ sold_out: false, raw_data: { venue: "Das Werk" } }),
      existing({
        sold_out: true,
        raw_data: { sold_out_manual: true, ticketswap_url_manual: true },
      }),
    );

    assert.equal(row.sold_out, true);
    assert.equal(row.raw_data.sold_out_manual, true);
    assert.equal(row.raw_data.ticketswap_url_manual, true);
    assert.equal(row.raw_data.venue, "Das Werk");
  });

  it("never sends is_promoted, even when a scrape mentions it", () => {
    const row = buildDraftRow(
      source,
      scraped({ raw_data: { is_promoted: true, venue: "Das Werk" } }),
      existing(),
    );

    assert.equal("is_promoted" in row, false);
    assert.equal(row.raw_data.is_promoted, true);
  });

  it("fills empty language columns and does not overwrite a stored translation", () => {
    const kept = buildDraftRow(
      source,
      scraped({ description: "Neue Beschreibung vom Scraper." }),
      existing({
        description_de: "Manuell auf Deutsch",
        description_en: "Manual English",
      }),
      {
        description_de: "Neue Beschreibung vom Scraper.",
        description_en: "New scraper copy",
      },
    );
    assert.equal(kept.description_de, "Manuell auf Deutsch");
    assert.equal(kept.description_en, "Manual English");

    const filled = buildDraftRow(
      source,
      scraped({ description: "Neue Beschreibung vom Scraper." }),
      existing({ description_de: "   ", description_en: null }),
      {
        description_de: "Neue Beschreibung vom Scraper.",
        description_en: "New scraper copy",
      },
    );
    assert.equal(filled.description_de, "Neue Beschreibung vom Scraper.");
    assert.equal(filled.description_en, "New scraper copy");
  });

  it("keeps stored language columns when no translation is passed", () => {
    const row = buildDraftRow(
      source,
      scraped({ description: "Scraped again" }),
      existing({
        description_de: "Schon da",
        description_en: "",
      }),
    );
    assert.equal(row.description_de, "Schon da");
    assert.equal(row.description_en, null);
  });

  it("does not overwrite a stored description or price, and replaces a changed lineup", () => {
    const row = buildDraftRow(
      source,
      scraped({
        description: "Scraped again",
        lineup: ["New DJ"],
        price: 22,
      }),
      existing({
        description: "Manual description",
        lineup: ["Manual DJ"],
        price: 14,
      }),
    );

    assert.equal(row.description, "Manual description");
    assert.equal(row.price, 14);
    assert.deepEqual(row.lineup, ["New DJ"]);
  });

  it("keeps a cleaned lineup when the scrape only adds set notes and country tags", () => {
    const stored = ["[MAINFLOOR]", "ADAM VANDAL", "Rantom b2b SODA"];
    const row = buildDraftRow(
      source,
      scraped({
        lineup: [
          "ADAM VANDAL (live)",
          "ADAM VANDAL (hybrid)",
          "ADAM VANDAL (FR)",
          "Rantom b2b SODA (DJ set)",
          "Rantom b2b SODA (SK)",
        ],
      }),
      existing({ lineup: stored }),
    );

    assert.deepEqual(row.lineup, stored);
  });

  it("keeps a cleaned subset and replaces a lineup whose bill actually changed", () => {
    const cleaned = buildDraftRow(
      source,
      scraped({
        lineup: ["MALUGI (live)", "Support (SK)", "Closer (DJ set)"],
      }),
      existing({ lineup: ["MALUGI"] }),
    );
    assert.deepEqual(cleaned.lineup, ["MALUGI"]);

    const changed = buildDraftRow(
      source,
      scraped({
        lineup: ["MALUGI (live)", "NEW HEADLINER (FR)"],
      }),
      existing({ lineup: ["MALUGI", "OLD HEADLINER"] }),
    );
    assert.deepEqual(changed.lineup, ["MALUGI", "NEW HEADLINER"]);
  });

  it("does not turn sold_out back to false", () => {
    const row = buildDraftRow(
      source,
      scraped({ sold_out: false }),
      existing({ sold_out: true, raw_data: { source: "Das Werk" } }),
    );
    assert.equal(row.sold_out, true);

    const marked = buildDraftRow(
      source,
      scraped({ sold_out: true }),
      existing({ sold_out: false }),
    );
    assert.equal(marked.sold_out, true);
  });

  it("fills empty fields on the matched draft instead of creating a second source row", () => {
    const club = existing({
      external_id: "https://flucc.at/events/nachtschub",
      title: "Gesindel der Nacht pres. Nachtschub - Last Dance of the year",
      description: "Club copy",
      lineup: ["DJ Clean"],
      image_url: null,
      price: null,
    });
    const row = rowUpdatingExistingDraft(
      {
        id: "source-ra",
        name: "Resident Advisor",
        url: "https://ra.co/events/at/vienna",
        venue_id: "",
      },
      scraped({
        title: "NACHTSCHUB - Last Dance of the Year",
        external_id: "ra-2609486",
        external_url: "https://ra.co/events/2609486",
        image_url: "https://img.ra.co/nachtschub.jpg",
        price: 16,
        lineup: ["DJ Clean (live)", "Added (FR)"],
        description: "RA blurb",
      }),
      club,
      { source_id: "source-flucc", venue_id: "venue-flucc", confidence: 0.8 },
    );

    assert.equal(row.source_id, "source-flucc");
    assert.equal(row.external_id, "https://flucc.at/events/nachtschub");
    assert.equal(row.venue_id, "venue-flucc");
    assert.equal(row.title, club.title);
    assert.equal(row.description, "Club copy");
    assert.deepEqual(row.lineup, ["DJ Clean"]);
    assert.equal(row.image_url, "https://img.ra.co/nachtschub.jpg");
    assert.equal(row.price, 16);
    assert.equal(row.status, "pending");
    assert.equal(row.confidence, 0.8);
  });
});

function deeplResponse(detected: string, text: string, status = 200): Response {
  return new Response(
    JSON.stringify({
      translations: [{ detected_source_language: detected, text }],
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

describe("translateText", () => {
  it("stores German source text and an EN-GB translation", async () => {
    const calls: { url: string; target: string; auth: string | null; sourceLang: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        text: string[];
        target_lang: string;
        source_lang?: string;
      };
      calls.push({
        url: String(input),
        target: body.target_lang,
        auth: new Headers(init?.headers).get("Authorization"),
        sourceLang: body.source_lang,
      });
      assert.equal(body.text[0], "Nacht im Club");
      return deeplResponse("DE", "Night at the club");
    };

    const result = await translateText("Nacht im Club", {
      apiKey: "super-secret-key",
      fetchImpl,
      run: createTranslationRun(),
    });

    assert.equal(result?.description_de, "Nacht im Club");
    assert.equal(result?.description_en, "Night at the club");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://api-free.deepl.com/v2/translate");
    assert.equal(calls[0]?.target, "EN-GB");
    assert.equal(calls[0]?.sourceLang, undefined);
    assert.equal(calls[0]?.auth, "DeepL-Auth-Key super-secret-key");
  });

  it("keeps English source text and translates it into German", async () => {
    const targets: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { target_lang: string };
      targets.push(body.target_lang);
      if (body.target_lang === "EN-GB") return deeplResponse("EN", "Night at the club");
      return deeplResponse("EN", "Nacht im Club");
    };

    const result = await translateText("Night at the club", {
      apiKey: "super-secret-key",
      fetchImpl,
      run: createTranslationRun(),
    });

    assert.deepEqual(targets, ["EN-GB", "DE"]);
    assert.equal(result?.description_en, "Night at the club");
    assert.equal(result?.description_de, "Nacht im Club");
  });

  it("translates a third language into both columns and does not store it as German or English", async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { target_lang: string };
      if (body.target_lang === "EN-GB") return deeplResponse("FR", "Night at the club");
      return deeplResponse("FR", "Nacht im Club");
    };

    const result = await translateText("Nuit au club", {
      apiKey: "k",
      fetchImpl,
      run: createTranslationRun(),
    });

    assert.equal(result?.description_de, "Nacht im Club");
    assert.equal(result?.description_en, "Night at the club");
  });

  it("dedupes identical texts in one run", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return deeplResponse("DE", "Night at the club");
    };
    const run = createTranslationRun();
    const first = await translateText("  Nacht im Club  ", { apiKey: "k", fetchImpl, run });
    const second = await translateText("Nacht im Club", { apiKey: "k", fetchImpl, run });
    assert.equal(calls, 1);
    assert.equal(first?.description_en, "Night at the club");
    assert.equal(second?.description_en, "Night at the club");
  });

  it("skips without calling DeepL when the key is missing", async () => {
    let calls = 0;
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    try {
      const run = createTranslationRun();
      const fetchImpl: typeof fetch = async () => {
        calls += 1;
        return deeplResponse("DE", "Night");
      };
      const first = await translateText("Nacht", { apiKey: "", fetchImpl, run });
      const second = await translateText("Noch eine Nacht", { apiKey: "  ", fetchImpl, run });
      assert.equal(first, null);
      assert.equal(second, null);
      assert.equal(calls, 0);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /DEEPL_API_KEY is not set/);
    } finally {
      console.warn = original;
    }
  });

  it("stops the rest of the run when the quota is exhausted and does not log the key", async () => {
    let calls = 0;
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    const apiKey = "super-secret-key";
    try {
      const run = createTranslationRun();
      const fetchImpl: typeof fetch = async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ message: `Quota exceeded for ${apiKey}` }), {
            status: 456,
          });
        }
        throw new Error(`should not be called with ${apiKey}`);
      };
      const first = await translateText("One night", { apiKey, fetchImpl, run });
      const second = await translateText("Another night", { apiKey, fetchImpl, run });
      assert.equal(first, null);
      assert.equal(second, null);
      assert.equal(calls, 1);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /quota is exhausted/);
      assert.equal(warnings.some((line) => line.includes(apiKey)), false);
    } finally {
      console.warn = original;
    }
  });

  it("scrubs the key from a logged request failure", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    const apiKey = "super-secret-key";
    try {
      await translateText("Nacht", {
        apiKey,
        run: createTranslationRun(),
        fetchImpl: async () => {
          throw new Error(`connect failed for ${apiKey}`);
        },
      });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /\[redacted\]/);
      assert.equal(warnings[0]?.includes(apiKey), false);
    } finally {
      console.warn = original;
    }
  });

  it("does not call DeepL when both language columns are already filled", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return deeplResponse("DE", "Night");
    };
    const result = await translateStoredDescription(
      scraped({ description: "Club night at Das Werk." }),
      existing({ description_de: "Deutsch", description_en: "English" }),
      { apiKey: "k", fetchImpl, run: createTranslationRun() },
    );
    assert.equal(result, null);
    assert.equal(calls, 0);
  });
});
