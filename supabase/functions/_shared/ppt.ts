// Text from old PowerPoint 97–2003 (.ppt) files, with no dependencies.
// A .ppt is a "compound file" (a small file system inside one file). Its
// "PowerPoint Document" stream is a tree of records; slide text sits in text
// atoms, either in the slide list (titles and bullet placeholders) or inside
// each slide's drawing (other text boxes).
import { PptxError, type Deck, type Slide } from "./pptx.ts";

const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const END_OF_CHAIN = 0xfffffffe;
const MAX_SLIDES = 300;

export function isCompoundFile(data: Uint8Array): boolean {
  return data.length >= 512 && SIGNATURE.every((b, i) => data[i] === b);
}

/** Reads one named stream out of a compound file. */
export function readCompoundStream(data: Uint8Array, wanted: string): Uint8Array | null {
  if (!isCompoundFile(data)) throw new PptxError("That isn't a PowerPoint file");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sectorSize = 1 << view.getUint16(30, true);
  const miniSectorSize = 1 << view.getUint16(32, true);
  const fatSectors = view.getUint32(44, true);
  const dirStart = view.getUint32(48, true);
  const miniCutoff = view.getUint32(56, true);
  const miniFatStart = view.getUint32(60, true);
  let difatSector = view.getUint32(68, true);
  const sectorOffset = (s: number) => (s + 1) * sectorSize;
  const damaged = () => new PptxError("The .ppt file is damaged");

  // Where the FAT sectors are: 109 in the header, the rest in a chain of DIFAT sectors.
  const fatList: number[] = [];
  for (let i = 0; i < 109 && fatList.length < fatSectors; i++) fatList.push(view.getUint32(76 + i * 4, true));
  let guard = 0;
  while (fatList.length < fatSectors && difatSector < END_OF_CHAIN && guard++ < 10_000) {
    const o = sectorOffset(difatSector);
    if (o + sectorSize > data.length) throw damaged();
    for (let i = 0; i < sectorSize / 4 - 1 && fatList.length < fatSectors; i++) fatList.push(view.getUint32(o + i * 4, true));
    difatSector = view.getUint32(o + sectorSize - 4, true);
  }
  const fat: number[] = [];
  for (const s of fatList) {
    const o = sectorOffset(s);
    if (o + sectorSize > data.length) throw damaged();
    for (let i = 0; i < sectorSize / 4; i++) fat.push(view.getUint32(o + i * 4, true));
  }

  const chain = (start: number, table: number[]): number[] => {
    const out: number[] = [];
    for (let s = start; s < END_OF_CHAIN; s = table[s]) {
      if (s >= table.length || out.length > table.length) throw damaged();
      out.push(s);
    }
    return out;
  };
  const readChain = (start: number, size?: number): Uint8Array => {
    const sectors = chain(start, fat);
    const out = new Uint8Array(sectors.length * sectorSize);
    sectors.forEach((s, i) => out.set(data.subarray(sectorOffset(s), sectorOffset(s) + sectorSize), i * sectorSize));
    return size === undefined ? out : out.subarray(0, size);
  };

  // Directory entries, 128 bytes each.
  const dir = readChain(dirStart);
  const dv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
  const decoder = new TextDecoder("utf-16le");
  let root: { start: number; size: number } | null = null;
  let found: { start: number; size: number } | null = null;
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const type = dir[o + 66];
    if (type === 0) continue;
    const nameLen = Math.max(0, dv.getUint16(o + 64, true) - 2);
    const name = decoder.decode(dir.subarray(o, o + Math.min(nameLen, 62)));
    const entry = { start: dv.getUint32(o + 116, true), size: dv.getUint32(o + 120, true) };
    if (type === 5) root = entry;
    else if (type === 2 && name === wanted) found = entry;
  }
  if (!found) return null;
  if (found.size >= miniCutoff) return readChain(found.start, found.size);

  // Small streams live in the "mini stream", in 64-byte sectors.
  if (!root) throw damaged();
  const miniStream = readChain(root.start, root.size);
  const miniFatBytes = miniFatStart < END_OF_CHAIN ? readChain(miniFatStart) : new Uint8Array();
  const mv = new DataView(miniFatBytes.buffer, miniFatBytes.byteOffset, miniFatBytes.byteLength);
  const miniFat = Array.from({ length: miniFatBytes.length / 4 }, (_, i) => mv.getUint32(i * 4, true));
  const out = new Uint8Array(found.size);
  let written = 0;
  for (const s of chain(found.start, miniFat)) {
    const piece = miniStream.subarray(s * miniSectorSize, (s + 1) * miniSectorSize);
    out.set(piece.subarray(0, Math.min(piece.length, found.size - written)), written);
    written += piece.length;
    if (written >= found.size) break;
  }
  return out;
}

// Record types from the PowerPoint binary format ([MS-PPT]).
const RT = {
  slide: 0x03ee,
  notes: 0x03f0,
  slideListWithText: 0x0ff0,
  slidePersistAtom: 0x03f3,
  notesAtom: 0x03f1,
  slideShowInfoAtom: 0x03f9,
  textHeaderAtom: 0x0f9f,
  textCharsAtom: 0x0fa0,
  textBytesAtom: 0x0fa8,
  cString: 0x0fba,
} as const;
const TITLE_TYPES = new Set([0, 6]); // title, centred title
const NOTES_TYPE = 2;

