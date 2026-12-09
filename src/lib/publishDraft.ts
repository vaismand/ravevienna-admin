import type { SupabaseClient } from '@supabase/supabase-js';
import {
  ensureDjsFromLineup,
  resolveLineupDjIds,
  type EnsureLineupDjsResult,
} from './lineupDjEnsure';
import { formatPostgrestError } from './supabaseErrors';
import { withoutPromotedFlag } from './eventPromoted';
import {
  isMissingPriceSourceColumn,
  withoutPriceSource,
} from './priceSource';
import {
  normalizeVsLineupEntry,
  stripLineupSetMarkers,
} from '../../scripts/lib/lineupArtists';
import type { DraftEvent } from '../types/database';

/**
 * `draft_events.genres` is jsonb. `events.genres` is text[].
 * Keep the string values (including custom genres); only coerce the shape.
 */
export function genresJsonToTextArray(genres: unknown): string[] {
  const values = unwrapList(genres);
  const result: string[] = [];

  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const text = String(value).trim();
    if (!text) continue;
    result.push(text);
  }

  return result;
}

/**
 * Lineup is one stored row per array element.
 * `[MAINFLOOR]`-style stage markers stay in the array; DJ import skips them later.
 * `vs.` / `versus` are rewritten to `vs` so `X vs Y` stays one row.
 * `X b2b Y` and `X f2f Y` are left as one row too. Member DJs are linked
 * separately. Live-set notes and country tags are removed. A row that is
 * only "Live" stays.
 */
function tidyStoredLineupEntry(item: string): string {
  return normalizeVsLineupEntry(stripLineupSetMarkers(item));
}

export function lineupToTextArray(lineup: unknown): string[] {
  if (lineup == null) return [];

  if (Array.isArray(lineup)) {
    return lineup
      .filter((item): item is string => typeof item === 'string')
      .map((item) => tidyStoredLineupEntry(item))
      .filter(Boolean);
  }

  if (typeof lineup === 'string') {
    const trimmed = lineup.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return lineupToTextArray(parsed);
      } catch {
        // Fall through and treat the string as a single name.
      }
    }
    const entry = tidyStoredLineupEntry(trimmed);
    return entry ? [entry] : [];
  }

  return [];
}

function unwrapList(value: unknown): unknown[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return [trimmed];
      }
    }
    return [trimmed];
  }

  return [];
}

function parsePrice(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/[^\d.,-]/g, '').replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeEventPrice(
  price: number | string | null | undefined,
): number | null {
  if (price === null || price === undefined) return null;
  if (typeof price === 'number') return Number.isFinite(price) ? price : null;
  return parsePrice(String(price));
}

function nonEmptyText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Non-empty bilingual columns are copied. Empty ones are omitted so a
 * republish does not blank a translation that exists only on the live event.
 * Same idea as omitting `is_promoted`.
 */
function publishedLanguageColumns(draft: DraftEvent): {
  description_de?: string;
  description_en?: string;
} {
  const description_de = nonEmptyText(draft.description_de);
  const description_en = nonEmptyText(draft.description_en);
  return {
    ...(description_de ? { description_de } : {}),
    ...(description_en ? { description_en } : {}),
  };
}

/**
 * Payload aligned with public.events, including the draft back-reference.
 * `is_promoted` is omitted on purpose: republish must not clear a manual pin.
 * Empty `description_de` / `description_en` are omitted the same way.
 */
export function buildPublishedEventPayload(draft: DraftEvent) {
  return {
    source_id: draft.source_id,
    venue_id: draft.venue_id,
    title: draft.title,
    event_date: draft.event_date,
    start_time: draft.start_time,
    price: normalizeEventPrice(draft.price),
    sold_out: draft.sold_out === true,
    genres: genresJsonToTextArray(draft.genres),
    description: draft.description,
    ...publishedLanguageColumns(draft),
    lineup: lineupToTextArray(draft.lineup),
    ticket_url: draft.ticket_url,
    ticketswap_url: draft.ticketswap_url ?? null,
    image_url: draft.image_url,
    external_url: draft.external_url,
    external_id: draft.external_id,
    draft_event_id: draft.id,
    ...(draft.price_source === 'manual' ? { price_source: 'manual' as const } : {}),
  };
}

