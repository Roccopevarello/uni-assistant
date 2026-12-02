// Starts sign-in: mailbox (Microsoft / Outlook or Google) or Blackboard.
import { randomToken, sha256b64url } from "../_shared/crypto.ts";
import { blackboardAuthorizeUrl } from "../_shared/blackboard.ts";
import { authorizeUrl, type MailProvider } from "../_shared/mail.ts";
import { adminClient, allowedReturn, blackboardApp, HttpError, json, oauthApp, requireUser, serve } from "../_shared/server.ts";

serve(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "Use POST");
  const user = await requireUser(req);
  const { provider, return_to } = (await req.json()) as { provider: MailProvider | "blackboard"; return_to?: string };
  if (provider !== "microsoft" && provider !== "google" && provider !== "blackboard") throw new HttpError(400, "Unknown provider");
  const bb = provider === "blackboard" ? blackboardApp() : null;
  if (provider === "blackboard" && !bb) {
    throw new HttpError(503, "Blackboard sign-in isn't switched on yet: the university still has to approve the app. Use the Chrome extension for now.");
  }

  const state = randomToken();
  const verifier = randomToken(48);
  const db = adminClient();
  // Clear abandoned attempts older than an hour.
  await db.from("oauth_states").delete().lt("created_at", new Date(Date.now() - 3_600_000).toISOString());
  const { error } = await db.from("oauth_states").insert({
    state,
    user_id: user.id,
    provider,
    verifier,
    return_to: allowedReturn(return_to),
  });
  if (error) throw error;
  if (bb) return json({ url: blackboardAuthorizeUrl(bb, state) });
  return json({ url: authorizeUrl(provider as MailProvider, oauthApp(provider as MailProvider), state, await sha256b64url(verifier)) });
});
