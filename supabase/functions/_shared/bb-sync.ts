// The daily Blackboard check on the server: new slides (.pptx, .ppt, PDF) from the student's
// courses become class sessions, ready to be summarised (Deno, uses the database).
import { BlackboardAuthError, blackboardRefresh, syncSlides, type SyncResult } from "./blackboard.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { PptxError } from "./pptx.ts";
import { adminClient, blackboardApp, encryptionKey } from "./server.ts";
import { storeSession } from "./sessions.ts";
import { extractSlides } from "./slides.ts";
import { matchCourse } from "./summary.ts";

/** Slides posted in the last this-many days are picked up; older ones are left alone. */
const LOOKBACK_DAYS = 30;

export interface BlackboardStudent {
  user_id: string;
  time_zone: string;
  courses: string[];
  blackboard_refresh_enc: string | null;
  blackboard_user_id: string | null;
}

export class BlackboardSignInExpired extends Error {}

/** Returns null when the student hasn't signed in to Blackboard or the server isn't set up for it. */
export async function syncBlackboard(p: BlackboardStudent, deadline: number): Promise<SyncResult | null> {
  const app = blackboardApp();
  if (!app || !p.blackboard_refresh_enc || !p.blackboard_user_id) return null;
  const db = adminClient();
  const key = encryptionKey();

  let accessToken: string;
  try {
    const t = await blackboardRefresh(app, await decrypt(p.blackboard_refresh_enc, key));
    accessToken = t.accessToken;
    if (t.refreshToken) {
      await db.from("profiles").update({ blackboard_refresh_enc: await encrypt(t.refreshToken, key) }).eq("user_id", p.user_id);
    }
  } catch (err) {
    if (err instanceof BlackboardAuthError) throw new BlackboardSignInExpired(err.message);
    throw err;
  }

  const { data: rows, error } = await db.from("class_sessions").select("source_ref").eq("user_id", p.user_id).eq("source", "blackboard");
  if (error) throw error;
  try {
    const result = await syncSlides({
      bb: (path) => fetch(`${app.base}${path}`, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } }),
      userId: p.blackboard_user_id,
      known: new Set((rows ?? []).map((r) => r.source_ref as string)),
      since: new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString(),
      deadline,
      save: async (slide, course, file) => {
        let extracted;
        try {
          extracted = await extractSlides(file);
        } catch (err) {
          if (err instanceof PptxError) throw new Error(err.message);
          throw err;
        }
        const posted = slide.postedAt ? new Date(slide.postedAt) : new Date();
        await storeSession({
          userId: p.user_id,
          timeZone: p.time_zone,
          course: matchCourse(course.name, p.courses),
          fileName: slide.fileName,
          source: "blackboard",
          sourceRef: slide.ref,
          postedAt: Number.isNaN(posted.getTime()) ? new Date() : posted,
          deck: extracted.deck,
          skipped: extracted.notSlides,
        });
      },
    });
    await db.from("profiles").update({ last_slides_sync: new Date().toISOString() }).eq("user_id", p.user_id);
    if (result.problems.length) console.error("blackboard sync problems", p.user_id, result.problems);
    return result;
  } catch (err) {
    if (err instanceof BlackboardAuthError) throw new BlackboardSignInExpired(err.message);
    throw err;
  }
}
