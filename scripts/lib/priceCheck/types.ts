export type ShopId = "ticket.io" | "eventjet" | "tickethead" | "eventbrite" | "oeticket";

export type TierState = "on_sale" | "sold_out" | "waiting";

export type ShopTier = {
  name: string | null;
  price: number | null;
  state: TierState;
};

/** Cheapest tier still on sale, plus whether every tier is sold out. */
export type ShopReading = {
  shop: ShopId;
  tiers: ShopTier[];
  price: number | null;
  tierName: string | null;
  allSoldOut: boolean;
  parsed: boolean;
};

export type PricePhaseColumns = {
  priceTier: boolean;
  priceCheckedAt: boolean;
  priceSource: boolean;
};

export type EventPriceRow = {
  id: string;
  title: string;
  event_date: string | null;
  price: number | string | null;
  sold_out: boolean | null;
  ticket_url: string | null;
  draft_event_id?: string | null;
  price_tier?: string | null;
  price_checked_at?: string | null;
  price_source?: string | null;
  updated_at?: string | null;
};

export type Ownership = "empty" | "checker" | "manual";

export type PriceWrite = {
  price?: number;
  price_tier?: string | null;
  price_checked_at?: string;
  price_source?: "checker";
  sold_out?: true;
  updated_at: string;
};

export type ReportStatus =
  | "update"
  | "protected"
  | "unchanged"
  | "skipped"
  | "error"
  | "no_sale";

export type PriceCheckRow = {
  id: string;
  title: string;
  eventDate: string | null;
  ticketUrl: string;
  shop: ShopId | "unknown" | null;
  currentPrice: number | null;
  currentTier: string | null;
  currentSoldOut: boolean;
  detectedPrice: number | null;
  tierName: string | null;
  allSoldOut: boolean;
  ownership: Ownership | null;
  status: ReportStatus;
  proposed: {
    price: number | null;
    priceTier: string | null;
    soldOut: true | null;
  } | null;
  note: string;
  draftEventId: string | null;
  write: PriceWrite | null;
};

export type PriceCheckReport = {
  dryRun: boolean;
  generatedAt: string;
  columns: PricePhaseColumns;
  summary: {
    scanned: number;
    update: number;
    protected: number;
    unchanged: number;
    skipped: number;
    error: number;
    noSale: number;
    soldOut: number;
    written: number;
  };
  rows: PriceCheckRow[];
};
