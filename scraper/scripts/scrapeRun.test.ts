import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatScrapeSummary, runSourcesIsolated } from "./scrapeRun.ts";

describe("per-source error isolation", () => {
  it("continues after a source throws and prints a summary", async () => {
    const invoked: string[] = [];
    const logs: string[] = [];
    const errors: string[] = [];

    const results = await runSourcesIsolated(
      ["Arena Wien", "Das Werk", "Flex", "Unknown"],
      async (name) => {
        invoked.push(name);
        if (name === "Das Werk") throw new Error("program page timed out");
        if (name === "Unknown") return { status: "skipped", eventCount: 0 };
        return { status: "ok", eventCount: name === "Flex" ? 2 : 1 };
      },
      {
        name: (name) => name,
        log: (line) => logs.push(line),
        errorLog: (line) => errors.push(line),
      },
    );

    assert.deepEqual(invoked, ["Arena Wien", "Das Werk", "Flex", "Unknown"]);
    assert.deepEqual(
      results.map((result) => [result.sourceName, result.status, result.eventCount]),
      [
        ["Arena Wien", "ok", 1],
        ["Das Werk", "failed", 0],
        ["Flex", "ok", 2],
        ["Unknown", "skipped", 0],
      ],
    );
    assert.equal(results[1]?.error, "program page timed out");
    assert.ok(errors.some((line) => line.includes("Das Werk")));

    const summary = logs.at(-1) ?? "";
    assert.match(summary, /Scrape summary: 2 ok, 1 failed, 1 skipped/);
    assert.match(summary, /FAILED\s+Das Werk — program page timed out/);
    assert.equal(summary, formatScrapeSummary(results));
  });

  it("isolates a failure while saving events and still runs the next source", async () => {
    const saved: string[] = [];

    const results = await runSourcesIsolated(
      ["Das Werk", "Flex"],
      async (name) => {
        if (name === "Das Werk") throw new Error("bad json");
        saved.push(name);
        return { eventCount: 1 };
      },
      {
        name: (name) => name,
        log: () => undefined,
        errorLog: () => undefined,
      },
    );

    assert.deepEqual(saved, ["Flex"]);
    assert.equal(results[0]?.status, "failed");
    assert.equal(results[1]?.status, "ok");
  });
});
