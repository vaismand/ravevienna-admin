/**
 * Same venue and date with a similar title is one event, even when Resident
 * Advisor and the venue site spell the name differently.
 */

import { normalizeLineupNames } from "./lineup.ts";

const TITLE_FILLER = new Set([
  "and",
  "b2b",
  "feat",
  "featuring",
  "ft",
  "mit",
  "night",
  "open",
  "air",
  "pres",
  "present",
  "presents",
  "rave",
  "the",
  "tour",
  "und",
  "versus",
  "vol",
  "volume",
  "vs",
  "with",
]);

const GENERIC_COMPACT = new Set([
  "techno",
  "house",
  "trance",
  "rave",
  "club",
  "party",
  "openair",
  "vienna",
  "music",
  "market",
  "anniversary",
  "birthday",
  "closing",
  "edition",
  "special",
  "years",
]);

export type EventIdentity = {
  title: string;
  event_date: string | null;
  venue_id: string | null;
  venue_name: string | null;
  /** Optional bill. Overlap can match an event whose title is spelled differently. */
  lineup?: string[] | null;
};

/**
 * Calendar day in Europe/Vienna.
 * A date-only value, or a clock with no zone, is already that calendar day
 * (venue sites and RA store Vienna local time). A zoned timestamp is converted.
 */
export function eventDateKey(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  const zoned = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed);
  if (!zoned) {
    return trimmed.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return trimmed.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
  }

  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Vienna",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(parsed);
}

/** "15 YRS" and "15YRS" are the same anniversary token. "year" in a title stays. */
function prepareTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/(\d+)\s*(?:yrs|years)\b/g, "$1years")
    .replace(/\byrs\b/g, "years");
}

export function compactEventTitle(title: string): string {
  return prepareTitle(title).replace(/[^a-z0-9]+/g, "");
}

function titleTokens(title: string): string[] {
  return prepareTitle(title)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !TITLE_FILLER.has(token));
}

function venueTokenSet(names: Array<string | null | undefined>): Set<string> {
  const tokens = new Set<string>();
  for (const name of names) {
    if (!name?.trim()) continue;
    for (const token of titleTokens(name)) tokens.add(token);
  }
  return tokens;
}

