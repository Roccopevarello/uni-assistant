// Class slides in (.pptx, .ppt or PDF), summaries out.
// - The Blackboard browser extension sends each new .pptx it finds with the
//   student's private slides link (?token=...). GET with the token lists the
//   files already received, so the extension only sends new ones.
// - The app sends a .pptx the student picks (signed in), or asks to retry one
//   summary: POST {"action":"summarize","id":"..."}.
import { AiKeyError, createAiClient, type AiClient, type AiProvider } from "../_shared/ai.ts";
import { decrypt } from "../_shared/crypto.ts";
import { MAX_PPTX_BYTES, PptxError, tooLittleText } from "../_shared/pptx.ts";
import { adminClient, encryptionKey, HttpError, json, requireUser, serve } from "../_shared/server.ts";
import { storeSession, summarizeStored } from "../_shared/sessions.ts";
import { extractSlides } from "../_shared/slides.ts";
import { matchCourse } from "../_shared/summary.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

interface Profile {
  user_id: string;
  time_zone: string;
  courses: string[];
  ai_provider: AiProvider | null;
  ai_model: string | null;
  ai_key_enc: string | null;
}
const COLUMNS = "user_id, time_zone, courses, ai_provider, ai_model, ai_key_enc";

async function aiFor(p: Profile): Promise<AiClient | null> {
  if (!p.ai_provider || !p.ai_key_enc) return null;
  return createAiClient(p.ai_provider, await decrypt(p.ai_key_enc, encryptionKey()), p.ai_model);
}

function header(req: Request, name: string): string {
  const v = req.headers.get(name) ?? "";
  try {
    return decodeURIComponent(v).trim();
  } catch {
    return v.trim();
  }
}

async function sha256(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

serve(async (req) => {
  const db = adminClient();
  const token = new URL(req.url).searchParams.get("token");
  let profile: Profile;
  if (token) {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new HttpError(401, "That slides link isn't right. Copy it again from the app's Settings.");
    const { data } = await db.from("profiles").select(COLUMNS).eq("slides_token", token).maybeSingle();
    if (!data) throw new HttpError(401, "That slides link isn't right. Copy it again from the app's Settings.");
    profile = data as Profile;
  } else {
    const user = await requireUser(req);
    const { data } = await db.from("profiles").select(COLUMNS).eq("user_id", user.id).single();
    if (!data) throw new HttpError(404, "Profile not found");
    profile = data as Profile;
  }

  // The extension checking in: which Blackboard files are already here?
  if (req.method === "GET") {
    if (!token) throw new HttpError(400, "Use the slides link");
    const { data, error } = await db.from("class_sessions").select("source_ref").eq("user_id", profile.user_id).eq("source", "blackboard");
    if (error) throw error;
    await db.from("profiles").update({ last_slides_sync: new Date().toISOString() }).eq("user_id", profile.user_id);
    return json({ ok: true, known: (data ?? []).map((r) => r.source_ref), has_ai: Boolean(profile.ai_key_enc) });
  }
  if (req.method !== "POST") throw new HttpError(405, "Use GET or POST");

  // Retry one summary from the app.
  if ((req.headers.get("content-type") ?? "").includes("application/json")) {
    if (token) throw new HttpError(403, "Sign in to do that");
    const body = (await req.json()) as { action?: string; id?: string };
    if (body.action !== "summarize" || !body.id) throw new HttpError(400, "Unknown request");
    const { data: row } = await db.from("class_sessions").select("id").match({ id: body.id, user_id: profile.user_id }).maybeSingle();
    if (!row) throw new HttpError(404, "Summary not found");
    const ai = await aiFor(profile);
    if (!ai) throw new HttpError(400, "Add your Claude or ChatGPT API key in Settings first.");
    await db.from("class_sessions").update({ attempts: 0 }).eq("id", row.id);
    try {
      const done = await summarizeStored(row.id, ai);
      return json({ ok: Boolean(done), message: done ? "Summary ready." : "The AI couldn't summarise these slides." });
    } catch (err) {
      if (err instanceof AiKeyError) throw new HttpError(400, `${err.message}. Update it in Settings.`);
      throw err;
    }
  }

  // A slide file: .pptx, .ppt or PDF.
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > MAX_PPTX_BYTES) throw new HttpError(413, "That file is too large (60 MB at most)");
  const data = new Uint8Array(await req.arrayBuffer());
  if (!data.length) throw new HttpError(400, "No file was sent");
  if (data.length > MAX_PPTX_BYTES) throw new HttpError(413, "That file is too large (60 MB at most)");

  const fileName = header(req, "x-file-name").slice(0, 200) || "slides";
  const course = header(req, "x-course").slice(0, 200);
  if (!course) throw new HttpError(400, "Pick the course these slides are for");
  let sourceRef: string;
  let postedAt = new Date();
  if (token) {
    sourceRef = header(req, "x-source-ref");
    if (!/^bb:[\w.:-]{3,300}$/.test(sourceRef)) throw new HttpError(400, "Missing Blackboard file reference");
    const posted = new Date(header(req, "x-posted-at"));
    if (!Number.isNaN(posted.getTime()) && posted.getTime() <= Date.now()) postedAt = posted;
  } else {
    sourceRef = `upload:${await sha256(data)}`;
  }

  let extracted;
  try {
    extracted = await extractSlides(data);
  } catch (err) {
    if (err instanceof PptxError) throw new HttpError(400, err.message);
    throw err;
  }

  const id = await storeSession({
    userId: profile.user_id,
    timeZone: profile.time_zone,
    course: token ? matchCourse(course, profile.courses) : course,
    fileName,
    source: token ? "blackboard" : "upload",
    sourceRef,
    postedAt,
    deck: extracted.deck,
    // From Blackboard, a portrait PDF is most likely a reading: keep it out of the summaries.
    // A file the student picks themselves is always summarised.
    skipped: token ? extracted.notSlides : null,
  });
  if (!id) return json({ ok: true, duplicate: true, message: "These slides were already added." });
  const deck = extracted.deck;
  if (token && extracted.notSlides) return json({ ok: true, id, skipped: extracted.notSlides });

  if (tooLittleText(deck)) return json({ ok: true, id, message: "Saved, but these slides are mostly pictures, so there's no text to summarise." });
  const ai = await aiFor(profile);
  if (!ai) return json({ ok: true, id, message: "Saved. Add your AI key in Settings to get the summary." });
  const work = summarizeStored(id, ai).catch((err) => {
    console.error("summary", id, err);
    return null;
  });
  if (token) {
    // The extension doesn't wait; the summary is written in the background.
    EdgeRuntime.waitUntil(work);
    return json({ ok: true, id });
  }
  const done = await work;
  return json({ ok: true, id, message: done ? "Summary ready." : "Saved. The summary will be retried tomorrow morning." });
});
