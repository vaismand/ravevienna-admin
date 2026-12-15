import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { splitLineupCollaborations } from "../../../scripts/lib/lineupArtists.ts";
import { isPastViennaDate } from "../../../scripts/lib/dates.ts";
import { parseLineupText } from "../../../src/lib/lineup.ts";
import { lineupToTextArray } from "../../../src/lib/publishDraft.ts";
import { readArenaRelevanceFromHtml } from "./arena.ts";
import { isSameEvent, matchVenueId } from "./eventMatch.ts";
import { readFluccDescription } from "./flucc.ts";
import {
  cleanArtistToken,
  extractLineup,
  htmlToStructuredText,
  normalizeLineupNames,
} from "./lineup.ts";
import { chooseLoftImage, loftLineupText, parseLoftDetailHtml, parseLoftListings } from "./theLoft.ts";
import { parseRaEventListings } from "./raParse.ts";
import { parseSassLineupHtml } from "./sass.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

function fixture(name: string): string {
  return readFileSync(join(fixtures, name), "utf8");
}

describe("cleanArtistToken strips set markers", () => {
  it("drops live-set notes and country tags, and keeps rooms and billed pairs", () => {
    assert.equal(cleanArtistToken("SUBURBASS Live (FR)"), "SUBURBASS");
    assert.equal(cleanArtistToken("ADAM VANDAL (live)"), "ADAM VANDAL");
    assert.equal(cleanArtistToken("FOATWENTI3 Live"), "FOATWENTI3");
    assert.equal(cleanArtistToken("X (DJ set)"), "X");
    assert.equal(cleanArtistToken("Y (hybrid)"), "Y");
    assert.equal(cleanArtistToken("X"), null);
    assert.equal(cleanArtistToken("Z (live act)"), "Z");
    assert.equal(cleanArtistToken("NAME [CZ]"), "NAME");
    assert.equal(cleanArtistToken("NAME (AT)"), "NAME");
    assert.equal(cleanArtistToken("W [LIVE SET]"), "W");
    assert.equal(cleanArtistToken("Live"), "Live");
    assert.equal(cleanArtistToken("(live)"), "(live)");
    assert.equal(cleanArtistToken("Oliver"), "Oliver");
    assert.equal(cleanArtistToken("Livet"), "Livet");
    assert.equal(cleanArtistToken("Oliver (live)"), "Oliver");
    assert.equal(cleanArtistToken("[MAINFLOOR]"), "[MAINFLOOR]");
    assert.equal(
      cleanArtistToken("[KITCHEN hosted by LuvAffair]"),
      "[KITCHEN hosted by LuvAffair]",
    );
    assert.equal(cleanArtistToken("A b2b B (live)"), "A b2b B");
    assert.equal(cleanArtistToken("Left vs Right (live)"), "Left vs Right");
    assert.equal(cleanArtistToken("AKOV f2f MANTA"), "AKOV f2f MANTA");
    assert.equal(cleanArtistToken("KØ:LAB"), "KØ:LAB");
    assert.equal(cleanArtistToken("T.B.A."), null);
    assert.equal(cleanArtistToken("@onlyhandle"), null);
  });

  it("uses the same cleaner when a lineup string is saved or published", () => {
    const rows = "SUBURBASS Live (FR)\n[MAINFLOOR]\nA b2b B (live)\nLive\nOliver";
    const stored = ["SUBURBASS", "[MAINFLOOR]", "A b2b B", "Live", "Oliver"];
    assert.deepEqual(parseLineupText(rows), stored);
    assert.deepEqual(
      lineupToTextArray(stored.concat(["Y (hybrid)", "FOATWENTI3 Live"])),
      [...stored, "Y", "FOATWENTI3"],
    );
    assert.deepEqual(lineupToTextArray("ADAM VANDAL (live)"), ["ADAM VANDAL"]);
  });
});

