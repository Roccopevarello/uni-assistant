// Storing class sessions and summarising them (Deno, uses the database).
import { AiKeyError, type AiClient } from "./ai.ts";
import { localNow } from "./deadlines.ts";
import { tooLittleText, type Deck } from "./pptx.ts";
import { adminClient } from "./server.ts";
import { summarizeSession, type SessionSummary } from "./summary.ts";

/** After this many failed tries, a session is left for the student to retry by hand. */
const MAX_ATTEMPTS = 3;

export interface NewSession {
  userId: string;
  timeZone: string;
  course: string;
  fileName: string;
  source: "blackboard" | "upload";
  sourceRef: string;
  postedAt: Date;
  deck: Deck;
  /** Why this file isn't summarised (not slides). Stored so it's not fetched again. */
  skipped?: string | null;
}

/** Saves a deck. Returns null when this file was already saved before. */
export async function storeSession(s: NewSession): Promise<string | null> {
  const empty = !s.skipped && tooLittleText(s.deck);
  const { data, error } = await adminClient()
    .from("class_sessions")
    .upsert(
      {
        user_id: s.userId,
        course: s.course,
        file_name: s.fileName,
        source: s.source,
        source_ref: s.sourceRef,
        posted_at: s.postedAt.toISOString(),
        session_date: localNow(s.timeZone, s.postedAt).date,
        slide_count: s.deck.slides.length,
        deck: s.deck,
        status: s.skipped ? "skipped" : empty ? "failed" : "pending",
        attempts: s.skipped || empty ? MAX_ATTEMPTS : 0,
        error: s.skipped ?? (empty ? "These slides are mostly pictures, so there's no text to summarise." : null),
      },
      { onConflict: "user_id,source_ref", ignoreDuplicates: true },
    )
    .select("id");
  if (error) throw error;
  return data?.[0]?.id ?? null;
}

export interface SummarisedSession {
  id: string;
  course: string;
  title: string;
}

/** Summarises one stored session. Returns its new title, or null when it failed. */
export async function summarizeStored(id: string, ai: AiClient): Promise<SummarisedSession | null> {
  const db = adminClient();
  const { data: row, error } = await db.from("class_sessions").select("id, course, file_name, deck, attempts").eq("id", id).single();
  if (error || !row) throw error ?? new Error("session not found");
  let summary: SessionSummary;
  try {
    summary = await summarizeSession(ai, { course: row.course, fileName: row.file_name, deck: row.deck as Deck });
  } catch (err) {
    if (err instanceof AiKeyError) throw err; // the whole run stops; the session stays pending
    console.error("summary", id, err);
    await db
      .from("class_sessions")
      .update({ status: "failed", attempts: row.attempts + 1, error: "The AI couldn't summarise these slides. It will try again tomorrow." })
      .eq("id", id);
    return null;
  }
  const { error: uErr } = await db
    .from("class_sessions")
    .update({ status: "done", summary, error: null, attempts: row.attempts + 1, summarized_at: new Date().toISOString() })
    .eq("id", id);
  if (uErr) throw uErr;
  return { id, course: row.course, title: summary.title };
}

/** Summarises a student's waiting sessions, oldest first, until the time runs out. */
export async function summarizePending(userId: string, ai: AiClient, deadline: number, limit = 8): Promise<SummarisedSession[]> {
  const { data, error } = await adminClient()
    .from("class_sessions")
    .select("id")
    .eq("user_id", userId)
    .in("status", ["pending", "failed"])
    .lt("attempts", MAX_ATTEMPTS)
    .order("posted_at")
    .limit(limit);
  if (error) throw error;
  const done: SummarisedSession[] = [];
  for (const { id } of data ?? []) {
    if (Date.now() > deadline) break;
    const s = await summarizeStored(id, ai);
    if (s) done.push(s);
  }
  return done;
}
