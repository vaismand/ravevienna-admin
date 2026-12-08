import type { ShopId } from "./types.ts";

export function shopForUrl(ticketUrl: string): ShopId | "unknown" {
  let host: string;
  try {
    host = new URL(ticketUrl).hostname.toLowerCase();
  } catch {
    return "unknown";
  }
  if (host === "ticket.io" || host.endsWith(".ticket.io")) return "ticket.io";
  if (host === "eventjet.at" || host.endsWith(".eventjet.at")) return "eventjet";
  if (host === "tickethead.io" || host.endsWith(".tickethead.io")) return "tickethead";
  if (host === "eventbrite.com" || host.endsWith(".eventbrite.com") || /(^|\.)eventbrite\.[a-z.]+$/.test(host)) {
    return "eventbrite";
  }
  if (host === "oeticket.com" || host.endsWith(".oeticket.com") || host === "oeticket.at" || host.endsWith(".oeticket.at")) {
    return "oeticket";
  }
  return "unknown";
}

/** Eventbrite event ids are the long number at the end of `/e/...-tickets-<id>`. */
export function eventbriteEventId(ticketUrl: string): string | null {
  const match = ticketUrl.match(/tickets-(\d{6,})\b/i) ?? ticketUrl.match(/\/e\/(\d{6,})\b/);
  return match?.[1] ?? null;
}

/**
 * Public availability for one event. `available_minimum_ticket_price` is the
 * cheapest ticket still on sale. The page's JSON-LD `lowPrice` can still be
 * a phase that has already sold out.
 */
export function eventbriteAvailabilityUrl(ticketUrl: string): string | null {
  const id = eventbriteEventId(ticketUrl);
  if (!id) return null;
  const url = new URL(ticketUrl);
  return `${url.origin}/api/v3/destination/events/${id}/?expand=ticket_availability,event_sales_status`;
}

export function isOeticketChallengePage(html: string): boolean {
  const head = html.slice(0, 5000);
  return (
    /<title>\s*Challenge Page/i.test(head) ||
    /access denied/i.test(head) ||
    /just a moment/i.test(head) ||
    head.includes("cf-browser-verification")
  );
}

/**
 * Venue home pages such as `https://sass.ticket.io/?hideHolder=1` list many
 * nights. They are not one event's ticket phase.
 */
export function isTicketIoIndex(ticketUrl: string): boolean {
  const url = new URL(ticketUrl);
  return url.pathname.split("/").filter(Boolean).length === 0;
}

export function ticketIoChallengeUrls(pageUrl: string): {
  challenge: string;
  verify: string;
} {
  const url = new URL(pageUrl);
  const slug = url.pathname.split("/").filter(Boolean)[0] ?? "";
  const base = `${url.origin}${slug ? `/${slug}` : ""}`;
  return {
    challenge: `${base}/altcha/challenge`,
    verify: `${base}/altcha/verify`,
  };
}

/** events.eventjet.at is a marketing page. The tiers live on shop.eventjet.at. */
export function findEventjetShopUrl(html: string): string | null {
  const decoded = html.replace(/&amp;/g, "&");
  const matches = decoded.match(/https?:\/\/shop\.eventjet\.at\/[^"'<\s]+/g) ?? [];
  const eventLink = matches.find((link) => /\/event\//.test(link));
  if (!eventLink) return null;
  try {
    const url = new URL(eventLink);
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function isTicketIoChallengePage(html: string): boolean {
  const head = html.slice(0, 6000);
  return (
    head.includes("altcha/challenge") ||
    /<title>\s*Security check/i.test(head) ||
    head.includes("x-waitio")
  );
}