describe("shared lineup normalization", () => {
  it("splits b2b, B2B, vs and a clear x for DJ linking, and keeps stored pairs whole", () => {
    assert.deepEqual(splitLineupCollaborations("Valenthin b2b SAYA"), [
      "Valenthin",
      "SAYA",
    ]);
    assert.deepEqual(splitLineupCollaborations("Dimitrios B2B Hagen Wings"), [
      "Dimitrios",
      "Hagen Wings",
    ]);
    assert.deepEqual(splitLineupCollaborations("Left vs Right"), ["Left", "Right"]);
    assert.deepEqual(splitLineupCollaborations("DLQNT vs Pamina"), [
      "DLQNT",
      "Pamina",
    ]);
    assert.deepEqual(splitLineupCollaborations("HARDCLIP versus Brandy"), [
      "HARDCLIP",
      "Brandy",
    ]);
    assert.deepEqual(splitLineupCollaborations("Sub Focus x Dimension"), [
      "Sub Focus",
      "Dimension",
    ]);
    assert.deepEqual(splitLineupCollaborations("Camo & Krooked"), ["Camo & Krooked"]);
    assert.deepEqual(splitLineupCollaborations("Pola & Bryson"), ["Pola & Bryson"]);
    assert.deepEqual(splitLineupCollaborations("Axel"), ["Axel"]);
    assert.deepEqual(splitLineupCollaborations("R&B"), ["R&B"]);
    assert.deepEqual(splitLineupCollaborations("Dead End Showcase X GDN"), [
      "Dead End Showcase X GDN",
    ]);
    assert.deepEqual(normalizeLineupNames(["LaLa"]), ["LaLa"]);
    assert.deepEqual(
      normalizeLineupNames([
        "DLQNT vs Pamina",
        "HARDCLIP vs. Brandy",
        "Jayback VS Delex",
        "Alpha versus Beta",
        "Alpha versus Beta versus Gamma",
        "Left vs Right b2b Third",
        "VSNS",
        "Elvs",
        "Rantom b2b SODA",
      ]),
      [
        "DLQNT vs Pamina",
        "HARDCLIP vs Brandy",
        "Jayback vs Delex",
        "Alpha vs Beta",
        "Alpha vs Beta vs Gamma",
        "Left vs Right b2b Third",
        "VSNS",
        "Elvs",
        "Rantom b2b SODA",
      ],
    );
  });

  it("keeps a vs pair as one lineup row and leaves a title alone", () => {
    assert.deepEqual(
      extractLineup(
        "DLQNT vs Pamina\n\nLineup:\nHARDCLIP vs Brandy\nJayback vs. Delex\nVSNS\nElvs\nNova versus Pulse",
      ),
      [
        "HARDCLIP vs Brandy",
        "Jayback vs Delex",
        "VSNS",
        "Elvs",
        "Nova vs Pulse",
      ],
    );
  });

  it("keeps a floor that sits in the middle of a one-line bill, and keeps b2b together", () => {
    assert.deepEqual(
      extractLineup(
        "Lineup: Oben: WHO IS ELA B2B MARØ, DIZZYDRAY B2B WHO IS ELA¿ Unten: AVO2X B2B ENJA, GOLDI",
      ),
      [
        "[OBEN]",
        "WHO IS ELA B2B MARØ",
        "DIZZYDRAY B2B WHO IS ELA",
        "[UNTEN]",
        "AVO2X B2B ENJA",
        "GOLDI",
      ],
    );
  });

  it("keeps a Das Werk floor header that names the genre and promoter", () => {
    assert.deepEqual(
      extractLineup(
        "lineup\n[LASTERFLOOR – HARD TECHNO BY HEKTISCH]\nHektisch\nDimitrios b2b Hagen Wings",
      ),
      [
        "[LASTERFLOOR – HARD TECHNO BY HEKTISCH]",
        "Hektisch",
        "Dimitrios b2b Hagen Wings",
      ],
    );
  });

  it("drops handles and T.B.A. and keeps a glued name", () => {
    assert.deepEqual(
      extractLineup(
        "LINEUP:\n[MAINFLOOR]\nKØ:LAB\nRantom b2b SODA (live)\n@onlyhandle\nT.B.A.\nADAM VANDAL (live)",
      ),
      ["[MAINFLOOR]", "KØ:LAB", "Rantom b2b SODA", "ADAM VANDAL"],
    );
  });
});

describe("Grelle Forelle lineup fixture", () => {
  it("keeps DJ names, room tags, and drops the block header and label trails", () => {
    const text = htmlToStructuredText(fixture("grelle-flash-lineup.html"));
    assert.deepEqual(extractLineup(text), [
      "[MAINFLOOR]",
      "THOMAS SCHUMACHER aka ELEKTROCHEMIE LK",
      "JORO & JOABO",
      "ROKIS",
      "TOM SNOW",
      "MC MARS",
      "MC SPOT",
      "[KITCHEN BY OUR ALL-STARS]",
      "MARTIN OELZ",
      "ROMEN EST OMEN",
      "HANNEKEN",
    ]);
  });
});

