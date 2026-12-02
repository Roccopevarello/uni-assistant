// Finds slides (.pptx, .ppt, PDF) in the student's Blackboard courses, using Blackboard's
// REST API with the student's own browser sign-in. Plain JavaScript, no build
// step. Every network call goes through `bbFetch`, so this can be tested.

/** Slide files: PowerPoint (new and old) and PDF. */
const SLIDE_FILE = /\.(pptx|ppt|pdf)$/i;
const MAX_DEPTH = 5;
const MAX_ITEMS_PER_COURSE = 600;
const MAX_COURSES = 25;

export class SignedOutError extends Error {}

/**
 * @param {(path: string) => Promise<Response>} bbFetch fetches a Blackboard path with the student's cookies
 * @param {string} path
 */
async function getJson(bbFetch, path) {
  const res = await bbFetch(path);
  if (res.status === 401 || res.status === 403) throw new SignedOutError("Sign in to Blackboard in this browser");
  if (!res.ok) throw new Error(`Blackboard ${res.status} for ${path}`);
  return res.json();
}

/** Follows Blackboard's paging.nextPage links. */
async function getAll(bbFetch, path, cap = 1000) {
  const out = [];
  let next = path;
  while (next && out.length < cap) {
    const page = await getJson(bbFetch, next);
    out.push(...(page.results ?? []));
    next = page.paging?.nextPage ?? null;
  }
  return out;
}

/** The student's current courses: available, most recently opened first. */
export async function listCourses(bbFetch) {
  const memberships = await getAll(bbFetch, "/learn/api/v1/users/me/memberships?expand=course&limit=100", 400);
  const courses = memberships
    .filter((m) => m.course && !m.course.isOrganization)
    .filter((m) => m.course.isAvailable !== false && m.course.availability?.available !== "No")
    .filter((m) => m.isAvailable !== false)
    .sort((a, b) => String(b.lastAccessDate ?? "").localeCompare(String(a.lastAccessDate ?? "")))
    .map((m) => ({ id: m.course.id, name: m.course.name || m.course.courseId || m.course.id }));
  const seen = new Set();
  return courses.filter((c) => !seen.has(c.id) && seen.add(c.id)).slice(0, MAX_COURSES);
}

function handler(item) {
  return item.contentHandler?.id ?? "";
}

/**
 * Every slide file (.pptx, .ppt, .pdf) in one course posted after `since`, as
 * { ref, courseId, contentId, attachmentId, fileName, postedAt }.
 */
export async function findSlides(bbFetch, courseId, since) {
  const base = `/learn/api/public/v1/courses/${encodeURIComponent(courseId)}/contents`;
  const found = [];
  let seen = 0;
  /** @type {{ id: string | null, depth: number }[]} */
  const queue = [{ id: null, depth: 0 }];
  while (queue.length && seen < MAX_ITEMS_PER_COURSE) {
    const { id, depth } = queue.shift();
    const path = id ? `${base}/${encodeURIComponent(id)}/children?limit=200` : `${base}?limit=200`;
    let items;
    try {
      items = await getAll(bbFetch, path, MAX_ITEMS_PER_COURSE);
    } catch (err) {
      if (err instanceof SignedOutError && id) continue; // a folder the student can't open
      throw err;
    }
    for (const item of items) {
      seen++;
      const kind = handler(item);
      if ((item.hasChildren || kind === "resource/x-bb-folder" || kind === "resource/x-bb-lesson") && depth < MAX_DEPTH) {
        queue.push({ id: item.id, depth: depth + 1 });
      }
      const posted = item.created ?? item.modified ?? null;
      if (posted && since && posted < since) continue;
      const fileName = item.contentHandler?.file?.fileName;
      const isFile = kind === "resource/x-bb-file";
      const mayHoldFiles = isFile || kind === "resource/x-bb-document";
      if (!mayHoldFiles) continue;
      if (isFile && fileName && !SLIDE_FILE.test(fileName)) continue;
      const attachments = await getAll(bbFetch, `${base}/${encodeURIComponent(item.id)}/attachments`, 50).catch(() => []);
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

export function downloadPath(slide) {
  return `/learn/api/public/v1/courses/${encodeURIComponent(slide.courseId)}/contents/${encodeURIComponent(
    slide.contentId,
  )}/attachments/${encodeURIComponent(slide.attachmentId)}/download`;
}

/**
 * One full check: list courses, find slides not yet sent, download and send each.
 * @param {{
 *   bbFetch: (path: string) => Promise<Response>,
 *   known: Set<string>,
 *   since: string | null,
 *   send: (slide: object, course: { id: string, name: string }, file: ArrayBuffer) => Promise<void>,
 * }} deps
 */
export async function syncSlides({ bbFetch, known, since, send }) {
  const courses = await listCourses(bbFetch);
  let sent = 0;
  const problems = [];
  for (const course of courses) {
    let slides;
    try {
      slides = await findSlides(bbFetch, course.id, since);
    } catch (err) {
      if (err instanceof SignedOutError) throw err;
      problems.push(`${course.name}: ${err.message}`);
      continue;
    }
    for (const slide of slides) {
      if (known.has(slide.ref)) continue;
      try {
        const res = await bbFetch(downloadPath(slide));
        if (!res.ok) throw new Error(`download ${res.status}`);
        await send(slide, course, await res.arrayBuffer());
        known.add(slide.ref);
        sent++;
      } catch (err) {
        problems.push(`${slide.fileName}: ${err.message}`);
      }
    }
  }
  return { courses: courses.length, sent, problems };
}
