// Blackboard Learn REST API with the student's one-time sign-in (three-legged
// OAuth, "read offline" scope). The server uses it every day to find new slides
// (.pptx, .ppt, PDF) in the student's courses. Needs the app registered on Blackboard's
// developer portal and switched on by the university's Blackboard admin.

export class BlackboardAuthError extends Error {}

export interface BlackboardApp {
  /** e.g. https://blackboard.ie.edu */
  base: string;
  key: string;
  secret: string;
  redirectUri: string;
}

export function blackboardAuthorizeUrl(app: BlackboardApp, state: string): string {
  const p = new URLSearchParams({
    redirect_uri: app.redirectUri,
    response_type: "code",
    client_id: app.key,
    scope: "read offline",
    state,
  });
  return `${app.base}/learn/api/public/v1/oauth2/authorizationcode?${p}`;
}

export interface BlackboardTokens {
  accessToken: string;
  refreshToken: string | null;
  userId: string | null;
}

async function token(app: BlackboardApp, body: Record<string, string>, fetchFn: typeof fetch = fetch): Promise<BlackboardTokens> {
  const params = new URLSearchParams(body);
  const res = await fetchFn(`${app.base}/learn/api/public/v1/oauth2/token?${params}`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${app.key}:${app.secret}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: params,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, string>;
  if (!res.ok || !json.access_token) {
    throw new BlackboardAuthError(`Blackboard sign-in failed: ${json.error_description ?? json.error ?? res.status}`);
  }
  return { accessToken: json.access_token, refreshToken: json.refresh_token ?? null, userId: json.user_id ?? null };
}

export function blackboardExchangeCode(app: BlackboardApp, code: string, fetchFn?: typeof fetch): Promise<BlackboardTokens> {
  return token(app, { grant_type: "authorization_code", code, redirect_uri: app.redirectUri }, fetchFn);
}

export function blackboardRefresh(app: BlackboardApp, refreshToken: string, fetchFn?: typeof fetch): Promise<BlackboardTokens> {
  return token(app, { grant_type: "refresh_token", refresh_token: refreshToken, redirect_uri: app.redirectUri }, fetchFn);
}

// --- Finding slides -------------------------------------------------------

/** Fetches a Blackboard API path (starting with /learn/...) as the student. */
export type BbFetch = (path: string) => Promise<Response>;

export interface BbCourse {
  id: string;
  name: string;
}

export interface FoundSlide {
  ref: string;
  courseId: string;
  contentId: string;
  attachmentId: string;
  fileName: string;
  postedAt: string | null;
}

/** Slide files: PowerPoint (new and old) and PDF. */
const SLIDE_FILE = /\.(pptx|ppt|pdf)$/i;
const MAX_DEPTH = 5;
const MAX_ITEMS_PER_COURSE = 600;
const MAX_COURSES = 25;

// deno-lint-ignore no-explicit-any
type Json = any;

async function getJson(bb: BbFetch, path: string): Promise<Json> {
  const res = await bb(path);
  if (res.status === 401) throw new BlackboardAuthError("Blackboard sign-in stopped working");
  if (!res.ok) throw new Error(`Blackboard ${res.status} for ${path.split("?")[0]}`);
  return res.json();
}

async function getAll(bb: BbFetch, path: string, cap = 1000): Promise<Json[]> {
  const out: Json[] = [];
  let next: string | null = path;
  while (next && out.length < cap) {
    const page: Json = await getJson(bb, next);
    out.push(...(page.results ?? []));
    next = page.paging?.nextPage ?? null;
  }
  return out;
}

/** The student's available courses, most recently opened first. */
export async function listCourses(bb: BbFetch, userId: string): Promise<BbCourse[]> {
  const memberships = await getAll(bb, `/learn/api/public/v1/users/${encodeURIComponent(userId)}/courses?expand=course&limit=100`, 400);
  const usable = memberships
    .filter((m) => m.availability?.available !== "No")
    .filter((m) => m.course?.availability?.available !== "No" && !m.course?.organization)
    .sort((a, b) => String(b.lastAccessed ?? "").localeCompare(String(a.lastAccessed ?? "")))
    .slice(0, MAX_COURSES);
  const courses: BbCourse[] = [];
  for (const m of usable) {
    const id = m.course?.id ?? m.courseId;
    if (!id || courses.some((c) => c.id === id)) continue;
    let name = m.course?.name;
    if (!name) {
      const c = await getJson(bb, `/learn/api/public/v3/courses/${encodeURIComponent(id)}`).catch(() => null);
      if (c?.organization || c?.availability?.available === "No") continue;
      name = c?.name ?? c?.courseId ?? id;
    }
    courses.push({ id, name });
  }
  return courses;
}

/** Every slide file (.pptx, .ppt, .pdf) in one course posted on or after `since` (ISO time), or all when since is null. */
export async function findSlides(bb: BbFetch, courseId: string, since: string | null): Promise<FoundSlide[]> {
  const base = `/learn/api/public/v1/courses/${encodeURIComponent(courseId)}/contents`;
  const found: FoundSlide[] = [];
  let seen = 0;
  const queue: { id: string | null; depth: number }[] = [{ id: null, depth: 0 }];
  while (queue.length && seen < MAX_ITEMS_PER_COURSE) {
    const { id, depth } = queue.shift()!;
    const path = id ? `${base}/${encodeURIComponent(id)}/children?limit=200` : `${base}?limit=200`;
    let items: Json[];
    try {
      items = await getAll(bb, path, MAX_ITEMS_PER_COURSE);
    } catch (err) {
      if (id && !(err instanceof BlackboardAuthError)) continue; // a folder the student can't open
      throw err;
    }
    for (const item of items) {
      seen++;
      const kind: string = item.contentHandler?.id ?? "";
      if ((item.hasChildren || kind === "resource/x-bb-folder" || kind === "resource/x-bb-lesson") && depth < MAX_DEPTH) {
        queue.push({ id: item.id, depth: depth + 1 });
      }
      const posted: string | null = item.created ?? item.modified ?? null;
      if (posted && since && posted < since) continue;
      const isFile = kind === "resource/x-bb-file";
      if (!isFile && kind !== "resource/x-bb-document") continue;
      const fileName: string | undefined = item.contentHandler?.file?.fileName;
      if (isFile && fileName && !SLIDE_FILE.test(fileName)) continue;
      const attachments = await getAll(bb, `${base}/${encodeURIComponent(item.id)}/attachments`, 50).catch(() => []);
      for (const a of attachments) {
        if (!SLIDE_FILE.test(a.fileName ?? "")) continue;
        found.push({
          ref: `bb:${courseId}:${item.id}:${a.id}`,
          courseId,
          contentId: item.id,
          attachmentId: a.id,
          fileName: a.fileName,
          postedAt: posted,
        });
      }
    }
  }
  return found;
}

export function downloadPath(s: FoundSlide): string {
  return `/learn/api/public/v1/courses/${encodeURIComponent(s.courseId)}/contents/${encodeURIComponent(s.contentId)}/attachments/${encodeURIComponent(s.attachmentId)}/download`;
}

export interface SyncResult {
  courses: number;
  sent: number;
  problems: string[];
}

/**
 * One full check: list courses, find slides not seen before, download each and
 * hand it to `save`. Stops starting new downloads after `deadline` (epoch ms).
 */
export async function syncSlides(opts: {
  bb: BbFetch;
  userId: string;
  known: Set<string>;
  since: string | null;
  deadline: number;
  save: (slide: FoundSlide, course: BbCourse, file: Uint8Array) => Promise<void>;
}): Promise<SyncResult> {
  const courses = await listCourses(opts.bb, opts.userId);
  let sent = 0;
  const problems: string[] = [];
  for (const course of courses) {
    if (Date.now() > opts.deadline) break;
    let slides: FoundSlide[];
    try {
      slides = await findSlides(opts.bb, course.id, opts.since);
    } catch (err) {
      if (err instanceof BlackboardAuthError) throw err;
      problems.push(`${course.name}: ${(err as Error).message}`);
      continue;
    }
    for (const slide of slides) {
      if (opts.known.has(slide.ref) || Date.now() > opts.deadline) continue;
      try {
        const res = await opts.bb(downloadPath(slide));
        if (!res.ok) throw new Error(`download ${res.status}`);
        await opts.save(slide, course, new Uint8Array(await res.arrayBuffer()));
        opts.known.add(slide.ref);
        sent++;
      } catch (err) {
        problems.push(`${slide.fileName}: ${(err as Error).message}`);
      }
    }
  }
  return { courses: courses.length, sent, problems };
}
