import { runInNewContext } from "node:vm";

import * as cheerio from "cheerio";

import { cleanText, mentionsSoldOut, parseEuropeanPrice } from "../../../scraper/scripts/scrapers/helpers.ts";
import {
  extractEventjetItems,
  isSoldOutAvailability,
  readStructuredPrice,
} from "../../../scraper/scripts/scrapers/ticketOffers.ts";
import type { ShopId, ShopReading, ShopTier, TierState } from "./types.ts";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function typeNames(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function moneyAmount(value: unknown): number | null {
  const direct = readStructuredPrice(value);
  if (direct != null) return direct;
  const record = asRecord(value);
  if (!record) return null;
  return readStructuredPrice(record.amount);
}

function parseJsonLdBlock(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    try {
      return JSON.parse(
        trimmed
          .replace(/&quot;/g, '"')
          .replace(/&#34;/g, '"')
          .replace(/&amp;/g, "&"),
      ) as unknown;
    } catch {
      return null;
    }
  }
}

function collectEventNodes(value: unknown, into: Record<string, unknown>[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectEventNodes(entry, into);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  const types = typeNames(record["@type"]);
  if (types.includes("Event") || types.includes("MusicEvent")) into.push(record);
  if (record["@graph"] != null) collectEventNodes(record["@graph"], into);
}

function offerTier(offer: Record<string, unknown>): ShopTier | null {
  const types = typeNames(offer["@type"]);
  if (types.includes("AggregateOffer")) return null;
  const price = readStructuredPrice(offer.price) ?? readStructuredPrice(offer.lowPrice);
  if (price == null) return null;
  const name = typeof offer.name === "string" && offer.name.trim() ? offer.name.trim() : null;
  const state: TierState = isSoldOutAvailability(offer.availability) ? "sold_out" : "on_sale";
  return { name, price, state };
}

function collectOffers(value: unknown, into: ShopTier[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectOffers(entry, into);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  const tier = offerTier(record);
  if (tier) into.push(tier);
  if (record.offers != null) collectOffers(record.offers, into);
}

/** schema.org Offer nodes. A missing price stays missing (it must not become 0). */
export function readJsonLdTiers(html: string): ShopTier[] {
  const pattern = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const tiers: ShopTier[] = [];
  for (const match of html.matchAll(pattern)) {
    const parsed = parseJsonLdBlock(match[1] ?? "");
    const events: Record<string, unknown>[] = [];
    collectEventNodes(parsed, events);
    for (const event of events) collectOffers(event.offers, tiers);
  }
  return dedupeTiers(tiers);
}

function dedupeTiers(tiers: ShopTier[]): ShopTier[] {
  const seen = new Set<string>();
  const unique: ShopTier[] = [];
  for (const tier of tiers) {
    const key = `${tier.state}|${tier.price ?? ""}|${tier.name ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(tier);
  }
  return unique;
}

/**
 * Sign-up gates are not a public price. Student and student-ID tiers stay.
 * "ohne Newsletter" / "without newsletter" is the public tier and stays too.
 */
export function isSignUpConditionalTier(name: string | null | undefined): boolean {
  if (!name?.trim()) return false;
  const value = name.trim();
  if (
    /ohne\s+newsletters?\b|without\s+newsletters?\b|no\s+newsletters?\b|non[-\s]?newsletters?\b/i.test(
      value,
    )
  ) {
    return false;
  }
  return /newsletters?\b|mitglied|gästeliste|gaesteliste|guest[\s-]?list|\bmembers?\b/i.test(
    value,
  );
}

export function summarizeTiers(shop: ShopId, tiers: ShopTier[]): ShopReading {
  const listed = dedupeTiers(tiers);
  const unique = listed.filter((tier) => !isSignUpConditionalTier(tier.name));
  const onSale = unique.filter((tier) => tier.state === "on_sale" && tier.price != null);
  const cheapest = [...onSale].sort((left, right) => (left.price ?? 0) - (right.price ?? 0))[0] ?? null;
  const waiting = unique.some((tier) => tier.state === "waiting");
  const allSoldOut =
    unique.length > 0 && !waiting && unique.every((tier) => tier.state === "sold_out");

  return {
    shop,
    tiers: unique,
    price: cheapest?.price ?? null,
    tierName: cheapest?.name ?? null,
    allSoldOut,
    parsed: listed.length > 0,
  };
}

function readTicketIoTiers(html: string): ShopTier[] {
  const $ = cheerio.load(html);
  const tiers: ShopTier[] = [];
  $(".ticketTypes").each((_, element) => {
    const row = $(element);
    if (row.find(".ticketTypes").length > 0) return;
    const nameText = cleanText(row.find(".ticketType-title").first().text());
    const name = nameText || null;
    const price = parseEuropeanPrice(row.find(".ticket-price-value").first().text());
    if (!name && price == null) return;
    const soldOut =
      row.find(".out-badge, .ticketTypeSumSoldOut").length > 0 ||
      row.find(".badge").toArray().some((badge) => mentionsSoldOut($(badge).text()));
    const inactive = row.hasClass("typeNotActive");
    const state: TierState = soldOut ? "sold_out" : inactive ? "waiting" : "on_sale";
    tiers.push({ name, price, state });
  });
  if (tiers.length > 0) return dedupeTiers(tiers);
  return readJsonLdTiers(html);
}

function readEventjetTiers(html: string): ShopTier[] {
  const items = extractEventjetItems(html);
  if (items.length === 0) return readJsonLdTiers(html);

  const tiers: ShopTier[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : null;
    const price = moneyAmount(record.price);
    const reason =
      typeof record.unavailabilityReason === "string" ? record.unavailabilityReason.trim() : "";
    let state: TierState = "on_sale";
    const phaseEnded = /sale has ended|verkauf(?:szeitraum)? (?:ist )?beendet/i.test(reason);
    if (
      isSoldOutAvailability(record.availability) ||
      (reason && (mentionsSoldOut(reason) || phaseEnded))
    ) {
      state = "sold_out";
    } else if (reason) {
      state = "waiting";
    }
    if (!name && price == null) continue;
    tiers.push({ name, price, state });
  }
  return tiers.length > 0 ? dedupeTiers(tiers) : readJsonLdTiers(html);
}

function ticketheadTier(ticket: Record<string, unknown>): ShopTier | null {
  if (ticket.visible === false) return null;
  const name = typeof ticket.name === "string" && ticket.name.trim() ? ticket.name.trim() : null;
  const price = moneyAmount(ticket.faceValue);
  const available =
    typeof ticket.availableTickets === "number" && Number.isFinite(ticket.availableTickets)
      ? ticket.availableTickets
      : null;
  const status = typeof ticket.status === "string" ? ticket.status.trim().toLowerCase() : "";
  const statusSoldOut = status.length > 0 && mentionsSoldOut(status);
  const state: TierState = statusSoldOut || available === 0 ? "sold_out" : "on_sale";
  if (!name && price == null) return null;
  return { name, price, state };
}

/** Tickethead embeds `ticketConfig` in the Nuxt payload, with tier names JSON-LD omits. */
export function readTicketheadConfig(html: string): ShopTier[] {
  const start = html.indexOf("window.__NUXT__=");
  if (start < 0) return [];
  const scriptEnd = html.indexOf("</script>", start);
  if (scriptEnd < 0) return [];
  let source = html.slice(start + "window.__NUXT__=".length, scriptEnd).trim();
  if (source.endsWith(";")) source = source.slice(0, -1);
  if (!source.startsWith("(")) return [];

  let value: unknown;
  try {
    value = runInNewContext(source, { Date }, { timeout: 2000 });
  } catch {
    return [];
  }

  const tickets: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth > 12 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    if (Array.isArray(record.ticketConfig)) {
      for (const ticket of record.ticketConfig) {
        const row = asRecord(ticket);
        if (row) tickets.push(row);
      }
    }
    for (const child of Object.values(record)) walk(child, depth + 1);
  };
  walk(value, 0);

  return dedupeTiers(
    tickets
      .map((ticket) => ticketheadTier(ticket))
      .filter((tier): tier is ShopTier => tier != null),
  );
}

function readTicketheadTiers(html: string): ShopTier[] {
  const fromConfig = readTicketheadConfig(html);
  if (fromConfig.length > 0) return fromConfig;
  return readJsonLdTiers(html);
}

function majorPrice(value: unknown): number | null {
  const record = asRecord(value);
  if (!record) return null;
  return readStructuredPrice(record.major_value);
}

/**
 * Eventbrite's destination API. `minimum_ticket_price` can still be a phase
 * that has sold out. The price to store is `available_minimum_ticket_price`.
 * A sold-out event keeps no price, so it cannot be stored as €0.
 */
export function readEventbriteApi(payload: unknown): ShopTier[] | null {
  const record = asRecord(payload);
  const availability = asRecord(record?.ticket_availability);
  if (!record || !availability) return null;

  const sales = asRecord(record.event_sales_status);
  const status = typeof sales?.sales_status === "string" ? sales.sales_status : "";
  const soldOut = status === "sold_out" || (availability.is_sold_out === true && status !== "sales_ended");
  if (soldOut) return [{ name: null, price: null, state: "sold_out" }];
  if (status === "sales_ended" || status === "not_yet_on_sale" || availability.has_available_tickets !== true) {
    return [{ name: null, price: null, state: "waiting" }];
  }

  const price = majorPrice(availability.available_minimum_ticket_price);
  if (price == null || (price === 0 && availability.is_free !== true)) return [];
  return [{ name: null, price, state: "on_sale" }];
}

function eventbriteContext(html: string): Record<string, unknown> | null {
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!match) return null;
  const parsed = parseJsonLdBlock(match[1] ?? "");
  const pageProps = asRecord(asRecord(asRecord(parsed)?.props)?.pageProps);
  return asRecord(pageProps?.context);
}

function readEventbriteHtml(html: string): ShopTier[] {
  const context = eventbriteContext(html);
  if (!context) return [];
  const statusValue = asRecord(context.salesStatus)?.salesStatus;
  const status = typeof statusValue === "string" ? statusValue : "";
  if (status === "sold_out") return [{ name: null, price: null, state: "sold_out" }];
  if (status === "sales_ended" || status === "not_yet_on_sale") {
    return [{ name: null, price: null, state: "waiting" }];
  }
  if (status !== "on_sale") return [];

  const offers = asRecord(context.seo)?.offersSchema;
  if (!Array.isArray(offers) || offers.length !== 1) return [];
  const offer = asRecord(offers[0]);
  if (!offer) return [];
  const low = readStructuredPrice(offer.lowPrice);
  const high = readStructuredPrice(offer.highPrice);
  if (low == null || low === 0) return [];
  if (high != null && !pricesMatch(low, high)) return [];
  return [{ name: null, price: low, state: "on_sale" }];
}

function pricesMatch(left: number, right: number): boolean {
  return Math.round(left * 100) === Math.round(right * 100);
}

function readEventbriteTiers(source: string): ShopTier[] {
  const trimmed = source.trim();
  if (trimmed.startsWith("{")) {
    try {
      const fromApi = readEventbriteApi(JSON.parse(trimmed) as unknown);
      if (fromApi) return fromApi;
    } catch {
      // The body is HTML, not the availability API.
    }
  }
  return readEventbriteHtml(source);
}

function collectSchemaNodes(html: string): Record<string, unknown>[] {
  const pattern = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const nodes: Record<string, unknown>[] = [];
  for (const match of html.matchAll(pattern)) {
    const parsed = parseJsonLdBlock(match[1] ?? "");
    const events: Record<string, unknown>[] = [];
    collectEventNodes(parsed, events);
    nodes.push(...events);
  }
  return nodes;
}

function readOeticketAggregates(html: string): ShopTier[] {
  const tiers: ShopTier[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    const types = typeNames(record["@type"]);
    if (types.includes("AggregateOffer") || record.schemaType === "AggregateOffer") {
      if (isSoldOutAvailability(record.availability)) {
        tiers.push({ name: null, price: null, state: "sold_out" });
      } else {
        const low = readStructuredPrice(record.lowPrice) ?? readStructuredPrice(record.price);
        if (low != null && low > 0) tiers.push({ name: null, price: low, state: "on_sale" });
      }
    }
    if (record.offers != null) visit(record.offers);
  };
  for (const event of collectSchemaNodes(html)) visit(event.offers);
  return tiers;
}

function readOeticketFromPrice(html: string): ShopTier | null {
  const $ = cheerio.load(html);
  $("script, style, noscript").remove();
  const text = cleanText($("body").text());
  const match = text.match(/(?:tickets?\s+)?(?:from|ab)\s*€\s*(\d{1,4}(?:[.,]\d{2})?)/i);
  if (!match) return null;
  const price = parseEuropeanPrice(match[1] ?? "");
  if (price == null || price <= 0) return null;
  return { name: null, price, state: "on_sale" };
}

function oeticketMarkedSoldOut(html: string): boolean {
  const $ = cheerio.load(html);
  $("script, style, noscript").remove();
  const text = $("body").text();
  return /(?:^|\n)\s*(ausverkauft|sold out)\s*(?:\n|$)/i.test(`\n${text}\n`);
}

function readOeticketTiers(html: string): ShopTier[] {
  const named = readJsonLdTiers(html);
  if (named.length > 0) return named;
  const aggregates = readOeticketAggregates(html);
  if (aggregates.length > 0) return aggregates;
  const fromPrice = readOeticketFromPrice(html);
  if (fromPrice) return [fromPrice];
  if (oeticketMarkedSoldOut(html)) return [{ name: null, price: null, state: "sold_out" }];
  return [];
}

export function parseShopHtml(shop: ShopId, html: string): ShopReading {
  const tiers =
    shop === "ticket.io"
      ? readTicketIoTiers(html)
      : shop === "eventjet"
        ? readEventjetTiers(html)
        : shop === "tickethead"
          ? readTicketheadTiers(html)
          : shop === "eventbrite"
            ? readEventbriteTiers(html)
            : readOeticketTiers(html);
  return summarizeTiers(shop, tiers);
}
