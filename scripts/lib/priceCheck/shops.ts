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
  return "unknown";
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
