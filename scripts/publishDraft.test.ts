import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

import { slugFromName } from "../src/lib/djUtils.ts";
import { ensureDjsFromDraftLineups } from "../src/lib/lineupDjEnsure.ts";
import {
  genresJsonToTextArray,
  lineupToTextArray,
  normalizeEventPrice,
  buildPublishedEventPayload,
  publishDraftRecord,
} from "../src/lib/publishDraft.ts";
import { prepareLineupForDjImport } from "./lib/lineupArtists.ts";
import type { DraftEvent } from "../src/types/database.ts";

type Row = Record<string, unknown>;

type Filter =
  | { op: "eq"; column: string; value: unknown }
  | { op: "ilike"; column: string; pattern: string }
  | { op: "or"; raw: string }
  | { op: "in"; column: string; values: unknown[] };

function unescapeLike(pattern: string): string {
  return pattern.replace(/\\([%_\\])/g, "$1");
}

function ilikeEquals(value: string, pattern: string): boolean {
  return value.toLowerCase() === unescapeLike(pattern).toLowerCase();
}

function sqlLike(value: string, pattern: string): boolean {
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/%/g, ".*")
    .replace(/_/g, ".");
  return new RegExp(`^${source}$`).test(value);
}

function matchOr(row: Row, raw: string): boolean {
  return raw.split(",").some((clause) => {
    const eq = clause.match(/^(\w+)\.eq\.(.*)$/);
    if (eq) return String(row[eq[1]] ?? "") === eq[2];
    const like = clause.match(/^(\w+)\.like\.(.*)$/);
    if (like) return sqlLike(String(row[like[1]] ?? ""), like[2]);
    return false;
  });
}

class Query {
  private filters: Filter[] = [];
  private action: "select" | "insert" | "update" | "delete" = "select";
  private payload: Row | Row[] | null = null;
  private limitN: number | null = null;
  private orderBy: { column: string; ascending: boolean } | null = null;

  constructor(
    private readonly table: string,
    private readonly db: Map<string, Row[]>,
  ) {}

  select(): this {
    return this;
  }

  insert(payload: Row | Row[]): this {
    this.action = "insert";
    this.payload = payload;
    return this;
  }

  update(payload: Row): this {
    this.action = "update";
    this.payload = payload;
    return this;
  }

  delete(): this {
    this.action = "delete";
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ op: "eq", column, value });
    return this;
  }

  ilike(column: string, pattern: string): this {
    this.filters.push({ op: "ilike", column, pattern });
    return this;
  }

  or(raw: string): this {
    this.filters.push({ op: "or", raw });
    return this;
  }

  limit(count: number): this {
    this.limitN = count;
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orderBy = { column, ascending: options?.ascending !== false };
    return this;
  }

  in(column: string, values: unknown[]): this {
    this.filters.push({ op: "in", column, values });
    return this;
  }

  maybeSingle(): Promise<{ data: Row | null; error: null }> {
    return this.execute("maybe");
  }

  single(): Promise<{ data: Row | null; error: null }> {
    return this.execute("single");
  }

  then<TResult1 = { data: unknown; error: null }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: unknown; error: null }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute("many").then(onfulfilled, onrejected);
  }

  private tableRows(): Row[] {
    const rows = this.db.get(this.table);
    if (rows) return rows;
    const created: Row[] = [];
    this.db.set(this.table, created);
    return created;
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (filter.op === "eq") return row[filter.column] === filter.value;
      if (filter.op === "ilike") {
        return ilikeEquals(String(row[filter.column] ?? ""), filter.pattern);
      }
      if (filter.op === "in") {
        return filter.values.some((value) => value === row[filter.column]);
      }
      if (filter.op === "or") return matchOr(row, filter.raw);
      return false;
    });
  }

  private matchedRows(): Row[] {
    let matched = this.tableRows().filter((row) => this.matches(row));
    if (this.orderBy) {
      const { column, ascending } = this.orderBy;
      matched = [...matched].sort((a, b) => {
        const av = Number(a[column] ?? 0);
        const bv = Number(b[column] ?? 0);
        return ascending ? av - bv : bv - av;
      });
    }
    if (this.limitN != null) matched = matched.slice(0, this.limitN);
    return matched;
  }

  private async execute(
    mode: "many" | "maybe" | "single",
  ): Promise<{ data: unknown; error: null }> {
    const tableRows = this.tableRows();

    if (this.action === "insert") {
      const incoming = Array.isArray(this.payload)
        ? this.payload
        : [this.payload ?? {}];
      const inserted = incoming.map((row) => ({
        ...row,
        id: typeof row.id === "string" ? row.id : crypto.randomUUID(),
      }));
      tableRows.push(...inserted);
      if (mode === "many") return { data: null, error: null };
      return { data: inserted[0] ?? null, error: null };
    }

    const matched = this.matchedRows();

    if (this.action === "update") {
      for (const row of matched) Object.assign(row, this.payload);
      return { data: null, error: null };
    }

    if (this.action === "delete") {
      const remove = new Set(matched);
      this.db.set(
        this.table,
        tableRows.filter((row) => !remove.has(row)),
      );
      return { data: null, error: null };
    }

    if (mode === "many") {
      return { data: matched.map((row) => ({ ...row })), error: null };
    }

    return { data: matched[0] ? { ...matched[0] } : null, error: null };
  }
}

