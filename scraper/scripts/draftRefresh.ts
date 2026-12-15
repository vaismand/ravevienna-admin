import { normalizeEventGenres } from "../../scripts/lib/genres.ts";
import {
  classifyEdmEvent,
  confidenceForEdmDecision,
  draftStatusForEdmDecision,
} from "./scrapers/edmFilter.ts";
import { enrichEventText, normalizeLineupNames } from "./scrapers/lineup.ts";
import type { ScrapedEvent, ScrapeSource } from "./scrapers/types.ts";
import type { DescriptionLanguageColumns } from "./types.ts";
import { scrapedSoldOutForDraft } from "./soldOutSync.ts";

/**
 * Columns read back before a pending-draft upsert. The upsert writes every
 * column present in the payload, so a missing scrape value has to be filled
 * from here instead of sent as null.
 */
export const EXISTING_DRAFT_COLUMNS =
  "external_id, title, event_date, start_time, price, genres, description, description_de, description_en, lineup, ticket_url, image_url, external_url, status, raw_data, sold_out";

export type ExistingDraftRow = {
  external_id: string;
  title: string | null;
  event_date: string | null;
  start_time: string | null;
  price: number | string | null;
  genres: string[] | null;
  description: string | null;
  /** Absent on rows loaded before the bilingual columns were selected. */
  description_de?: string | null;
  description_en?: string | null;
  lineup: string[] | null;
  ticket_url: string | null;
  image_url: string | null;
  external_url: string | null;
  status: string;
  raw_data: Record<string, unknown> | null;
  sold_out: boolean | null;
};

/** Nothing the venue page actually gave us: null, blank text, or an empty list. */
export function isBlankScrapedValue(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) {
    return !value.some((item) => {
      if (typeof item === "string") return item.trim().length > 0;
      return item != null;
    });
  }
  return false;
}

/**
 * Site icons that used to land in image_url. A later scrape that finds the
 * real flyer should replace them; the icon itself is not a flyer.
 */
export function isPlaceholderImageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;

  let pathname = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  try {
    pathname = new URL(trimmed).pathname;
  } catch {
    // Relative or otherwise non-absolute values still have a filename.
  }

  const file = decodeURIComponent(pathname.split("/").pop() ?? "").toLowerCase();
  if (!file) return false;
  if (file.endsWith(".ico")) return true;
  return /favicon|apple-touch-icon|site-icon/.test(file);
}

/**
 * A scrape fills an empty stored field. A value that is already there stays,
 * including a manual edit and an earlier scrape. Description language columns
 * use the same rule in fillEmptyLanguageColumns.
 */
function fillEmpty<T>(scraped: T, existing: T | null | undefined): T {
  if (!isBlankScrapedValue(existing)) return existing as T;
  return scraped;
}

function isFloorTag(name: string): boolean {
  return name.startsWith("[") && name.endsWith("]");
}