async function syncEventDjs(
  client: SupabaseClient,
  eventId: string,
  djIds: string[],
): Promise<void> {
  // A lineup that resolves to nobody (floor labels, unmatched names) must
  // leave an existing manual selection in place.
  if (djIds.length === 0) return;

  const { data, error } = await client
    .from('event_djs')
    .select('dj_id, position')
    .eq('event_id', eventId)
    .order('position', { ascending: true });

  if (error) throw new Error(formatPostgrestError(error));

  const current = (data ?? []).map((row) => String(row.dj_id));
  if (
    current.length === djIds.length &&
    current.every((id, index) => id === djIds[index])
  ) {
    return;
  }

  const { error: deleteError } = await client
    .from('event_djs')
    .delete()
    .eq('event_id', eventId);

  if (deleteError) throw new Error(formatPostgrestError(deleteError));

  const rows = djIds.map((dj_id, index) => ({
    event_id: eventId,
    dj_id,
    position: index,
  }));

  const { error: insertError } = await client.from('event_djs').insert(rows);
  if (insertError) throw new Error(formatPostgrestError(insertError));
}

/**
 * Publish one draft into `events`, create any missing lineup DJs, and write
 * `event_djs` in lineup order. Safe to run again for the same draft.
 */
export async function publishDraftRecord(
  client: SupabaseClient,
  draft: DraftEvent,
): Promise<{ eventId: string; djs: EnsureLineupDjsResult }> {
  if (!draft.source_id || !draft.external_id) {
    throw new Error(
      'Cannot publish: source_id and external_id are required.',
    );
  }

  if (!draft.event_date) {
    throw new Error('Cannot publish: event_date is required.');
  }

  // Republish updates the live row in place. is_promoted is not part of the
  // payload, so an admin pin survives a later publish. Empty language columns
  // are omitted too, so a live-only translation is not cleared.
  const payload = withoutPromotedFlag(buildPublishedEventPayload(draft));
  const lineup = payload.lineup ?? [];

  const { data: existing, error: findError } = await client
    .from('events')
    .select('id')
    .eq('source_id', payload.source_id)
    .eq('external_id', payload.external_id)
    .maybeSingle();

  if (findError) throw new Error(formatPostgrestError(findError));

  const writeEvent = async (body: typeof payload) => {
    if (existing?.id) {
      const { error: updateError } = await client
        .from('events')
        .update(body)
        .eq('id', existing.id);
      return { id: existing.id as string, error: updateError };
    }
    const { data: inserted, error: insertError } = await client
      .from('events')
      .insert(body)
      .select('id')
      .single();
    return { id: (inserted?.id as string | undefined) ?? '', error: insertError };
  };

  let written = await writeEvent(payload);
  if (written.error && isMissingPriceSourceColumn(written.error)) {
    written = await writeEvent(withoutPriceSource(payload));
  }
  if (written.error || !written.id) {
    throw new Error(
      written.error
        ? formatPostgrestError(written.error)
        : 'Publish did not return an event id.',
    );
  }
  const eventId = written.id;

  const djs = await ensureDjsFromLineup(client, lineup, payload.genres);
  const djIds = await resolveLineupDjIds(client, lineup);
  await syncEventDjs(client, eventId, djIds);

  const { error: statusError } = await client
    .from('draft_events')
    .update({ status: 'published', updated_at: new Date().toISOString() })
    .eq('id', draft.id);

  if (statusError) throw new Error(formatPostgrestError(statusError));

  return { eventId, djs };
}
