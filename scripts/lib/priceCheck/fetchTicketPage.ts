import { createHash } from "node:crypto";

import { RequestPacer } from "../responseCache.ts";
import { parseShopHtml } from "./parseShop.ts";
import {
  eventbriteAvailabilityUrl,
  findEventjetShopUrl,
  isOeticketChallengePage,
  isTicketIoChallengePage,
  shopForUrl,
  ticketIoChallengeUrls,
} from "./shops.ts";

export const TICKET_PAGE_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const TIMEOUT_MS = 20_000;
const MAX_ALTCHA_NUMBER = 2_000_000;
const MAX_HTML_CHARS = 2_000_000;

export type AltchaChallenge = {
  algorithm: string;
  challenge: string;
  salt: string;
  maxnumber: number;
  signature: string;
};

export function solveAltchaChallenge(input: AltchaChallenge): {
  number: number;
  payload: string;
} {
  if (input.algorithm !== "SHA-256") {
    throw new Error(`Unsupported ticket.io check algorithm ${input.algorithm}`);
  }
  if (
    !Number.isInteger(input.maxnumber) ||
    input.maxnumber < 0 ||
    input.maxnumber > MAX_ALTCHA_NUMBER
  ) {
    throw new Error("Ticket.io security check is larger than this checker will solve");
  }

  let number = -1;
  for (let n = 0; n <= input.maxnumber; n += 1) {
    const hash = createHash("sha256").update(`${input.salt}${n}`).digest("hex");
    if (hash === input.challenge) {
      number = n;
      break;
    }
  }
  if (number < 0) {
    throw new Error("Ticket.io security check had no solution");
  }

  const payload = Buffer.from(
    JSON.stringify({
      algorithm: input.algorithm,
      challenge: input.challenge,
      number,
      salt: input.salt,
      signature: input.signature,
    }),
  ).toString("base64");
  return { number, payload };
}

type FetchLike = typeof fetch;

export type FetchedTicketPage = {
  html: string;
  finalUrl: string;
};

function pageHeaders(cookie: string): Record<string, string> {
  return {
    "User-Agent": TICKET_PAGE_USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,de;q=0.8",
    ...(cookie ? { Cookie: cookie } : {}),
  };
}

