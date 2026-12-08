import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseGrelleDateFromTitle } from "./eventYear.ts";

describe("Grelle Forelle dates", () => {
  const october2026 = new Date(2026, 9, 1);

  it("uses the next occurrence instead of a hardcoded year", () => {
    assert.equal(parseGrelleDateFromTitle("02/10 Purradox w/ Øtta", october2026), "2026-10-02");
    assert.equal(parseGrelleDateFromTitle("24/10 RAM", october2026), "2026-10-24");
    assert.equal(parseGrelleDateFromTitle("10/02 Dagny", october2026), "2027-02-10");
    assert.equal(parseGrelleDateFromTitle("03/03 Boondawg", october2026), "2027-03-03");
    assert.equal(
      parseGrelleDateFromTitle("05/01 Something", new Date(2026, 11, 20)),
      "2027-01-05",
    );
  });

  it("keeps a date that is only slightly in the past, including across New Year", () => {
    assert.equal(
      parseGrelleDateFromTitle("31/12 NYE", new Date(2027, 0, 3)),
      "2026-12-31",
    );
    assert.equal(
      parseGrelleDateFromTitle("31/12 NYE", new Date(2027, 0, 20)),
      "2027-12-31",
    );
    assert.equal(parseGrelleDateFromTitle("16/10/2028 Explicit", october2026), "2028-10-16");
    assert.equal(parseGrelleDateFromTitle("31/02 Impossible", october2026), null);
    assert.equal(parseGrelleDateFromTitle("No date here", october2026), null);
  });
});
