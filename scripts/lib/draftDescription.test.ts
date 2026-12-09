import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  descriptionColumnsForSave,
  EMPTY_DRAFT_FORM,
  inferDescriptionSourceLang,
  legacyDescriptionForSave,
  withDescriptionField,
} from "../../src/lib/draftEventForm.ts";
import {
  applyTranslation,
  translationTarget,
} from "../../src/lib/translateDescription.ts";
import type { DraftEventFormData } from "../../src/types/database.ts";

function form(overrides: Partial<DraftEventFormData> = {}): DraftEventFormData {
  return { ...EMPTY_DRAFT_FORM, title: "Night", ...overrides };
}

describe("legacy description on save", () => {
  it("writes both language columns and leaves a filled legacy description unchanged", () => {
    const payload = descriptionColumnsForSave(
      form({
        description: " Keep me ",
        description_de: " Deutsch ",
        description_en: " English ",
        description_source_lang: "de",
      }),
    );

    assert.equal(payload.description, "Keep me");
    assert.equal(payload.description_de, "Deutsch");
    assert.equal(payload.description_en, "English");
    assert.equal("description_source_lang" in payload, false);
  });

  it("fills an empty legacy description from the source-language field", () => {
    assert.equal(
      legacyDescriptionForSave(
        form({
          description: "   ",
          description_de: "Deutsch",
          description_en: "English",
          description_source_lang: "de",
        }),
      ),
      "Deutsch",
    );
    assert.equal(
      legacyDescriptionForSave(
        form({
          description: "",
          description_de: "Deutsch",
          description_en: "English",
          description_source_lang: "en",
        }),
      ),
      "English",
    );
    assert.equal(
      legacyDescriptionForSave(
        form({ description_de: "", description_en: "Only English" }),
      ),
      "Only English",
    );
    assert.equal(
      legacyDescriptionForSave(
        form({
          description_de: "Deutsch",
          description_en: "English",
          description_source_lang: null,
        }),
      ),
      null,
    );
  });

  it("stores empty language fields as null", () => {
    const payload = descriptionColumnsForSave(form({ description_de: "  ", description_en: "" }));
    assert.equal(payload.description_de, null);
    assert.equal(payload.description_en, null);
    assert.equal(payload.description, null);
  });
});

describe("description source language", () => {
  it("records the only filled field, and a legacy description that matches a column", () => {
    assert.equal(inferDescriptionSourceLang({ description: "Deutsch", description_de: "Deutsch", description_en: "English" }), "de");
    assert.equal(inferDescriptionSourceLang({ description: "English", description_de: "Deutsch", description_en: "English" }), "en");
    assert.equal(inferDescriptionSourceLang({ description_de: "Deutsch" }), "de");
    assert.equal(inferDescriptionSourceLang({ description: "", description_de: "Deutsch", description_en: "English" }), null);

    const typed = withDescriptionField(form(), "de", "Deutsch");
    assert.equal(typed.description_source_lang, "de");
    const both = withDescriptionField(typed, "en", "English");
    assert.equal(both.description_source_lang, "de");
    assert.equal(both.description_en, "English");
  });
});

describe("translate button", () => {
  it("translates only into the empty field", () => {
    assert.deepEqual(translationTarget("", ""), {
      ok: false,
      message: "Enter a German or English description first.",
    });
    assert.equal(translationTarget("Deutsch", "English").ok, false);
    const intoEnglish = translationTarget("Deutsch", "  ");
    assert.deepEqual(intoEnglish, {
      ok: true,
      sourceLang: "de",
      targetLang: "en",
      text: "Deutsch",
    });

    const blocked = applyTranslation(form({ description_en: "Already" }), "de", "en", "Night");
    assert.deepEqual(blocked, {
      error: "That field already has text, so the translation was not applied.",
    });

    const applied = applyTranslation(form({ description_de: "Deutsch" }), "de", "en", " Night ");
    assert.ok("form" in applied);
    if ("form" in applied) {
      assert.equal(applied.form.description_de, "Deutsch");
      assert.equal(applied.form.description_en, "Night");
      assert.equal(applied.form.description_source_lang, "de");
    }
  });
});
