import type { DraftEventFormData } from '../types/database';

/**
 * A person saving a different price, including clearing it, marks the row
 * `price_source = manual`. The price checker does not overwrite that, and it
 * does not overwrite a filled price whose source is still null.
 * The column is optional until the price-phase migration has been applied.
 */

export function parseAdminPrice(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/[^\d.,-]/g, '').replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function storedPrice(value: number | string | null | undefined): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return parseAdminPrice(value);
}

function sameCents(left: number | null, right: number | null): boolean {
  if (left == null || right == null) return left === right;
  return Math.round(left * 100) === Math.round(right * 100);
}

/** True when the form price is not the price already stored. */
export function adminPriceChanged(
  current: number | string | null | undefined,
  formPrice: string,
): boolean {
  return !sameCents(storedPrice(current), parseAdminPrice(formPrice));
}

export function isMissingPriceSourceColumn(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  const record = error as {
    message?: unknown;
    details?: unknown;
    hint?: unknown;
    code?: unknown;
  };
  const code = typeof record.code === 'string' ? record.code : '';
  const message = [record.message, record.details, record.hint]
    .filter((part): part is string => typeof part === 'string')
    .join(' ');

  if (!/price_source/i.test(message)) return false;
  return (
    code === 'PGRST204' ||
    code === '42703' ||
    /schema cache|does not exist|could not find/i.test(message)
  );
}

/** Fields mirrored onto the live event. Price is included only when it changed. */
export function linkedEventPricePatch(
  data: DraftEventFormData,
  priceChanged: boolean,
): Record<string, unknown> {
  return {
    sold_out: data.sold_out === true,
    ticketswap_url: data.ticketswap_url.trim() || null,
    updated_at: new Date().toISOString(),
    ...(priceChanged
      ? { price: parseAdminPrice(data.price), price_source: 'manual' as const }
      : {}),
  };
}

export function withoutPriceSource<T extends object>(
  row: T,
): Omit<T, 'price_source'> {
  if (!('price_source' in row)) return row;
  const copy: Record<string, unknown> = { ...row };
  delete copy.price_source;
  return copy as Omit<T, 'price_source'>;
}