describe("FLUCC lineup fixture", () => {
  it("does not glue separate paragraphs into one name", () => {
    const $ = cheerio.load(fixture("flucc-lineup.html"));
    const description = readFluccDescription($);
    assert.match(description, /ALET\nARAS/);
    assert.notEqual(description.replace(/\s/g, ""), "ALETARASLaLa");
    assert.deepEqual(extractLineup(description), [
      "ALET",
      "ARAS",
      "LaLa",
      "WAL_HALLA B2B DJ PARKVERBOT",
    ]);
  });
});

describe("SASS lineup fixture", () => {
  it("keeps LaLa when only the first syllable is in strong", () => {
    const $ = cheerio.load(fixture("sass-lala.html"));
    const names = parseSassLineupHtml($(".lineup").html() ?? "");
    assert.deepEqual(names, ["Tim Kern", "LaLa", "LaLa"]);
    assert.equal(names.includes("La"), false);
  });
});

describe("The Loft fixture", () => {
  it("splits a one-line bill, strips country tags, and skips the favicon", () => {
    const $ = cheerio.load(fixture("loft-event.html"));
    const lineup = loftLineupText($);
    assert.ok(lineup);
    assert.deepEqual(extractLineup(`Lineup:\n${lineup}`), [
      "Stef Davidse",
      "Kjaer",
      "LaLa",
      "Dimitrios b2b Hagen Wings",
    ]);

    const image = chooseLoftImage(
      "https://www.theloft.at/wp-content/uploads/2022/08/cropped-loft_logo_favicon.png",
      $("script[type='application/ld+json']").text().includes("subzero-flyer")
        ? "https://www.theloft.at/wp-content/uploads/2026/10/subzero-flyer.jpg"
        : null,
    );
    assert.equal(
      image,
      "https://www.theloft.at/wp-content/uploads/2026/10/subzero-flyer.jpg",
    );
    assert.equal(isPastViennaDate("2020-01-01", "2026-11-16"), true);
    assert.equal(isPastViennaDate("2026-11-16", "2026-11-16"), false);
  });

  it("reads Bricks program cards, including Busy Action on 15 Jan 2027", () => {
    const listings = parseLoftListings(fixture("loft-program.html"));
    const busy = listings.find((event) => event.eventUrl?.includes("/event/busy-action/"));

    assert.ok(busy);
    assert.equal(busy?.title, "Busy-Action");
    assert.equal(busy?.date, "2027-01-15");
    assert.equal(busy?.startTime, "23:00:00");
    assert.equal(busy?.priceText, "€ 10/15");
    assert.equal(busy?.floor, "Unten");
    assert.equal(
      listings.some((event) => event.eventUrl === "https://www.theloft.at/event/hiz-ya-wiz/"),
      true,
    );
  });

  it("still reads the older Elementor box cards", () => {
    const listings = parseLoftListings(`
      <a href="https://www.theloft.at/event/sub-zero/">
        <div class="box-wrap">
          <div class="datum">20.11.2026</div>
          <div class="open">23:00</div>
          <div class="preis">Eintritt: € 12</div>
          <div class="content-middle">SUB ZERO</div>
          <div class="content-right">Unten</div>
        </div>
      </a>
    `);
    assert.equal(listings.length, 1);
    assert.equal(listings[0]?.title, "SUB ZERO");
    assert.equal(listings[0]?.date, "2026-11-20");
    assert.equal(listings[0]?.startTime, "23:00:00");
    assert.equal(listings[0]?.eventUrl, "https://www.theloft.at/event/sub-zero/");
  });

  it("reads a Bricks detail page whose JSON-LD type is Event", () => {
    const detail = parseLoftDetailHtml(`
      <html><head>
        <meta property="og:image" content="https://www.theloft.at/wp-content/uploads/2026/11/busy.webp" />
      </head><body>
      <script type="application/ld+json">
        {"@type":"Event","name":"Busy-Action","description":"HARDCORE ALL NIGHT","offers":{"@type":"Offer","price":"10","priceCurrency":"EUR","availability":"https://schema.org/InStock"}}
      </script>
      <main id="brx-content">
        <h1>Busy-Action</h1>
        <div class="brxe-text"><p>Line Up: Tellurian, Psycho Cat</p></div>
        <p>HARDCORE ALL NIGHT</p>
        <a class="brxe-button" href="https://theloft.stager.co/shop/default/events/1">Tickets</a>
        <a class="brxe-button" href="https://www.facebook.com/events/1">FB-Eventlink</a>
        <h2>Weitere Events</h2>
        <a href="https://www.theloft.at/event/other/">Other</a>
      </main>
      </body></html>
    `);

    assert.equal(detail.title, "Busy-Action");
    assert.match(detail.description, /HARDCORE ALL NIGHT/);
    assert.match(detail.description, /Tellurian/);
    assert.equal(detail.soldOut, false);
    assert.equal(detail.ticketUrl, "https://theloft.stager.co/shop/default/events/1");
    assert.equal(detail.image, "https://www.theloft.at/wp-content/uploads/2026/11/busy.webp");
    assert.ok(detail.genres.includes("Hardcore"));
  });
});

