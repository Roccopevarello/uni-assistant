import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { SignedOutError, syncSlides } from "../extension/blackboard.js";

const C = "/learn/api/public/v1/courses";
const api: Record<string, unknown> = {
  "/learn/api/v1/users/me/memberships?expand=course&limit=100": {
    results: [
      { lastAccessDate: "2026-12-01", course: { id: "_1_1", name: "ECONOMETRICS-BBA-SEP-2026" } },
      { lastAccessDate: "2026-11-01", course: { id: "_2_1", name: "Old course", isAvailable: false } },
    ],
  },
  [`${C}/_1_1/contents?limit=200`]: {
    results: [
      { id: "f1", title: "Sessions", created: "2026-09-01T00:00:00Z", hasChildren: true, contentHandler: { id: "resource/x-bb-folder" } },
      { id: "syl", title: "Syllabus", created: "2026-11-20T00:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "syllabus.docx" } } },
    ],
    paging: { nextPage: `${C}/_1_1/contents?limit=200&offset=200` },
  },
  [`${C}/_1_1/contents?limit=200&offset=200`]: { results: [] },
  [`${C}/_1_1/contents/f1/children?limit=200`]: {
    results: [
      { id: "s7", created: "2026-11-30T09:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "S7 IV.pptx" } } },
      { id: "s1", created: "2026-09-10T09:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "S1.pptx" } } },
      { id: "d8", created: "2026-12-01T09:00:00Z", contentHandler: { id: "resource/x-bb-document" } },
    ],
  },
  [`${C}/_1_1/contents/s7/attachments`]: { results: [{ id: "a7", fileName: "S7 IV.pptx" }] },
  [`${C}/_1_1/contents/d8/attachments`]: { results: [{ id: "a8", fileName: "S8.PPTX" }, { id: "x", fileName: "S8 handout.pdf" }, { id: "y", fileName: "data.xlsx" }] },
};

function fakeBlackboard(signedIn = true) {
  const calls: string[] = [];
  const bbFetch = async (path: string) => {
    calls.push(path);
    if (!signedIn) return new Response("", { status: 401 });
    if (path.endsWith("/download")) return new Response(new Uint8Array([1, 2, 3]));
    if (!(path in api)) return new Response("", { status: 404 });
    return Response.json(api[path]);
  };
  return { bbFetch, calls };
}

describe("Blackboard slides extension", () => {
  it("sends each new .pptx from available courses once, newer than the lookback", async () => {
    const { bbFetch, calls } = fakeBlackboard();
    const sent: { ref: string; course: string; size: number }[] = [];
    const known = new Set(["bb:_1_1:d8:a8"]);
    const out = await syncSlides({
      bbFetch,
      known,
      since: "2026-11-01T00:00:00Z",
      send: async (slide: { ref: string }, course: { name: string }, file: ArrayBuffer) => {
        sent.push({ ref: slide.ref, course: course.name, size: file.byteLength });
      },
    });
    expect(sent).toEqual([
      { ref: "bb:_1_1:s7:a7", course: "ECONOMETRICS-BBA-SEP-2026", size: 3 },
      { ref: "bb:_1_1:d8:x", course: "ECONOMETRICS-BBA-SEP-2026", size: 3 },
    ]);
    expect(out).toEqual({ courses: 1, sent: 2, problems: [] });
    expect(calls.some((c) => c.includes("_2_1"))).toBe(false); // unavailable course
    expect(calls.some((c) => c.includes("/syl/attachments"))).toBe(false); // a Word file, skipped by name
    expect(calls.some((c) => c.includes("/s1/"))).toBe(false); // older than the lookback
    expect(known.has("bb:_1_1:s7:a7")).toBe(true);
  });

  it("stops with a clear error when the student isn't signed in to Blackboard", async () => {
    const { bbFetch } = fakeBlackboard(false);
    await expect(syncSlides({ bbFetch, known: new Set(), since: null, send: async () => {} })).rejects.toBeInstanceOf(SignedOutError);
  });
});