function readSetCookies(headers: Headers): string[] {
  const extended = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof extended.getSetCookie === "function") {
    return extended.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookies(existing: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  const store = (pair: string) => {
    const trimmed = pair.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return;
    jar.set(trimmed.slice(0, eq), trimmed);
  };
  for (const part of existing.split(";")) store(part);
  for (const raw of setCookies) store(raw.split(";")[0] ?? "");
  return [...jar.values()].join("; ");
}

async function requestText(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
): Promise<{ status: number; html: string; headers: Headers; finalUrl: string }> {
  const response = await fetchImpl(url, {
    ...init,
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const html = (await response.text()).slice(0, MAX_HTML_CHARS);
  return {
    status: response.status,
    html,
    headers: response.headers,
    finalUrl: response.url || url,
  };
}

async function requestTextRetry(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
  pacer: RequestPacer | null,
): Promise<{ status: number; html: string; headers: Headers; finalUrl: string }> {
  const once = async () => {
    if (pacer) await pacer.wait();
    return requestText(url, init, fetchImpl);
  };
  try {
    const first = await once();
    if (first.status < 500 && first.status !== 429) return first;
  } catch {
    // One retry below.
  }
  return once();
}

async function clearTicketIoChallenge(
  pageUrl: string,
  fetchImpl: FetchLike,
  pacer: RequestPacer | null,
): Promise<{ html: string; finalUrl: string }> {
  const urls = ticketIoChallengeUrls(pageUrl);
  const challengeResponse = await requestTextRetry(
    urls.challenge,
    { headers: { ...pageHeaders(""), Accept: "application/json" } },
    fetchImpl,
    pacer,
  );
  if (challengeResponse.status >= 400) {
    throw new Error(`Ticket.io security check failed (HTTP ${challengeResponse.status})`);
  }
  let challenge: AltchaChallenge;
  try {
    challenge = JSON.parse(challengeResponse.html) as AltchaChallenge;
  } catch {
    throw new Error("Ticket.io security check did not return a challenge");
  }
  const solved = solveAltchaChallenge(challenge);
  let cookie = mergeCookies("", readSetCookies(challengeResponse.headers));
  const verify = await requestTextRetry(
    urls.verify,
    {
      method: "POST",
      headers: {
        ...pageHeaders(cookie),
        Accept: "application/json",
        "Content-Type": "application/json",
        Origin: new URL(pageUrl).origin,
        Referer: pageUrl,
      },
      body: JSON.stringify({ payload: solved.payload }),
    },
    fetchImpl,
    pacer,
  );
  const accepted =
    verify.html.includes('"success":true') || verify.html.includes('"success": true');
  if (verify.status >= 400 || !accepted) {
    throw new Error(`Ticket.io security check was rejected (HTTP ${verify.status})`);
  }
  cookie = mergeCookies(cookie, readSetCookies(verify.headers));
  const page = await requestTextRetry(
    pageUrl,
    { headers: pageHeaders(cookie) },
    fetchImpl,
    pacer,
  );
  if (page.status >= 400) {
    throw new Error(`HTTP ${page.status} for ${pageUrl}`);
  }
  if (isTicketIoChallengePage(page.html)) {
    throw new Error("Ticket.io security check did not clear");
  }
  return { html: page.html, finalUrl: page.finalUrl };
}

export async function fetchTicketPage(
  ticketUrl: string,
  options: {
    fetchImpl?: FetchLike;
    pacer?: RequestPacer | null;
  } = {},
): Promise<FetchedTicketPage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const pacer = options.pacer === undefined ? new RequestPacer(400) : options.pacer;
  const shop = shopForUrl(ticketUrl);
  if (shop === "unknown") {
    throw new Error("Unknown ticket shop");
  }

  if (shop === "eventbrite") {
    const availabilityUrl = eventbriteAvailabilityUrl(ticketUrl);
    if (!availabilityUrl) {
      throw new Error("Eventbrite URL has no event id, so the price was not guessed.");
    }
    const availability = await requestTextRetry(
      availabilityUrl,
      { headers: { ...pageHeaders(""), Accept: "application/json" } },
      fetchImpl,
      pacer,
    );
    if (availability.status < 400 && availability.html.includes("ticket_availability")) {
      return { html: availability.html, finalUrl: availabilityUrl };
    }
  }

  const first = await requestTextRetry(
    ticketUrl,
    { headers: pageHeaders("") },
    fetchImpl,
    pacer,
  );
  if (first.status >= 400) {
    throw new Error(`HTTP ${first.status} for ${ticketUrl}`);
  }

  let html = first.html;
  let finalUrl = first.finalUrl;
  if (shop === "ticket.io" && isTicketIoChallengePage(html)) {
    const cleared = await clearTicketIoChallenge(ticketUrl, fetchImpl, pacer);
    html = cleared.html;
    finalUrl = cleared.finalUrl;
  }

  if (shop === "oeticket" && isOeticketChallengePage(html)) {
    throw new Error("oeticket did not return a ticket page (bot check or access denied).");
  }

  if (shop === "eventjet" && !parseShopHtml("eventjet", html).parsed) {
    const shopUrl = findEventjetShopUrl(html);
    if (shopUrl && shopUrl !== ticketUrl) {
      const followed = await requestTextRetry(
        shopUrl,
        { headers: pageHeaders("") },
        fetchImpl,
        pacer,
      );
      if (followed.status >= 400) {
        throw new Error(`HTTP ${followed.status} for ${shopUrl}`);
      }
      html = followed.html;
      finalUrl = shopUrl;
    }
  }

  return { html, finalUrl };
}
