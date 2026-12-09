/**
 * Bilingual columns on draft_events and events.
 * The scraper fills these only when the stored value is empty.
 * They are not scraped from venue pages, and preferScraped does not apply.
 */
export type DescriptionLanguageColumns = {
  description_de: string | null;
  description_en: string | null;
};

export type DeepLTranslation = DescriptionLanguageColumns & {
  detectedSourceLang: string;
};