function lineupArtistKeys(names: string[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const name of normalizeLineupNames(names)) {
    if (isFloorTag(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/**
 * Keep a stored lineup unless the official bill actually changed.
 * "(live)", "(DJ set)", "(hybrid)", and country tags like "(FR)" are ignored.
 * Floor tags stay in the stored row. "X b2b Y" stays one entry.
 * A stored bill that is the same set, or a cleaned subset of the scrape, stays.
 */
export function lineupToStore(scraped: string[], existing: string[]): string[] {
  if (existing.length === 0) return scraped;
  if (scraped.length === 0) return existing;

  const scrapedArtists = lineupArtistKeys(scraped);
  const existingArtists = lineupArtistKeys(existing);
  if (existingArtists.length === 0) return scraped;
  if (scrapedArtists.length === 0) return existing;

  const scrapedSet = new Set(scrapedArtists);
  const storedIsCleanedVersion = existingArtists.every((name) => scrapedSet.has(name));
  return storedIsCleanedVersion ? existing : scraped;
}

/** Keep a stored language column. A translation is used only when it is empty. */
export function fillEmptyLanguageColumns(
  existing: { description_de?: string | null; description_en?: string | null } | undefined,
  translated: DescriptionLanguageColumns | null | undefined,
): DescriptionLanguageColumns {
  const keep = (
    current: string | null | undefined,
    incoming: string | null | undefined,
  ): string | null => {
    if (!isBlankScrapedValue(current)) return (current as string).trim();
    if (!isBlankScrapedValue(incoming)) return (incoming as string).trim();
    return null;
  };

  return {
    description_de: keep(existing?.description_de, translated?.description_de),
    description_en: keep(existing?.description_en, translated?.description_en),
  };
}

function preferImage(
  scraped: string | null | undefined,
  existing: string | null | undefined,
): string | null {
  const scrapedUrl = typeof scraped === "string" ? scraped.trim() : "";
  const existingUrl = typeof existing === "string" ? existing.trim() : "";
  const scrapedReal = scrapedUrl.length > 0 && !isPlaceholderImageUrl(scrapedUrl);
  const existingReal = existingUrl.length > 0 && !isPlaceholderImageUrl(existingUrl);

  if (scrapedReal) return scrapedUrl;
  if (existingReal) return existingUrl;
  if (scrapedUrl) return scrapedUrl;
  if (existingUrl) return existingUrl;
  return null;
}

export function venueIdForDraft(source: ScrapeSource, event: ScrapedEvent): string | null {
  const fromEvent = event.raw_data.venue_id;
  if (typeof fromEvent === "string" && fromEvent.trim()) return fromEvent.trim();
  if (typeof event.raw_data.venue_name === "string" && event.raw_data.venue_name.trim()) {
    return null;
  }
  return source.venue_id?.trim() || null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
}

/** Derived labels rewritten every run. Everything else is fill-empty. */
const REFRESHED_RAW_KEYS = new Set([
  "edm_decision",
  "edm_matches",
  "extracted_lineup",
]);

function mergeRawData(
  existing: Record<string, unknown> | null | undefined,
  scraped: Record<string, unknown>,
  extras: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(existing ?? {}) };

  const apply = (key: string, value: unknown) => {
    const refresh = REFRESHED_RAW_KEYS.has(key);
    if (!refresh && !isBlankScrapedValue(merged[key])) return;
    if (isBlankScrapedValue(value) && !isBlankScrapedValue(merged[key])) return;
    merged[key] = value;
  };

  for (const [key, value] of Object.entries(scraped)) apply(key, value);
  for (const [key, value] of Object.entries(extras)) apply(key, value);
  return merged;
}

/**
 * Row for `draft_events` upsert. On a pending draft that already exists, only
 * empty fields are filled. A stored title, description, price, lineup, or
 * other edit stays. The lineup is replaced only when the official bill
 * changed (see lineupToStore). A real flyer still replaces a favicon.
 * New drafts are unchanged: blank fields stay null.
 * `is_promoted` is not a draft column and is never a top-level field here.
 * `description_de` and `description_en` are fill-empty only: a translation
 * passed in the fourth argument never replaces a non-empty stored column.
 * `sold_out` is never turned from true back to false.
 */
export function buildDraftRow(
  source: ScrapeSource,
  event: ScrapedEvent,
  existing: ExistingDraftRow | undefined,
  translated?: DescriptionLanguageColumns | null,
) {
  const enriched = enrichEventText(event.description);
  const explicitLineup = normalizeLineupNames(event.lineup ?? []);
  const scrapedLineup = explicitLineup.length > 0 ? explicitLineup : enriched.lineup;
  const lineup = lineupToStore(scrapedLineup, stringList(existing?.lineup));
  const eventDate = fillEmpty(event.event_date, existing?.event_date ?? null);
  const title = fillEmpty(event.title, existing?.title ?? null);
  const description = fillEmpty(enriched.description, existing?.description ?? null);
  const languages = fillEmptyLanguageColumns(existing, translated);
  const genres = fillEmpty<string[]>(
    normalizeEventGenres(event.genres),
    stringList(existing?.genres),
  );
  const edm = classifyEdmEvent({ title, description, genres });
  const soldOut = scrapedSoldOutForDraft({
    scrapedSoldOut: event.sold_out === true,
    existingRawData: existing?.raw_data,
    existingSoldOut: existing?.sold_out,
  });

  return {
    source_id: source.id,
    venue_id: venueIdForDraft(source, event),
    title,
    event_date: eventDate,
    start_time: fillEmpty(event.start_time, existing?.start_time ?? null),
    price: fillEmpty<number | string | null>(event.price, existing?.price ?? null),
    sold_out: soldOut.soldOut,
    genres,
    description,
    description_de: languages.description_de,
    description_en: languages.description_en,
    lineup,
    ticket_url: fillEmpty(event.ticket_url, existing?.ticket_url ?? null),
    image_url: preferImage(event.image_url, existing?.image_url),
    external_url: fillEmpty(event.external_url, existing?.external_url ?? null),
    external_id: event.external_id,
    status: draftStatusForEdmDecision(edm.decision),
    confidence: confidenceForEdmDecision(edm.decision, eventDate),
    raw_data: mergeRawData(existing?.raw_data, event.raw_data, {
      extracted_lineup: scrapedLineup,
      edm_decision: edm.decision,
      edm_matches: {
        edm: edm.edmMatches,
        non_edm: edm.nonEdmMatches,
        borderline: edm.borderlineMatches,
      },
      ...(soldOut.preserveManual ? { sold_out_manual: true } : {}),
    }),
  };
}

/**
 * Write the scrape into a draft that already exists under another source,
 * such as a club draft that Resident Advisor also listed. The stored
 * source, external id, venue, and review status stay. Empty fields are filled
 * by buildDraftRow.
 */
export function rowUpdatingExistingDraft(
  source: ScrapeSource,
  event: ScrapedEvent,
  existing: ExistingDraftRow,
  identity: {
    source_id: string;
    venue_id: string | null;
    confidence?: number | null;
  },
  translated?: DescriptionLanguageColumns | null,
) {
  const row = buildDraftRow(source, event, existing, translated);
  return {
    ...row,
    source_id: identity.source_id,
    external_id: existing.external_id,
    venue_id: identity.venue_id || row.venue_id,
    status: existing.status,
    confidence: identity.confidence ?? row.confidence,
  };
}

const DEEPL_TRANSLATE_URL = "https://api-free.deepl.com/v2/translate";

export type TranslationRun = {
  cache: Map<string, Promise<DescriptionLanguageColumns | null>>;
  missingKeyLogged: boolean;
  quotaExhausted: boolean;
  quotaLogged: boolean;
  authFailed: boolean;
  authLogged: boolean;
  otherLogged: boolean;
};

export type TranslateTextOptions = {
  /** Pass "" to simulate a missing key even when the environment has one. */
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  run?: TranslationRun;
};

export function createTranslationRun(): TranslationRun {
  return {
    cache: new Map(),
    missingKeyLogged: false,
    quotaExhausted: false,
    quotaLogged: false,
    authFailed: false,
    authLogged: false,
    otherLogged: false,
  };
}

let activeRun = createTranslationRun();

/** One scrape process shares a cache and a quota stop. */
export function resetTranslationRun(): TranslationRun {
  activeRun = createTranslationRun();
  return activeRun;
}

function resolveApiKey(options?: TranslateTextOptions): string {
  if (options && options.apiKey !== undefined) return (options.apiKey ?? "").trim();
  return (process.env.DEEPL_API_KEY ?? "").trim();
}

function scrubSecret(message: string, apiKey: string): string {
  if (!apiKey) return message;
  return message.split(apiKey).join("[redacted]");
}

type DeepLCall =
  | { ok: true; text: string; detected: string }
  | { ok: false; status: number; message: string };

function languageFamily(code: string): "de" | "en" | "other" {
  const upper = code.trim().toUpperCase();
  if (upper === "DE" || upper.startsWith("DE-")) return "de";
  if (upper === "EN" || upper.startsWith("EN-")) return "en";
  return "other";
}

function noteDeepLFailure(
  run: TranslationRun,
  status: number,
  message: string,
  apiKey: string,
): void {
  const scrubbed = scrubSecret(message, apiKey).replace(/\s+/g, " ").trim().slice(0, 180);
  const quota = status === 456 || /quota|character limit/i.test(scrubbed);
  if (quota) {
    run.quotaExhausted = true;
    if (!run.quotaLogged) {
      run.quotaLogged = true;
      console.warn(
        "DeepL quota is exhausted; skipping description translation for the rest of this run.",
      );
    }
    return;
  }
  if (status === 401 || status === 403) {
    run.authFailed = true;
    if (!run.authLogged) {
      run.authLogged = true;
      const detail = scrubbed ? ` ${scrubbed}` : "";
      console.warn(
        `DeepL rejected the API key or endpoint (HTTP ${status}${detail}); skipping description translation.`,
      );
    }
    return;
  }
  if (!run.otherLogged) {
    run.otherLogged = true;
    const detail = scrubbed ? ` (${scrubbed})` : "";
    console.warn(
      status
        ? `DeepL returned HTTP ${status}${detail}; description translation will keep trying other texts.`
        : `DeepL request failed${detail}; description translation will keep trying other texts.`,
    );
  }
}

async function callDeepL(
  text: string,
  targetLang: "DE" | "EN-GB",
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<DeepLCall> {
  try {
    const response = await fetchImpl(DEEPL_TRANSLATE_URL, {
      method: "POST",
      headers: {
        Authorization: `DeepL-Auth-Key ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: [text], target_lang: targetLang }),
    });
    const raw = await response.text();
    let message = raw.slice(0, 300);
    let parsed: {
      message?: string;
      translations?: { text?: string; detected_source_language?: string }[];
    } | null = null;
    try {
      parsed = JSON.parse(raw) as NonNullable<typeof parsed>;
      if (typeof parsed.message === "string") message = parsed.message;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      return { ok: false, status: response.status, message };
    }
    const first = parsed?.translations?.[0];
    const translated = first?.text?.trim() ?? "";
    const detected = first?.detected_source_language?.trim() ?? "";
    if (!translated || !detected) {
      return { ok: false, status: response.status, message: "DeepL response had no translation" };
    }
    return { ok: true, text: translated, detected };
  } catch (error) {
    const message = error instanceof Error ? error.message : "request failed";
    return { ok: false, status: 0, message };
  }
}

async function translateUncached(
  source: string,
  apiKey: string,
  run: TranslationRun,
  fetchImpl: typeof fetch,
): Promise<DescriptionLanguageColumns | null> {
  const english = await callDeepL(source, "EN-GB", apiKey, fetchImpl);
  if (!english.ok) {
    noteDeepLFailure(run, english.status, english.message, apiKey);
    return null;
  }

  const family = languageFamily(english.detected);
  if (family === "de") {
    return { description_de: source, description_en: english.text };
  }

  const german = await callDeepL(source, "DE", apiKey, fetchImpl);
  if (!german.ok) {
    noteDeepLFailure(run, german.status, german.message, apiKey);
    if (family === "en") {
      return { description_de: null, description_en: source };
    }
    return { description_de: null, description_en: english.text };
  }

  if (family === "en") {
    return { description_de: german.text, description_en: source };
  }
  return { description_de: german.text, description_en: english.text };
}

/**
 * Translate one description with DeepL (api-free.deepl.com).
 * The source language is detected. That text is stored on its language column
 * and the other column receives the translation. English targets EN-GB.
 * Identical texts in one run share one request. A missing key or an exhausted
 * quota skips the call and returns null. The key is never logged.
 */
export async function translateText(
  text: string,
  options?: TranslateTextOptions,
): Promise<DescriptionLanguageColumns | null> {
  const source = text.trim();
  if (!source) return null;

  const run = options?.run ?? activeRun;
  if (run.quotaExhausted || run.authFailed) return null;

  const apiKey = resolveApiKey(options);
  if (!apiKey) {
    if (!run.missingKeyLogged) {
      run.missingKeyLogged = true;
      console.warn("DEEPL_API_KEY is not set; skipping description translation.");
    }
    return null;
  }

  const cached = run.cache.get(source);
  if (cached) return cached;

  const fetchImpl = options?.fetchImpl ?? fetch;
  const pending = translateUncached(source, apiKey, run, fetchImpl).then((result) => {
    if (result == null && !run.quotaExhausted && !run.authFailed) {
      run.cache.delete(source);
    }
    return result;
  });
  run.cache.set(source, pending);
  return pending;
}

/**
 * Translate the description that will be stored, unless both language columns
 * already have text. Callers still pass the result through fill-empty.
 */
export async function translateStoredDescription(
  event: ScrapedEvent,
  existing: ExistingDraftRow | undefined,
  options?: TranslateTextOptions,
): Promise<DescriptionLanguageColumns | null> {
  if (
    !isBlankScrapedValue(existing?.description_de) &&
    !isBlankScrapedValue(existing?.description_en)
  ) {
    return null;
  }

  const enriched = enrichEventText(event.description);
  const description = fillEmpty(enriched.description, existing?.description ?? null);
  if (typeof description !== "string" || isBlankScrapedValue(description)) return null;
  return translateText(description, options);
}
