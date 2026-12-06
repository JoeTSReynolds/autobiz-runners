import { createRequire as __autobizCreateRequire } from 'node:module'; const require = __autobizCreateRequire(import.meta.url);

// scripts/secrets-health-run.ts
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
var WARN_DAYS = 14;
var DAY = 864e5;
var CLAUDE_TOKEN_DAYS = 365;
var GRAPH_ROOT = "https://graph.facebook.com/v26.0";
var AUTH_COOKIES = ["__Secure-3PSID", "SAPISID", "LOGIN_INFO"];
var day = (ms) => new Date(ms).toISOString().slice(0, 10);
var daysLeft = (ms, now) => Math.floor((ms - now) / DAY);
var byDate = (name, expires, now, renew) => {
  const left = daysLeft(expires, now);
  if (left < 0) return { name, status: "fail", detail: `expired ${day(expires)}. ${renew}` };
  return left <= WARN_DAYS ? { name, status: "warn", detail: `expires ${day(expires)} (${left} days). ${renew}` } : { name, status: "ok", detail: `valid until ${day(expires)}` };
};
var message = (body) => {
  const b = body;
  const e = b?.error;
  const text = [typeof e === "object" ? e?.message : e, b?.error_description, typeof b?.detail === "object" ? b.detail.message : b?.detail, b?.message].find((v) => typeof v === "string");
  return typeof text === "string" ? text.slice(0, 160).replace(/\s+/g, " ") : "";
};
var readJson = async (response) => response.json().catch(() => void 0);
function parseNetscape(text) {
  return text.split("\n").flatMap((line) => {
    const row = line.startsWith("#HttpOnly_") ? line.slice(10) : line;
    const parts = row.split("	");
    if (row.startsWith("#") || parts.length < 7) return [];
    return [{ domain: parts[0], name: parts[5], expires: Number(parts[4]) }];
  });
}
function firefoxToNetscape(rows) {
  const keep = rows.filter((r) => /(^|\.)(youtube|google)\.com$/.test(r.host));
  const expiry = (e) => e > 1e11 ? Math.floor(e / 1e3) : e;
  return ["# Netscape HTTP Cookie File", ...keep.map((r) => [`${r.isHttpOnly ? "#HttpOnly_" : ""}${r.host}`, r.host.startsWith(".") ? "TRUE" : "FALSE", r.path, r.isSecure ? "TRUE" : "FALSE", expiry(r.expiry), r.name, r.value].join("	"))].join("\n") + "\n";
}
function signedInCookies(rows, now) {
  const auth = rows.filter((r) => /(^|\.)youtube\.com$/.test(r.domain) && AUTH_COOKIES.includes(r.name));
  if (!AUTH_COOKIES.every((n) => auth.some((r) => r.name === n))) return { ok: false, why: `no signed-in YouTube cookies (${AUTH_COOKIES.join(", ")})` };
  const expires = Math.min(...auth.map((r) => r.expires * 1e3));
  return expires <= now ? { ok: false, why: `the sign-in cookies expired ${day(expires)}` } : { ok: true, expires };
}
var RENEW_COOKIES = "Renew: npm run cookies:youtube in autobiz-manager.";
async function checkCookies(secret, now, signedIn) {
  const name = "yt-dlp cookies (YTDLP_COOKIES)";
  if (!secret) return { name, status: "fail", detail: `secret is empty. ${RENEW_COOKIES}` };
  let text;
  try {
    text = gunzipSync(Buffer.from(secret, "base64")).toString("utf8");
  } catch {
    return { name, status: "fail", detail: `secret is not gzip+base64. ${RENEW_COOKIES}` };
  }
  const jar = signedInCookies(parseNetscape(text), now);
  if (!jar.ok) return { name, status: "fail", detail: `${jar.why}. ${RENEW_COOKIES}` };
  const dir = await mkdtemp(join(tmpdir(), "health-"));
  try {
    await writeFile(join(dir, "cookies.txt"), text, { mode: 384 });
    if (await signedIn(join(dir, "cookies.txt")) === "signed-out") return { name, status: "fail", detail: `YouTube says these cookies are signed out. ${RENEW_COOKIES}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return byDate(name, jar.expires, now, RENEW_COOKIES);
}
var ytDlpSignedIn = (file) => new Promise((done) => {
  execFile("yt-dlp", ["--cookies", file, "--flat-playlist", "-I", "1", "--print", "id", ":ythistory"], { timeout: 9e4 }, (error, stdout, stderr) => {
    const out = `${stdout}${stderr}`;
    if (/no longer valid|login details|sign in to view/i.test(out)) done("signed-out");
    else done(error ? "unknown" : "ok");
  });
});
async function checkYouTube(secretName, secret, clientId, clientSecret, fetchFn) {
  let token = {};
  try {
    token = JSON.parse(secret);
  } catch {
  }
  const handle = typeof token.handle === "string" ? token.handle : "";
  const name = `YouTube ${handle || secretName}`;
  const renew = `Renew: npm run youtube:authorize -- ${handle || "@<handle>"}, then update ${secretName}.`;
  if (typeof token.refresh_token !== "string") return { name, status: "fail", detail: `secret is missing or unreadable. ${renew}` };
  const refreshed = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: token.refresh_token, grant_type: "refresh_token" }).toString()
  });
  const body = await readJson(refreshed);
  if (!refreshed.ok || !body?.access_token) return { name, status: "fail", detail: `Google refused the token (${message(body) || refreshed.status}). ${renew}` };
  const channel = await fetchFn("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { authorization: `Bearer ${body.access_token}` } });
  const title = (await readJson(channel))?.items?.[0]?.snippet?.title;
  return { name, status: "ok", detail: title ? `signed in (${title})` : "signed in" };
}
async function checkInstagram(secretName, secret, fetchFn) {
  let token = {};
  try {
    token = JSON.parse(secret);
  } catch {
  }
  const name = `Instagram ${typeof token.username === "string" ? `@${token.username}` : secretName}`;
  const renew = `Renew: npm run instagram:connect -- @${typeof token.username === "string" ? token.username : "<username>"}, then update ${secretName}.`;
  if (typeof token.access_token !== "string" || typeof token.user_id !== "string") return { name, status: "fail", detail: `secret is missing or unreadable. ${renew}` };
  const response = await fetchFn(`${GRAPH_ROOT}/${encodeURIComponent(token.user_id)}?fields=username&access_token=${encodeURIComponent(token.access_token)}`);
  if (response.ok) return { name, status: "ok", detail: "token works" };
  return { name, status: "fail", detail: `Instagram refused the token (${message(await readJson(response)) || response.status}). ${renew}` };
}
function checkCrSession(secret, now) {
  const name = "Content Rewards session (CR_SESSION)";
  const renew = "Renew: npm run cr:connect, then gh secret set CR_SESSION (docs/cloud-runner.md).";
  let cookies = [];
  try {
    cookies = JSON.parse(secret).cookies ?? [];
  } catch {
  }
  const session = cookies.find((c) => c.name === "__Host-cr-session");
  if (!session || typeof session.expires !== "number") return { name, status: "fail", detail: `no session cookie in the secret. ${renew}` };
  return byDate(name, session.expires * 1e3, now, renew);
}
async function checkEleven(key, now, fetchFn) {
  const name = "ElevenLabs credits";
  if (!key) return { name, status: "fail", detail: "ELEVEN_LABS_API_KEY is empty" };
  const response = await fetchFn("https://api.elevenlabs.io/v1/user/subscription", { headers: { "xi-api-key": key } });
  const body = await readJson(response);
  if (!response.ok || typeof body?.character_limit !== "number" || typeof body.character_count !== "number") return { name, status: "fail", detail: `ElevenLabs refused the key (${message(body) || response.status})` };
  const left = body.character_limit - body.character_count;
  const reset = body.next_character_count_reset_unix ? `, resets ${day(body.next_character_count_reset_unix * 1e3)}` : "";
  return { name, status: left < body.character_limit * 0.1 ? "warn" : "ok", detail: `${left.toLocaleString("en-GB")} of ${body.character_limit.toLocaleString("en-GB")} characters left${reset}` };
}
async function checkCloudflare(token, account, now, fetchFn) {
  const name = "Cloudflare token";
  if (!token) return { name, status: "fail", detail: "CLOUDFLARE_API_TOKEN is empty" };
  const verify = (url) => fetchFn(url, { headers: { authorization: `Bearer ${token}` } });
  let response = await verify(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/tokens/verify`);
  if (!response.ok) response = await verify("https://api.cloudflare.com/client/v4/user/tokens/verify");
  const body = await readJson(response);
  if (!response.ok || !body?.success || body.result?.status !== "active") return { name, status: "fail", detail: `Cloudflare refused the token (${body?.result?.status ?? response.status}). Make a new one in the Cloudflare dashboard and update CLOUDFLARE_API_TOKEN.` };
  return body.result.expires_on ? byDate(name, Date.parse(body.result.expires_on), now, "Roll it in the Cloudflare dashboard.") : { name, status: "ok", detail: "active, no expiry" };
}
async function checkKey(name, key, url, init, fetchFn) {
  if (!key) return { name, status: "fail", detail: "secret is empty" };
  const response = await fetchFn(url, init);
  if (response.ok) return { name, status: "ok", detail: "key works" };
  return { name, status: "fail", detail: `refused (${response.status}${response.status === 402 ? ": out of credit" : ""})` };
}
function checkClaude(env, now) {
  const name = "Claude token";
  const renew = "Renew: claude setup-token, then gh secret set CLAUDE_CODE_OAUTH_TOKEN and npm run health:export.";
  if (env.CLAUDE_CHECK && env.CLAUDE_CHECK !== "0") return { name, status: "fail", detail: `the CLI could not answer with it. ${renew}` };
  const set = Date.parse(env.CLAUDE_TOKEN_SET ?? "");
  if (Number.isNaN(set)) return { name, status: env.CLAUDE_CHECK === "0" ? "ok" : "warn", detail: "set date unknown" };
  return byDate(name, set + CLAUDE_TOKEN_DAYS * DAY, now, renew);
}
var names = (list) => (list ?? "").split(",").map((s) => s.trim()).filter(Boolean);
async function runChecks(env, now, deps) {
  const f = deps.fetch;
  const guard = async (name, check) => {
    try {
      return await check();
    } catch (error) {
      return { name, status: "fail", detail: `check crashed: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}` };
    }
  };
  return Promise.all([
    guard("yt-dlp cookies (YTDLP_COOKIES)", () => checkCookies(env.YTDLP_COOKIES ?? "", now, deps.signedIn)),
    ...names(env.HEALTH_YOUTUBE).map((s) => guard(`YouTube ${s}`, () => checkYouTube(s, env[s] ?? "", env.YOUTUBE_DATA_API_CLIENT_ID ?? "", env.YOUTUBE_DATA_API_CLIENT_SECRET ?? "", f))),
    ...names(env.HEALTH_INSTAGRAM).map((s) => guard(`Instagram ${s}`, () => checkInstagram(s, env[s] ?? "", f))),
    guard("Claude token", () => checkClaude(env, now)),
    ...env.CR_SESSION !== void 0 ? [guard("Content Rewards session (CR_SESSION)", () => checkCrSession(env.CR_SESSION ?? "", now))] : [],
    ...env.ELEVEN_LABS_API_KEY !== void 0 ? [guard("ElevenLabs credits", () => checkEleven(env.ELEVEN_LABS_API_KEY ?? "", now, f))] : [],
    ...env.CLOUDFLARE_API_TOKEN !== void 0 ? [guard("Cloudflare token", () => checkCloudflare(env.CLOUDFLARE_API_TOKEN ?? "", env.CLOUDFLARE_ACCOUNT_ID ?? "", now, f))] : [],
    ...env.PEXELS_API_KEY !== void 0 ? [guard("Pexels", () => checkKey("Pexels", env.PEXELS_API_KEY, "https://api.pexels.com/v1/search?query=city&per_page=1", { headers: { authorization: env.PEXELS_API_KEY ?? "" } }, f))] : [],
    ...env.PIXABAY_API_KEY !== void 0 ? [guard("Pixabay", () => checkKey("Pixabay", env.PIXABAY_API_KEY, `https://pixabay.com/api/?key=${encodeURIComponent(env.PIXABAY_API_KEY ?? "")}&q=city&per_page=3`, {}, f))] : [],
    ...env.JINA_API_KEY !== void 0 ? [guard("Jina", () => checkKey("Jina", env.JINA_API_KEY, "https://r.jina.ai/https://example.com", { headers: { authorization: `Bearer ${env.JINA_API_KEY}` } }, f))] : []
  ]);
}
var ICON = { fail: "\u274C", warn: "\u26A0\uFE0F", ok: "\u2705" };
var RANK = { fail: 0, warn: 1, ok: 2 };
function report(results) {
  const bad = results.filter((r) => r.status !== "ok").length;
  return {
    title: bad ? `Secrets check: ${bad} need attention` : "Weekly secrets check: all OK",
    priority: bad ? "high" : "default",
    body: [...results].sort((a, b) => RANK[a.status] - RANK[b.status]).map((r) => `${ICON[r.status]} ${r.name}: ${r.detail}`).join("\n")
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = report(await runChecks(process.env, Date.now(), { fetch, signedIn: ytDlpSignedIn }));
  await mkdir("health-out", { recursive: true });
  await writeFile("health-out/report.txt", `${out.body}
`);
  await writeFile("health-out/title.txt", out.title);
  await writeFile("health-out/priority.txt", out.priority);
  console.log(`${out.title}
${out.body}`);
}
export {
  WARN_DAYS,
  checkCloudflare,
  checkCookies,
  checkCrSession,
  checkEleven,
  checkInstagram,
  checkYouTube,
  firefoxToNetscape,
  parseNetscape,
  report,
  runChecks,
  signedInCookies,
  ytDlpSignedIn
};