function createDb() {
  const db = new Map<string, Row[]>();
  const client = {
    from(table: string) {
      return new Query(table, db);
    },
  };
  return { db, client: client as unknown as SupabaseClient };
}

function draft(overrides: Partial<DraftEvent> = {}): DraftEvent {
  return {
    id: "draft-1",
    source_id: "source-1",
    venue_id: "venue-1",
    title: "Bass Cave",
    event_date: "2026-10-02",
    start_time: "23:00",
    price: "15",
    sold_out: false,
    genres: ["Techno", "Electronic"],
    description: "Night",
    lineup: ["Alice", "Bob", "Alice"],
    ticket_url: null,
    image_url: null,
    external_url: "https://example.com/event",
    external_id: "ext-1",
    status: "approved",
    confidence: 1,
    raw_data: null,
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function rows(db: Map<string, Row[]>, table: string): Row[] {
  return db.get(table) ?? [];
}

function linkedNames(db: Map<string, Row[]>): string[] {
  const nameById = new Map(rows(db, "djs").map((row) => [row.id, row.name]));
  return rows(db, "event_djs").map((row) => String(nameById.get(row.dj_id)));
}

describe("publish payload conversion", () => {
  it("copies jsonb genre arrays into text[] values without remapping", () => {
    assert.deepEqual(genresJsonToTextArray(["Techno", "Electronic", "Schranz"]), [
      "Techno",
      "Electronic",
      "Schranz",
    ]);
    assert.deepEqual(genresJsonToTextArray('["House","DnB"]'), ["House", "DnB"]);
    assert.deepEqual(genresJsonToTextArray(null), []);
    assert.deepEqual(genresJsonToTextArray(["  ", "Tek"]), ["Tek"]);
  });

  it("keeps one plain DJ name per lineup entry", () => {
    assert.deepEqual(lineupToTextArray([" Amelie Lens ", "", "FJAAK"]), [
      "Amelie Lens",
      "FJAAK",
    ]);
    assert.deepEqual(lineupToTextArray('["A","B"]'), ["A", "B"]);
  });

  it("rewrites vs. and versus to vs without splitting the row or a b2b", () => {
    assert.deepEqual(
      lineupToTextArray([
        "HARDCLIP vs. Brandy",
        "Alpha VERSUS Beta versus Gamma",
        "Rantom b2b SODA",
        "VSNS",
      ]),
      [
        "HARDCLIP vs Brandy",
        "Alpha vs Beta vs Gamma",
        "Rantom b2b SODA",
        "VSNS",
      ],
    );
  });

  it("keeps [room] stage markers in the stored lineup", () => {
    assert.deepEqual(
      lineupToTextArray([
        "[MAINFLOOR]",
        "Altinbas",
        "Rantom b2b SODA",
        "[KITCHEN hosted by LuvAffair]",
      ]),
      [
        "[MAINFLOOR]",
        "Altinbas",
        "Rantom b2b SODA",
        "[KITCHEN hosted by LuvAffair]",
      ],
    );
  });

  it("normalizes numeric and string prices", () => {
    assert.equal(normalizeEventPrice(12.5), 12.5);
    assert.equal(normalizeEventPrice("€15,00"), 15);
    assert.equal(normalizeEventPrice(""), null);
    assert.equal(normalizeEventPrice(null), null);
  });
});

describe("publishDraftRecord", () => {
  it("writes the event, missing DJs, and lineup links in order", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);

    const { eventId, djs } = await publishDraftRecord(client, draft());

    const events = rows(db, "events");
    assert.equal(events.length, 1);
    assert.equal(events[0]?.id, eventId);
    assert.equal(events[0]?.draft_event_id, "draft-1");
    assert.equal(events[0]?.price, 15);
    assert.equal(events[0]?.sold_out, false);
    assert.equal(events[0]?.ticketswap_url, null);
    assert.deepEqual(events[0]?.genres, ["Techno", "Electronic"]);
    assert.deepEqual(events[0]?.lineup, ["Alice", "Bob", "Alice"]);

    const djsTable = rows(db, "djs");
    assert.deepEqual(
      djsTable.map((row) => row.name),
      ["Alice", "Bob"],
    );
    assert.equal(djsTable.every((row) => row.is_active === false), true);
    assert.equal(
      djsTable.every((row) => row.city === null && row.country === null),
      true,
    );
    assert.deepEqual(djs.created, ["Alice", "Bob"]);

    const links = rows(db, "event_djs");
    const nameById = new Map(djsTable.map((row) => [row.id, row.name]));
    assert.deepEqual(
      links.map((row) => ({
        name: nameById.get(row.dj_id),
        position: row.position,
      })),
      [
        { name: "Alice", position: 0 },
        { name: "Bob", position: 1 },
      ],
    );

    assert.equal(rows(db, "draft_events")[0]?.status, "published");
  });

  it("copies sold_out from the draft onto the published event", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);

    await publishDraftRecord(client, draft({ sold_out: true }));
    assert.equal(rows(db, "events")[0]?.sold_out, true);

    await publishDraftRecord(
      client,
      draft({ sold_out: false, status: "published" }),
    );
    assert.equal(rows(db, "events")[0]?.sold_out, false);
    assert.equal(rows(db, "events").length, 1);
  });

  it("copies ticketswap_url from the draft onto the published event", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    const url = "https://www.ticketswap.at/club-tickets/paradies-garten";

    await publishDraftRecord(
      client,
      draft({ ticketswap_url: url }),
    );
    assert.equal(rows(db, "events")[0]?.ticketswap_url, url);

    await publishDraftRecord(
      client,
      draft({ ticketswap_url: null, status: "published" }),
    );
    assert.equal(rows(db, "events")[0]?.ticketswap_url, null);
  });

  it("does not set or clear is_promoted when publishing again", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    db.set("events", [
      {
        id: "event-kept",
        source_id: "source-1",
        external_id: "ext-1",
        is_promoted: true,
        sold_out: true,
      },
    ]);

    const payload = buildPublishedEventPayload(draft());
    assert.equal("is_promoted" in payload, false);

    await publishDraftRecord(client, draft({ status: "published", sold_out: false }));

    assert.equal(rows(db, "events").length, 1);
    assert.equal(rows(db, "events")[0]?.id, "event-kept");
    assert.equal(rows(db, "events")[0]?.is_promoted, true);
    assert.equal(rows(db, "events")[0]?.sold_out, false);
  });

  it("copies language columns and does not blank ones that exist only on the live event", async () => {
    const copied = buildPublishedEventPayload(
      draft({ description_de: " Nacht ", description_en: "Night in English" }),
    );
    assert.equal(copied.description, "Night");
    assert.equal(copied.description_de, "Nacht");
    assert.equal(copied.description_en, "Night in English");
    assert.equal("is_promoted" in copied, false);

    const omitted = buildPublishedEventPayload(
      draft({ description_de: null, description_en: "   " }),
    );
    assert.equal("description_de" in omitted, false);
    assert.equal("description_en" in omitted, false);
    assert.equal(omitted.description, "Night");

    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    db.set("events", [
      {
        id: "event-kept",
        source_id: "source-1",
        external_id: "ext-1",
        description_de: "Nur live",
        description_en: "Live only",
        is_promoted: true,
      },
    ]);

    await publishDraftRecord(
      client,
      draft({ description_de: null, description_en: null, status: "published" }),
    );
    assert.equal(rows(db, "events")[0]?.description_de, "Nur live");
    assert.equal(rows(db, "events")[0]?.description_en, "Live only");
    assert.equal(rows(db, "events")[0]?.is_promoted, true);

    await publishDraftRecord(
      client,
      draft({ description_de: "Neu", description_en: null, status: "published" }),
    );
    assert.equal(rows(db, "events")[0]?.description_de, "Neu");
    assert.equal(rows(db, "events")[0]?.description_en, "Live only");
    assert.equal(rows(db, "events")[0]?.is_promoted, true);
  });

  it("re-publishes without duplicating DJs or event_djs", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    const source = draft();

    await publishDraftRecord(client, source);
    const firstLinks = rows(db, "event_djs").map((row) => row.id);

    const again = await publishDraftRecord(client, {
      ...source,
      status: "published",
    });

    assert.equal(rows(db, "events").length, 1);
    assert.equal(rows(db, "djs").length, 2);
    assert.deepEqual(again.djs.created, []);
    assert.deepEqual(
      rows(db, "event_djs").map((row) => row.id),
      firstLinks,
    );
  });

  it("replaces lineup links when the lineup changes", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    const source = draft();

    await publishDraftRecord(client, source);
    await publishDraftRecord(client, {
      ...source,
      lineup: ["Bob"],
    });

    const djsTable = rows(db, "djs");
    const nameById = new Map(djsTable.map((row) => [row.id, row.name]));
    assert.equal(djsTable.length, 2);
    assert.deepEqual(
      rows(db, "event_djs").map((row) => nameById.get(row.dj_id)),
      ["Bob"],
    );
    assert.deepEqual(rows(db, "events")[0]?.lineup, ["Bob"]);
  });

  it("does not write rows when the draft cannot be published", async () => {
    const { db, client } = createDb();
    await assert.rejects(
      () => publishDraftRecord(client, draft({ source_id: null })),
      /source_id and external_id/,
    );
    assert.equal(rows(db, "events").length, 0);
    assert.equal(rows(db, "event_djs").length, 0);
  });

  it("links each side of a vs set and does not create a combined DJ", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);

    await publishDraftRecord(
      client,
      draft({
        title: "DLQNT vs Pamina",
        lineup: [
          "DLQNT vs Pamina",
          "HARDCLIP vs. Brandy",
          "Jayback VS Delex",
          "Alpha versus Beta",
          "VSNS",
          "Elvs",
        ],
      }),
    );

    const names = [
      "DLQNT",
      "Pamina",
      "HARDCLIP",
      "Brandy",
      "Jayback",
      "Delex",
      "Alpha",
      "Beta",
      "VSNS",
      "Elvs",
    ];
    assert.equal(rows(db, "events")[0]?.title, "DLQNT vs Pamina");
    assert.deepEqual(rows(db, "events")[0]?.lineup, [
      "DLQNT vs Pamina",
      "HARDCLIP vs Brandy",
      "Jayback vs Delex",
      "Alpha vs Beta",
      "VSNS",
      "Elvs",
    ]);
    assert.deepEqual(
      rows(db, "djs").map((row) => row.name),
      names,
    );
    assert.deepEqual(linkedNames(db), names);
    assert.equal(
      rows(db, "djs").some((row) => /\svs\.?\s|\sversus\s/i.test(String(row.name))),
      false,
    );
  });

  it("links both DJs in a b2b set and skips floor labels", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);

    await publishDraftRecord(
      client,
      draft({
        lineup: [
          "[MAINFLOOR]",
          "Annakonda B2B Stendhal Syndrome",
          "KITCHEN Hosted By Bassbussi",
        ],
      }),
    );

    assert.deepEqual(
      rows(db, "djs").map((row) => row.name),
      ["Annakonda", "Stendhal Syndrome"],
    );
    assert.deepEqual(linkedNames(db), ["Annakonda", "Stendhal Syndrome"]);
    assert.deepEqual(rows(db, "events")[0]?.lineup, [
      "[MAINFLOOR]",
      "Annakonda B2B Stendhal Syndrome",
      "KITCHEN Hosted By Bassbussi",
    ]);
  });

  it("links every member of a b2b or vs chain and keeps the billing string", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);

    await publishDraftRecord(
      client,
      draft({
        lineup: [
          "Alpha b2b Beta b2b Gamma",
          "DLQNT versus Pamina vs. Brandy",
          "Left vs Right b2b Third",
        ],
      }),
    );

    const names = [
      "Alpha",
      "Beta",
      "Gamma",
      "DLQNT",
      "Pamina",
      "Brandy",
      "Left",
      "Right",
      "Third",
    ];
    assert.deepEqual(rows(db, "events")[0]?.lineup, [
      "Alpha b2b Beta b2b Gamma",
      "DLQNT vs Pamina vs Brandy",
      "Left vs Right b2b Third",
    ]);
    assert.deepEqual(
      rows(db, "djs").map((row) => row.name),
      names,
    );
    assert.deepEqual(linkedNames(db), names);
  });

  it("keeps existing event_djs when the lineup resolves no DJs", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    const source = draft({ lineup: ["Alice"] });

    await publishDraftRecord(client, source);
    const kept = rows(db, "event_djs").map((row) => row.id);

    await publishDraftRecord(client, {
      ...source,
      lineup: ["[MAINFLOOR]"],
    });

    assert.deepEqual(
      rows(db, "event_djs").map((row) => row.id),
      kept,
    );
    assert.deepEqual(linkedNames(db), ["Alice"]);
  });

  it("matches KØ:LAB to an existing kolab DJ", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    db.set("djs", [{ id: "dj-kolab", name: "KOLAB", slug: "kolab" }]);

    const result = await publishDraftRecord(
      client,
      draft({ lineup: ["KØ:LAB"] }),
    );

    assert.deepEqual(result.djs.created, []);
    assert.equal(rows(db, "djs").length, 1);
    assert.deepEqual(
      rows(db, "event_djs").map((row) => row.dj_id),
      ["dj-kolab"],
    );
  });

  it("matches Amélie to an existing Amelie DJ", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    db.set("djs", [{ id: "dj-amelie", name: "Amelie", slug: "amelie" }]);

    const result = await publishDraftRecord(
      client,
      draft({ lineup: ["Amélie"] }),
    );

    assert.deepEqual(result.djs.created, []);
    assert.equal(rows(db, "djs").length, 1);
    assert.deepEqual(
      rows(db, "event_djs").map((row) => row.dj_id),
      ["dj-amelie"],
    );
  });

  it("does not attach a name to a different DJ that owns the slug", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [{ id: "draft-1", status: "approved" }]);
    db.set("djs", [
      { id: "dj-other", name: "Not Amelie", slug: "amelie" },
      { id: "dj-amelie", name: "Amélie", slug: "amelie-2" },
    ]);

    const result = await publishDraftRecord(
      client,
      draft({ lineup: ["Amelie"] }),
    );

    assert.deepEqual(result.djs.created, []);
    assert.equal(rows(db, "djs").length, 2);
    assert.deepEqual(
      rows(db, "event_djs").map((row) => row.dj_id),
      ["dj-amelie"],
    );
  });
});

