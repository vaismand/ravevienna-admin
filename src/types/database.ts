export type ReviewStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'passed'
  | 'published';

/** @deprecated Use ReviewStatus */
export type DraftEventStatus = ReviewStatus;

export interface Profile {
  id: string;
  role: string;
  email?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface Venue {
  id: string;
  name: string;
  address?: string | null;
  city?: string | null;
  created_at?: string;
}

export interface EventSource {
  id: string;
  name: string;
  slug?: string | null;
  url?: string | null;
  created_at?: string;
}

export interface DraftEvent {
  id: string;
  source_id: string | null;
  venue_id: string | null;
  title: string;
  event_date: string | null;
  start_time: string | null;
  price: number | string | null;
  sold_out: boolean;
  genres: string[] | null;
  description: string | null;
  /** Nullable bilingual copy. Legacy `description` stays beside these. */
  description_de?: string | null;
  description_en?: string | null;
  lineup: string[] | null;
  ticket_url: string | null;
  ticketswap_url?: string | null;
  image_url: string | null;
  external_url: string | null;
  external_id: string | null;
  /** Absent until the price-phase migration runs. `checker` or `manual`. */
  price_tier?: string | null;
  price_checked_at?: string | null;
  price_source?: string | null;
  status: ReviewStatus;
  confidence: number | null;
  raw_data: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface Event {
  id?: string;
  source_id: string | null;
  venue_id: string | null;
  title: string;
  event_date: string | null;
  start_time: string | null;
  price: number | string | null;
  sold_out?: boolean;
  genres: string[] | null;
  description: string | null;
  /** Nullable bilingual copy. Legacy `description` stays beside these. */
  description_de?: string | null;
  description_en?: string | null;
  lineup?: string[] | null;
  ticket_url: string | null;
  ticketswap_url?: string | null;
  image_url: string | null;
  external_url: string | null;
  external_id: string | null;
  draft_event_id?: string | null;
  /** Absent until the price-phase migration runs. `checker` or `manual`. */
  price_tier?: string | null;
  price_checked_at?: string | null;
  price_source?: string | null;
  /** Manual Tonight pin. Absent until the is_promoted migration runs. */
  is_promoted?: boolean;
  created_at?: string;
  updated_at?: string;
}

/** Language the admin wrote in. Not a database column. */
export type DescriptionSourceLang = 'de' | 'en';

export interface DraftEventFormData {
  title: string;
  venue_id: string | null;
  event_date: string;
  start_time: string;
  price: string;
  sold_out: boolean;
  genres: string[];
  /** Legacy description. Kept on save when it already has text. */
  description: string;
  description_de: string;
  description_en: string;
  description_source_lang: DescriptionSourceLang | null;
  lineup: string;
  image_url: string;
  ticket_url: string;
  ticketswap_url: string;
  external_url: string;
  /** Written to the published events row, never to draft_events. */
  is_promoted: boolean;
}

export interface DraftEventFilters {
  status: ReviewStatus | 'all';
  venueId: string;
  genre: string;
  sourceId: string;
  search: string;
  promoted: 'all' | 'promoted' | 'not';
}

export interface EventSubmission {
  id: string;
  user_id: string | null;
  title: string;
  venue_name: string | null;
  event_date: string | null;
  start_time: string | null;
  genres: string[] | null;
  event_url: string | null;
  description: string | null;
  contact: string | null;
  status: ReviewStatus;
  created_at: string;
}

export interface EventSubmissionFormData {
  title: string;
  venue_name: string;
  event_date: string;
  start_time: string;
  genres: string[];
  event_url: string;
  description: string;
  lineup: string;
  contact: string;
  /** Written to the published events row, never to event_submissions. */
  is_promoted: boolean;
}

export interface SubmissionFilters {
  venueName: string;
  genre: string;
  search: string;
  promoted: 'all' | 'promoted' | 'not';
}

export type ReferenceMaps = {
  venues: Map<string, Venue>;
  sources: Map<string, EventSource>;
};

export interface Dj {
  id: string;
  name: string;
  slug: string;
  bio?: string | null;
  genres: string[];
  instagram_url?: string | null;
  soundcloud_url?: string | null;
  spotify_url?: string | null;
  website_url?: string | null;
  image_url?: string | null;
  city?: string | null;
  country?: string | null;
  /** Set when an admin saves a city or country. Absent until that column exists. */
  location_locked?: boolean;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface EventDj {
  id: string;
  event_id: string;
  dj_id: string;
  position: number;
  created_at?: string;
}

export interface DjFormData {
  name: string;
  slug: string;
  bio: string;
  genres: string[];
  instagram_url: string;
  soundcloud_url: string;
  spotify_url: string;
  website_url: string;
  image_url: string;
  city: string;
  country: string;
  is_active: boolean;
}

export interface DjFilters {
  search: string;
  active: 'all' | 'active' | 'inactive';
}
