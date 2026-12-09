import {
  isMissingPriceSourceColumn,
  linkedEventPricePatch,
  parseAdminPrice,
  withoutPriceSource,
} from './priceSource';
import { withSoldOutManual } from './soldOutManual';
import {
  TICKETSWAP_URL_MANUAL_KEY,
  withTicketSwapManual,
} from './ticketswapManual';
import { supabase } from './supabase';
import { mergeLineupDjResults } from './draftApproveMessages';
import {
  ensureDjsFromDraftLineups,
  ensureDjsFromLineup,
  type EnsureLineupDjsResult,
  type LineupDjContext,
} from './ensureLineupDjs';
import { descriptionColumnsForSave } from './draftEventForm';
import { parseLineupText } from './lineup';
import { publishDraftRecord } from './publishDraft';
import { formatPostgrestError } from './supabaseErrors';
import type {
  DraftEvent,
  DraftEventFormData,
  ReviewStatus,
} from '../types/database';

function parsePrice(value: string): number | null {
  return parseAdminPrice(value);
}

export function formDataToUpdatePayload(data: DraftEventFormData) {
  // is_promoted is not a draft column. The editor writes it on events only.
  return {
    title: data.title.trim(),
    venue_id: data.venue_id || null,
    event_date: data.event_date || null,
    start_time: data.start_time || null,
    price: parsePrice(data.price),
    sold_out: data.sold_out === true,
    genres: data.genres.length > 0 ? data.genres : null,
    ...descriptionColumnsForSave(data),
    lineup: parseLineupText(data.lineup),
    image_url: data.image_url.trim() || null,
    ticket_url: data.ticket_url.trim() || null,
    ticketswap_url: data.ticketswap_url.trim() || null,
    external_url: data.external_url.trim() || null,
    updated_at: new Date().toISOString(),
  };
}

export function resolveManualSourceId(
  sources: { id: string; name: string; slug?: string | null }[],
  preferredId?: string,
): string | null {
  if (preferredId) return preferredId;
  const manual = sources.find(
    (s) =>
      s.slug?.toLowerCase() === 'manual' ||
      s.name.toLowerCase() === 'manual' ||
      s.name.toLowerCase().includes('manual'),
  );
  return manual?.id ?? sources[0]?.id ?? null;
}

export async function createDraftEvent(
  data: DraftEventFormData,
  sourceId: string,
  initialStatus: ReviewStatus = 'pending',
): Promise<{ event: DraftEvent; djs: EnsureLineupDjsResult | null }> {
  const externalId = `manual-${crypto.randomUUID()}`;

  const insertRow = {
    ...formDataToUpdatePayload(data),
    source_id: sourceId,
    external_id: externalId,
    status: initialStatus,
    confidence: 1,
    ...(parsePrice(data.price) != null ? { price_source: 'manual' as const } : {}),
    raw_data: {
      manual: true,
      created_at: new Date().toISOString(),
      ...(data.sold_out ? { sold_out_manual: true } : {}),
      ...(data.ticketswap_url.trim()
        ? { [TICKETSWAP_URL_MANUAL_KEY]: true }
        : {}),
    },
  };

  let { data: row, error } = await supabase
    .from('draft_events')
    .insert(insertRow)
    .select('*')
    .single();

  if (error && isMissingPriceSourceColumn(error)) {
    const retry = await supabase
      .from('draft_events')
      .insert(withoutPriceSource(insertRow))
      .select('*')
      .single();
    row = retry.data;
    error = retry.error;
  }

  if (error) throw new Error(formatPostgrestError(error));

  let djs: EnsureLineupDjsResult | null = null;
  if (initialStatus === 'approved') {
    djs = await ensureDjsFromLineup(parseLineupText(data.lineup), data.genres);
  }

  return { event: row as DraftEvent, djs };
}

