/**
 * Ads (AdMob). The full-screen ad after a game is the app's alone; the server pays for the rewarded ones:
 * - a coin video: settings.ads.coins coins, at most settings.ads.coinVideos a day;
 * - Watch & Earn: one video a day for settings.watchEarn's 30 gifts in a row (after the 30th, the 1st again). A missed day
 *   uses one of his streak saves this month (settings.ads.saves, vipSaves for a VIP); with none left he starts at day 1.
 * Google itself tells us a video was watched (server-side verification, GET /api/ads/reward, signed): the app can't fake
 * it. When AdMob has no video for him, the app says so (POST /api/ads/noad): no gift, but that day doesn't break his
 * streak (he waits for a video, days on end if need be). Days and months are Algeria's (missions.ts).
 */
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { db, forPlayer, grantVip, ledger, settings, signedIn } from "./accounts.js";
import { dayKey } from "./missions.js";
import type { AdSettings } from "./plans.js";

export class AdError extends Error {}

/** His record's ads field. */
export type AdState = {
  day?: number; at?: string; // Watch & Earn: the day he took last (1–30), and when ("d-2026-12-17")
  saveMonth?: string; saves?: number; // streak saves used this month ("2026-12")
  waited?: string; // the last day he asked and AdMob had no video ("d-2026-12-17"): his streak waits with him
  coinDay?: string; coinVideos?: number; // coin videos today
};

const DAY_MS = 86_400_000;
const dayNumber = (key: string) => Math.round(Date.parse(key.slice(2)) / DAY_MS);
const monthOf = (now: number) => dayKey(now).slice(2, 9);

/** Watch & Earn today: taken already or not, the day he gets (1–[days]), the saves it uses, the saves left. */
export function watchToday(s: AdState | null | undefined, vip: boolean, a: AdSettings, days: number, now = Date.now()) {
  const today = dayKey(now), month = monthOf(now);
  const used = s?.saveMonth === month ? Number(s.saves) || 0 : 0;
  const savesLeft = Math.max(0, (vip ? a.vipSaves : a.saves) - used);
  const last = Number(s?.day) || 0;
  if (s?.at === today && last) return { taken: true, day: last, uses: 0, savesLeft };
  // Missed days count from his last day taken, or the last he waited for a video if later.
  const from = s?.at && s.waited && s.waited > s.at ? s.waited : s?.at;
  const missed = from && last ? Math.max(0, dayNumber(today) - dayNumber(from) - 1) : Infinity;
  const keep = missed <= savesLeft;
  return { taken: false, day: keep ? (last % days) + 1 : 1, uses: keep ? missed : 0, savesLeft: keep ? savesLeft - missed : savesLeft };
}

/** Coin videos left today. */
export const coinVideosLeft = (s: AdState | null | undefined, a: AdSettings, now = Date.now()) =>
  Math.max(0, a.coinVideos - (s?.coinDay === dayKey(now) ? Number(s.coinVideos) || 0 : 0));

/** What the app shows: Watch & Earn's day, taken or not, the saves left, the coin videos left, the 30 gifts. */
export async function adState(idToken: string) {
  const { uid } = await signedIn(idToken);
  const u = await (await db()).collection("users").getOne(uid, { fields: "ads,vip" });
  const { ads: a, watchEarn } = settings();
  const w = watchToday(u.ads, u.vip === true, a, watchEarn.length);
  return { day: w.day, taken: w.taken, savesLeft: w.savesLeft, coinVideos: coinVideosLeft(u.ads, a), gifts: watchEarn, coins: a.coins };
}

/** Watch & Earn's gift of today, his. */
async function giveWatch(uid: string) {
  const { ads: a, watchEarn } = settings();
  const gift = await forPlayer(uid, async () => {
    const client = await db();
    const u = await client.collection("users").getOne(uid, { fields: "ads,vip,avatars" });
    const s: AdState = u.ads ?? {};
    const w = watchToday(s, u.vip === true, a, watchEarn.length);
    if (w.taken) throw new AdError("taken");
    const month = monthOf(Date.now());
    const gift = watchEarn[w.day - 1];
    const owns: number[] = u.avatars ?? [];
    const next: AdState = {
      ...s,
      day: w.day,
      at: dayKey(),
      ...(w.uses ? { saveMonth: month, saves: (s.saveMonth === month ? Number(s.saves) || 0 : 0) + w.uses } : {}),
    };
    const batch = client.createBatch();
    batch.collection("users").update(uid, {
      ads: next,
      ...(gift.coins ? { "coins+": gift.coins } : {}),
      ...(gift.diamonds ? { "diamonds+": gift.diamonds } : {}),
      ...(gift.avatar && !owns.includes(gift.avatar) ? { avatars: [...owns, gift.avatar] } : {}),
    });
    ledger(batch, uid, gift.coins, gift.diamonds, "ad", `watch & earn day ${w.day}`);
    await batch.send();
    return { ...gift, day: w.day };
  });
  // (after his lock: grantVip takes it too)
  if (gift.proDays) await grantVip(uid, "pro", gift.proDays);
  if (gift.vipDays) await grantVip(uid, "vip", gift.vipDays);
  return gift;
}

