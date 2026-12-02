import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deckText, extractDeck, PptxError, tooLittleText } from "../supabase/functions/_shared/pptx.ts";

const file = new Uint8Array(readFileSync(new URL("./fixtures/session.pptx", import.meta.url)));

describe("pptx text", () => {
  it("reads slides in presentation order, with titles, tables and notes, skipping hidden slides", async () => {
    const deck = await extractDeck(file);
    expect(deck.title).toBe("Session 7: Instrumental variables");
    expect(deck.slides.map((s) => s.title)).toEqual([
      "Session 7: Instrumental variables",
      "For next class",
      "Why OLS fails",
      "Two-stage least squares",
    ]);
    expect(deck.slides.map((s) => s.number)).toEqual([1, 2, 3, 4]);
    expect(deck.slides[0].text).toBe("Econometrics · Prof. García");
    expect(deck.slides[1].text).toBe("Read Wooldridge ch. 15 <before Thursday>");
    expect(deck.slides[2].text).toBe("Endogeneity: Cov(x, u) ≠ 0\nOmitted variables & measurement error");
    expect(deck.slides[2].notes).toBe("Remind them of the wage–education example.");
    expect(deck.slides[3].text).toBe("Stage\nRegress\n1\nx on z");
    expect(tooLittleText(deck)).toBe(false);
  });

  it("formats the deck for the AI and cuts it to length", async () => {
    const deck = await extractDeck(file);
    const text = deckText(deck);
    expect(text).toContain("--- Slide 3: Why OLS fails\nEndogeneity");
    expect(text).toContain("Speaker notes: Remind them");
    const short = deckText(deck, 120);
    expect(short.length).toBeLessThan(200);
    expect(short).toContain("cut for length");
  });

  it("rejects files that aren't .pptx", async () => {
    await expect(extractDeck(new TextEncoder().encode("not a zip at all"))).rejects.toBeInstanceOf(PptxError);
  });

  it("flags decks with almost no text", () => {
    expect(tooLittleText({ title: "", slides: [{ number: 1, title: "Pics", text: "", notes: "" }] })).toBe(true);
  });
});
