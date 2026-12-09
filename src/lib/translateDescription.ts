import type { DescriptionSourceLang, DraftEventFormData } from '../types/database';

export const TRANSLATE_QUOTA_MESSAGE =
  'Translation quota is used up. The empty field was not changed. Fill it in by hand, or try again after the quota resets.';

export const TRANSLATE_FORBIDDEN_MESSAGE =
  'Translation was refused. Sign in as an admin and try again.';

export const TRANSLATE_RATE_LIMIT_MESSAGE =
  'Translation is temporarily unavailable because too many requests were sent. The empty field was not changed. Try again in a minute.';

export const TRANSLATE_EMPTY_MESSAGE =
  'Translation came back empty. The field was not changed.';

export const TRANSLATE_BOTH_FILLED_MESSAGE =
  'Both languages are filled. Translation only fills an empty field, so nothing was changed.';

export const TRANSLATE_BOTH_EMPTY_MESSAGE =
  'Enter a German or English description first.';

export const TRANSLATE_TARGET_FILLED_MESSAGE =
  'That field already has text, so the translation was not applied.';

type TranslateBody = {
  text: string;
  sourceLang: DescriptionSourceLang;
  targetLang: DescriptionSourceLang;
};

type TranslateInvoke = (
  body: TranslateBody,
) => Promise<{ data: unknown; error: unknown }>;

export type TranslateFailure = {
  status: number | null;
  body: unknown;
  fallback: string;
};

export type TranslationRequest =
  | {
      ok: true;
      sourceLang: DescriptionSourceLang;
      targetLang: DescriptionSourceLang;
      text: string;
    }
  | { ok: false; message: string };

/** Translate fills the empty language from the other one, and never replaces text. */
export function translationTarget(
  descriptionDe: string,
  descriptionEn: string,
): TranslationRequest {
  const de = descriptionDe.trim();
  const en = descriptionEn.trim();
  if (!de && !en) return { ok: false, message: TRANSLATE_BOTH_EMPTY_MESSAGE };
  if (de && en) return { ok: false, message: TRANSLATE_BOTH_FILLED_MESSAGE };
  if (de) return { ok: true, sourceLang: 'de', targetLang: 'en', text: de };
  return { ok: true, sourceLang: 'en', targetLang: 'de', text: en };
}

/**
 * Apply a translation only when the target field is still empty.
 * The filled field is recorded as the source language for the legacy column.
 */
export function applyTranslation(
  form: DraftEventFormData,
  sourceLang: DescriptionSourceLang,
  targetLang: DescriptionSourceLang,
  translated: string,
): { form: DraftEventFormData } | { error: string } {
  const trimmed = translated.trim();
  if (!trimmed) return { error: TRANSLATE_EMPTY_MESSAGE };
  const current = targetLang === 'de' ? form.description_de : form.description_en;
  if (current.trim()) return { error: TRANSLATE_TARGET_FILLED_MESSAGE };
  return {
    form: {
      ...form,
      ...(targetLang === 'de'
        ? { description_de: trimmed }
        : { description_en: trimmed }),
      description_source_lang: sourceLang,
    },
  };
}

function bodyToText(body: unknown): string {
  if (typeof body === 'string') return body.trim();
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  return [record.error, record.message, record.code]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .map((part) => part.trim())
    .join(' ');
}

export function formatTranslateError(failure: TranslateFailure): string {
  const status = failure.status;
  const bodyText = bodyToText(failure.body);
  const fallback = failure.fallback.trim() || 'Could not translate.';
  const haystack = `${bodyText} ${fallback}`;
  if (status === 456 || /quota|character limit/i.test(haystack)) {
    return TRANSLATE_QUOTA_MESSAGE;
  }
  if (status === 429) return TRANSLATE_RATE_LIMIT_MESSAGE;
  if (status === 401 || status === 403) return TRANSLATE_FORBIDDEN_MESSAGE;
  const detail = bodyText || fallback;
  return detail.startsWith('Could not translate')
    ? detail
    : `Could not translate. ${detail}`;
}

async function readResponseBody(response: Response): Promise<unknown> {
  try {
    return await response.clone().json();
  } catch {
    try {
      return await response.clone().text();
    } catch {
      return null;
    }
  }
}

export async function readTranslateFailure(error: unknown): Promise<TranslateFailure> {
  const fallback = error instanceof Error && error.message.trim()
    ? error.message
    : 'Could not translate.';

  const context =
    error && typeof error === 'object' && 'context' in error
      ? (error as { context?: unknown }).context
      : null;

  if (context instanceof Response) {
    return {
      status: context.status,
      body: await readResponseBody(context),
      fallback,
    };
  }

  const status =
    context &&
    typeof context === 'object' &&
    typeof (context as { status?: unknown }).status === 'number'
      ? (context as { status: number }).status
      : null;

  return { status, body: context, fallback };
}

async function defaultInvoke(body: TranslateBody): Promise<{ data: unknown; error: unknown }> {
  const { supabase } = await import('./supabase');
  return supabase.functions.invoke('translate', { body });
}

/**
 * Admin-only Edge Function. `sourceLang` is the field the admin filled.
 * The function returns `{ text, detectedSourceLang }`.
 */
export async function translateDescriptionText(
  input: TranslateBody & { invoke?: TranslateInvoke },
): Promise<string> {
  const invoke = input.invoke ?? defaultInvoke;
  const { data, error } = await invoke({
    text: input.text,
    sourceLang: input.sourceLang,
    targetLang: input.targetLang,
  });

  if (error) {
    throw new Error(formatTranslateError(await readTranslateFailure(error)));
  }

  const record =
    data && typeof data === 'object'
      ? (data as { text?: unknown; error?: unknown; message?: unknown })
      : null;

  if (record && (record.error != null || record.message != null) && typeof record.text !== 'string') {
    throw new Error(
      formatTranslateError({
        status: null,
        body: record,
        fallback: 'Could not translate.',
      }),
    );
  }

  if (!record || typeof record.text !== 'string' || !record.text.trim()) {
    throw new Error(TRANSLATE_EMPTY_MESSAGE);
  }

  return record.text;
}