describe("lineup names and slugs", () => {
  it("splits collaborations and drops floor labels", () => {
    assert.deepEqual(
      prepareLineupForDjImport([
        "[MAINFLOOR]",
        "Annakonda B2B Stendhal Syndrome",
        "AKOV F2F MANTA",
        "Left vs Right",
        "Alpha & Beta",
        "KITCHEN Hosted By Bassbussi",
      ]),
      [
        "Annakonda",
        "Stendhal Syndrome",
        "AKOV",
        "MANTA",
        "Left",
        "Right",
        "Alpha",
        "Beta",
      ],
    );
  });

  it("folds Ø, Æ, ß, and diacritics into the slug", () => {
    assert.equal(slugFromName("KØ:LAB"), "kolab");
    assert.equal(slugFromName("Kølab"), "kolab");
    assert.equal(slugFromName("KOLAB"), "kolab");
    assert.equal(slugFromName("Amélie"), "amelie");
    assert.equal(slugFromName("Amelie"), "amelie");
    assert.equal(slugFromName("Æon"), "aeon");
    assert.equal(slugFromName("Straße"), "strasse");
    assert.equal(slugFromName("Ø"), "o");
  });
});

describe("in-memory client in()", () => {
  it("splits vs pairs when draft approval creates DJs", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [
      {
        id: "d1",
        lineup: ["DLQNT vs Pamina", "HARDCLIP versus Brandy", "VSNS"],
        genres: ["Techno"],
      },
    ]);

    const result = await ensureDjsFromDraftLineups(client, ["d1"]);

    assert.deepEqual(result.created, [
      "DLQNT",
      "Pamina",
      "HARDCLIP",
      "Brandy",
      "VSNS",
    ]);
    assert.deepEqual(
      rows(db, "djs").map((row) => row.name),
      ["DLQNT", "Pamina", "HARDCLIP", "Brandy", "VSNS"],
    );
  });

  it("imports DJs only from the requested draft ids", async () => {
    const { db, client } = createDb();
    db.set("draft_events", [
      { id: "d1", lineup: ["Only One"], genres: ["Techno"] },
      { id: "d2", lineup: ["Should Skip"], genres: ["House"] },
    ]);

    const result = await ensureDjsFromDraftLineups(client, ["d1"]);

    assert.deepEqual(result.created, ["Only One"]);
    assert.deepEqual(
      rows(db, "djs").map((row) => row.name),
      ["Only One"],
    );
    assert.equal(rows(db, "djs")[0]?.city, null);
    assert.equal(rows(db, "djs")[0]?.country, null);
  });
});
