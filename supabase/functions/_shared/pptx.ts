// Pulls the text out of a PowerPoint (.pptx) file: each slide's title, body
// text and speaker notes, in presentation order. Images are never unpacked.
import { listZip, readZipEntry, ZipError, type ZipEntry } from "./zip.ts";

export class PptxError extends Error {}

export interface Slide {
  number: number;
  title: string;
  text: string;
  notes: string;
}

export interface Deck {
  /** Title from the file's properties, else the first slide's title. */
  title: string;
  slides: Slide[];
}

/** Largest file accepted, in bytes. */
export const MAX_PPTX_BYTES = 60_000_000;
const MAX_SLIDES = 300;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? "";
  });
}

/** One line per paragraph (<a:p>), joining its text runs (<a:t>). */
function paragraphs(xml: string): string[] {
  const out: string[] = [];
  for (const p of xml.split(/<\/a:p>/)) {
    const runs = [...p.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1]));
    const line = runs.join("").replace(/\s+/g, " ").trim();
    if (line) out.push(line);
  }
  return out;
}

/** The shapes (<p:sp>) of a slide; shapes never nest, groups hold them side by side. */
function shapes(xml: string): string[] {
  return xml.match(/<p:sp[\s>][\s\S]*?<\/p:sp>/g) ?? [];
}

function placeholderType(shape: string): string | null {
  const m = shape.match(/<p:ph\b([^>]*)\/?>/);
  if (!m) return null;
  return m[1].match(/\btype="([^"]+)"/)?.[1] ?? "body";
}

function relationships(xml: string): { id: string; type: string; target: string }[] {
  return [...xml.matchAll(/<Relationship\b([^>]*)\/?>/g)].map((m) => ({
    id: m[1].match(/\bId="([^"]+)"/)?.[1] ?? "",
    type: m[1].match(/\bType="([^"]+)"/)?.[1] ?? "",
    target: m[1].match(/\bTarget="([^"]+)"/)?.[1] ?? "",
  }));
}

/** Resolves a relationship target against the folder of the part that points to it. */
function resolve(fromPart: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = fromPart.split("/").slice(0, -1);
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

function relsPath(part: string): string {
  const i = part.lastIndexOf("/");
  return `${part.slice(0, i)}/_rels/${part.slice(i + 1)}.rels`;
}

export async function extractDeck(data: Uint8Array): Promise<Deck> {
  if (data.length > MAX_PPTX_BYTES) throw new PptxError("That file is too large (60 MB at most)");
  let entries: Map<string, ZipEntry>;
  try {
    entries = listZip(data);
  } catch (err) {
    if (err instanceof ZipError) throw new PptxError("That isn't a .pptx file. Older .ppt files need to be saved as .pptx first.");
    throw err;
  }
  const decoder = new TextDecoder();
  const read = async (name: string): Promise<string | null> => {
    const e = entries.get(name);
    if (!e) return null;
    try {
      return decoder.decode(await readZipEntry(data, e));
    } catch (err) {
      if (err instanceof ZipError) throw new PptxError(`The file is damaged (${err.message})`);
      throw err;
    }
  };

  const presentation = await read("ppt/presentation.xml");
  if (!presentation) throw new PptxError("That isn't a PowerPoint file");

  // Slide order comes from the presentation's slide list, not the file names.
  const presRels = relationships((await read("ppt/_rels/presentation.xml.rels")) ?? "");
  const byId = new Map(presRels.map((r) => [r.id, resolve("ppt/presentation.xml", r.target)]));
  let slideParts = [...presentation.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)]
    .map((m) => byId.get(m[1]))
    .filter((p): p is string => Boolean(p && entries.has(p)));
  if (!slideParts.length) {
    slideParts = [...entries.keys()]
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => Number(a.match(/(\d+)\.xml$/)![1]) - Number(b.match(/(\d+)\.xml$/)![1]));
  }

  const slides: Slide[] = [];
  for (const part of slideParts.slice(0, MAX_SLIDES)) {
    const xml = (await read(part)) ?? "";
    if (/<p:sld\b[^>]*\bshow="(0|false)"/.test(xml)) continue; // hidden slide
    const titleShape = shapes(xml).find((s) => ["title", "ctrTitle"].includes(placeholderType(s) ?? ""));
    const title = titleShape ? paragraphs(titleShape).join(" ") : "";
    const lines = paragraphs(xml);
    if (title && lines[0] === title) lines.shift();

    let notes = "";
    const notesRel = relationships((await read(relsPath(part))) ?? "").find((r) => r.type.endsWith("/notesSlide"));
    if (notesRel) {
      const notesXml = (await read(resolve(part, notesRel.target))) ?? "";
      notes = shapes(notesXml)
        .filter((s) => placeholderType(s) === "body")
        .flatMap(paragraphs)
        .join("\n");
    }
    slides.push({ number: slides.length + 1, title, text: lines.join("\n"), notes });
  }

  const core = await read("docProps/core.xml");
  const coreTitle = core?.match(/<dc:title>([\s\S]*?)<\/dc:title>/)?.[1];
  const title = (coreTitle ? decodeXml(coreTitle).trim() : "") || slides.find((s) => s.title)?.title || "";
  return { title, slides };
}

/** The deck as plain text for the AI, cut to maxChars. */
export function deckText(deck: Deck, maxChars = 60_000): string {
  const parts = deck.slides.map((s) => {
    const lines = [`--- Slide ${s.number}${s.title ? `: ${s.title}` : ""}`];
    if (s.text) lines.push(s.text);
    if (s.notes) lines.push(`Speaker notes: ${s.notes}`);
    return lines.join("\n");
  });
  let out = "";
  for (const p of parts) {
    if (out.length + p.length + 1 > maxChars) {
      out += "\n[The rest of the slides were cut for length.]";
      break;
    }
    out += (out ? "\n" : "") + p;
  }
  return out;
}

/** True when the slides hold too little text to summarize (e.g. image-only decks). */
export function tooLittleText(deck: Deck): boolean {
  const chars = deck.slides.reduce((n, s) => n + s.title.length + s.text.length + s.notes.length, 0);
  return chars < 150;
}