/** A coin video's coins, his (none once today's are used). */
function giveCoins(uid: string) {
  const a = settings().ads;
  return forPlayer(uid, async () => {
    const client = await db();
    const { ads } = await client.collection("users").getOne(uid, { fields: "ads" });
    if (coinVideosLeft(ads, a) <= 0) throw new AdError("no more");
    const s: AdState = ads ?? {}, today = dayKey();
    const batch = client.createBatch();
    batch.collection("users").update(uid, {
      ads: { ...s, coinDay: today, coinVideos: (s.coinDay === today ? Number(s.coinVideos) || 0 : 0) + 1 },
      "coins+": a.coins,
    });
    ledger(batch, uid, a.coins, 0, "ad", "coin video");
    await batch.send();
    return { coins: a.coins };
  });
}

/** AdMob had no video for him: no gift, but today won't count as missed (he takes it once a video comes). */
export async function noAdDay(idToken: string) {
  const { uid } = await signedIn(idToken);
  await forPlayer(uid, async () => {
    const client = await db();
    const { ads } = await client.collection("users").getOne(uid, { fields: "ads" });
    await client.collection("users").update(uid, { ads: { ...(ads ?? {}), waited: dayKey() } });
  });
  return { waited: true };
}

// ---- Google's signed callback ----

const KEYS_URL = "https://www.gstatic.com/admob/reward/verifier-keys.json";
let keys: Map<number, KeyObject> = new Map();
let keysAt = 0;

async function keyFor(id: number) {
  if (!keys.has(id) && Date.now() - keysAt > 60_000) {
    const res = await fetch(KEYS_URL);
    const json = (await res.json()) as { keys: { keyId: number; pem: string }[] };
    keys = new Map(json.keys.map((k) => [Number(k.keyId), createPublicKey(k.pem)]));
    keysAt = Date.now();
  }
  return keys.get(id);
}

/** True when [query] (the callback's, as sent) is signed by Google: what comes before "&signature=" is what was signed. */
export async function signedByGoogle(query: string) {
  const key = await keyFor(Number(new URLSearchParams(query).get("key_id")));
  return !!key && signedWith(query, key);
}

/** [query]'s signature checked with [key]. */
export function signedWith(query: string, key: KeyObject) {
  const cut = query.indexOf("&signature="), signature = new URLSearchParams(query).get("signature");
  return cut >= 0 && !!signature && verify("sha256", Buffer.from(query.slice(0, cut)), key, Buffer.from(signature, "base64url"));
}

// ponytail: callbacks seen live in memory (a restart forgets them); Google sends each once, and an old one is refused
// by its time, so a replay would need a signed callback less than an hour old. A table if that ever matters.
const seen = new Map<string, number>();
const HOUR_MS = 3_600_000;

/**
 * GET /api/ads/reward: Google says [user_id] watched a video to the end; custom_data says which ("coins", "watch").
 * Anything else signed (AdMob's own test of the URL) is fine and gives nothing. Answers whether it was signed.
 */
export async function rewardCallback(query: string): Promise<boolean> {
  if (!(await signedByGoogle(query))) return false;
  const p = new URLSearchParams(query);
  const uid = p.get("user_id") ?? "", kind = p.get("custom_data") ?? "", tx = p.get("transaction_id") ?? "";
  const at = Number(p.get("timestamp")) || 0;
  const now = Date.now();
  for (const [id, t] of seen) if (now - t > HOUR_MS) seen.delete(id);
  if (!uid || !tx || seen.has(tx) || Math.abs(now - at) > HOUR_MS) return true;
  seen.set(tx, now);
  try {
    if (kind === "coins") await giveCoins(uid);
    else if (kind === "watch") await giveWatch(uid);
  } catch (e) {
    if (!(e instanceof AdError)) console.warn("ads: reward failed", uid, kind, e);
  }
  return true;
}
