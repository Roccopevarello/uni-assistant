// Text from slides saved as PDF: one "slide" per page. Uses unpdf, a build of
// Mozilla's pdf.js that runs on servers (Deno, Node).
import { extractText, getDocumentProxy } from "unpdf";
import { PptxError, type Deck, type Slide } from "./pptx.ts";

const MAX_PAGES = 300;

export interface PdfDeck extends Deck {
  /** True when most pages are landscape, as slide decks are (readings and syllabi are portrait). */
  looksLikeSlides: boolean;
}

export async function extractPdf(data: Uint8Array): Promise<PdfDeck> {
  // pdf.js may take ownership of the buffer, so give it a copy.
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(data));
  } catch {
    throw new PptxError("That PDF couldn't be opened. It may be damaged or password-protected.");
  }
  const pages = Math.min(pdf.numPages, MAX_PAGES);
  let landscape = 0;
  for (let i = 1; i <= pages; i++) {
    const v = (await pdf.getPage(i)).getViewport({ scale: 1 });
    if (v.width > v.height) landscape++;
  }
  const { text } = await extractText(pdf, { mergePages: false });
  const slides: Slide[] = text.slice(0, pages).map((raw, i) => {
    const lines = raw.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
    // A slide's first line is usually its title.
    return { number: i + 1, title: lines[0] ?? "", text: lines.slice(1).join("\n"), notes: "" };
  });
  const info = (await pdf.getMetadata().catch(() => null))?.info as { Title?: string } | undefined;
  return {
    title: info?.Title?.trim() || slides.find((s) => s.title)?.title || "",
    slides,
    looksLikeSlides: pages > 0 && landscape / pages >= 0.6,
  };
}