interface Text {
  kind: number;
  text: string;
}

/** Turns PowerPoint's text (\r between paragraphs, \v for line breaks) into clean lines. */
function clean(s: string): string {
  return s
    .split(/[\r\n\v]+/)
    .map((l) => l.replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export function extractPpt(data: Uint8Array): Deck {
  const stream = readCompoundStream(data, "PowerPoint Document");
  if (!stream) throw new PptxError("That isn't a PowerPoint file");
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const utf16 = new TextDecoder("utf-16le");
  const latin1 = new TextDecoder("latin1");

  // Slide list (instance 0 = slides, 2 = notes): each SlidePersistAtom starts a slide, its text follows.
  const listed: { slides: Text[][]; notes: Text[][] } = { slides: [], notes: [] };
  /** The slide id of each entry in listed.slides, to find its notes page. */
  const slideIds: number[] = [];
  /** Notes text by the id of the slide it belongs to. */
  const notesBySlide = new Map<number, Text[]>();
  // Text boxes inside each slide's own drawing, in file order.
  const drawn: Text[][] = [];
  const drawnNotes: Text[][] = [];
  const hidden = new Set<Text[]>();

  type Ctx = { list?: Text[][]; ids?: number[]; box?: Text[]; kind: number };
  const walk = (start: number, end: number, ctx: Ctx) => {
    let p = start;
    let guard = 0;
    while (p + 8 <= end && guard++ < 1_000_000) {
      const verInst = view.getUint16(p, true);
      const type = view.getUint16(p + 2, true);
      const len = view.getUint32(p + 4, true);
      const body = p + 8;
      const next = body + len;
      if (next > end) break;
      const container = (verInst & 0x0f) === 0x0f;
      const instance = verInst >> 4;
      if (container) {
        if (type === RT.slideListWithText) {
          walk(body, next, {
            list: instance === 0 ? listed.slides : instance === 2 ? listed.notes : [],
            ids: instance === 0 ? slideIds : undefined,
            kind: -1,
          });
        } else if (type === RT.slide || type === RT.notes) {
          const box: Text[] = [];
          (type === RT.slide ? drawn : drawnNotes).push(box);
          walk(body, next, { box, kind: -1 });
        } else {
          walk(body, next, ctx);
        }
      } else if (type === RT.slidePersistAtom && ctx.list) {
        ctx.list.push([]);
        if (ctx.ids && len >= 16) ctx.ids.push(view.getUint32(body + 12, true));
      } else if (type === RT.slideShowInfoAtom && ctx.box && len >= 12) {
        if (view.getUint16(body + 10, true) & 0x4) hidden.add(ctx.box); // fHidden
      } else if (type === RT.notesAtom && ctx.box && len >= 4) {
        const ref = view.getUint32(body, true);
        if (ref) notesBySlide.set(ref, ctx.box);
      } else if (type === RT.textHeaderAtom && len >= 4) {
        ctx.kind = view.getUint32(body, true);
      } else if (type === RT.textCharsAtom || type === RT.textBytesAtom) {
        const raw = stream.subarray(body, next);
        const text = clean(type === RT.textCharsAtom ? utf16.decode(raw) : latin1.decode(raw));
        const target = ctx.list ? ctx.list[ctx.list.length - 1] : ctx.box;
        if (text && target) target.push({ kind: ctx.kind, text });
      }
      p = next;
    }
  };
  walk(0, stream.length, { kind: -1 });

  // Prefer the slide list; when the slide drawings line up one-to-one, add their text boxes.
  const count = Math.max(listed.slides.length, drawn.length);
  const pair = listed.slides.length === drawn.length || listed.slides.length === 0;
  const slides: Slide[] = [];
  for (let i = 0; i < Math.min(count, MAX_SLIDES); i++) {
    if (pair && drawn[i] && hidden.has(drawn[i])) continue;
    const texts = [...(listed.slides[i] ?? []), ...(pair ? drawn[i] ?? [] : [])];
    const titleText = texts.find((t) => TITLE_TYPES.has(t.kind));
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const t of texts) {
      if (t === titleText || seen.has(t.text) || /^\*$|^‹#›$/.test(t.text)) continue;
      seen.add(t.text);
      lines.push(t.text);
    }
    const notesSource = (slideIds[i] !== undefined ? notesBySlide.get(slideIds[i]) : undefined) ?? listed.notes[i] ?? [];
    const notes = notesSource.filter((t) => t.kind === NOTES_TYPE).map((t) => t.text);
    slides.push({
      number: slides.length + 1,
      title: titleText?.text.replace(/\n/g, " ") ?? "",
      text: lines.join("\n"),
      notes: notes.join("\n"),
    });
  }
  if (!pair) {
    // Text boxes we couldn't place on a slide still count for the summary.
    const extra = drawn.flat().map((t) => t.text).filter((t) => !slides.some((s) => s.text.includes(t) || s.title === t));
    if (extra.length) slides.push({ number: slides.length + 1, title: "Other text on the slides", text: [...new Set(extra)].join("\n"), notes: "" });
  }
  return { title: slides.find((s) => s.title)?.title ?? "", slides };
}
