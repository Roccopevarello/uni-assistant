const $ = (id) => document.getElementById(id);

function show(result) {
  const el = $("status");
  if (!result) {
    el.textContent = "Not checked yet.";
    el.className = "";
    return;
  }
  const when = result.at ? `${new Date(result.at).toLocaleString()}: ` : "";
  el.textContent = when + result.message + (result.problems?.length ? `\nSkipped: ${result.problems.join("; ")}` : "");
  el.className = result.ok ? "" : "error";
}

function validLink(v) {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.hostname.endsWith(".supabase.co") && u.pathname.endsWith("/functions/v1/slides") && /^[a-f0-9]{64}$/.test(u.searchParams.get("token") ?? "");
  } catch {
    return false;
  }
}

const s = await chrome.storage.local.get(["link", "lastResult", "wholeTerm"]);
$("link").value = s.link ?? "";
$("wholeTerm").checked = Boolean(s.wholeTerm);
show(s.lastResult);

$("save").addEventListener("click", async () => {
  const link = $("link").value.trim();
  if (!validLink(link)) {
    show({ ok: false, message: "That isn't the slides link. Copy it again from the app's Settings." });
    return;
  }
  await chrome.storage.local.set({ link, wholeTerm: $("wholeTerm").checked });
  show({ ok: true, message: "Saved. Checking Blackboard now…" });
  show(await chrome.runtime.sendMessage({ type: "check-now" }));
});

$("check").addEventListener("click", async () => {
  show({ ok: true, message: "Checking Blackboard…" });
  show(await chrome.runtime.sendMessage({ type: "check-now" }));
});
