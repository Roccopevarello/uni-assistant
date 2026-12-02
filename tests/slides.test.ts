import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectFormat, extractSlides } from "../supabase/functions/_shared/slides.ts";
import { PptxError } from "../supabase/functions/_shared/pptx.ts";

const load = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const TITLES = ["Session 7: Instrumental variables", "For next class", "Why OLS fails", "Two-stage least squares"];

describe("every slide format", () => {
  it("tells formats apart by their bytes, not their names", () => {
    expect(detectFormat(load("session.pptx"))).toBe("pptx");
    expect(detectFormat(load("session.ppt"))).toBe("ppt");
    expect(detectFormat(load("session.pdf"))).toBe("pdf");
    expect(detectFormat(new TextEncoder().encode("hello"))).toBeNull();
  });

  it("reads old .ppt files: titles, text, tables and notes, without hidden slides", async () => {
    const { format, deck, notSlides } = await extractSlides(load("session.ppt"));
    expect(format).toBe("ppt");
    expect(notSlides).toBeNull();
    expect(deck.slides.map((s) => s.title)).toEqual(TITLES);
    expect(deck.slides[0].text).toBe("Econometrics · Prof. García");
    expect(deck.slides[2].text).toBe("Endogeneity: Cov(x, u) ≠ 0\nOmitted variables & measurement error");
    expect(deck.slides[2].notes).toBe("Remind them of the wage–education example.");
    expect(deck.slides[3].text).toBe("Stage\nRegress\n1\nx on z");
  });

  it("reads slides saved as PDF, one slide per page", async () => {
    const { format, deck, notSlides } = await extractSlides(load("session.pdf"));
    expect(format).toBe("pdf");
    expect(notSlides).toBeNull();
    expect(deck.slides.map((s) => s.title)).toEqual(TITLES);
    expect(deck.slides[2].text).toContain("Endogeneity: Cov(x, u) ≠ 0");
  });

  it("flags portrait PDFs (readings, syllabi) as not slides", async () => {
    const { deck, notSlides } = await extractSlides(load("reading.pdf"));
    expect(notSlides).toMatch(/reading/);
    expect(deck.slides).toHaveLength(2);
  });

  it("refuses other files", async () => {
    await expect(extractSlides(new TextEncoder().encode("just text"))).rejects.toBeInstanceOf(PptxError);
  });
});
