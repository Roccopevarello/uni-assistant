// Runs the Blackboard check about once a day: on a timer, and when the student
// opens Blackboard. Settings and the last result live in chrome.storage.local.
import { SignedOutError, syncSlides } from "./blackboard.js";

const BLACKBOARD = "https://blackboard.ie.edu";
const EVERY_MS = 20 * 60 * 60 * 1000; // at most one check per 20 hours
const LOOKBACK_DAYS = 30; // slides posted in the last 30 days, unless "whole term" is on

async function settings() {
  return chrome.storage.local.get(["link", "lastRun", "lastResult", "wholeTerm"]);
}

async function setBadge(text, color) {
  await chrome.action.setBadgeText({ text });
  if (color) await chrome.action.setBadgeBackgroundColor({ color });
}

let running = null;

async function runCheck(force = false) {
  if (running) return running;
  running = (async () => {
    const s = await settings();
    if (!s.link) return { ok: false, message: "Paste your slides link first." };
    if (!force && s.lastRun && Date.now() - s.lastRun < EVERY_MS) return s.lastResult;

    let result;
    try {
      const res = await fetch(s.link, { method: "GET" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `Uni Assistant answered ${res.status}`);
      const known = new Set(body.known ?? []);
      const since = s.wholeTerm ? null : new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString();
      const out = await syncSlides({
        bbFetch: (path) => fetch(`${BLACKBOARD}${path}`, { credentials: "include", headers: { accept: "application/json" } }),
        known,
        since,
        send: async (slide, course, file) => {
          const up = await fetch(s.link, {
            method: "POST",
            headers: {
              "content-type": "application/octet-stream",
              "x-course": encodeURIComponent(course.name),
              "x-file-name": encodeURIComponent(slide.fileName),
              "x-source-ref": slide.ref,
              "x-posted-at": slide.postedAt ?? "",
            },
            body: file,
          });
          if (!up.ok) {
            const err = await up.json().catch(() => ({}));
            throw new Error(err.error ?? `upload ${up.status}`);
          }
        },
      });
      result = {
        ok: true,
        at: Date.now(),
        message: `Checked ${out.courses} courses, sent ${out.sent} new slide deck${out.sent === 1 ? "" : "s"}.`,
        problems: out.problems.slice(0, 5),
      };
      await chrome.storage.local.set({ lastRun: Date.now(), lastResult: result });
      await setBadge(out.sent ? String(out.sent) : "", "#2F5BD3");
    } catch (err) {
      const signedOut = err instanceof SignedOutError;
      result = {
        ok: false,
        at: Date.now(),
        message: signedOut ? "Sign in to Blackboard in Chrome, then it will try again." : err.message,
      };
      await chrome.storage.local.set({ lastResult: result });
      await setBadge("!", "#B3261E");
    }
    return result;
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

chrome.runtime.onInstalled.addListener(() => chrome.alarms.create("check", { periodInMinutes: 180 }));
chrome.runtime.onStartup.addListener(() => chrome.alarms.create("check", { periodInMinutes: 180 }));
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "check") runCheck();
});
// Opening Blackboard refreshes the sign-in, so it's a good moment to check.
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
  if (info.status === "complete" && tab.url?.startsWith(BLACKBOARD)) runCheck();
});
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "check-now") {
    runCheck(true).then(reply);
    return true; // answers asynchronously
  }
  return false;
});
