import * as DocumentPicker from "expo-document-picker";
import React, { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { dayLabel } from "../lib/dates";
import { callFunction } from "../lib/supabase";
import type { ClassSession, Profile } from "../lib/types";
import { Body, Bullets, Button, Card, Chips, Field, Notice, useTheme } from "../ui";

const SLIDE_TYPES = [
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-powerpoint",
  "application/pdf",
  ".pptx",
  ".ppt",
  ".pdf",
];
const ALL = "All courses";

async function readAsset(asset: DocumentPicker.DocumentPickerAsset): Promise<ArrayBuffer> {
  if (asset.file) return asset.file.arrayBuffer(); // web
  const res = await fetch(asset.uri);
  return res.arrayBuffer();
}

function AddSlides({ profile, reload }: { profile: Profile; reload: () => Promise<void> }) {
  const [course, setCourse] = useState<string>(profile.courses[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const t = useTheme();

  async function pick() {
    setMsg(null);
    const res = await DocumentPicker.getDocumentAsync({ type: SLIDE_TYPES, multiple: false, copyToCacheDirectory: true });
    if (res.canceled || !res.assets?.length) return;
    const asset = res.assets[0];
    if (!/\.(pptx|ppt|pdf)$/i.test(asset.name)) {
      setMsg({ text: "Pick PowerPoint slides (.pptx or .ppt) or a PDF.", tone: "error" });
      return;
    }
    setBusy(true);
    try {
      const out = await callFunction<{ ok: boolean; message?: string }>("slides", await readAsset(asset), {
        "content-type": "application/octet-stream",
        "x-course": encodeURIComponent(course.trim()),
        "x-file-name": encodeURIComponent(asset.name),
      });
      setMsg({ text: out.message ?? "Added.", tone: "ok" });
      await reload();
    } catch (e) {
      setMsg({ text: (e as Error).message, tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Add slides yourself">
      <Body muted>For a deck that isn't on Blackboard, or before the extension is set up. Pick the course, then the slides: PowerPoint (.pptx or .ppt) or PDF.</Body>
      {profile.courses.length ? (
        <Chips options={profile.courses} value={course} onChange={setCourse} />
      ) : (
        <Field label="Course" value={course} onChangeText={setCourse} autoCapitalize="words" placeholder="Econometrics" />
      )}
      <Button label="Choose slides" onPress={pick} busy={busy} disabled={!course.trim()} />
      {busy ? <Text style={{ color: t.muted }}>Reading the slides and writing the summary. This can take a minute.</Text> : null}
      {msg ? msg.tone === "error" ? <Notice tone="error" text={msg.text} /> : <Text style={{ color: t.muted }}>{msg.text}</Text> : null}
    </Card>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const t = useTheme();
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: t.text, fontSize: 14, fontWeight: "700" }}>{title}</Text>
      {children}
    </View>
  );
}

function SessionCard({ s, showCourse, reload }: { s: ClassSession; showCourse: boolean; reload: () => Promise<void> }) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sum = s.summary;
  const meta = [showCourse ? s.course : null, `${s.slide_count} slides`].filter(Boolean).join(" · ");

  async function retry() {
    setBusy(true);
    setError(null);
    try {
      const out = await callFunction<{ ok: boolean; message: string }>("slides", { action: "summarize", id: s.id });
      if (!out.ok) setError(out.message);
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <View style={{ gap: 4 }}>
        <Text style={{ color: t.muted, fontSize: 13 }}>{meta}</Text>
        <Text style={{ color: t.text, fontSize: 17, fontWeight: "600" }}>{sum?.title ?? s.file_name}</Text>
      </View>
      {s.status === "done" && sum ? (
        <>
          <Body>{sum.overview}</Body>
          <Bullets items={sum.keyPoints} />
          {open ? (
            <View style={{ gap: 12 }}>
              {sum.concepts.length ? (
                <Section title="Key terms">
                  <Bullets items={sum.concepts.map((c) => `${c.term}: ${c.explanation}`)} />
                </Section>
              ) : null}
              {sum.toDo.length ? (
                <Section title="Before next class">
                  <Bullets items={sum.toDo} />
                </Section>
              ) : null}
              {sum.reviewQuestions.length ? (
                <Section title="Test yourself">
                  <Bullets items={sum.reviewQuestions} />
                </Section>
              ) : null}
              <Text style={{ color: t.muted, fontSize: 13 }}>
                From {s.file_name}
                {s.source === "blackboard" ? " on Blackboard" : ""}
              </Text>
            </View>
          ) : null}
          <Pressable accessibilityRole="button" onPress={() => setOpen(!open)}>
            <Text style={{ color: t.accent, fontWeight: "600", fontSize: 15 }}>{open ? "Show less" : "Key terms, to-dos and questions"}</Text>
          </Pressable>
        </>
      ) : s.status === "pending" ? (
        <Body muted>The summary is on its way. It's written as soon as the slides arrive, or with tomorrow's briefing at the latest.</Body>
      ) : (
        <>
          <Notice text={s.error ?? "The summary couldn't be written."} />
          <Button label="Try again" kind="secondary" onPress={retry} busy={busy} />
        </>
      )}
      {error ? <Notice tone="error" text={error} /> : null}
    </Card>
  );
}

export default function Summary({
  profile,
  sessions,
  reload,
  goToSettings,
}: {
  profile: Profile;
  sessions: ClassSession[];
  reload: () => Promise<void>;
  goToSettings: () => void;
}) {
  const t = useTheme();
  const [filter, setFilter] = useState(ALL);
  const courses = useMemo(() => [...new Set(sessions.map((s) => s.course))].sort(), [sessions]);
  const shown = filter === ALL ? sessions : sessions.filter((s) => s.course === filter);

  // Newest day first, sessions of the same day together.
  const days: { date: string; items: ClassSession[] }[] = [];
  for (const s of shown) {
    const last = days[days.length - 1];
    if (last?.date === s.session_date) last.items.push(s);
    else days.push({ date: s.session_date, items: [s] });
  }

  return (
    <View style={{ gap: 14 }}>
      <Body muted>
        A summary of every class, from the slides your professors post on Blackboard. New slides are picked up every day.
      </Body>
      {!profile.ai_key_hint ? (
        <Card title="Add your AI key first">
          <Body>Summaries are written with your own Claude or ChatGPT key.</Body>
          <Button label="Open settings" onPress={goToSettings} />
        </Card>
      ) : null}
      {!profile.has_blackboard_login && !profile.last_slides_sync ? (
        <Card title="Connect Blackboard">
          <Body>Sign in to Blackboard once in Settings. After that, new slides are found and summarised every morning.</Body>
          <Button label="Connect Blackboard" kind="secondary" onPress={goToSettings} />
        </Card>
      ) : null}
      {courses.length > 1 ? <Chips options={[ALL, ...courses]} value={filter} onChange={setFilter} /> : null}
      {days.length ? (
        days.map((d) => (
          <View key={d.date} style={{ gap: 10 }}>
            <Text style={{ color: t.muted, fontSize: 13, fontWeight: "600" }}>{dayLabel(d.date)}</Text>
            {d.items.map((s) => (
              <SessionCard key={s.id} s={s} showCourse={filter === ALL} reload={reload} />
            ))}
          </View>
        ))
      ) : (
        <Card title="No class summaries yet">
          <Body muted>When your professors post slides, a summary of each session shows up here.</Body>
        </Card>
      )}
      <AddSlides profile={profile} reload={reload} />
    </View>
  );
}