function tokensForMatch(title: string, venueTokens: Set<string>): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of titleTokens(title)) {
    if (venueTokens.has(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

export function titlesLookLikeSameEvent(
  left: string,
  right: string,
  venueNames: Array<string | null | undefined> = [],
): boolean {
  const fullLeft = compactEventTitle(left);
  const fullRight = compactEventTitle(right);
  if (fullLeft && fullRight && fullLeft === fullRight) return true;

  const venueTokens = venueTokenSet(venueNames);
  const leftTokens = tokensForMatch(left, venueTokens);
  const rightTokens = tokensForMatch(right, venueTokens);

  const a = leftTokens.join("");
  const b = rightTokens.join("");
  if (a && b) {
    if (a === b && (a.length >= 5 || leftTokens.length >= 2)) return true;

    const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
    if (
      shorter.length >= 5 &&
      !GENERIC_COMPACT.has(shorter) &&
      longer.includes(shorter)
    ) {
      return true;
    }
  }

  if (leftTokens.length === 0 || rightTokens.length === 0) return false;

  const leftSet = new Set(leftTokens);
  const rightSet = new Set(rightTokens);
  let shared = 0;
  for (const token of leftSet) {
    if (rightSet.has(token)) shared += 1;
  }

  const distinctive = (tokens: string[]) =>
    tokens.filter((token) => token.length >= 6 && !GENERIC_COMPACT.has(token));
  const rightDistinctive = new Set(distinctive(rightTokens));
  if (distinctive(leftTokens).some((token) => rightDistinctive.has(token))) {
    return true;
  }

  const union = leftSet.size + rightSet.size - shared;
  if (union > 0 && shared / union >= 0.67 && shared >= 2) return true;

  const smaller = leftSet.size <= rightSet.size ? leftSet : rightSet;
  const larger = smaller === leftSet ? rightSet : leftSet;
  if (smaller.size < 2) return false;
  for (const token of smaller) {
    if (!larger.has(token)) return false;
  }
  return true;
}

function lineupArtistKeys(names: string[] | null | undefined): string[] {
  if (!names || names.length === 0) return [];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const name of normalizeLineupNames(names)) {
    if (name.startsWith("[") && name.endsWith("]")) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** True when the bills share a headliner or at least half of the shorter bill. */
export function lineupsOverlap(
  left: string[] | null | undefined,
  right: string[] | null | undefined,
): boolean {
  const a = lineupArtistKeys(left);
  const b = lineupArtistKeys(right);
  if (a.length === 0 || b.length === 0) return false;

  const rightKeys = new Set(b);
  let shared = 0;
  for (const name of a) {
    if (rightKeys.has(name)) shared += 1;
  }
  if (shared === 0) return false;
  const smaller = Math.min(a.length, b.length);
  return shared >= 2 || shared / smaller >= 0.5;
}

export function normalizeVenueName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const VENUE_GROUPS: string[][] = [
  ["das werk", "daswerk", "club werk"],
  ["grelle forelle", "grelleforelle"],
  ["the loft", "loft"],
  ["sass", "sass music club", "sass vienna"],
  ["flucc", "fluc"],
  ["flex", "flex wien", "flex vienna"],
  ["arena", "arena wien", "arena vienna", "wiener arena"],
  ["rhiz"],
];

function venueGroup(name: string): string[] | null {
  const normalized = normalizeVenueName(name);
  return (
    VENUE_GROUPS.find((group) =>
      group.some((alias) => alias === normalized),
    ) ?? null
  );
}

export function venueNamesMatch(left: string, right: string): boolean {
  const a = normalizeVenueName(left);
  const b = normalizeVenueName(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const group = venueGroup(left);
  return Boolean(group?.some((alias) => alias === b));
}

export type VenueRow = { id: string; name: string };

export function matchVenueId(venueName: string, venues: VenueRow[]): string | null {
  const trimmed = venueName.trim();
  if (!trimmed) return null;

  for (const venue of venues) {
    if (venueNamesMatch(trimmed, venue.name)) return venue.id;
  }
  return null;
}

export function isSameEvent(left: EventIdentity, right: EventIdentity): boolean {
  const leftDate = eventDateKey(left.event_date);
  const rightDate = eventDateKey(right.event_date);
  if (!leftDate || !rightDate || leftDate !== rightDate) return false;

  const sameVenue =
    (Boolean(left.venue_id) && left.venue_id === right.venue_id) ||
    (Boolean(left.venue_name) &&
      Boolean(right.venue_name) &&
      venueNamesMatch(left.venue_name ?? "", right.venue_name ?? ""));
  if (!sameVenue) return false;

  if (
    titlesLookLikeSameEvent(left.title, right.title, [
      left.venue_name,
      right.venue_name,
    ])
  ) {
    return true;
  }

  return lineupsOverlap(left.lineup, right.lineup);
}

/** A row already stored, used to stop Resident Advisor from inserting a second copy. */
export type StoredEvent = EventIdentity & {
  source_id: string | null;
  external_id: string | null;
  kind: "draft" | "published";
  status: string | null;
  record_id: string | null;
  sold_out: boolean | null;
};

export type CrossSourceDecision =
  | { action: "insert" }
  | {
      action: "fill-draft";
      sourceId: string;
      externalId: string;
      title: string;
    }
  | { action: "skip"; title: string };

/**
 * Resident Advisor listings often repeat a night the club site already stored.
 * A pending draft from the other source can receive empty fields. A published
 * event, or a draft that is already reviewed, is left alone.
 * Other scrapers insert as usual: they are the source of their own rows.
 */
export function decideCrossSourceInsert(
  sourceName: string,
  incoming: StoredEvent,
  known: StoredEvent[],
): CrossSourceDecision {
  if (sourceName !== "Resident Advisor") return { action: "insert" };

  let sameSourcePending: StoredEvent | null = null;
  let fallback: StoredEvent | null = null;
  for (const other of known) {
    if (
      other.source_id === incoming.source_id &&
      other.external_id === incoming.external_id
    ) {
      continue;
    }
    if (!isSameEvent(incoming, other)) continue;

    const fillable =
      other.kind === "draft" &&
      other.status === "pending" &&
      Boolean(other.source_id) &&
      Boolean(other.external_id);
    if (fillable && other.source_id !== incoming.source_id) {
      return {
        action: "fill-draft",
        sourceId: other.source_id as string,
        externalId: other.external_id as string,
        title: other.title,
      };
    }
    if (fillable && !sameSourcePending) sameSourcePending = other;
    if (!fallback) fallback = other;
  }

  if (sameSourcePending?.source_id && sameSourcePending.external_id) {
    return {
      action: "fill-draft",
      sourceId: sameSourcePending.source_id,
      externalId: sameSourcePending.external_id,
      title: sameSourcePending.title,
    };
  }
  if (!fallback) return { action: "insert" };
  return { action: "skip", title: fallback.title };
}
