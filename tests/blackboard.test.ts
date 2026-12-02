import { describe, expect, it } from "vitest";
import {
  BlackboardAuthError,
  blackboardAuthorizeUrl,
  blackboardExchangeCode,
  syncSlides,
} from "../supabase/functions/_shared/blackboard.ts";

const app = { base: "https://blackboard.ie.edu", key: "KEY", secret: "SECRET", redirectUri: "https://x.supabase.co/functions/v1/oauth-callback" };
const C = "/learn/api/public/v1/courses";

const api: Record<string, unknown> = {
  "/learn/api/public/v1/users/u-1/courses?expand=course&limit=100": {
    results: [
      { courseId: "_1_1", lastAccessed: "2026-12-01", course: { id: "_1_1", name: "ECONOMETRICS-BBA-SEP-2026" } },
      { courseId: "_9_1", lastAccessed: "2026-11-30" },
      { courseId: "_2_1", lastAccessed: "2026-11-01", course: { id: "_2_1", name: "Closed", availability: { available: "No" } } },
    ],
  },
  "/learn/api/public/v3/courses/_9_1": { id: "_9_1", name: "Public Economics" },
  [`${C}/_1_1/contents?limit=200`]: {
    results: [{ id: "f1", hasChildren: true, created: "2026-09-01T00:00:00Z", contentHandler: { id: "resource/x-bb-folder" } }],
  },
  [`${C}/_1_1/contents/f1/children?limit=200`]: {
    results: [
      { id: "s7", created: "2026-11-30T09:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "S7.pptx" } } },
      { id: "s1", created: "2026-09-10T09:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "S1.pptx" } } },
      { id: "s6", created: "2026-11-23T09:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "S6 old format.ppt" } } },
      { id: "s5", created: "2026-11-16T09:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "S5.pdf" } } },
      { id: "pdf", created: "2026-11-30T09:00:00Z", contentHandler: { id: "resource/x-bb-file", file: { fileName: "grades.xlsx" } } },
    ],
  },
  [`${C}/_1_1/contents/s7/attachments`]: { results: [{ id: "a7", fileName: "S7.pptx" }] },
  [`${C}/_1_1/contents/s6/attachments`]: { results: [{ id: "a6", fileName: "S6 old format.ppt" }] },
  [`${C}/_1_1/contents/s5/attachments`]: { results: [{ id: "a5", fileName: "S5.pdf" }] },
  [`${C}/_9_1/contents?limit=200`]: {
    results: [{ id: "d3", created: "2026-12-01T09:00:00Z", contentHandler: { id: "resource/x-bb-document" } }],
  },
  [`${C}/_9_1/contents/d3/attachments`]: { results: [{ id: "a3", fileName: "Externalities.PPTX" }] },
};

function fakeBb(status = 200) {
  const calls: string[] = [];
  const bb = async (path: string) => {
    calls.push(path);
    if (status !== 200) return new Response("", { status });
    if (path.endsWith("/download")) return new Response(new Uint8Array([7, 7]));
    return path in api ? Response.json(api[path]) : new Response("", { status: 404 });
  };
  return { bb, calls };
}

describe("Blackboard sign-in", () => {
  it("asks for read-only offline access", () => {
    const url = new URL(blackboardAuthorizeUrl(app, "st8"));
    expect(url.pathname).toBe("/learn/api/public/v1/oauth2/authorizationcode");
    expect(url.searchParams.get("scope")).toBe("read offline");
    expect(url.searchParams.get("client_id")).toBe("KEY");
    expect(url.searchParams.get("state")).toBe("st8");
  });

  it("exchanges the code with the app's key and secret", async () => {
    let seen: { url: string; auth: string | null } | null = null;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("authorization") };
      return Response.json({ access_token: "A", refresh_token: "R", user_id: "u-1" });
    }) as unknown as typeof fetch;
    const t = await blackboardExchangeCode(app, "c0de", fetchFn);
    expect(t).toEqual({ accessToken: "A", refreshToken: "R", userId: "u-1" });
    expect(seen!.auth).toBe(`Basic ${btoa("KEY:SECRET")}`);
    expect(seen!.url).toContain("grant_type=authorization_code");
  });

  it("reports a refused code as a sign-in error", async () => {
    const fetchFn = (async () => Response.json({ error: "invalid_grant" }, { status: 400 })) as unknown as typeof fetch;
    await expect(blackboardExchangeCode(app, "bad", fetchFn)).rejects.toBeInstanceOf(BlackboardAuthError);
  });
});

describe("daily Blackboard check on the server", () => {
  it("downloads each new .pptx once, from open courses, inside the lookback", async () => {
    const { bb, calls } = fakeBb();
    const saved: { ref: string; course: string; bytes: number }[] = [];
    const out = await syncSlides({
      bb,
      userId: "u-1",
      known: new Set(),
      since: "2026-11-01T00:00:00Z",
      deadline: Date.now() + 60_000,
      save: async (s, c, f) => void saved.push({ ref: s.ref, course: c.name, bytes: f.length }),
    });
    expect(saved).toEqual([
      { ref: "bb:_1_1:s7:a7", course: "ECONOMETRICS-BBA-SEP-2026", bytes: 2 },
      { ref: "bb:_1_1:s6:a6", course: "ECONOMETRICS-BBA-SEP-2026", bytes: 2 },
      { ref: "bb:_1_1:s5:a5", course: "ECONOMETRICS-BBA-SEP-2026", bytes: 2 },
      { ref: "bb:_9_1:d3:a3", course: "Public Economics", bytes: 2 },
    ]);
    expect(out).toEqual({ courses: 2, sent: 4, problems: [] });
    expect(calls.some((c) => c.includes("_2_1"))).toBe(false);
    expect(calls.some((c) => c.includes("/pdf/"))).toBe(false); // a spreadsheet, skipped by name
  });

  it("skips slides it already has", async () => {
    const { bb, calls } = fakeBb();
    const out = await syncSlides({
      bb, userId: "u-1", known: new Set(["bb:_1_1:s7:a7", "bb:_1_1:s6:a6", "bb:_1_1:s5:a5", "bb:_9_1:d3:a3"]), since: null, deadline: Date.now() + 60_000,
      save: async () => { throw new Error("should not save"); },
    });
    expect(out.sent).toBe(0);
    expect(calls.some((c) => c.endsWith("/download"))).toBe(false);
  });

  it("stops when the Blackboard sign-in no longer works", async () => {
    const { bb } = fakeBb(401);
    await expect(
      syncSlides({ bb, userId: "u-1", known: new Set(), since: null, deadline: Date.now() + 60_000, save: async () => {} }),
    ).rejects.toBeInstanceOf(BlackboardAuthError);
  });
});
