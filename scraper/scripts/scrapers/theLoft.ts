import * as cheerio from "cheerio";

import { isPastViennaDate } from "../../../scripts/lib/dates.ts";
import { isPlaceholderImageUrl } from "../draftRefresh.ts";
import {
  cleanText,
  guessGenres,
  http,
  mentionsSoldOut,
  parsePrice,
  priceTextMarksSoldOut,
  sleep,
} from "./helpers";
import { readJsonLdOfferSummary } from "./ticketOffers";
import type { ScrapedEvent, ScrapeSource } from "./types";

const BASE_URL = "https://www.theloft.at";
const DEFAULT_EVENTS_URL = `${BASE_URL}/programm/`;

function absoluteUrl(path?: string | null) {
  if (!path) return null;
  return new URL(path, BASE_URL).toString();
}

function parseLoftDate(dateText: string): string | null {
  const match = dateText.match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
  if (!match) return null;

  const [, day, month, yearText] = match;
  const yearNumber = Number(yearText);
  const year = String(yearNumber < 100 ? 2000 + yearNumber : yearNumber);

  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function parseLoftTime(timeText: string): string | null {
  const match = cleanText(timeText).match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;

  const [, hour, minute] = match;

  return `${hour.padStart(2, "0")}:${minute}:00`;
}

function extractLoftPriceAmounts(text: string): number[] {
  const amounts: number[] = [];

  for (const match of text.matchAll(/€\s*([\d\s/\-–—]+)/g)) {
    const numbers = match[1].match(/\d+/g);

    if (numbers) {
      amounts.push(...numbers.map(Number));
    }
  }

  if (amounts.length === 0) {
    for (const match of text.matchAll(/(\d{1,3})\s*€/g)) {
      amounts.push(Number(match[1]));
    }
  }

  return amounts;
}

export function normalizeLoftPrice(text: string | null | undefined): string | null {
  if (!text) return null;

  const value = cleanText(text);
  if (!value) return null;

  const lower = value.toLowerCase();

  if (mentionsSoldOut(lower)) {
    const amounts = extractLoftPriceAmounts(value).filter((amount) => amount > 0);
    if (amounts.length === 0) return null;
    return `${Math.min(...amounts)} €`;
  }

  if (lower.includes("freie spende") || lower.includes("freiwillige spende")) {
    return "0 €";
  }

  if (/\bfrei\b/.test(lower)) {
    return "0 €";
  }

  const amounts = extractLoftPriceAmounts(value);
  if (amounts.length === 0) return null;

  return `${Math.min(...amounts)} €`;
}

const EXCLUDED_LOFT_TAGS = new Set(["afro", "dancehall"]);

function hasExcludedLoftTags(tags: string[], genres: string[]) {
  for (const tag of tags) {
    if (EXCLUDED_LOFT_TAGS.has(cleanText(tag).toLowerCase())) {
      return true;
    }
  }

  for (const genre of genres) {
    if (EXCLUDED_LOFT_TAGS.has(genre.toLowerCase())) {
      return true;
    }
  }

  return false;
}

function isAfterparty(title: string, description: string, startTime: string) {
  const lower = `${title} ${description}`.toLowerCase();
  const hour = Number(startTime.split(":")[0]);

  return (
    lower.includes("afterparty") ||
    lower.includes("after party") ||
    lower.includes("saturday morning") ||
    lower.includes("liminal") ||
    (hour >= 5 && hour <= 10)
  );
}

function isRelevantLoftEvent(event: {
  title: string;
  description: string;
  startTime: string;
  genres: string[];
  tags: string[];
}) {
  if (hasExcludedLoftTags(event.tags, event.genres)) {
    return false;
  }

  const lower = `${event.title} ${event.description}`.toLowerCase();
  const hour = Number(event.startTime.split(":")[0]);

  const startsLikeClubNight = hour >= 21 || hour <= 4;
  const afterparty = isAfterparty(event.title, event.description, event.startTime);

  const hasElectronicKeyword =
    event.genres.length > 0 ||
    lower.includes("dj") ||
    lower.includes("club") ||
    lower.includes("rave") ||
    lower.includes("electronic") ||
    lower.includes("elektronisch");

  const obviousNotRelevant =
    lower.includes("slam") ||
    lower.includes("comedy") ||
    lower.includes("tryout") ||
    lower.includes("konzert") ||
    lower.includes("concert") ||
    lower.includes("akustik") ||
    lower.includes("album release") ||
    lower.includes("lesung") ||
    lower.includes("workshop");

  return (startsLikeClubNight || afterparty) && hasElectronicKeyword && !obviousNotRelevant;
}

/**
 * Detail pages put the bill in one Elementor line, sometimes per floor
 * ("Oben: A b2b B. Unten: C") and sometimes as "Lineup: A, B, C" with no rooms.
 * The listing card only names the rooms.
 */
export function loftLineupText($: cheerio.CheerioAPI): string | null {
  const seen = new Set<string>();
  const candidates: string[] = [];

  $(".elementor-widget-text-editor, .brxe-text, .brxe-text-basic").each((_, el) => {
    const raw = cleanText($(el).text()).trim();
    const text = raw.replace(/^line[\s-]?up\s*:\s*/i, "").trim();
    if (!text) return;

    const startsAsLineup = /^line[\s-]?up\s*:/i.test(raw);
    const hasFloors = /\b(?:oben|unten|wohnzimmer)\s*:/i.test(text);
    if (!startsAsLineup && !hasFloors) return;

    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(text);
  });

  return candidates.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Favicon and the site logo are not flyers. A real upload still wins. */
export function chooseLoftImage(
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const url = candidate.trim();
    if (!/^https?:\/\//i.test(url)) continue;
    if (isPlaceholderImageUrl(url)) continue;
    if (/\b(?:logo|favicon|apple-touch-icon|site-icon)\b/i.test(url)) continue;
    return url;
  }
  return null;
}

function extractEventLink($: cheerio.CheerioAPI) {
  const links = $("#brx-content a, a.elementor-button")
    .map((_, el) => ({
      href: $(el).attr("href") || "",
      text: cleanText($(el).text()).toLowerCase(),
    }))
    .get()
    .filter((link) => link.href);

  const ticket = links.find(
    (link) =>
      /\btickets?\b/.test(link.text) &&
      !link.text.includes("eventlink") &&
      !/facebook\.com/i.test(link.href),
  );
  if (ticket) return ticket.href;

  const shopEventLink = links.find(
    (link) => link.text.includes("eventlink") && !/facebook\.com/i.test(link.href),
  );
  if (shopEventLink) return shopEventLink.href;

  return links.find((link) => link.text.includes("eventlink"))?.href || null;
}

type LoftJsonLd = {
  name?: string;
  description?: string;
  image?: unknown;
  offers?: unknown;
};

function jsonLdImage(image: unknown): string | null {
  if (typeof image === "string") return image;
  if (Array.isArray(image)) return jsonLdImage(image[0]);
  if (image && typeof image === "object" && "url" in image) {
    const url = (image as { url?: unknown }).url;
    return typeof url === "string" ? url : null;
  }
  return null;
}

function readLoftJsonLd($: cheerio.CheerioAPI): LoftJsonLd | null {
  const nodes: LoftJsonLd[] = [];

  $("script[type='application/ld+json']").each((_, el) => {
    try {
      const parsed = JSON.parse($(el).text()) as unknown;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const type = (item as { "@type"?: unknown })["@type"];
        const types = Array.isArray(type) ? type : [type];
        if (types.includes("MusicEvent") || types.includes("Event")) {
          nodes.push(item as LoftJsonLd);
        }
      }
    } catch {
      // Ignore a broken block and keep looking.
    }
  });

  return (
    nodes.find((node) => {
      const type = (node as { "@type"?: unknown })["@type"];
      const types = Array.isArray(type) ? type : [type];
      return types.includes("MusicEvent");
    }) ??
    nodes[0] ??
    null
  );
}

function bricksEventCopy($: cheerio.CheerioAPI): string {
  const clone = $("#brx-content").clone();
  clone.find("br").replaceWith(" ");
  const main = clone.text();
  if (!main.trim()) return "";
  const beforeMoreEvents = main.split(/weitere events|house rules/i)[0] ?? main;
  return cleanText(beforeMoreEvents);
}

export type LoftListing = {
  title: string;
  date: string | null;
  startTime: string | null;
  priceText: string | null;
  floor: string | null;
  eventUrl: string | null;
};

function bricksPriceText(info: string, dateText: string): string | null {
  const withoutDate = dateText ? info.replace(dateText, " ") : info;
  const price = cleanText(withoutDate)
    .replace(/\u00ad/g, "")
    .replace(/^\d{1,2}:\d{2}\s*\|?\s*/i, "")
    .replace(/^(?:eintritt|entry)\s*:\s*/i, "")
    .trim();
  return price || null;
}

function listingFromBricks($: cheerio.CheerioAPI, el: cheerio.Element): LoftListing {
  const $el = $(el);
  const link = $el.find("a[href]").first();
  const dateText = cleanText($el.find(".datum").first().text());
  const infoBlocks = $el
    .find(".brxe-text-basic")
    .map((_, node) => cleanText($(node).text()))
    .get()
    .filter(Boolean);
  const info = infoBlocks[0] ?? "";
  const floor =
    infoBlocks.find((text) => text !== info && !/\d{1,2}:\d{2}/.test(text)) ?? null;

  return {
    title: cleanText(link.text()),
    date: parseLoftDate(dateText || info),
    startTime: parseLoftTime(info),
    priceText: bricksPriceText(info, dateText),
    floor,
    eventUrl: absoluteUrl(link.attr("href")),
  };
}

function listingFromBox($: cheerio.CheerioAPI, el: cheerio.Element): LoftListing {
  const $link = $(el);
  const $box = $link.find(".box-wrap").first();
  const dateText = cleanText($box.find(".datum").text());

  return {
    title: cleanText($box.find(".content-middle").text()),
    date: parseLoftDate(dateText),
    startTime: parseLoftTime($box.find(".open").text()),
    priceText: cleanText($box.find(".preis").text().replace("Eintritt:", "")) || null,
    floor: cleanText($box.find(".content-right").text()) || null,
    eventUrl: absoluteUrl($link.attr("href")),
  };
}

/**
 * Program cards. The current site is a Bricks loop (`.event-block`,
 * `Fr. 15.1.27`). Older Elementor pages wrapped the same fields in
 * `a > .box-wrap`.
 */
export function parseLoftListings(html: string): LoftListing[] {
  const $ = cheerio.load(html);
  const bricks = $(".event-block")
    .map((_, el) => listingFromBricks($, el))
    .get()
    .filter((event) => event.eventUrl);
  if (bricks.length > 0) return bricks;

  return $("a:has(.box-wrap)")
    .map((_, el) => listingFromBox($, el))
    .get()
    .filter((event) => event.eventUrl);
}

export function parseLoftDetailHtml(html: string) {
  const $ = cheerio.load(html);
  const jsonLd = readLoftJsonLd($);

  const title =
    cleanText(jsonLd?.name ?? "") ||
    cleanText($("h1.elementor-heading-title").first().text()) ||
    cleanText($("h1").first().text()) ||
    cleanText(($("meta[property='og:title']").attr("content") ?? "").replace("@ The Loft", ""));

  const floorLineup = loftLineupText($);
  const party = cleanText($(".party-inhalt").first().text());
  const bricks = bricksEventCopy($);
  const fromLd = cleanText(jsonLd?.description ?? "");
  const og = cleanText($("meta[property='og:description']").attr("content") ?? "");
  const descriptionBody = party || (bricks.length >= fromLd.length ? bricks : fromLd) || og;
  const lineupAlreadyIncluded =
    Boolean(floorLineup) && descriptionBody.toLowerCase().includes((floorLineup ?? "").toLowerCase());
  const description = [
    descriptionBody,
    floorLineup && !lineupAlreadyIncluded ? `Lineup:\n${floorLineup}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const image = chooseLoftImage(
    absoluteUrl(jsonLdImage(jsonLd?.image)),
    absoluteUrl($("meta[property='og:image']").attr("content")),
    absoluteUrl(
      $(".elementor-widget-theme-post-featured-image img").first().attr("src"),
    ),
  );

  const tags = $("meta[property='article:tag']")
    .map((_, el) => $(el).attr("content"))
    .get()
    .filter((tag): tag is string => Boolean(tag));

  const detailText = `${title} ${description} ${tags.join(" ")}`;
  const genres = guessGenres(detailText);
  const ticketUrl = absoluteUrl(extractEventLink($));
  const soldOut = readJsonLdOfferSummary(jsonLd?.offers).soldOut;

  return {
    title,
    description,
    image,
    genres,
    tags,
    ticketUrl,
    soldOut,
  };
}

async function scrapeLoftDetail(eventUrl: string) {
  const { data: html } = await http.get(eventUrl);
  return parseLoftDetailHtml(String(html));
}

export async function scrapeTheLoft(source: ScrapeSource): Promise<ScrapedEvent[]> {
  const eventsUrl = source.url || DEFAULT_EVENTS_URL;
  const { data: html } = await http.get(eventsUrl);

  const listingEvents = parseLoftListings(String(html))
    .filter((event) => event.eventUrl && event.date && event.startTime)
    .filter((event) => !isPastViennaDate(event.date));

  console.log(`Found ${listingEvents.length} The Loft event URLs`);

  const events: ScrapedEvent[] = [];

  for (const listingEvent of listingEvents) {
    try {
      const detail = await scrapeLoftDetail(listingEvent.eventUrl!);
      const title = listingEvent.title || detail.title;
      const startTime = listingEvent.startTime!;
      const genres = detail.genres;

      const relevant = isRelevantLoftEvent({
        title,
        description: detail.description,
        startTime,
        genres,
        tags: detail.tags,
      });

      if (!relevant) continue;

      const finalGenres = [...genres];

      if (isAfterparty(title, detail.description, startTime)) {
        finalGenres.push("Afterparty");
      }

      events.push({
        title,
        event_date: listingEvent.date,
        start_time: startTime,
        price:
          parsePrice(normalizeLoftPrice(listingEvent.priceText)) ??
          parsePrice(normalizeLoftPrice(detail.description)),
        sold_out:
          priceTextMarksSoldOut(listingEvent.priceText) || detail.soldOut,
        genres: [...new Set(finalGenres)],
        description: detail.description || null,
        ticket_url: detail.ticketUrl,
        image_url: detail.image,
        external_url: listingEvent.eventUrl!,
        external_id: listingEvent.eventUrl!,
        raw_data: {
          source: source.name,
          floor: listingEvent.floor || null,
          priceText: listingEvent.priceText || null,
        },
      });
    } catch {
      continue;
    }

    await sleep(400);
  }

  console.log(`Keeping ${events.length} relevant The Loft events`);

  return events;
}
