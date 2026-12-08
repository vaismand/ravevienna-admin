import {
  normalizeVsLineupEntry,
  stripLineupSetMarkers,
} from '../../scripts/lib/lineupArtists';

/**
 * Convert DB lineup array to textarea text (one row per line).
 * `[ROOM]` stage markers are real rows and must be kept.
 */
export function formatLineupArray(lineup: string[] | null | undefined): string {
  return (lineup ?? []).join('\n');
}

/**
 * Parse textarea text into a trimmed lineup array; empty input → [].
 * A line like `[MAINFLOOR]` is a stage marker, not something to drop.
 * `vs.` / `versus` become `vs` inside the row. `X vs Y` stays one row,
 * the same way `X b2b Y` and `X f2f Y` stay one row. Live-set notes and
 * country tags come off the name. A row that is only "Live" stays.
 */
export function parseLineupText(text: string): string[] {
  return text
    .split('\n')
    .map((item) => normalizeVsLineupEntry(stripLineupSetMarkers(item)))
    .filter(Boolean);
}