export async function saveDraftEvent(
  id: string,
  data: DraftEventFormData,
  options?: {
    sourceId?: string | null;
    externalId?: string | null;
    rawData?: Record<string, unknown> | null;
    soldOutChanged?: boolean;
    ticketswapChanged?: boolean;
    priceChanged?: boolean;
  },
): Promise<void> {
  const payload: Record<string, unknown> = formDataToUpdatePayload(data);
  if (options?.priceChanged) payload.price_source = 'manual';
  if (options?.soldOutChanged || options?.ticketswapChanged) {
    let raw = options.rawData ?? {};
    if (options.soldOutChanged) raw = withSoldOutManual(raw);
    if (options.ticketswapChanged) raw = withTicketSwapManual(raw);
    payload.raw_data = raw;
  }

  const { error } = await supabase
    .from('draft_events')
    .update(payload)
    .eq('id', id);

  if (error) {
    if (!isMissingPriceSourceColumn(error)) {
      throw new Error(formatPostgrestError(error));
    }
    const { error: retryError } = await supabase
      .from('draft_events')
      .update(withoutPriceSource(payload))
      .eq('id', id);
    if (retryError) throw new Error(formatPostgrestError(retryError));
  }

  if (!options?.sourceId || !options.externalId) return;

  const eventPatch = linkedEventPricePatch(data, options.priceChanged === true);
  const { error: eventError } = await supabase
    .from('events')
    .update(eventPatch)
    .eq('source_id', options.sourceId)
    .eq('external_id', options.externalId);

  if (!eventError) return;
  if (!isMissingPriceSourceColumn(eventError)) {
    throw new Error(formatPostgrestError(eventError));
  }
  const { error: retryError } = await supabase
    .from('events')
    .update(withoutPriceSource(eventPatch))
    .eq('source_id', options.sourceId)
    .eq('external_id', options.externalId);
  if (retryError) throw new Error(formatPostgrestError(retryError));
}

export async function updateDraftStatus(
  id: string,
  status: ReviewStatus,
  lineupContext?: LineupDjContext,
): Promise<EnsureLineupDjsResult | null> {
  const { error } = await supabase
    .from('draft_events')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', id);

  if (error) throw new Error(formatPostgrestError(error));

  if (status !== 'approved') return null;

  if (lineupContext?.lineup) {
    return ensureDjsFromLineup(lineupContext.lineup, lineupContext.eventGenres);
  }

  return ensureDjsFromDraftLineups([id]);
}

/** Publish one draft with the shared event, DJ, and event_djs writer. */
export async function publishDraftEvent(
  draft: DraftEvent,
): Promise<{ eventId: string; djs: EnsureLineupDjsResult }> {
  return publishDraftRecord(supabase, draft);
}

export async function bulkUpdateStatus(
  ids: string[],
  status: ReviewStatus,
): Promise<EnsureLineupDjsResult | null> {
  const { error } = await supabase
    .from('draft_events')
    .update({ status, updated_at: new Date().toISOString() })
    .in('id', ids);

  if (error) throw new Error(formatPostgrestError(error));

  if (status !== 'approved') return null;
  return ensureDjsFromDraftLineups(ids);
}

/** Permanently remove drafts from draft_events (scraper can re-insert them later). */
export async function bulkDeleteDraftEvents(ids: string[]): Promise<void> {
  if (ids.length === 0) return;

  const { error } = await supabase.from('draft_events').delete().in('id', ids);

  if (error) throw new Error(formatPostgrestError(error));
}

export async function bulkPublish(
  drafts: DraftEvent[],
): Promise<{ succeeded: number; failed: string[]; djs: EnsureLineupDjsResult }> {
  const failed: string[] = [];
  let succeeded = 0;
  const djResults: EnsureLineupDjsResult[] = [];

  for (const draft of drafts) {
    try {
      const { djs } = await publishDraftEvent(draft);
      djResults.push(djs);
      succeeded++;
    } catch (err) {
      failed.push(
        `${draft.title}: ${err instanceof Error ? err.message : 'Unknown error'}`,
      );
    }
  }

  return {
    succeeded,
    failed,
    djs: mergeLineupDjResults(djResults),
  };
}
