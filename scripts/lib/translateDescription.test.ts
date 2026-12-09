import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FunctionsHttpError } from "@supabase/supabase-js";

import {
  TRANSLATE_EMPTY_MESSAGE,
  TRANSLATE_FORBIDDEN_MESSAGE,
  TRANSLATE_QUOTA_MESSAGE,
  TRANSLATE_RATE_LIMIT_MESSAGE,
  formatTranslateError,
  readTranslateFailure,
  translateDescriptionText,
} from "../../src/lib/translateDescription.ts";

describe("translate edge function errors", () => {
  it("shows a quota error for HTTP 456 and for a quota message", () => {
    assert.equal(
      formatTranslateError({ status: 456, body: {}, fallback: "Edge Function returned a non-2xx status code" }),
      TRANSLATE_QUOTA_MESSAGE,
    );
    assert.equal(
      formatTranslateError({
        status: 500,
        body: { message: "Quota exceeded" },
        fallback: "failed",
      }),
      TRANSLATE_QUOTA_MESSAGE,
    );
    assert.equal(
      formatTranslateError({ status: 429, body: { message: "slow down" }, fallback: "failed" }),
      TRANSLATE_RATE_LIMIT_MESSAGE,
    );
    assert.equal(
      formatTranslateError({ status: 403, body: { error: "admin only" }, fallback: "failed" }),
      TRANSLATE_FORBIDDEN_MESSAGE,
    );
  });

  it("reads a FunctionsHttpError body and does not apply a failed translation", async () => {
    const error = new FunctionsHttpError(
      new Response(JSON.stringify({ message: "Quota exceeded" }), {
        status: 456,
        headers: { "content-type": "application/json" },
      }),
    );
    const failure = await readTranslateFailure(error);
    assert.equal(failure.status, 456);
    assert.equal(formatTranslateError(failure), TRANSLATE_QUOTA_MESSAGE);

    await assert.rejects(
      () =>
        translateDescriptionText({
          text: "Nacht",
          sourceLang: "de",
          targetLang: "en",
          invoke: async () => ({ data: null, error }),
        }),
      (err: unknown) => err instanceof Error && err.message === TRANSLATE_QUOTA_MESSAGE,
    );
  });

  it("returns the translated text from a successful invoke", async () => {
    const text = await translateDescriptionText({
      text: "Nacht",
      sourceLang: "de",
      targetLang: "en",
      invoke: async (body) => {
        assert.equal(body.sourceLang, "de");
        assert.equal(body.targetLang, "en");
        return { data: { text: "Night", detectedSourceLang: "DE" }, error: null };
      },
    });
    assert.equal(text, "Night");
  });

  it("rejects an empty translation", async () => {
    await assert.rejects(
      () =>
        translateDescriptionText({
          text: "Nacht",
          sourceLang: "de",
          targetLang: "en",
          invoke: async () => ({ data: { text: "   " }, error: null }),
        }),
      (err: unknown) => err instanceof Error && err.message === TRANSLATE_EMPTY_MESSAGE,
    );
  });
});
