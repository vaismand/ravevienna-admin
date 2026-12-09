import { useEffect, useRef, useState } from 'react';
import type { DraftEventFormData, EventSource, Venue } from '../../types/database';
import { withDescriptionField } from '../../lib/draftEventForm';
import { isTicketSwapUrl, ticketSwapUrlError } from '../../lib/ticketswapUrl';
import {
  applyTranslation,
  translateDescriptionText,
  translationTarget,
} from '../../lib/translateDescription';
import { GenreMultiSelect } from '../GenreMultiSelect/GenreMultiSelect';
import { PromotedControl } from '../PromotedControl/PromotedControl';
import styles from './DraftEventFormFields.module.css';

interface DraftEventFormFieldsProps {
  form: DraftEventFormData;
  onChange: (form: DraftEventFormData) => void;
  venues: Venue[];
  sources?: EventSource[];
  sourceId?: string;
  onSourceChange?: (sourceId: string) => void;
  showPromoted?: boolean;
  promotedDisabled?: boolean;
  promotedHint?: string;
}

export function DraftEventFormFields({
  form,
  onChange,
  venues,
  sources,
  sourceId,
  onSourceChange,
  showPromoted = false,
  promotedDisabled = false,
  promotedHint,
}: DraftEventFormFieldsProps) {
  const update = <K extends keyof DraftEventFormData>(
    key: K,
    value: DraftEventFormData[K],
  ) => {
    onChange({ ...form, [key]: value });
  };
  const ticketswapError = ticketSwapUrlError(form.ticketswap_url);
  const ticketswapHref = isTicketSwapUrl(form.ticketswap_url)
    ? form.ticketswap_url.trim()
    : null;
  const formRef = useRef(form);
  useEffect(() => {
    formRef.current = form;
  }, [form]);
  const [translating, setTranslating] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);

  const handleTranslate = async () => {
    setTranslateError(null);
    const request = translationTarget(
      formRef.current.description_de,
      formRef.current.description_en,
    );
    if (!request.ok) {
      setTranslateError(request.message);
      return;
    }

    setTranslating(true);
    try {
      const translated = await translateDescriptionText({
        text: request.text,
        sourceLang: request.sourceLang,
        targetLang: request.targetLang,
      });
      const applied = applyTranslation(
        formRef.current,
        request.sourceLang,
        request.targetLang,
        translated,
      );
      if ('error' in applied) {
        setTranslateError(applied.error);
        return;
      }
      onChange(applied.form);
    } catch (err) {
      setTranslateError(err instanceof Error ? err.message : 'Could not translate.');
    } finally {
      setTranslating(false);
    }
  };

  return (
    <div className={styles.form}>
      {sources && onSourceChange && (
        <label className={styles.field}>
          <span className={styles.label}>Source</span>
          <select
            className={styles.input}
            value={sourceId ?? ''}
            onChange={(e) => onSourceChange(e.target.value)}
            required
          >
            <option value="">— Select source —</option>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <span className={styles.hint}>
            Use a &quot;Manual&quot; source if you have one, or any source for
            publishing.
          </span>
        </label>
      )}

      <label className={styles.field}>
        <span className={styles.label}>Title *</span>
        <input
          className={styles.input}
          value={form.title}
          onChange={(e) => update('title', e.target.value)}
          required
        />
      </label>

      <label className={styles.field}>
        <span className={styles.label}>Venue</span>
        <select
          className={styles.input}
          value={form.venue_id ?? ''}
          onChange={(e) => update('venue_id', e.target.value || null)}
        >
          <option value="">— Select venue —</option>
          {venues.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </label>

      <div className={styles.row}>
        <label className={styles.field}>
          <span className={styles.label}>Event date</span>
          <input
            type="date"
            className={styles.input}
            value={form.event_date}
            onChange={(e) => update('event_date', e.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Start time</span>
          <input
            type="time"
            className={styles.input}
            value={form.start_time}
            onChange={(e) => update('start_time', e.target.value)}
          />
        </label>
      </div>

      <label className={styles.field}>
        <span className={styles.label}>Price</span>
        <input
          className={styles.input}
          value={form.price}
          onChange={(e) => update('price', e.target.value)}
          placeholder="e.g. 15 or Free"
        />
      </label>

      <label className={styles.toggleRow}>
        <input
          type="checkbox"
          checked={form.sold_out}
          onChange={(e) => update('sold_out', e.target.checked)}
        />
        <span>Sold out</span>
      </label>

      {showPromoted && (
        <PromotedControl
          checked={form.is_promoted}
          disabled={promotedDisabled}
          hint={promotedHint}
          ariaLabel="Promoted"
          onChange={(checked) => update('is_promoted', checked)}
        />
      )}

      <div className={styles.field}>
        <span className={styles.label}>Genres</span>
        <GenreMultiSelect
          value={form.genres}
          onChange={(genres) => update('genres', genres)}
        />
      </div>

      <label className={styles.field}>
        <span className={styles.label}>Description (German)</span>
        <textarea
          className={`${styles.input} ${styles.textarea}`}
          rows={4}
          value={form.description_de}
          onChange={(e) => {
            setTranslateError(null);
            onChange(withDescriptionField(form, 'de', e.target.value));
          }}
        />
      </label>

      <label className={styles.field}>
        <span className={styles.label}>Description (English)</span>
        <textarea
          className={`${styles.input} ${styles.textarea}`}
          rows={4}
          value={form.description_en}
          onChange={(e) => {
            setTranslateError(null);
            onChange(withDescriptionField(form, 'en', e.target.value));
          }}
        />
      </label>

      <div className={styles.translateRow}>
        <button
          type="button"
          className={styles.translateBtn}
          onClick={() => void handleTranslate()}
          disabled={translating}
          aria-busy={translating}
        >
          {translating ? 'Translating…' : 'Translate'}
        </button>
        <span className={translateError ? styles.fieldError : styles.hint}>
          {translateError ??
            'Fills whichever language is empty, using the other one. Text that is already there is left as it is.'}
        </span>
      </div>

      <label className={styles.field}>
        <span className={styles.label}>Lineup</span>
        <textarea
          className={`${styles.input} ${styles.textarea}`}
          rows={4}
          value={form.lineup}
          onChange={(e) => update('lineup', e.target.value)}
          placeholder={
            'Heimlich Maneuver\nCoop Audio Crew\nJustus Kaya'
          }
        />
      </label>

      <label className={styles.field}>
        <span className={styles.label}>Image URL</span>
        <input
          className={styles.input}
          value={form.image_url}
          onChange={(e) => update('image_url', e.target.value)}
          placeholder="https://…"
        />
      </label>

      <label className={styles.field}>
        <span className={styles.label}>Ticket URL</span>
        <input
          className={styles.input}
          value={form.ticket_url}
          onChange={(e) => update('ticket_url', e.target.value)}
          placeholder="https://…"
        />
      </label>

      <div className={styles.field}>
        <span className={styles.label}>TicketSwap URL</span>
        <div className={styles.urlRow}>
          <input
            className={styles.input}
            type="url"
            inputMode="url"
            value={form.ticketswap_url}
            onChange={(e) => update('ticketswap_url', e.target.value)}
            placeholder="https://www.ticketswap.com/…"
            aria-invalid={ticketswapError ? true : undefined}
          />
          {form.ticketswap_url.trim() && (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={() => update('ticketswap_url', '')}
            >
              Clear
            </button>
          )}
        </div>
        {ticketswapHref && (
          <a
            className={styles.inlineLink}
            href={ticketswapHref}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open TicketSwap page
          </a>
        )}
        <span className={ticketswapError ? styles.fieldError : styles.hint}>
          {ticketswapError ??
            'Resale link for the app. Any ticketswap.com, ticketswap.at, or other TicketSwap locale. Clear and save to remove it.'}
        </span>
      </div>

      <label className={styles.field}>
        <span className={styles.label}>External URL</span>
        <input
          className={styles.input}
          value={form.external_url}
          onChange={(e) => update('external_url', e.target.value)}
          placeholder="https://…"
        />
      </label>
    </div>
  );
}
