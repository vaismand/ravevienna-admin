import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../check-prices.ts";
import { fetchTicketPage, solveAltchaChallenge } from "./priceCheck/fetchTicketPage.ts";
import {
  normalizeStoredPrice,
  planEventUpdate,
  pricesEqual,
  priceOwnership,
  renderRollbackSql,
  sqlLiteral,
} from "./priceCheck/plan.ts";
import { isSignUpConditionalTier, parseShopHtml, readJsonLdTiers, summarizeTiers } from "./priceCheck/parseShop.ts";
import { findEventjetShopUrl, isTicketIoIndex, shopForUrl } from "./priceCheck/shops.ts";
import { runPriceCheck } from "./priceCheck/run.ts";
import type { EventPriceRow, PricePhaseColumns } from "./priceCheck/types.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "priceCheck/fixtures");

function html(name: string): string {
  return readFileSync(join(fixtures, name), "utf8");
}

const ready: PricePhaseColumns = {
  priceTier: true,
  priceCheckedAt: true,
  priceSource: true,
};

const missing: PricePhaseColumns = {
  priceTier: false,
  priceCheckedAt: false,
  priceSource: false,
};

function row(overrides: Partial<EventPriceRow> = {}): EventPriceRow {
  return {
    id: "event-1",
    title: "Night",
    event_date: "2026-12-18",
    price: null,
    sold_out: false,
    ticket_url: "https://zuckerwatt.ticket.io/8EYfX8ZC/",
    draft_event_id: "draft-1",
    price_tier: null,
    price_checked_at: null,
    price_source: null,
    updated_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("shop urls", () => {
  it("recognizes ticket.io, Eventjet, and Tickethead hosts", () => {
    assert.equal(shopForUrl("https://sass.ticket.io/xgRwD5fv/?lang=en"), "ticket.io");
    assert.equal(shopForUrl("https://exil.ticket.io/ZmV6yZRu/"), "ticket.io");
    assert.equal(shopForUrl("https://shop.eventjet.at/de/org/event/1"), "eventjet");
    assert.equal(shopForUrl("https://events.eventjet.at/e/taktgefuehl-vol-2/"), "eventjet");
    assert.equal(shopForUrl("https://events.tickethead.io/de/tickethead/event/5541/"), "tickethead");
    assert.equal(shopForUrl("https://www.eventbrite.at/e/ravecon-tickets-2004513025419"), "eventbrite");
    assert.equal(shopForUrl("https://www.eventbrite.com/e/night-tickets-2004235101140"), "eventbrite");
    assert.equal(shopForUrl("https://www.oeticket.com/event/herzfrequenz-weekender-daswerk-22408892/"), "oeticket");
    assert.equal(shopForUrl("https://ra.co/events/1"), "unknown");
    assert.equal(shopForUrl("not a url"), "unknown");
  });

  it("treats a ticket.io venue home as an index", () => {
    assert.equal(isTicketIoIndex("https://sass.ticket.io/?hideHolder=1"), true);
    assert.equal(isTicketIoIndex("https://switch.ticket.io/"), true);
    assert.equal(isTicketIoIndex("https://zuckerwatt.ticket.io/8EYfX8ZC/"), false);
  });

  it("finds the shop.eventjet.at link on an events.eventjet.at page", () => {
    const shopUrl = findEventjetShopUrl(html("eventjet-events-taktgefuehl.html"));
    assert.equal(
      shopUrl,
      "https://shop.eventjet.at/c48df83d-74c6-4aae-bb97-7e79d9f44d9f/event/3a8b1aea-55ed-4d78-91bb-39f55cee6faf",
    );
    const reading = parseShopHtml("eventjet", html("eventjet-events-taktgefuehl.html"));
    assert.equal(reading.parsed, false);
    assert.equal(reading.price, null);
  });
});

describe("ticket.io parser", () => {
  it("prices the phase still on sale after earlier phases sold out", () => {
    const reading = parseShopHtml("ticket.io", html("ticketio-zuckerwatt.html"));
    assert.equal(reading.price, 22);
    assert.equal(reading.tierName, "Final Phase Ticket");
    assert.equal(reading.allSoldOut, false);
    assert.equal(
      reading.tiers.find((tier) => tier.name === "Early Bird Ticket")?.state,
      "sold_out",
    );
  });

  it("picks the cheaper of two tiers that are both still on sale", () => {
    const reading = parseShopHtml("ticket.io", html("ticketio-exil.html"));
    assert.equal(reading.price, 18);
    assert.equal(reading.tierName, "Early Raver - 23:59");
    assert.equal(reading.allSoldOut, false);
  });

  it("ignores a later phase that is not on sale yet", () => {
    const reading = parseShopHtml("ticket.io", html("ticketio-sunmoon.html"));
    assert.equal(reading.price, 16);
    assert.equal(reading.tierName, "Phase 2 Ticket");
    assert.equal(reading.allSoldOut, false);
    assert.equal(
      reading.tiers.find((tier) => tier.name === "Final Ticket Phase")?.state,
      "waiting",
    );
    assert.equal(
      reading.tiers.find((tier) => tier.name === "Early Bird Ticket")?.state,
      "sold_out",
    );
  });

  it("is sold out only when every remaining tier is sold out", () => {
    const reading = parseShopHtml("ticket.io", html("ticketio-zuckerwatt-sold-out.html"));
    assert.equal(reading.allSoldOut, true);
    assert.equal(reading.price, null);
    assert.equal(reading.tierName, null);
  });

  it("falls back to JSON-LD when the tier table is missing", () => {
    const source = html("ticketio-zuckerwatt.html").replace(/<tr[\s\S]*<\/tr>/g, "");
    const reading = parseShopHtml("ticket.io", source);
    assert.equal(reading.price, 22);
    assert.equal(reading.tierName, null);
    assert.equal(reading.allSoldOut, false);
  });
});

describe("Eventjet parser", () => {
  it("prices the public tier and skips the newsletter price", () => {
    const reading = parseShopHtml("eventjet", html("eventjet-fplus.html"));
    assert.equal(reading.price, 20);
    assert.equal(reading.tierName, "VVK - Regulär (ohne Newsletter)");
    assert.equal(reading.allSoldOut, false);
    assert.equal(
      reading.tiers.some((tier) => /newsletter/i.test(tier.name ?? "") && !/ohne\s+newsletter/i.test(tier.name ?? "")),
      false,
    );
  });

  it("is sold out when every Eventjet tier is Ausverkauft or Sold out", () => {
    const reading = parseShopHtml("eventjet", html("eventjet-all-sold-out.html"));
    assert.equal(reading.allSoldOut, true);
    assert.equal(reading.price, null);
  });

  it("treats a finished phase as sold out and prices the tier still on sale", () => {
    const reading = parseShopHtml("eventjet", html("eventjet-sale-ended.html"));
    assert.equal(reading.price, 17.36);
    assert.equal(reading.tierName, "Same Day Ticket");
    assert.equal(reading.allSoldOut, false);
    assert.equal(reading.tiers.find((tier) => tier.name === "Early Bird Ticket")?.state, "sold_out");
  });
});

describe("Eventbrite", () => {
  it("uses the cheapest ticket still on sale, not a sold-out cheaper phase", () => {
    const reading = parseShopHtml("eventbrite", html("eventbrite-available.json"));
    assert.equal(reading.price, 25.95);
    assert.equal(reading.tierName, null);
    assert.equal(reading.allSoldOut, false);
    assert.notEqual(reading.price, 19.71);
  });

  it("does not turn a sold-out Eventbrite listing into a price or zero", () => {
    const fromApi = parseShopHtml("eventbrite", html("eventbrite-sold-out.json"));
    assert.equal(fromApi.allSoldOut, true);
    assert.equal(fromApi.price, null);
    assert.notEqual(fromApi.price, 0);
    assert.notEqual(fromApi.price, 32.19);

    const fromPage = parseShopHtml("eventbrite", html("eventbrite-sold-out.html"));
    assert.equal(fromPage.allSoldOut, true);
    assert.equal(fromPage.price, null);
  });

  it("reads a single on-sale price from the event page and refuses a price range", () => {
    const single = parseShopHtml("eventbrite", html("eventbrite-single-price.html"));
    assert.equal(single.price, 14);
    assert.equal(single.allSoldOut, false);

    const range = parseShopHtml("eventbrite", html("eventbrite-price-range.html"));
    assert.equal(range.parsed, false);
    assert.equal(range.price, null);
  });
});

describe("oeticket", () => {
  it("prices the cheapest public phase and skips newsletter tiers", () => {
    const reading = parseShopHtml("oeticket", html("oeticket-phases.html"));
    assert.equal(reading.price, 20);
    assert.equal(reading.tierName, "Phase 1");
    assert.equal(reading.allSoldOut, false);
    assert.equal(reading.tiers.find((tier) => tier.name === "Early Bird")?.state, "sold_out");
    assert.equal(reading.tiers.some((tier) => tier.name === "Studenten"), true);
    assert.equal(reading.tiers.some((tier) => tier.name === "Newsletter"), false);
  });

  it("does not keep a sold-out price, including zero", () => {
    const reading = parseShopHtml("oeticket", html("oeticket-sold-out.html"));
    assert.equal(reading.allSoldOut, true);
    assert.equal(reading.price, null);
    assert.notEqual(reading.price, 0);
    assert.notEqual(reading.price, 20);
  });

  it("reads the advertised from-price and ignores a zero booking fee", () => {
    const reading = parseShopHtml("oeticket", html("oeticket-from-price.html"));
    assert.equal(reading.price, 21.5);
    assert.equal(reading.allSoldOut, false);
    assert.notEqual(reading.price, 0);
    const german = parseShopHtml(
      "oeticket",
      "<html><body><p>Tickets ab € 15,50*</p><p>Vorverkaufsgebühr max. € 0,00</p></body></html>",
    );
    assert.equal(german.price, 15.5);
  });
});

describe("sign-up conditional tiers", () => {
  it("skips newsletter, member, and guest-list tiers and keeps student tiers", () => {
    assert.equal(isSignUpConditionalTier("bei Anmeldung des Newsletters"), true);
    assert.equal(isSignUpConditionalTier("Newsletter"), true);
    assert.equal(isSignUpConditionalTier("Regular (Newsletter Abo)"), true);
    assert.equal(isSignUpConditionalTier("Member"), true);
    assert.equal(isSignUpConditionalTier("Mitglieder"), true);
    assert.equal(isSignUpConditionalTier("Gästeliste"), true);
    assert.equal(isSignUpConditionalTier("guest list"), true);
    assert.equal(isSignUpConditionalTier("guestlist"), true);
    assert.equal(isSignUpConditionalTier("VVK - Regulär (ohne Newsletter)"), false);
    assert.equal(isSignUpConditionalTier("Studenten"), false);
    assert.equal(isSignUpConditionalTier("student-ID"), false);
    assert.equal(isSignUpConditionalTier("Student ID"), false);

    const reading = summarizeTiers("eventjet", [
      { name: "Newsletter", price: 10, state: "on_sale" },
      { name: "Member", price: 11, state: "on_sale" },
      { name: "Gästeliste", price: 12, state: "on_sale" },
      { name: "Studenten", price: 14, state: "on_sale" },
      { name: "student-ID", price: 15, state: "on_sale" },
      { name: "Phase 1", price: 20, state: "on_sale" },
    ]);
    assert.equal(reading.price, 14);
    assert.equal(reading.tierName, "Studenten");

    const studentOnly = summarizeTiers("ticket.io", [
      { name: "Newsletter Ticket", price: 8, state: "on_sale" },
      { name: "student-ID", price: 16, state: "on_sale" },
    ]);
    assert.equal(studentOnly.price, 16);
    assert.equal(studentOnly.tierName, "student-ID");
  });
});

describe("Tickethead parser", () => {
  it("prices Phase III after the earlier phases have no tickets left", () => {
    const reading = parseShopHtml("tickethead", html("tickethead-klang.html"));
    assert.equal(reading.price, 60);
    assert.equal(reading.tierName, "Phase III");
    assert.equal(reading.allSoldOut, false);
    assert.equal(reading.tiers.find((tier) => tier.name === "Phase I")?.state, "sold_out");
    assert.equal(reading.tiers.find((tier) => tier.price === 49.9)?.state, "sold_out");
  });

  it("reads a single on-sale tier name from the Nuxt payload", () => {
    const reading = parseShopHtml("tickethead", html("tickethead-hive.html"));
    assert.equal(reading.price, 12);
    assert.equal(reading.tierName, "Vorverkauf");
    assert.equal(reading.allSoldOut, false);
  });

  it("marks the event sold out when every Tickethead tier has no tickets left", () => {
    const reading = parseShopHtml("tickethead", html("tickethead-sold-out.html"));
    assert.equal(reading.allSoldOut, true);
    assert.equal(reading.price, null);
    assert.ok(reading.tiers.every((tier) => tier.state === "sold_out"));
  });

  it("falls back to JSON-LD offers when the Nuxt payload is missing", () => {
    const source = html("tickethead-klang.html").replace(/<script>window\.__NUXT__=[\s\S]*<\/script>/, "");
    const tiers = readJsonLdTiers(source);
    const reading = parseShopHtml("tickethead", source);
    assert.equal(tiers.length, 3);
    assert.equal(reading.price, 60);
    assert.equal(reading.tierName, null);
    assert.equal(reading.allSoldOut, false);
  });

  it("reads HTML-escaped JSON-LD", () => {
    const escaped = `<script type="application/ld+json">{&quot;@context&quot;:&quot;https://schema.org&quot;,&quot;@type&quot;:&quot;Event&quot;,&quot;offers&quot;:{&quot;@type&quot;:&quot;Offer&quot;,&quot;name&quot;:&quot;Phase 1&quot;,&quot;price&quot;:15,&quot;availability&quot;:&quot;https://schema.org/InStock&quot;}}</script>`;
    const reading = parseShopHtml("tickethead", escaped);
    assert.equal(reading.price, 15);
    assert.equal(reading.tierName, "Phase 1");
  });
});

describe("manual price protection", () => {
  const zuckerwatt = parseShopHtml("ticket.io", html("ticketio-zuckerwatt.html"));
  const soldOut = parseShopHtml("ticket.io", html("ticketio-zuckerwatt-sold-out.html"));
  const now = "2026-12-07T21:00:00.000Z";

  it("fills an empty price and stamps the checker source", () => {
    const planned = planEventUpdate({ row: row(), reading: zuckerwatt, columns: ready, now });
    assert.equal(planned.ownership, "empty");
    assert.equal(planned.write?.price, 22);
    assert.equal(planned.write?.price_tier, "Final Phase Ticket");
    assert.equal(planned.write?.price_source, "checker");
    assert.equal(planned.write?.price_checked_at, now);
    assert.equal(planned.write?.sold_out, undefined);
  });

  it("does not overwrite a hand-set price", () => {
    const planned = planEventUpdate({
      row: row({ price: "16.00", price_source: null }),
      reading: zuckerwatt,
      columns: ready,
      now,
    });
    assert.equal(planned.ownership, "manual");
    assert.equal(planned.write, null);
  });

  it("does not refill a price a person cleared", () => {
    assert.equal(priceOwnership(row({ price: null, price_source: "manual" }), ready), "manual");
    const planned = planEventUpdate({
      row: row({ price: null, price_source: "manual" }),
      reading: zuckerwatt,
      columns: ready,
      now,
    });
    assert.equal(planned.write, null);
  });

  it("moves a checker-owned price and never clears sold_out", () => {
    const planned = planEventUpdate({
      row: row({ price: 14, price_source: "checker", price_tier: "Early Bird Ticket", sold_out: true }),
      reading: zuckerwatt,
      columns: ready,
      now,
    });
    assert.equal(planned.ownership, "checker");
    assert.equal(planned.write?.price, 22);
    assert.equal(planned.write?.price_tier, "Final Phase Ticket");
    assert.equal("sold_out" in (planned.write ?? {}), false);
  });

  it("sets sold_out only when every tier is sold out", () => {
    const planned = planEventUpdate({
      row: row({ price: 22, price_source: "checker", price_tier: "Final Phase Ticket" }),
      reading: soldOut,
      columns: ready,
      now,
    });
    assert.equal(planned.write?.sold_out, true);
    assert.equal(planned.write?.price, undefined);
    assert.equal(planned.write?.price_tier, null);
  });

  it("leaves a hand-set price unsold-out as well", () => {
    const planned = planEventUpdate({
      row: row({ price: 22, price_source: null, sold_out: false }),
      reading: soldOut,
      columns: ready,
      now,
    });
    assert.equal(planned.write, null);
    assert.equal(planned.ownership, "manual");
  });

  it("uses price_checked_at when price_source is not available", () => {
    const checked: PricePhaseColumns = {
      priceTier: false,
      priceCheckedAt: true,
      priceSource: false,
    };
    assert.equal(
      priceOwnership(row({ price: 22, price_checked_at: now }), checked),
      "checker",
    );
    assert.equal(priceOwnership(row({ price: 22 }), missing), "manual");
    assert.equal(priceOwnership(row({ price: null }), missing), "empty");
    const blocked = planEventUpdate({
      row: row({ price: null }),
      reading: zuckerwatt,
      columns: missing,
      now,
    });
    assert.equal(blocked.write, null);
    assert.match(blocked.note, /Migration/);
  });

  it("treats 22.00 and 22 as the same price", () => {
    assert.equal(pricesEqual(normalizeStoredPrice("22.00"), 22), true);
    assert.equal(normalizeStoredPrice(null), null);
    assert.equal(normalizeStoredPrice(""), null);
    const planned = planEventUpdate({
      row: row({ price: "22.00", price_source: "checker", price_tier: "Final Phase Ticket" }),
      reading: zuckerwatt,
      columns: ready,
      now,
    });
    assert.equal(planned.write, null);
  });
});

describe("rollback sql", () => {
  it("quotes text and restores the previous price", () => {
    assert.equal(sqlLiteral("O'Brien"), "'O''Brien'");
    const sql = renderRollbackSql(
      [
        {
          table: "events",
          id: "event-1",
          price: 16,
          sold_out: false,
          price_tier: "Early Bird",
          price_checked_at: null,
          price_source: null,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      "2026-12-07T21:00:00.000Z",
    );
    assert.match(sql, /update public\.events/);
    assert.match(sql, /price = 16/);
    assert.match(sql, /price_source = null/);
    assert.match(sql, /where id = 'event-1'/);
  });
});

describe("fetch", () => {
  it("solves a SHA-256 altcha challenge", () => {
    const salt = "abc&";
    const number = 4;
    const challenge = createHash("sha256").update(`${salt}${number}`).digest("hex");
    const solved = solveAltchaChallenge({
      algorithm: "SHA-256",
      challenge,
      salt,
      maxnumber: 10,
      signature: "sig",
    });
    assert.equal(solved.number, number);
    const decoded = JSON.parse(Buffer.from(solved.payload, "base64").toString("utf8")) as {
      number: number;
    };
    assert.equal(decoded.number, number);
  });

  it("refuses an unbounded challenge", () => {
    assert.throws(
      () =>
        solveAltchaChallenge({
          algorithm: "SHA-256",
          challenge: "aa",
          salt: "s",
          maxnumber: 2_000_001,
          signature: "sig",
        }),
      /larger than this checker/,
    );
  });

  it("clears a ticket.io security check and sends the session cookie", async () => {
    const salt = "abc&";
    const number = 2;
    const challenge = createHash("sha256").update(`${salt}${number}`).digest("hex");
    const seen: string[] = [];
    let pageFetches = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      seen.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/altcha/challenge")) {
        const headers = new Headers();
        headers.append("set-cookie", "__waitio_pow_test=1");
        return new Response(
          JSON.stringify({
            algorithm: "SHA-256",
            challenge,
            salt,
            maxnumber: 10,
            signature: "sig",
          }),
          { status: 200, headers },
        );
      }
      if (url.endsWith("/altcha/verify")) {
        const headers = new Headers();
        headers.append("set-cookie", "__waitio_sess_id=sess");
        return new Response('{"success":true}', { status: 200, headers });
      }
      pageFetches += 1;
      if (pageFetches === 1) return new Response(html("ticketio-pow.html"), { status: 200 });
      const cookie = new Headers(init?.headers).get("cookie") ?? "";
      assert.match(cookie, /__waitio_sess_id=sess/);
      return new Response(html("ticketio-exil.html"), { status: 200 });
    };

    const page = await fetchTicketPage("https://exil.ticket.io/ZmV6yZRu/", {
      fetchImpl,
      pacer: null,
    });
    assert.equal(parseShopHtml("ticket.io", page.html).price, 18);
    assert.ok(seen.some((entry) => entry.includes("/altcha/verify")));
  });
});

describe("dry run", () => {
  it("reports an update, a protected price, and an unknown shop without writing", async () => {
    const outputDir = await mkdtemp(join(tmpdir(), "price-check-"));
    let fetches = 0;
    const fetchImpl: typeof fetch = async () => {
      fetches += 1;
      return new Response(html("ticketio-zuckerwatt.html"), { status: 200 });
    };
    const events: EventPriceRow[] = [
      row({ id: "empty", title: "Empty", price: null, ticket_url: "https://zuckerwatt.ticket.io/8EYfX8ZC/" }),
      row({
        id: "hand",
        title: "Hand",
        price: 10,
        price_source: null,
        ticket_url: "https://zuckerwatt.ticket.io/8EYfX8ZC/",
      }),
      row({ id: "other", title: "RA", price: 5, ticket_url: "https://ra.co/events/1" }),
      row({ id: "index", title: "Index", price: null, ticket_url: "https://sass.ticket.io/?hideHolder=1" }),
    ];

    const report = await runPriceCheck({
      dryRun: true,
      events,
      columns: ready,
      fetchImpl,
      outputDir,
      minIntervalMs: 0,
      now: "2026-12-07T21:00:00.000Z",
    });

    assert.equal(fetches, 2);
    assert.equal(report.summary.written, 0);
    assert.equal(report.rows.find((item) => item.id === "empty")?.status, "update");
    assert.equal(report.rows.find((item) => item.id === "empty")?.write?.price, 22);
    assert.equal(report.rows.find((item) => item.id === "hand")?.status, "protected");
    assert.equal(report.rows.find((item) => item.id === "hand")?.write, null);
    assert.equal(report.rows.find((item) => item.id === "other")?.status, "skipped");
    assert.equal(report.rows.find((item) => item.id === "index")?.status, "skipped");
    assert.equal(report.dryRun, true);
  });

  it("follows an events.eventjet.at page to the shop", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("events.eventjet.at")) {
        return new Response(html("eventjet-events-taktgefuehl.html"), { status: 200 });
      }
      return new Response(html("eventjet-fplus.html"), { status: 200 });
    };
    const report = await runPriceCheck({
      dryRun: true,
      columns: ready,
      fetchImpl,
      minIntervalMs: 0,
      events: [
        row({
          id: "jet",
          title: "Takt",
          price: null,
          ticket_url: "https://events.eventjet.at/e/taktgefuehl-vol-2/",
        }),
      ],
    });
    const item = report.rows[0];
    assert.equal(item?.status, "update");
    assert.equal(item?.detectedPrice, 20);
    assert.equal(item?.tierName, "VVK - Regulär (ohne Newsletter)");
  });

  it("limits a run to events inside the day window", async () => {
    const fetched: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      fetched.push(String(input));
      return new Response(html("ticketio-zuckerwatt.html"), { status: 200 });
    };
    const report = await runPriceCheck({
      dryRun: true,
      columns: ready,
      fetchImpl,
      minIntervalMs: 0,
      today: "2026-12-07",
      withinDays: 7,
      events: [
        row({ id: "today", title: "Today", event_date: "2026-12-07", ticket_url: "https://zuckerwatt.ticket.io/today/" }),
        row({ id: "week", title: "Week", event_date: "2026-12-14", ticket_url: "https://zuckerwatt.ticket.io/week/" }),
        row({ id: "later", title: "Later", event_date: "2026-12-15", ticket_url: "https://zuckerwatt.ticket.io/later/" }),
      ],
    });
    assert.deepEqual(report.rows.map((item) => item.id), ["today", "week"]);
    assert.deepEqual(fetched.slice().sort(), [
      "https://zuckerwatt.ticket.io/today/",
      "https://zuckerwatt.ticket.io/week/",
    ]);
  });
});

describe("cli", () => {
  it("dry-runs unless --apply is set", () => {
    assert.equal(parseArgs([]).apply, false);
    assert.equal(parseArgs(["--apply"]).apply, true);
    assert.equal(parseArgs(["--limit", "3"]).limit, 3);
    assert.equal(parseArgs(["--within-days", "7"]).withinDays, 7);
    assert.throws(() => parseArgs(["--within-days", "-1"]), /within-days/);
    assert.throws(() => parseArgs(["--apply", "--dry-run"]), /not both/);
    assert.throws(() => parseArgs(["--nope"]), /Unknown flag/);
  });
});