describe("Arena Wien fixtures", () => {
  it("keeps Eatbrain and a 19:00 Camo & Krooked open air, and drops a pop open air", () => {
    const collapse = readArenaRelevanceFromHtml(fixture("arena-collapse.html"));
    const camo = readArenaRelevanceFromHtml(fixture("arena-camo.html"));
    const wanda = readArenaRelevanceFromHtml(fixture("arena-wanda.html"));

    assert.equal(collapse.startTime, "22:00:00");
    assert.equal(collapse.relevant, true);
    assert.equal(camo.startTime, "19:00:00");
    assert.equal(camo.relevant, true);
    assert.equal(wanda.relevant, false);
  });
});

describe("Resident Advisor fixture", () => {
  it("maps lineup, time, venue, price and flyer, and skips concerts, fancy clubs and past dates", () => {
    const payload = JSON.parse(fixture("ra-vienna.json")) as unknown;
    const venues = [
      { id: "venue-werk", name: "Das Werk" },
      { id: "venue-arena", name: "Arena Wien" },
      { id: "venue-flex", name: "Flex" },
    ];
    const events = parseRaEventListings(payload, venues, "2026-11-16");
    const titles = events.map((event) => event.title);
    assert.deepEqual(titles, [
      "SYNERGY RAVE x Trance + Hard Techno",
      "COLLAPSE - EATBRAIN NIGHT",
    ]);

    const synergy = events[0];
    assert.ok(synergy);
    assert.equal(synergy.event_date, "2026-11-20");
    assert.equal(synergy.start_time, "23:00:00");
    assert.equal(synergy.raw_data.end_time, "06:00:00");
    assert.equal(synergy.price, 10);
    assert.equal(synergy.image_url, "https://images.ra.co/synergy.jpg");
    assert.equal(synergy.raw_data.venue_id, "venue-werk");
    assert.deepEqual(synergy.lineup, [
      "Dimitrios",
      "Valenthin b2b SAYA",
      "Camo & Krooked",
    ]);
    assert.equal(
      matchVenueId("SASS Music Club", [{ id: "venue-sass", name: "SASS" }]),
      "venue-sass",
    );

    assert.equal(
      isSameEvent(
        {
          title: "Synergy",
          event_date: "2026-11-20",
          venue_id: "venue-werk",
          venue_name: "Das Werk",
        },
        {
          title: synergy.title,
          event_date: synergy.event_date,
          venue_id: "venue-werk",
          venue_name: "Das Werk",
        },
      ),
      true,
    );
    assert.equal(
      isSameEvent(
        {
          title: "SUB ZERO",
          event_date: "2026-11-20",
          venue_id: "venue-loft",
          venue_name: "The Loft",
        },
        {
          title: "SUBZERO",
          event_date: "2026-11-20",
          venue_id: "venue-loft",
          venue_name: "The Loft",
        },
      ),
      true,
    );
    assert.equal(
      isSameEvent(
        {
          title: "SUB ZERO",
          event_date: "2026-11-20",
          venue_id: "venue-loft",
          venue_name: "The Loft",
        },
        {
          title: "Männer im Loft",
          event_date: "2026-11-20",
          venue_id: "venue-loft",
          venue_name: "The Loft",
        },
      ),
      false,
    );
    assert.equal(
      isSameEvent(
        {
          title: "FISH MARKET feat. Altinbas, Annika Stein, Gerald VDH, LuvAffair Floor",
          event_date: "2026-11-20",
          venue_id: "venue-grelle",
          venue_name: "Grelle Forelle",
        },
        {
          title: "FISH MARKET - Altinbas",
          event_date: "2026-11-20",
          venue_id: "venue-grelle",
          venue_name: "Grelle Forelle",
        },
      ),
      true,
    );
  });
});
