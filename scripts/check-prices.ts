/**
 * Check ticket-shop phases for upcoming published events.
 *
 * Dry-run is the default. It writes a JSON report and a markdown review.
 * `--apply` snapshots the current rows, writes rollback SQL, then updates
 * price, price_tier, price_checked_at, and price_source. sold_out is set
 * true only when every tier is sold out. It is never set back to false.
 *
 *   npm run prices:check
 *   npm run prices:check -- --limit 10
 *   npm run prices:check -- --url https://zuckerwatt.ticket.io/8EYfX8ZC/
 *   npm run prices:check -- --apply
 *   npm run prices:check -- --apply --within-days 7
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (.env.scripts), except
 * for `--url`, which only fetches that page. The keys are never printed.
 *
 * A price is written only when price_source is `checker`, or the price is
 * empty and price_source is not `manual`. Any other non-empty price is
 * treated as hand-set. Before the price_source column exists, the same rule
 * uses price_checked_at: a non-null price is hand-set unless that timestamp
 * is set. `--apply` refuses to write until the migration has been run.
 */

import { join } from "node:path";

import { runPriceCheck } from "./lib/priceCheck/run.ts";
import { fetchTicketPage } from "./lib/priceCheck/fetchTicketPage.ts";
import { parseShopHtml } from "./lib/priceCheck/parseShop.ts";
import { shopForUrl } from "./lib/priceCheck/shops.ts";

type CliOptions = {
  help: boolean;
  apply: boolean;
  limit: number | null;
  withinDays: number | null;
  ids: string[];
  urls: string[];
};

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    help: false,
    apply: false,
    limit: null,
    withinDays: null,
    ids: [],
    urls: [],
  };
  let sawDryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--dry-run") {
      sawDryRun = true;
    } else if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--limit") {
      const parsed = Number(argv[i + 1]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("--limit requires a positive integer");
      }
      options.limit = parsed;
      i += 1;
    } else if (arg === "--within-days") {
      const parsed = Number(argv[i + 1]);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error("--within-days requires a whole number of days (0 or more)");
      }
      options.withinDays = parsed;
      i += 1;
    } else if (arg === "--id") {
      const id = argv[i + 1]?.trim();
      if (!id) throw new Error("--id requires a value");
      options.ids.push(id);
      i += 1;
    } else if (arg === "--url") {
      const url = argv[i + 1]?.trim();
      if (!url) throw new Error("--url requires a value");
      options.urls.push(url);
      i += 1;
    } else if (arg?.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (options.apply && sawDryRun) {
    throw new Error("Use either --apply or --dry-run, not both");
  }
  if (options.apply && options.urls.length > 0) {
    throw new Error("--url only prints a reading. It does not write.");
  }
  return options;
}

function printHelp(): void {
  console.log(`Check ticket phases for upcoming events.

Usage:
  npm run prices:check
  npm run prices:check -- --dry-run --limit 10
  npm run prices:check -- --id <event-id>
  npm run prices:check -- --url https://exil.ticket.io/ZmV6yZRu/
  npm run prices:check -- --apply
  npm run prices:check -- --apply --within-days 7

--dry-run   Preview only (default). Writes scripts/output/price-check.json and .md
--apply     Snapshot rows, write rollback SQL, then update checker-owned prices
--limit N   Process at most N events
--within-days N
            Only events from today through N days ahead (Vienna). Ignored with --id.
--id        Only this event id. Repeat the flag to pass several. Includes past dates.
--url       Parse one ticket URL and print it. No database access.

Manual prices are not overwritten. See the README.
`);
}

async function printUrls(urls: string[]): Promise<void> {
  for (const url of urls) {
    const shop = shopForUrl(url);
    if (shop === "unknown") {
      console.log(`[skipped] ${url}: unknown shop`);
      continue;
    }
    const page = await fetchTicketPage(url);
    const reading = parseShopHtml(shop, page.html);
    console.log(
      `[${shop}] ${url}: ${reading.price ?? "none"}${reading.tierName ? ` (${reading.tierName})` : ""} soldOut=${reading.allSoldOut}`,
    );
  }
}

export async function runPriceCheckCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  if (options.urls.length > 0) {
    await printUrls(options.urls);
    return;
  }

  const outputDir = join(process.cwd(), "scripts/output");
  const report = await runPriceCheck({
    dryRun: !options.apply,
    limit: options.limit,
    withinDays: options.withinDays,
    ids: options.ids,
    outputDir,
  });

  console.log("\n--- Summary ---");
  console.log(`Scanned: ${report.summary.scanned}`);
  console.log(`Proposed updates: ${report.summary.update}`);
  console.log(`Protected: ${report.summary.protected}`);
  console.log(`Unchanged: ${report.summary.unchanged}`);
  console.log(`Nothing on sale: ${report.summary.noSale}`);
  console.log(`Skipped: ${report.summary.skipped}`);
  console.log(`Errors: ${report.summary.error}`);
  console.log(`Written: ${report.summary.written}`);
  console.log(`Report: ${join(outputDir, "price-check.md")}`);
  if (report.dryRun) console.log("Dry run: no database writes.");
}

export { parseArgs };

const invokedDirectly = process.argv[1]?.includes("check-prices");
if (invokedDirectly) {
  runPriceCheckCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  });
}
