// One entry point for every slide format a professor posts: .pptx, old .ppt and PDF.
import { extractPdf } from "./pdf.ts";
import { extractPpt, isCompoundFile } from "./ppt.ts";
import { extractDeck, MAX_PPTX_BYTES, PptxError, type Deck } from "./pptx.ts";

export type SlideFormat = "pptx" | "ppt" | "pdf";

/** File names the app looks for on Blackboard and accepts as uploads. */
export const SLIDE_FILE = /\.(pptx|ppt|pdf)$/i;

/** Tells the format from the file's first bytes, whatever its name says. */
export function detectFormat(data: Uint8Array): SlideFormat | null {
  if (data[0] === 0x50 && data[1] === 0x4b) return "pptx"; // zip: "PK"
  if (isCompoundFile(data)) return "ppt";
  const head = new TextDecoder("latin1").decode(data.subarray(0, 1024));
  if (head.includes("%PDF-")) return "pdf";
  return null;
}

export interface ExtractedSlides {
  format: SlideFormat;
  deck: Deck;
  /** Set when the file doesn't look like class slides (a portrait PDF: a reading, syllabus or form). */
  notSlides: string | null;
}

export async function extractSlides(data: Uint8Array): Promise<ExtractedSlides> {
  if (data.length > MAX_PPTX_BYTES) throw new PptxError("That file is too large (60 MB at most)");
  const format = detectFormat(data);
  if (format === "pptx") return { format, deck: await extractDeck(data), notSlides: null };
  if (format === "ppt") return { format, deck: extractPpt(data), notSlides: null };
  if (format === "pdf") {
    const { looksLikeSlides, ...deck } = await extractPdf(data);
    return { format, deck, notSlides: looksLikeSlides ? null : "This PDF looks like a reading or handout, not slides." };
  }
  throw new PptxError("Only PowerPoint (.pptx or .ppt) and PDF slides can be read.");
}
