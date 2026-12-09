import type {
  DescriptionSourceLang,
  DraftEventFormData,
} from '../types/database';
import { ticketSwapUrlError } from './ticketswapUrl';

export const EMPTY_DRAFT_FORM: DraftEventFormData = {
  title: '',
  venue_id: null,
  event_date: '',
  start_time: '',
  price: '',
  sold_out: false,
  genres: [],
  description: '',
  description_de: '',
  description_en: '',
  description_source_lang: null,
  lineup: '',
  image_url: '',
  ticket_url: '',
  ticketswap_url: '',
  external_url: '',
  is_promoted: false,
};

/**
 * Which language field holds the original text.
 * A legacy description that matches one column records that column.
 * Otherwise the only filled column is the source. Both filled, with no match, stays unknown.
 */
export function inferDescriptionSourceLang(input: {
  description?: string | null;
  description_de?: string | null;
  description_en?: string | null;
}): DescriptionSourceLang | null {
  const legacy = (input.description ?? '').trim();
  const de = (input.description_de ?? '').trim();
  const en = (input.description_en ?? '').trim();
  if (de && legacy === de) return 'de';
  if (en && legacy === en) return 'en';
  if (de && !en) return 'de';
  if (en && !de) return 'en';
  return null;
}

/** Typing into one language field records it as the source while the other is empty. */
export function withDescriptionField(
  form: DraftEventFormData,
  lang: DescriptionSourceLang,
  value: string,
): DraftEventFormData {
  const next: DraftEventFormData = {
    ...form,
    description_de: lang === 'de' ? value : form.description_de,
    description_en: lang === 'en' ? value : form.description_en,
  };
  const de = next.description_de.trim();
  const en = next.description_en.trim();
  if (de && !en) next.description_source_lang = 'de';
  else if (en && !de) next.description_source_lang = 'en';
  else if (!de && !en) next.description_source_lang = null;
  return next;
}

/** Columns written on save. `description_source_lang` is not a database column. */
export function descriptionColumnsForSave(data: DraftEventFormData): {
  description: string | null;
  description_de: string | null;
  description_en: string | null;
} {
  return {
    description: legacyDescriptionForSave(data),
    description_de: data.description_de.trim() || null,
    description_en: data.description_en.trim() || null,
  };
}

/**
 * Legacy `description` is left as-is when it has text.
 * An empty legacy value is filled from the source-language field:
 * the recorded source, or the only language that has text.
 * Both languages filled, with no recorded source, does not pick one.
 */
export function legacyDescriptionForSave(data: DraftEventFormData): string | null {
  const existing = data.description.trim();
  if (existing) return existing;
  const de = data.description_de.trim();
  const en = data.description_en.trim();
  if (data.description_source_lang === 'de' && de) return de;
  if (data.description_source_lang === 'en' && en) return en;
  if (de && !en) return de;
  if (en && !de) return en;
  return null;
}

export function validateDraftForm(
  data: DraftEventFormData,
  options?: { requireSource?: boolean; sourceId?: string },
): string | null {
  if (!data.title.trim()) return 'Title is required.';
  if (options?.requireSource && !options.sourceId) {
    return 'Source is required for manual events (needed when publishing).';
  }
  return ticketSwapUrlError(data.ticketswap_url);
}
