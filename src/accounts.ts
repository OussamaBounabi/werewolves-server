import { randomBytes } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import PocketBase, { BaseAuthStore, ClientResponseError, getTokenPayload, isTokenExpired, type RecordModel } from "pocketbase";
import { firebaseAdmin, pushTo } from "./push.js";
import { vanishChats } from "./chat.js";
import { dropOldFlames } from "./flames.js";
import { dropOldStories } from "./stories.js";
import { endStaleCalls } from "./calls.js";
import { setHidden } from "./presence.js";
import { AVATARS, avatarIds, FRAMES, frameIds, FREE_AVATARS } from "./avatars.js";
import { claimable, DAILY_BONUS, dayKey, weekKey, type Counters } from "./missions.js";
import { atNight, reached } from "./achievements.js";
import { clanProTick, refreshAllPro, refreshProOf } from "./clanPro.js";
import { ClanError, clanWeek, dropClosedRoomLines, leaveClan } from "./clans.js";
import { leaveGroup } from "./groups.js";
import { BOOST_MS, dailyNext, dailyTaken, freeSpins, spin } from "./daily.js";
import {
  eventFactor, hasBadWord, missionsNow, prizeFor, settingsNow, storeNow, type ChestPlan, type GameEvent, type MissionPlan, type Moderator, type RewardTier,
  type Scheduled, type Settings, type StakePlan, type StorePlan,
} from "./plans.js";

/**
 * Player accounts. Players log in with Firebase Auth, as before: the server checks their Firebase ID
 * tokens (firebase-admin with the project id only: no service account). Their data lives on our
 * PocketBase (same VPS), which this server reads and writes as a superuser: game results, rewards,
 * purchases, missions, the welcome gift, where each player is. The only file that talks to the database:
 * moving to another one means rewriting it.
 * Needs POCKETBASE_URL, POCKETBASE_SUPERUSER_EMAIL and POCKETBASE_SUPERUSER_PASSWORD, and FIREBASE_PROJECT_ID
 * to know the players (.env). Without them (tests, local bots) players join as guests and nothing is recorded.
 */
try {
  process.loadEnvFile(); // .env next to package.json (git-ignored)
} catch {}

/** Who a Firebase ID token belongs to. */
export type FirebaseUser = { uid: string; email: string; emailVerified: boolean; provider: string };
/** Checks a Firebase ID token (signature, project, expiry): who it belongs to, or it throws. */
export type VerifyToken = (idToken: string) => Promise<FirebaseUser>;

/** The real check, with Google's public keys (fetched and cached by firebase-admin). */
export function firebaseVerifier(projectId: string): VerifyToken {
  const auth = getAuth(initializeApp({ projectId }, `accounts-${projectId}`));
  return async (idToken) => {
    const token = await auth.verifyIdToken(idToken);
    return {
      uid: token.uid,
      email: String(token.email ?? "").toLowerCase(),
      emailVerified: token.email_verified === true,
      provider: String(token.firebase?.sign_in_provider ?? ""),
    };
  };
}

let pb: PocketBase | null = null;
let superuser = { email: "", password: "" };
let signingIn: Promise<unknown> | null = null;
let verifyToken: VerifyToken = async () => {
  throw new Error("accounts disabled");
};
export let accountsEnabled = false;

/**
 * Points the server at a PocketBase and its superuser, and at the check of Firebase ID tokens (done from
 * .env at start; the tests use their own PocketBase and a stand-in for Firebase). Without that check
 * (the admin scripts need none), players are only guests.
 */
export function connectAccounts(url: string, email: string, password: string, verify: VerifyToken | null) {
  pb = new PocketBase(url, new BaseAuthStore());
  pb.autoCancellation(false); // the server sends the same request for many players at once
  superuser = { email, password };
  signingIn = null;
  verifyToken = verify ?? (async () => {
    throw new Error("no FIREBASE_PROJECT_ID");
  });
  accountsEnabled = verify !== null;
}

const testing = process.env.NODE_ENV === "test" || process.argv.some((arg) => arg.includes("mocha"));
const { FIREBASE_PROJECT_ID, POCKETBASE_URL, POCKETBASE_SUPERUSER_EMAIL, POCKETBASE_SUPERUSER_PASSWORD } = process.env;
if (POCKETBASE_URL && POCKETBASE_SUPERUSER_EMAIL && POCKETBASE_SUPERUSER_PASSWORD && !testing) {
  // (tests never touch the real ones)
  const verify = FIREBASE_PROJECT_ID ? firebaseVerifier(FIREBASE_PROJECT_ID) : null;
  connectAccounts(POCKETBASE_URL, POCKETBASE_SUPERUSER_EMAIL, POCKETBASE_SUPERUSER_PASSWORD, verify);
}

/** The client, signed in as the superuser (again, when its token is about to expire). */
export async function db(): Promise<PocketBase> {
  if (!pb) {
    throw new Error("no PocketBase: set POCKETBASE_URL, POCKETBASE_SUPERUSER_EMAIL and POCKETBASE_SUPERUSER_PASSWORD in .env");
  }
  if (!pb.authStore.isValid || isTokenExpired(pb.authStore.token, 300)) {
    const client = pb;
    signingIn ??= client
      .collection("_superusers")
      .authWithPassword(superuser.email, superuser.password)
      .finally(() => (signingIn = null));
    await signingIn;
  }
  return pb;
}

const notFound = (e: unknown) => e instanceof ClientResponseError && e.status === 404;

/** [record], or null if there's none. */
export async function maybe(record: Promise<RecordModel>): Promise<RecordModel | null> {
  try {
    return await record;
  } catch (e) {
    if (notFound(e)) return null;
    throw e;
  }
}

/** Where a player's coins and diamonds came from or went (wallet_log), for the admin app. */
export type Source =
  | "game" | "mission" | "daily" | "wheel" | "achievement" | "store" | "gift" | "pack" | "free" | "welcome" | "vip" | "ranking"
  | "stake" | "clan" | "chest" | "admin" | "throw" | "ad";

/** One change of [user]'s coins and diamonds, written in [batch] with the change itself (nothing when both are 0). */
export function ledger(batch: ReturnType<PocketBase["createBatch"]>, user: string, coins: number, diamonds: number, source: Source, note = "") {
  if (coins || diamonds) batch.collection("wallet_log").create({ user, coins, diamonds, source, note: note.slice(0, 100) });
}

/**
 * Runs [fn] for one player at a time. His writes read his record first (what he owns, his stats), then
 * write it back; the server is one process, so this keeps two of them from crossing.
 */
const queues = new Map<string, Promise<unknown>>();
export function forPlayer<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(uid) ?? Promise.resolve()).then(fn, fn);
  const done = run.catch(() => {});
  queues.set(uid, done);
  done.then(() => queues.get(uid) === done && queues.delete(uid));
  return run;
}

/** A Firebase ID token that doesn't check out (expired, forged, another project's…), or none. */
export class AuthError extends Error {}

/** Who an app's Firebase ID token belongs to. */
export async function signedIn(idToken: string): Promise<FirebaseUser> {
  if (!pb) throw new AuthError("accounts disabled");
  if (!idToken) throw new AuthError("no token");
  try {
    return await verifyToken(idToken);
  } catch {
    throw new AuthError("auth");
  }
}

export type Account = {
  uid: string;
  name: string;
  avatar: number;
  frame: number;
  vip: boolean;
  vipPro: boolean;
  roleCardDay: string; // the day a VIP last played the role a Master card chose
  roleCardUsed: number; // …and how many he played that day
  roomLook: unknown; // a VIP Pro's saved room name and style (rooms/perks.ts checks it)
  coins?: number; // when he joined (a staked table checks it; the stake is taken when the game starts)
  xp?: number;
};

/** "pro", "vip" or "": the badge a player wears by his name (a VIP Pro is a VIP too). */
export const vipLevel = (u: Record<string, any> | null | undefined): "" | "vip" | "pro" =>
  u?.vipPro === true ? "pro" : u?.vip === true ? "vip" : "";

/** The account behind an app's Firebase ID token, with its display name and avatar. Throws if invalid. */
export async function accountFor(idToken: string): Promise<Account> {
  const { uid } = await signedIn(idToken);
  const user = await maybe((await db()).collection("users").getOne(uid));
  if (!user?.username) throw new AuthError("no profile"); // not set up yet: no username
  await checkBan(user);
  return {
    uid,
    name: String(user.name || user.username),
    avatar: Number(user.avatar) || 0,
    frame: Number(user.frame) || 0,
    vip: user.vip === true,
    vipPro: user.vipPro === true, // (a VIP Pro is a VIP too)
    roleCardDay: String(user.roleCardDay ?? ""),
    roleCardUsed: Number(user.roleCardUsed) || 0,
    roomLook: user.roomLook ?? null,
    coins: Number(user.coins) || 0,
    xp: Number(user.xp) || 0,
  };
}

/** A VIP Pro's room name and style, kept for every room he hosts (already checked by rooms/perks.ts). */
export async function saveRoomLook(uid: string, look: { name: string; style: string }) {
  await (await db()).collection("users").update(uid, { roomLook: look });
}

/** Who uses the admin app: the owner (everything) or a moderator (rooms, reports, bans, support, clans). */
export type Staff = { uid: string; email: string; role: "owner" | "moderator" };

/**
 * The admin behind this Firebase ID token, or null: the owner's e-mails are ADMIN_EMAILS (.env, comma-separated); the
 * moderators are the owner's list (plan "staff", by account).
 */
export async function adminRole(idToken: string): Promise<Staff | null> {
  const owners = new Set((process.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
  if (!pb) return null;
  try {
    const { uid, email } = await signedIn(idToken);
    if (email && owners.has(email)) return { uid, email, role: "owner" };
    if ((plans.staff ?? []).some((m) => m.uid === uid)) return { uid, email, role: "moderator" };
    return null;
  } catch {
    return null;
  }
}

/** Whether this Firebase ID token belongs to the owner or a moderator (the admin app may watch any room). */
export const isAdmin = async (idToken: string) => (await adminRole(idToken)) !== null;

/** An e-mail login whose e-mail isn't checked yet (he hasn't tapped Firebase's link). Google's always is. */
const unverified = (user: FirebaseUser) => user.provider === "password" && !user.emailVerified;

/**
 * The PocketBase account of a Firebase user: found by his uid, or made for him with his private info once he has
 * picked his username and name ([first]: checks them, and throws if they don't do) and, on an e-mail login, checked
 * his e-mail. Null: none yet. His e-mail follows Firebase's. Nobody logs in to PocketBase with a password, but it wants
 * one: a random one nobody knows.
 */
async function ensurePlayer(user: FirebaseUser, first?: () => { username: string; name: string }): Promise<RecordModel | null> {
  if (!user.email) throw new AuthError("no e-mail on this Firebase account");
  return forPlayer(user.uid, async () => {
    const client = await db();
    const found = await maybe(client.collection("users").getOne(user.uid));
    if (found && found.email === user.email && found.verified === user.emailVerified) return found;
    if (!found && !first) return null;
    if (!found && unverified(user)) throw new ProfileError("unverified", 409);
    const batch = client.createBatch();
    if (found) {
      batch.collection("users").update(user.uid, { email: user.email, verified: user.emailVerified });
      batch.collection("private_info").upsert({ id: user.uid, user: user.uid, email: user.email });
    } else {
      const password = randomBytes(24).toString("base64url");
      const createdAt = new Date().toISOString();
      const provider = ["password", "google.com"].includes(user.provider) ? user.provider : "";
      batch.collection("users").create({
        id: user.uid, email: user.email, emailVisibility: false, verified: user.emailVerified, password, passwordConfirm: password, createdAt,
        ...first!(),
      });
      batch.collection("private_info").create({ id: user.uid, user: user.uid, email: user.email, provider, createdAt });
    }
    try {
      await batch.send();
    } catch (e) {
      const answer = JSON.stringify((e as ClientResponseError).response ?? "");
      // Another account has this e-mail: one deleted from Firebase but not from here (README: the exchange).
      if (/"email":\{"code":"validation_not_unique"/.test(answer)) throw new ProfileError("e-mail taken by another account", 409);
      if (/"username":\{"code":"validation_not_unique"/.test(answer)) throw new ProfileError("username taken", 409);
      throw e;
    }
    return client.collection("users").getOne(user.uid);
  });
}

/** How long a PocketBase token from the exchange lasts: no longer than a Firebase ID token does. */
/**
 * The player deletes his account (Google Play's rule): out of his clan and groups the usual way (they keep a leader),
 * then his record, which takes everything of his with it (pb_migrations: cascadeDelete), then his Firebase login.
 * A phone ban stays (device_bans keeps the phone, only its link to him goes).
 */
export async function deleteAccount(idToken: string) {
  const { uid } = await signedIn(idToken);
  await leaveClan(idToken).catch((e) => { if (!(e instanceof ClanError)) throw e; }); // (none: nothing to leave)
  const client = await db();
  for (const { group } of await client.collection("group_members").getFullList({ filter: client.filter("user = {:uid} && invited = false", { uid }), fields: "group" }))
    await leaveGroup(idToken, group);
  await client.collection("users").delete(uid).catch((e) => { if (!notFound(e)) throw e; });
  const app = firebaseAdmin();
  if (!app) throw new Error("no Firebase service account");
  await getAuth(app).deleteUser(uid).catch((e) => { if (e?.code !== "auth/user-not-found") throw e; });
  return { ok: true };
}

export const EXCHANGE_TOKEN_SECONDS = 60 * 60;

/**
 * POST /api/auth/exchange: an app's Firebase ID token for a PocketBase token of the same player, good for an hour
 * and not refreshable: the app exchanges again at each launch and when it expires. [expires] in epoch ms. A new
 * player has no account yet: { setup, verified } (verified false: an e-mail login waiting for its link to be tapped);
 * his app makes it with his username (POST /api/profile).
 */
/** His account is open on another phone now (a later sign-in there): this phone signs out. */
export class ElsewhereError extends Error {}

/**
 * [claim] (apps from 1.0.38): true when he just signed in on this phone, false when the app opens as before. One phone
 * per account, the last he signed in on: an app opening on another phone is refused (ElsewhereError, it signs out),
 * and a sign-in here moves the account ([moved]: the endpoint puts the other phone out and hands its seat over). Old
 * apps send no claim and are let in as before.
 */
export async function exchangeToken(idToken: string, appVersion?: unknown, device?: unknown, lang?: unknown, claim?: unknown) {
  const user = await signedIn(idToken);
  const account = await ensurePlayer(user);
  const phone = typeof device === "string" && DEVICE.test(device) ? device : undefined;
  await checkBan(account, phone);
  if (!account) return { setup: true, verified: !unverified(user) };
  const moved = phone !== undefined && typeof account.device === "string" && account.device !== "" && phone !== account.device;
  if (moved && claim === false) throw new ElsewhereError("elsewhere");
  const client = await db();
  // The version of the app he opened, kept on his account: the owner sees who is still on an old one. And his
  // phone, for a ban of the phone, and every phone he has used (a ban of his phone bans them all).
  const changes: Record<string, unknown> = {};
  if (typeof appVersion === "string" && /^[0-9A-Za-z.+-]{1,20}$/.test(appVersion)) changes.appVersion = appVersion;
  if (phone) changes.device = phone;
  const devices = phonesOf(account);
  if (phone && !devices.includes(phone)) changes.devices = [...devices, phone].slice(-20);
  if (lang === "ar" || lang === "en" || lang === "fr") changes.lang = lang; // (targeted notifications)
  changes.lastSeen = dzDay(Date.now()); // (once a day: the admin app's "not seen for n days")
  if (Object.entries(changes).some(([key, value]) => account[key] !== value)) {
    await client.collection("users").update(user.uid, changes).catch(() => {});
  }
  const { token, record } = await client.send(`/api/collections/users/impersonate/${encodeURIComponent(user.uid)}`, {
    method: "POST",
    body: { duration: EXCHANGE_TOKEN_SECONDS },
  });
  return {
    token: String(token),
    expires: Number(getTokenPayload(token).exp) * 1000,
    record: record as RecordModel,
    moved: moved && claim === true,
  };
}

// ---- the admin app ----

const DZ_MS = 60 * 60_000; // Algeria time (UTC+1 all year)
export const dzDay = (ms: number) => new Date(ms + DZ_MS).toISOString().slice(0, 10);
export const pbDate = (ms: number) => new Date(ms).toISOString().replace("T", " ");
const dayId = (day: string) => `d${day.replaceAll("-", "")}`;

/** One day's numbers (metrics.ts keeps them): games started per game, who opened the app, online every 10 minutes. */
export type DayStats = { day: string; games: Record<string, number>; active: Set<string>; online: [number, number][]; peak: number };

export async function saveDay(d: DayStats) {
  if (!pb) return;
  const batch = (await db()).createBatch();
  batch.collection("daily_stats").upsert({
    id: dayId(d.day), day: d.day, games: d.games, active: [...d.active], online: d.online, peak: d.peak,
  });
  await batch.send();
}

export async function loadDay(day: string): Promise<DayStats | null> {
  if (!pb) return null;
  const r = await maybe((await db()).collection("daily_stats").getOne(dayId(day)));
  return r ? { day: r.day, games: r.games ?? {}, active: new Set(r.active ?? []), online: r.online ?? [], peak: r.peak ?? 0 } : null;
}

/** The admin app's home: the accounts (all, VIP, VIP Pro, new today) and the last [days] days, oldest first. */
export async function adminStats(days = 30) {
  const client = await db();
  const users = client.collection("users");
  const count = async (filter: string) => (await users.getList(1, 1, { filter, fields: "id" })).totalItems;
  const today = Date.parse(`${dzDay(Date.now())}T00:00:00Z`) - DZ_MS; // this midnight in Algeria
  const since = today - (days - 1) * 86_400_000;
  const [total, vip, vipPro, newToday, joined, rows] = await Promise.all([
    count(""),
    count("vip = true"),
    count("vipPro = true"),
    count(`createdAt >= "${pbDate(today)}"`),
    users.getFullList({ filter: `createdAt >= "${pbDate(since)}"`, fields: "createdAt" }),
    client.collection("daily_stats").getFullList({ filter: `day >= "${dzDay(since)}"`, fields: "day,games,active,peak" }),
  ]);
  const signups: Record<string, number> = {};
  for (const u of joined) {
    const day = dzDay(Date.parse(String(u.createdAt).replace(" ", "T")));
    signups[day] = (signups[day] ?? 0) + 1;
  }
  const byDay = new Map(rows.map((r) => [r.day as string, r]));
  return {
    accounts: { total, vip, vipPro, today: newToday },
    days: Array.from({ length: days }, (_, i) => {
      const day = dzDay(since + i * 86_400_000);
      const r = byDay.get(day);
      return { day, signups: signups[day] ?? 0, active: (r?.active as unknown[] | undefined)?.length ?? 0, games: (r?.games ?? {}) as Record<string, number>, peak: Number(r?.peak) || 0 };
    }),
  };
}

/** The admin app's accounts, newest first, 50 a page: [query] searches the display names and usernames. */
export async function adminAccounts(query: string, page: number) {
  const client = await db();
  const q = query.trim();
  const filter = q ? client.filter("name ~ {:q} || username ~ {:q}", { q }) : "";
  const list = await client.collection("users").getList(Math.max(1, page), 50, {
    filter, sort: "-createdAt",
    fields: "id,name,username,avatar,frame,createdAt,vip,vipPro,vipUntil,vipProUntil,xp,coins,diamonds,stats",
  });
  return {
    page: list.page,
    pages: list.totalPages,
    total: list.totalItems,
    items: list.items.map((u) => ({
      uid: u.id, name: u.name || u.username, username: u.username, avatar: Number(u.avatar) || 0, frame: Number(u.frame) || 0,
      createdAt: u.createdAt, vip: u.vip === true, vipPro: u.vipPro === true, vipUntil: u.vipUntil ?? "",
      vipProUntil: u.vipProUntil ?? "", xp: Number(u.xp) || 0,
      coins: Number(u.coins) || 0, diamonds: Number(u.diamonds) || 0, games: Number(u.stats?.games) || 0,
    })),
  };
}

/** A message from support to every player, in the three languages: the apps show the newest one, once. */
export async function announce(texts: { ar?: unknown; en?: unknown; fr?: unknown }) {
  const text = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 1000) : "");
  const message = { ar: text(texts.ar), en: text(texts.en), fr: text(texts.fr) };
  if (!message.ar && !message.en && !message.fr) throw new Error("empty");
  return (await db()).collection("announcements").create(message);
}

// ---- support (the admin app) ----

/** A banned account until [until] (year 9999: for good), or every account on a banned phone ([phone]). */
export class BanError extends AuthError {
  constructor(readonly until: string, readonly reason: string, readonly phone: boolean) {
    super("banned");
  }
}

const FOREVER = "9999-12-31 00:00:00.000Z";
const DEVICE = /^[0-9A-Za-z_-]{6,64}$/; // Android's id of the phone, for this app

/** Every phone [user] has opened the app on (his last one included). */
const phonesOf = (user: RecordModel) => {
  const all = (Array.isArray(user.devices) ? user.devices : []).filter((d): d is string => typeof d === "string");
  return user.device && !all.includes(user.device) ? [...all, String(user.device)] : all;
};

/** Throws if [user] is banned, or the phone the app runs on ([device]) is. */
async function checkBan(user: RecordModel | null, device?: string) {
  if (user && parseDate(user.bannedUntil) > Date.now()) throw new BanError(String(user.bannedUntil), String(user.banReason ?? ""), false);
  if (!device) return;
  const client = await db();
  const ban = await maybe(client.collection("device_bans").getFirstListItem(client.filter("device = {:device}", { device })));
  if (ban && parseDate(ban.until) > Date.now()) throw new BanError(String(ban.until), String(ban.reason ?? ""), true);
}

const BRIEF = "id,name,username,avatar,frame,bannedUntil";

/** A player as the admin app lists him ([u] missing: a deleted account). */
const brief = (u: RecordModel | null | undefined, uid: string) => ({
  uid,
  name: String(u?.name || u?.username || "?"),
  username: String(u?.username ?? ""),
  avatar: Number(u?.avatar) || 0,
  frame: Number(u?.frame) || 0,
  bannedUntil: parseDate(u?.bannedUntil) > Date.now() ? String(u!.bannedUntil) : "",
});

/** These accounts, by id (fifty at a time: a filter has a length limit). */
async function usersById(ids: string[]) {
  const client = await db();
  const found = new Map<string, RecordModel>();
  for (let i = 0; i < ids.length; i += 50) {
    const filter = ids.slice(i, i + 50).map((id) => client.filter("id = {:id}", { id })).join(" || ");
    for (const u of await client.collection("users").getFullList({ filter, fields: BRIEF })) found.set(u.id, u);
  }
  return found;
}

/** The reported players, the most reported first: why, when last, how many warnings support sent him. */
export async function adminReports() {
  const client = await db();
  const [reports, warnings] = await Promise.all([
    client.collection("reports").getFullList({ fields: "target,reason,created", sort: "-created" }),
    client.collection("notices").getFullList({ filter: 'kind = "warning"', fields: "user" }),
  ]);
  const byPlayer = new Map<string, { reports: number; reasons: Record<string, number>; last: string }>();
  for (const r of reports) {
    const p = byPlayer.get(r.target) ?? { reports: 0, reasons: {}, last: String(r.created) };
    p.reports++;
    p.reasons[r.reason] = (p.reasons[r.reason] ?? 0) + 1;
    byPlayer.set(r.target, p);
  }
  const warned = new Map<string, number>();
  for (const w of warnings) warned.set(w.user, (warned.get(w.user) ?? 0) + 1);
  const users = await usersById([...byPlayer.keys()]);
  return [...byPlayer]
    .map(([uid, p]) => ({ ...brief(users.get(uid), uid), ...p, warnings: warned.get(uid) ?? 0 }))
    .sort((a, b) => b.reports - a.reports || b.last.localeCompare(a.last));
}

/** One player for the admin app: his account and bans, the reports against him, support's notices to him. */
export async function adminPlayer(uid: string) {
  const client = await db();
  const user = await client.collection("users").getOne(uid);
  const device = String(user.device ?? "");
  const [reports, notices, phoneBan] = await Promise.all([
    client.collection("reports").getFullList({ filter: client.filter("target = {:uid}", { uid }), sort: "-created", expand: "reporter" }),
    client.collection("notices").getFullList({ filter: client.filter("user = {:uid}", { uid }), sort: "-created" }),
    device ? maybe(client.collection("device_bans").getFirstListItem(client.filter("device = {:device}", { device }))) : null,
  ]);
  return {
    ...brief(user, uid),
    createdAt: user.createdAt,
    vip: user.vip === true,
    vipPro: user.vipPro === true,
    xp: Number(user.xp) || 0,
    games: Number(user.stats?.games) || 0,
    appVersion: String(user.appVersion ?? ""),
    banReason: parseDate(user.bannedUntil) > Date.now() ? String(user.banReason ?? "") : "",
    phoneKnown: device !== "", // (apps before 1.0.12 don't send it)
    phoneBannedUntil: phoneBan && parseDate(phoneBan.until) > Date.now() ? String(phoneBan.until) : "",
    reports: reports.map((r) => ({
      reason: r.reason, context: r.context, created: r.created, by: r.expand?.reporter?.name || r.expand?.reporter?.username || "?",
    })),
    notices: notices.map((n) => ({ kind: n.kind, text: n.text, created: n.created, readAt: n.readAt })),
  };
}

/** A message or a warning from support to one player: his app shows it until he has read it. */
export async function adminNotice(uid: string, kind: unknown, text: unknown) {
  const message = typeof text === "string" ? text.trim().slice(0, 1000) : "";
  if (!message || (kind !== "message" && kind !== "warning")) throw new Error("a message or a warning, with its text");
  await (await db()).collection("notices").create({ user: uid, kind, text: message });
}

/**
 * Bans a player for [days] (-1: for good), with [phone] every phone he has opened the app on too (every account on
 * them); 0 lifts his bans, his phones' included. [phoneKnown]: false if his app is too old to have told his phone.
 */
export async function adminBan(uid: string, days: number, reason: unknown, phone: boolean) {
  if (!Number.isInteger(days) || days < -1) throw new Error("days");
  const client = await db();
  const user = await client.collection("users").getOne(uid);
  const devices = phonesOf(user);
  const why = typeof reason === "string" ? reason.trim().slice(0, 200) : "";
  if (days === 0) {
    await client.collection("users").update(uid, { bannedUntil: "", banReason: "" });
    const filter = [client.filter("user = {:uid}", { uid }), ...devices.map((device) => client.filter("device = {:device}", { device }))].join(" || ");
    for (const b of await client.collection("device_bans").getFullList({ filter })) await client.collection("device_bans").delete(b.id);
    return { phoneKnown: devices.length > 0 };
  }
  const until = days === -1 ? FOREVER : pbDate(Date.now() + days * 86_400_000);
  await client.collection("users").update(uid, { bannedUntil: until, banReason: why });
  for (const device of phone ? devices : []) {
    const ban = { device, until, reason: why, user: uid };
    const found = await maybe(client.collection("device_bans").getFirstListItem(client.filter("device = {:device}", { device })));
    await (found ? client.collection("device_bans").update(found.id, ban) : client.collection("device_bans").create(ban));
  }
  return { phoneKnown: devices.length > 0 };
}

/** Who is banned now: accounts, and phones (with the account each was banned with). */
export async function adminBans() {
  const client = await db();
  const now = pbDate(Date.now());
  const [accounts, phones] = await Promise.all([
    client.collection("users").getFullList({ filter: client.filter("bannedUntil > {:now}", { now }), fields: `${BRIEF},banReason`, sort: "bannedUntil" }),
    client.collection("device_bans").getFullList({ filter: client.filter("until > {:now}", { now }), expand: "user", sort: "until" }),
  ]);
  return {
    accounts: accounts.map((u) => ({ ...brief(u, u.id), reason: String(u.banReason ?? "") })),
    // (one line a player: his phones are banned together; the latest ban wins)
    phones: [...new Map(phones.map((b) => [String(b.user), b])).values()]
      .map((b) => ({ ...brief(b.expand?.user, String(b.user)), until: String(b.until), reason: String(b.reason ?? "") })),
  };
}

/** Support's conversations, the latest first: each one's last message, and whether the player waits for an answer. */
export async function supportThreads() {
  const client = await db();
  // ponytail: the last 500 messages make the list; a view collection if support ever gets that busy
  const recent = await client.collection("support_messages").getList(1, 500, { sort: "-created", fields: "user,fromSupport,text,created" });
  const threads = new Map<string, { last: string; at: string; waiting: boolean }>();
  for (const m of recent.items) {
    if (!threads.has(m.user)) threads.set(m.user, { last: String(m.text), at: String(m.created), waiting: m.fromSupport !== true });
  }
  const users = await usersById([...threads.keys()]);
  return [...threads].map(([uid, t]) => ({ ...brief(users.get(uid), uid), ...t }));
}

/** One player's conversation with support, oldest first ([media]: a picture's or a video's file name, or ""). */
export async function supportThread(uid: string) {
  const client = await db();
  const [user, messages] = await Promise.all([
    maybe(client.collection("users").getOne(uid, { fields: BRIEF })),
    client.collection("support_messages").getFullList({ filter: client.filter("user = {:uid}", { uid }), sort: "created", fields: "id,fromSupport,text,media,created" }),
  ]);
  return {
    ...brief(user, uid),
    messages: messages.map((m) => ({ id: m.id, fromSupport: m.fromSupport === true, text: m.text, media: String(m.media ?? ""), created: m.created })),
  };
}

/**
 * Where the admin app downloads a player's picture or video for support: its path on the database and a file token
 * (a superuser's, good for a few minutes).
 */
export async function supportMedia(id: string) {
  const client = await db();
  const m = await client.collection("support_messages").getOne(id, { fields: "id,collectionId,media" });
  if (!m.media) throw new Error("no media");
  return { path: `/api/files/${m.collectionId}/${m.id}/${m.media}`, token: await client.files.getToken() };
}

/** Support's answer, into the player's conversation (his app shows it). */
export async function supportReply(uid: string, text: unknown) {
  const message = typeof text === "string" ? text.trim().slice(0, 1000) : "";
  if (!message) throw new Error("empty");
  await (await db()).collection("support_messages").create({ user: uid, fromSupport: true, text: message });
}

// ---- the admin's plans (plans.ts), VIP, and the ranking's prizes ----

const DAY_MS = 86_400_000;
const plans: {
  store: StorePlan | null;
  missions: MissionPlan | null;
  rewards: RewardTier[] | null;
  clanrewards: RewardTier[] | null; // the clan ranking's, for each member who played
  chests: ChestPlan | null; // the weekly clan chest's goals and prizes
  stakes: StakePlan | null; // playing for coins: the house's cut and the levels
  staff: Moderator[] | null; // the owner's moderators
  settings: Partial<Settings> | null; // switches, the daily reward, the wheel, clans, bad words, bots… (admin.ts)
  events: GameEvent[] | null; // double coins or XP, at set times
  scheduled: Scheduled[] | null; // announcements sent at a set time
} = {
  store: null,
  missions: null,
  rewards: null,
  clanrewards: null,
  chests: null,
  stakes: null,
  staff: null,
  settings: null,
  events: null,
  scheduled: null,
};
type PlanId = keyof typeof plans;

/** The admin's plans as last read: every minute (startSchedules), and at once when he saves one. */
export const currentPlans = () => plans;

/** The settings in force (the owner's, else the usual). */
export const settings = () => settingsNow(plans.settings);

export async function loadPlans() {
  if (!pb) return;
  for (const row of await (await db()).collection("admin_config").getFullList()) {
    if (row.id in plans) plans[row.id as PlanId] = row.data ?? null;
  }
}

/** The admin saves a plan (cleaned by plans.ts first). */
export async function savePlan<K extends PlanId>(id: K, data: NonNullable<(typeof plans)[K]>) {
  const batch = (await db()).createBatch();
  batch.collection("admin_config").upsert({ id, data });
  await batch.send();
  plans[id] = data;
}

/** The last week whose ranking was rewarded, the last month VIPs got their diamonds, the last day old chat was deleted. */
export type Done = { rewardWeek?: string; gemsMonth?: string; chatDay?: string; clanWeek?: string };
export async function saveDone(done: Done) {
  const batch = (await db()).createBatch();
  batch.collection("admin_config").upsert({ id: "done", data: done });
  await batch.send();
}

/**
 * VIP or VIP Pro for [days] more (counted from the end of what he has; null: for good), or neither ("off"). VIP Pro is
 * VIP too, for at least as long. The flags vip and vipPro say what he has now: expireVips turns them off in time.
 */
export async function grantVip(uid: string, level: "vip" | "pro" | "off", days: number | null) {
  if (days !== null && !(Number.isInteger(days) && days > 0 && days <= 3650)) throw new Error("days");
  const done = await forPlayer(uid, async () => {
    const client = await db();
    const u = await client.collection("users").getOne(uid, { fields: "vip,vipPro,vipUntil,vipProUntil" });
    if (level === "off") return client.collection("users").update(uid, { vip: false, vipPro: false, vipUntil: "", vipProUntil: "" });
    // "" = for good: asked for, or had already.
    const extend = (on: boolean, until: unknown) =>
      days === null || (on && !until) ? "" : pbDate(Math.max(Date.now(), on ? parseDate(until) || 0 : 0) + days * DAY_MS);
    const vipUntil = extend(u.vip === true, u.vipUntil);
    if (level === "vip") return client.collection("users").update(uid, { vip: true, vipUntil });
    const vipProUntil = extend(u.vipPro === true, u.vipProUntil);
    const vipForGood = vipUntil === "" || vipProUntil === "";
    return client.collection("users").update(uid, {
      vip: true,
      vipPro: true,
      vipProUntil,
      vipUntil: vipForGood ? "" : pbDate(Math.max(parseDate(vipUntil), parseDate(vipProUntil))),
    });
  });
  await refreshProOf(uid); // (his clan may be Pro by him)
  return done;
}

/** VIP and VIP Pro whose time is up end; a VIP Pro item he wears without owning it goes back to a free one. */
export async function expireVips() {
  const client = await db();
  const now = pbDate(Date.now());
  const ended = await client.collection("users").getFullList({
    filter: client.filter('(vip = true && vipUntil != "" && vipUntil < {:now}) || (vipPro = true && vipProUntil != "" && vipProUntil < {:now})', { now }),
    fields: "id,vip,vipPro,vipUntil,vipProUntil,avatar,frame,avatars,frames",
  });
  const store = storeNow(plans.store);
  for (const u of ended) {
    const over = (on: unknown, until: unknown) => on === true && !!until && parseDate(until) < Date.now();
    const update: Record<string, unknown> = {};
    if (over(u.vip, u.vipUntil)) update.vip = false;
    if (over(u.vipPro, u.vipProUntil)) {
      update.vipPro = false;
      const owns = (list: unknown, id: unknown) => Array.isArray(list) && list.includes(id);
      if (store.proAvatars.includes(u.avatar) && !owns(u.avatars, u.avatar)) update.avatar = FREE_AVATARS[0];
      if (store.proFrames.includes(u.frame) && !owns(u.frames, u.frame)) update.frame = 0;
    }
    await forPlayer(u.id, () => client.collection("users").update(u.id, update));
    if (update.vipPro === false) await refreshProOf(u.id);
  }
}

export const VIP_DIAMONDS = 1000;

/**
 * The 1st of each month (Algeria time): every VIP Pro gets his 1,000 diamonds, with a message. Once a month
 * (the month is marked first: a crash halfway never pays twice). The first run only marks it: from next month on.
 */
async function monthlyDiamonds(done: Done) {
  const month = dzDay(Date.now()).slice(0, 7);
  if (done.gemsMonth === month) return;
  const first = !done.gemsMonth;
  done.gemsMonth = month;
  await saveDone(done);
  if (first) return;
  const client = await db();
  for (const { id } of await client.collection("users").getFullList({ filter: "vipPro = true", fields: "id" })) {
    await forPlayer(id, async () => {
      const batch = client.createBatch(); // ("diamonds+" in a batch: see sell)
      batch.collection("users").update(id, { "diamonds+": VIP_DIAMONDS });
      ledger(batch, id, 0, VIP_DIAMONDS, "vip", month);
      batch.collection("notices").create({
        user: id, kind: "gems", text: `VIP Pro: your ${VIP_DIAMONDS} diamonds for ${month}`, data: { month, diamonds: VIP_DIAMONDS },
      });
      await batch.send();
    }).catch((e) => console.error("VIP diamonds failed for", id, e));
  }
}

/**
 * Monday: last week's ranking wins the admin's prizes (coins, diamonds, VIP days), each winner told his place and
 * prize. Once a week (marked first). The first run only marks it.
 */
export const BEST_RANKS = 50; // the places a profile remembers ("best rank")

/** Last week's top 50 keep their place on their profile when it's their best (stats.bestRank). */
async function bestRanks(week: string) {
  const client = await db();
  const { items } = await client.collection("leaderboard").getList(1, BEST_RANKS, { filter: client.filter("week = {:week} && xp > 0", { week }), sort: "-xp" });
  for (const [i, row] of items.entries()) {
    await forPlayer(row.user, async () => {
      const { stats } = await client.collection("users").getOne(row.user, { fields: "stats" });
      if (Number(stats?.bestRank) > 0 && Number(stats.bestRank) <= i + 1) return;
      await client.collection("users").update(row.user, { stats: { ...(stats ?? {}), bestRank: i + 1 } });
    });
  }
}

async function weeklyPrizes(done: Done) {
  const last = weekKey(Date.now() - 7 * DAY_MS);
  if (done.rewardWeek === last) return;
  const first = !done.rewardWeek;
  done.rewardWeek = last;
  await saveDone(done);
  await bestRanks(last).catch((e) => console.error("best ranks failed", e));
  const tiers = plans.rewards ?? [];
  if (first || tiers.length === 0) return;
  const client = await db();
  const top = Math.max(...tiers.map((t) => t.to));
  const { items } = await client.collection("leaderboard").getList(1, top, { filter: client.filter("week = {:last}", { last }), sort: "-xp" });
  for (const [i, row] of items.entries()) {
    const prize = prizeFor(tiers, i + 1);
    if (!prize || !(Number(row.xp) > 0)) continue;
    const { coins, diamonds, vipDays } = prize;
    const won = [coins && `${coins} coins`, diamonds && `${diamonds} diamonds`, vipDays && `${vipDays} VIP days`].filter(Boolean);
    try {
      await forPlayer(row.user, async () => {
        const batch = client.createBatch();
        if (coins || diamonds) batch.collection("users").update(row.user, { "coins+": coins, "diamonds+": diamonds });
        ledger(batch, row.user, coins, diamonds, "ranking", `#${i + 1} ${last}`);
        batch.collection("notices").create({
          user: row.user, kind: "reward", text: `#${i + 1} in last week's ranking: ${won.join(", ")}`,
          data: { rank: i + 1, week: last, coins, diamonds, vipDays },
        });
        await batch.send();
      });
      if (vipDays) await grantVip(row.user, "vip", vipDays);
    } catch (e) {
      console.error("ranking prize failed for", row.user, e);
    }
  }
}

/** Chat messages sent before [cutoff] are deleted, voice files with them (PocketBase removes a record's files). */
export async function deleteMessagesBefore(cutoff: number) {
  const client = await db();
  const filter = client.filter("created < {:cutoff}", { cutoff: pbDate(cutoff) });
  // (A clan's voice messages and room lines too; its written lines stay.)
  for (const [name, which] of [
    ["messages", filter],
    ["group_messages", filter],
    ["clan_messages", `${filter} && (kind = "voice" || kind = "room")`],
  ]) {
    for (;;) {
      const { items } = await client.collection(name).getList(1, 200, { filter: which, fields: "id", skipTotal: true });
      if (items.length === 0) break;
      for (const { id } of items) await client.collection(name).delete(id);
    }
  }
}

export const CHAT_DAYS = 30;

/** Once a day (marked first): the chat keeps its last 30 days. */
async function oldChat(done: Done) {
  const day = dzDay(Date.now());
  if (done.chatDay === day) return;
  done.chatDay = day;
  await saveDone(done);
  await deleteMessagesBefore(Date.now() - CHAT_DAYS * DAY_MS);
}

/** One round of the schedules: the plans read again, VIP time that's up, the monthly diamonds, the weekly prizes, old chat. */
export async function runSchedules() {
  await loadPlans();
  await expireVips();
  const done = ((await maybe((await db()).collection("admin_config").getOne("done")))?.data ?? {}) as Done;
  await monthlyDiamonds(done);
  await weeklyPrizes(done);
  await clanWeek(done).catch((e) => console.error("clan week failed", e));
  await clanProTick().catch((e) => console.error("clan pro failed", e));
  await oldChat(done);
  if (Date.now() - vanishedAt >= 10 * 60_000) {
    vanishedAt = Date.now();
    await vanishChats().catch((e) => console.error("vanishing chats failed", e));
    await dropOldFlames().catch((e) => console.error("old flames failed", e));
    await dropOldStories().catch((e) => console.error("old stories failed", e));
    await endStaleCalls().catch((e) => console.error("stale calls failed", e));
    await dropClosedRoomLines().catch((e) => console.error("closed rooms' lines failed", e));
  }
}

let vanishedAt = 0; // the last round of disappearing chats (every 10 minutes)

/** The game server calls this once, at start: a round of schedules now, then every minute. */
export function startSchedules() {
  if (!pb) return;
  const run = () => runSchedules().catch((e) => console.error("schedules failed", e));
  run();
  refreshAllPro().catch((e) => console.error("clan pro failed", e));
  setInterval(run, 60_000).unref();
}

/** The Master cards a VIP has left today, of the owner's number a day. */
export const roleCardsLeft = (a: { roleCardDay: string; roleCardUsed: number }) =>
  Math.max(0, settings().vipRolePicks - (a.roleCardDay === dayKey() ? a.roleCardUsed : 0));

/** A VIP played the role a Master card chose: one card of today's is spent. */
export async function useRoleCard(uid: string) {
  if (!pb || !uid) return;
  await forPlayer(uid, async () => {
    const client = await db();
    const u = await client.collection("users").getOne(uid, { fields: "roleCardDay,roleCardUsed" });
    const day = dayKey();
    await client.collection("users").update(uid, { roleCardDay: day, roleCardUsed: u.roleCardDay === day ? (Number(u.roleCardUsed) || 0) + 1 : 1 });
  });
}

export const PRO_KICKS = 5; // a month
export const PRO_STAYS = 5; // a month: times a VIP Pro stays when someone tries to put him out of a room

/**
 * What a VIP Pro has left of [kind] this month, kept on his account as proKicks { month, used, stays }: "used", kicks
 * in rooms he doesn't host; "stays", staying when put out. [spend]: takes one if one is left. 0 for anyone else.
 */
async function proAllowance(uid: string, kind: "used" | "stays", limit: number, spend: boolean) {
  if (!pb || !uid) return 0;
  return forPlayer(uid, async () => {
    const client = await db();
    const u = await client.collection("users").getOne(uid, { fields: "vipPro,proKicks" });
    if (u.vipPro !== true) return 0;
    const month = dzDay(Date.now()).slice(0, 7);
    const counts = u.proKicks?.month === month ? u.proKicks : { month };
    const done = Number(counts[kind]) || 0;
    const left = Math.max(0, limit - done);
    if (spend && left > 0) await client.collection("users").update(uid, { proKicks: { ...counts, [kind]: done + 1 } });
    return left;
  });
}

/** A VIP Pro puts someone out of a room he doesn't host: false if he has no kick left this month (or isn't one). */
export const useProKick = async (uid: string) => (await proAllowance(uid, "used", PRO_KICKS, true)) > 0;
export const proKicksLeft = (uid: string) => proAllowance(uid, "used", PRO_KICKS, false);
export const proStaysLeft = (uid: string) => proAllowance(uid, "stays", PRO_STAYS, false);
/** He chose to stay: false if he had no stay left this month. */
export const useProStay = async (uid: string) => (await proAllowance(uid, "stays", PRO_STAYS, true)) > 0;

/**
 * His phone, for notifications: his only one (one phone per account). A phone has one token whoever signs in on it,
 * so the accounts signed in on it before lose it: their notifications stop coming to a phone they left.
 */
export async function savePushToken(idToken: string, token: string) {
  const { uid } = await signedIn(idToken);
  const users = (await db()).collection("users");
  await forPlayer(uid, () => users.update(uid, { pushTokens: [token] }));
  await forgetPushTokenOf(token, uid);
}

/** He signs out of this phone: its notifications stop. */
export async function forgetPushToken(idToken: string, token: string) {
  await signedIn(idToken);
  await forgetPushTokenOf(token);
}

/** That phone's token off every account but [keep]. */
async function forgetPushTokenOf(token: string, keep?: string) {
  const client = await db(), users = client.collection("users");
  // (~ on a JSON field matches inside its text; the exact token is checked before anything changes)
  const holders = await users.getFullList({ filter: client.filter("pushTokens ~ {:t}", { t: token }), fields: "id" });
  for (const { id } of holders) {
    if (id === keep) continue;
    await forPlayer(id, async () => {
      const u = await users.getOne(id, { fields: "pushTokens" });
      const left = (Array.isArray(u.pushTokens) ? u.pushTokens : []).filter((t: string) => t !== token);
      await users.update(id, { pushTokens: left });
    });
  }
}

const pushed = new Set<string>(); // messages already pushed (each once)
const invitedAt = new Map<string, number>(); // "from to" → when his last invite rang: one every 5 s at most

/**
 * The notifications a player may turn off: a clanmate opened a room, a line in the clan's chat, a friend's (or a group's)
 * message, a room invite, a call (it doesn't ring at all: a missed call); and "online": off, his friends see him offline.
 */
export const NOTIFY_KINDS = ["clanRooms", "clanChat", "messages", "invites", "calls", "online"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

/** Turns his notifications on or off ({ clanRooms?: boolean, clanChat?: boolean }): what he has now. */
export async function setNotify(idToken: string, body: Record<string, unknown>) {
  const { uid } = await signedIn(idToken);
  return forPlayer(uid, async () => {
    const users = (await db()).collection("users");
    const u = await users.getOne(uid, { fields: "notify" });
    const notify: Record<string, boolean> = { ...(u.notify ?? {}) };
    for (const k of NOTIFY_KINDS) if (typeof body[k] === "boolean") notify[k] = body[k] as boolean;
    await users.update(uid, { notify });
    if (typeof body.online === "boolean") setHidden(uid, body.online === false); // (his friends see it at once)
    return { notify };
  });
}

/** He chose to look offline to his friends (users.notify.online off). */
export async function appearsOffline(uid: string) {
  if (!pb) return false;
  const u = await maybe((await db()).collection("users").getOne(uid, { fields: "notify" }));
  return u?.notify?.online === false;
}

/** A line he just wrote in his clan's chat, to his clanmates' phones (those who didn't turn it off): once, within a minute. */
export async function pushClanLine(idToken: string, id: string) {
  const { uid } = await signedIn(idToken);
  if (!id || pushed.has(id)) return { ok: true };
  const client = await db();
  const line = await client.collection("clan_messages").getOne(id, { expand: "clan,user" });
  if (line.user !== uid || (line.kind !== "text" && line.kind !== "voice") || Date.now() - Date.parse(String(line.created).replace(" ", "T")) > 60_000) {
    return { ok: true };
  }
  pushed.add(id);
  if (pushed.size > 10_000) pushed.clear();
  const clan = line.expand?.clan, who = line.expand?.user;
  const others = await client.collection("clan_members").getFullList({
    filter: client.filter("clan = {:clan} && user != {:uid}", { clan: line.clan, uid }), fields: "user",
  });
  await pushToUsers(others.map((o) => o.user), {
    sender: "clan", title: `[${clan?.tag ?? ""}] ${clan?.name ?? ""}`,
    body: `${who?.name || who?.username || ""}: ${String(line.text ?? "")}`.slice(0, 300),
  }, "clanChat");
  return { ok: true };
}

/**
 * A message he has just saved (a line, a voice message, an invitation), to his friend's phones: his name, its text.
 * Only his own, once, within a minute of it.
 */
/**
 * [data] pushed to these players' phones (the app shows its title and body; a tap opens what its sender says).
 * [kind]: a notification each may turn off (users.notify), skipped for those who did.
 */
export async function pushToUsers(uids: string[], data: Record<string, string>, kind?: NotifyKind, ttl?: number) {
  if (!pb || uids.length === 0) return;
  const client = await db();
  const rows: RecordModel[] = [];
  for (let i = 0; i < uids.length; i += 50) { // (a filter has a length limit: fifty at a time)
    const some = uids.slice(i, i + 50);
    rows.push(...(await client.collection("users").getFullList({
      filter: some.map((uid) => client.filter("id = {:uid}", { uid })).join(" || "),
      fields: "id,pushTokens,notify",
    })));
  }
  for (const u of rows) {
    if (kind && u.notify?.[kind] === false) continue;
    const tokens: string[] = Array.isArray(u.pushTokens) ? u.pushTokens : [];
    const dead = await pushTo(tokens, data, ttl).catch(() => [] as string[]);
    if (dead.length === 0) continue;
    await forPlayer(u.id, async () => {
      const now = await client.collection("users").getOne(u.id, { fields: "pushTokens" });
      const left = (Array.isArray(now.pushTokens) ? now.pushTokens : []).filter((t: string) => !dead.includes(t));
      await client.collection("users").update(u.id, { pushTokens: left });
    });
  }
}

export async function pushMessage(idToken: string, id: string) {
  const { uid } = await signedIn(idToken);
  if (pushed.has(id)) return;
  const client = await db();
  const m = await client.collection("messages").getOne(id);
  if (m.from !== uid || Date.now() - Date.parse(String(m.created).replace(" ", "T")) > 60_000) return;
  if (String(m.type).startsWith("vanish")) return; // (a line saying the chat's setting changed: nothing to ring)
  pushed.add(id);
  if (pushed.size > 10_000) pushed.clear();
  // He muted our conversation: nothing rings.
  const muted = client.filter("user = {:to} && friend = {:from} && muted = true", { to: m.to, from: uid });
  if (await maybe(client.collection("chat_prefs").getFirstListItem(muted))) return;
  // Not friends: it rings along an accepted message request; a waiting one, for its first line only (its tap opens
  // the requests box).
  let type = String(m.type || "message");
  const pair = client.filter("user = {:to} && friend = {:from}", { to: m.to, from: uid });
  if (!(await maybe(client.collection("friends").getFirstListItem(pair)))) {
    const between = client.filter("(from = {:a} && to = {:b}) || (from = {:b} && to = {:a})", { a: uid, b: m.to });
    const requests = await client.collection("message_requests").getFullList({ filter: between });
    if (!requests.some((q) => q.state === "accepted")) {
      const mine = requests.find((q) => q.from === uid && q.state === "");
      const sent = client.filter("from = {:a} && to = {:b}", { a: uid, b: m.to });
      if (!mine || (await client.collection("messages").getList(1, 1, { filter: sent })).totalItems > 1) return;
      type = "request";
    }
  }
  if (type === "invite") {
    const pairKey = `${uid} ${m.to}`, last = invitedAt.get(pairKey) ?? 0;
    if (Date.now() - last < 5_000) return; // (invites spammed: they don't ring again and again)
    if (invitedAt.size > 10_000) invitedAt.clear();
    invitedAt.set(pairKey, Date.now());
  }
  const users = client.collection("users");
  const [me, him] = await Promise.all([users.getOne(uid, { fields: "name,username" }), users.getOne(m.to, { fields: "pushTokens,notify" })]);
  if (him.notify?.[type === "invite" ? "invites" : "messages"] === false) return; // (he turned them off)
  const tokens: string[] = Array.isArray(him.pushTokens) ? him.pushTokens : [];
  const dead = await pushTo(tokens, {
    type,
    sender: uid,
    title: String(me.name || me.username),
    body: String(m.text ?? "").slice(0, 300),
    roomId: String(m.roomId ?? ""),
  });
  if (dead.length) {
    await forPlayer(m.to, async () => {
      const now = await users.getOne(m.to, { fields: "pushTokens" });
      const left = (Array.isArray(now.pushTokens) ? now.pushTokens : []).filter((t: string) => !dead.includes(t));
      await users.update(m.to, { pushTokens: left });
    });
  }
}

/** The account with this e-mail, or this username (admin tools). */
export async function findPlayer(who: string): Promise<RecordModel> {
  const client = await db();
  const filter = who.includes("@")
    ? client.filter("email = {:who}", { who: who.trim().toLowerCase() })
    : client.filter("username = {:who}", { who: who.trim().toLowerCase() });
  const user = await maybe(client.collection("users").getFirstListItem(filter));
  if (!user) throw new Error(`no account for ${who}`);
  return user;
}

/**
 * Makes an account VIP, VIP Pro (a VIP too, who picks his own werewolf role, host or not), or neither: found by its
 * e-mail or its username.
 */
export async function setVip(who: string, level: "vip" | "pro" | "off") {
  const user = await findPlayer(who);
  await grantVip(user.id, level, null);
  return user.username as string;
}

export type GameResult = {
  uid: string;
  game?: string; // "werewolf" when not said
  role?: string; // Werewolf's: his role and the team he ended the game on (infected players are wolves)
  side?: "wolf" | "village" | "solo";
  won: boolean;
  minutes: number;
  survived?: boolean; // Werewolf's: alive at the end
  name: string; // for the leaderboard
  avatar: number;
  frame: number;
};

type Seated = { uid: string; name: string; avatar: number; frame: number };

/**
 * A table game's end: each signed-in player at it (not the bots) won if his uid is in [winners], over the whole minutes
 * since [startedAt] (at least 1). Written to his account like a Werewolf game.
 */
export function recordTable(game: string, seats: Seated[], winners: string[], startedAt: number): GameResult[] {
  const minutes = Math.max(1, Math.floor((Date.now() - startedAt) / 60_000));
  const results = seats
    .filter((s) => s.uid)
    .map((s) => ({ uid: s.uid, game, won: winners.includes(s.uid), minutes, name: s.name, avatar: s.avatar, frame: s.frame }));
  recordResults(results).catch((e) => console.error(`${game}: recording results failed`, e));
  return results;
}

/** Winners: 3 XP + 3 coins per minute. Losers: 1 XP per minute. */
export function rewardFor(r: GameResult) {
  return { xp: (r.won ? 3 : 1) * r.minutes, coins: r.won ? 3 * r.minutes : 0 };
}

type Stats = Record<string, any>;

export const RECENT_GAMES = 10;

/**
 * His stats after one more game: games, wins/losses and minutes (all games), per game (`byGame`), Werewolf's per side
 * and per role, games finished at night (`nightGames`), his winning streak and best one, and his last games (`recent`, newest first, with the [xp] he got).
 */
export function addResult(stats: Stats | null | undefined, r: GameResult, xp = rewardFor(r).xp, now = Date.now()): Stats {
  const s: Stats = { ...(stats ?? {}) };
  const n = (v: unknown) => Number(v) || 0;
  const add = (key: string, by: number) => (s[key] = n(s[key]) + by);
  const game = r.game ?? "werewolf";
  // Until 2026-10 only Werewolf counted: what's there is all Werewolf's.
  const byGame = { ...(s.byGame ?? { werewolf: { games: n(s.games), wins: n(s.wins), minutes: n(s.minutes) } }) };
  add("games", 1);
  add(r.won ? "wins" : "losses", 1);
  add("minutes", r.minutes);
  if (r.role && r.side) {
    add(`${r.side}Games`, 1);
    add(`${r.side}Wins`, r.won ? 1 : 0);
    const roles = { ...(s.roles ?? {}) };
    const role = roles[r.role] ?? {};
    roles[r.role] = { games: n(role.games) + 1, wins: n(role.wins) + (r.won ? 1 : 0) };
    s.roles = roles;
  }
  const g = byGame[game] ?? {};
  byGame[game] = { games: n(g.games) + 1, wins: n(g.wins) + (r.won ? 1 : 0), minutes: n(g.minutes) + r.minutes };
  s.byGame = byGame;
  if (atNight(now)) add("nightGames", 1); // the Night owl achievement's
  s.streak = r.won ? n(s.streak) + 1 : 0;
  s.bestStreak = Math.max(n(s.bestStreak), s.streak);
  s.recent = [{ game, won: r.won, minutes: r.minutes, xp, at: now }, ...(s.recent ?? [])].slice(0, RECENT_GAMES);
  return s;
}

/** missions/leaderboard rows have fixed ids, so the server can write them without looking them up. */
const missionsId = (uid: string, period: string) => `${uid}_${period}`;
const leaderboardId = (uid: string, week: string) => `${uid}_${week}`;

/** Adds each player's result to his account: games, wins/losses (overall, per side, per role), XP, coins. */
export async function recordResults(results: GameResult[]) {
  if (!pb || results.length === 0) return;
  // One row per game for the admin app's history: who played, who won, how long.
  void (await db()).collection("game_log").create({
    game: results[0].game ?? "werewolf",
    minutes: Math.max(...results.map((r) => r.minutes)),
    players: results.map((r) => ({ uid: r.uid, name: r.name, won: r.won, role: r.role ?? "", side: r.side ?? "", alive: r.survived })),
    uids: results.map((r) => r.uid).join(" "),
  }).catch((e) => console.error("game log failed", e));
  const failed = (await Promise.allSettled(results.map(recordResult))).find((r) => r.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

async function recordResult(r: GameResult) {
  // Mission progress for today and this week, and this week's leaderboard.
  const counters: Counters = {
    games: 1,
    wins: r.won ? 1 : 0,
    wolfWins: r.won && r.side === "wolf" ? 1 : 0,
    villageWins: r.won && r.side === "village" ? 1 : 0,
    survived: r.survived ? 1 : 0,
    minutes: r.minutes,
  };
  const inc = Object.fromEntries(Object.entries(counters).map(([k, v]) => [`${k}+`, v]));
  const [day, week] = [dayKey(), weekKey()];
  await forPlayer(r.uid, async () => {
    const client = await db();
    const user = await client.collection("users").getOne(r.uid, { fields: "stats,vip,vipPro,boostUntil,clan" });
    const double = user.vip === true ? 2 : 1; // VIP: double coins (never XP: everyone climbs the rankings alike)
    const game = r.game ?? "werewolf";
    const coins = rewardFor(r).coins * double * eventFactor(plans.events, "coins", game); // (an event: double coins…)
    const boost = parseDate(user.boostUntil) > Date.now() ? 2 : 1; // the wheel's 2× XP
    const xp = rewardFor(r).xp * Math.max(boost, eventFactor(plans.events, "xp", game));
    const stats = user.stats;
    const batch = client.createBatch(); // all of it or none of it
    batch.collection("users").update(r.uid, { "xp+": xp, "coins+": coins, stats: addResult(stats, r, xp) });
    ledger(batch, r.uid, coins, 0, "game", game);
    for (const period of [day, week]) {
      batch.collection("missions").upsert({ id: missionsId(r.uid, period), user: r.uid, period, ...inc });
    }
    batch.collection("leaderboard").upsert({
      id: leaderboardId(r.uid, week), week, user: r.uid, "xp+": xp, name: r.name, avatar: r.avatar, frame: r.frame,
      vip: vipLevel(user),
    });
    if (user.clan) {
      // His clan's XP, its points this week and his share of them.
      batch.collection("clans").update(user.clan, { "xp+": xp });
      batch.collection("clan_weeks").upsert({ id: `${user.clan}_${week}`, clan: user.clan, week, "points+": xp });
      batch.collection("clan_scores").upsert({
        id: `${user.clan}_${r.uid}_${week}`, clan: user.clan, user: r.uid, week, "points+": xp,
      });
    }
    await batch.send();
  });
}

export class ClaimError extends Error {}

/** An achievement's prize, once: its goal reached (stats, VIP, friends, clan) and not claimed before. */
export async function claimAchievement(idToken: string, id: string) {
  if (!pb) throw new ClaimError("accounts disabled");
  const { uid } = await signedIn(idToken);
  return forPlayer(uid, async () => {
    const client = await db();
    const user = await client.collection("users").getOne(uid, { fields: "stats,vip,vipPro,achievements,clan" });
    const claimed: string[] = Array.isArray(user.achievements) ? user.achievements : [];
    if (claimed.includes(id)) throw new ClaimError("not claimable");
    const friends = await client.collection("friends").getList(1, 1, { filter: client.filter("user = {:uid}", { uid }), fields: "id" });
    const a = reached(id, { stats: user.stats, vip: user.vip === true || user.vipPro === true, friends: friends.totalItems, clan: !!user.clan });
    if (!a) throw new ClaimError("not claimable");
    const batch = client.createBatch();
    batch.collection("users").update(uid, { achievements: [...claimed, id], "coins+": a.coins, "diamonds+": a.diamonds });
    ledger(batch, uid, a.coins, a.diamonds, "achievement", id);
    await batch.send();
    return { coins: a.coins, diamonds: a.diamonds };
  });
}

/** Today's daily reward: the next of the seven days (a missed day: the first again), added to his account. */
export async function claimDaily(idToken: string) {
  if (!pb) throw new ClaimError("accounts disabled");
  const { uid } = await signedIn(idToken);
  return forPlayer(uid, async () => {
    const client = await db();
    const { daily } = await client.collection("users").getOne(uid, { fields: "daily" });
    if (dailyNext(daily) === null) throw new ClaimError("not claimable");
    const taken = dailyTaken(daily);
    const gift = settings().daily[taken.day - 1];
    const batch = client.createBatch();
    batch.collection("users").update(uid, { daily: taken, "coins+": gift.coins, "diamonds+": gift.diamonds });
    ledger(batch, uid, gift.coins, gift.diamonds, "daily", `day ${taken.day}`);
    await batch.send();
    return { ...taken, ...gift };
  });
}

/**
 * A turn of the lucky wheel: free while he has free spins today, else the wheel's price in diamonds (refused without them).
 * The prize is his at once: coins, diamonds, an hour of 2× XP (on top of what's left of one), a frame or an avatar.
 */
export async function spinWheel(idToken: string) {
  if (!pb) throw new ClaimError("accounts disabled");
  const { uid } = await signedIn(idToken);
  return forPlayer(uid, async () => {
    const client = await db();
    const user = await client.collection("users").getOne(uid, { fields: "wheel,vip,diamonds,avatars,frames,boostUntil" });
    const wheel = settings().wheel;
    const free = freeSpins(user.wheel, user.vip === true, Date.now(), wheel.free, wheel.vipFree) > 0;
    if (!free && !(Number(user.diamonds) >= wheel.price)) throw new ClaimError("not enough diamonds");
    const today = dayKey();
    const used = user.wheel?.day === today ? Number(user.wheel.used) || 0 : 0;
    const index = spin({ avatars: user.avatars ?? [], frames: user.frames ?? [] }, Math.random(), wheel.prizes);
    const prize = wheel.prizes[index];
    const paid = free ? 0 : wheel.price;
    const change: Record<string, unknown> = { wheel: { day: today, used: free ? used + 1 : used } };
    let coins = 0, diamonds = -paid;
    if (prize.kind === "coins") coins = prize.amount;
    if (prize.kind === "diamonds") diamonds += prize.amount;
    if (coins) change["coins+"] = coins;
    if (diamonds) change[diamonds > 0 ? "diamonds+" : "diamonds-"] = Math.abs(diamonds);
    if (prize.kind === "boost") change.boostUntil = pbDate(Math.max(Date.now(), parseDate(user.boostUntil) || 0) + BOOST_MS);
    if (prize.kind === "avatar") change.avatars = [...(user.avatars ?? []), prize.id]; // (one he owns never comes up)
    if (prize.kind === "frame") change.frames = [...(user.frames ?? []), prize.id];
    const batch = client.createBatch(); // ("diamonds-" in a batch: see sell)
    batch.collection("users").update(uid, change);
    ledger(batch, uid, coins, diamonds, "wheel", prize.kind);
    await batch.send();
    return { index, prize, paid };
  });
}

export class StoreError extends Error {}

/** The store's coin packs: coins for diamonds (a bonus on the bigger ones). */
export const COIN_PACKS = [
  { coins: 5000, diamonds: 50 },
  { coins: 12000, diamonds: 100 },
  { coins: 30000, diamonds: 220 },
];

/** A coin pack ([pack]: its place in COIN_PACKS) for its diamonds. */
export async function buyCoins(idToken: string, pack: number) {
  const p = COIN_PACKS[pack];
  if (!p) throw new StoreError("unknown");
  if (!pb) throw new StoreError("accounts disabled");
  const { uid } = await signedIn(idToken);
  return forPlayer(uid, async () => {
    const client = await db();
    const { diamonds } = await client.collection("users").getOne(uid, { fields: "diamonds" });
    if (!(Number(diamonds) >= p.diamonds)) throw new StoreError("funds");
    const batch = client.createBatch();
    batch.collection("users").update(uid, { "diamonds-": p.diamonds, "coins+": p.coins });
    ledger(batch, uid, p.coins, -p.diamonds, "pack");
    await batch.send();
    return p;
  });
}

/** Two players of the same clan. */
/** Buys an avatar on sale this week: its price in coins or diamonds is taken if the player has it; then it's worn. */
export async function buyAvatar(idToken: string, id: number) {
  if (!AVATARS[id]) throw new StoreError("unknown");
  const item = storeNow(plans.store).avatars.find((a) => a.id === id);
  if (!item) throw new StoreError(FREE_AVATARS.includes(id) ? "free" : "not on sale"); // (the free two: everyone's)
  return sell(idToken, id, item, "avatars", "avatar");
}

/** Buys an animated frame on sale this week, the same way: price taken, frame owned and worn. */
export async function buyFrame(idToken: string, id: number) {
  if (!FRAMES[id]) throw new StoreError("unknown");
  const item = storeNow(plans.store).frames.find((f) => f.id === id);
  if (!item) throw new StoreError("not on sale");
  return sell(idToken, id, item, "frames", "frame");
}

async function sell(
  idToken: string,
  id: number,
  { amount, currency }: { amount: number; currency: "coins" | "diamonds" },
  ownedField: "avatars" | "frames",
  wornField: "avatar" | "frame",
) {
  if (!pb) throw new StoreError("accounts disabled");
  const { uid } = await signedIn(idToken);
  return forPlayer(uid, async () => {
    const client = await db();
    const user = await maybe(client.collection("users").getOne(uid));
    if (!user) throw new StoreError("no profile");
    const owned: number[] = Array.isArray(user[ownedField]) ? user[ownedField] : [];
    if (owned.includes(id)) throw new StoreError("owned");
    const have = Number(user[currency]) || 0;
    if (have < amount) throw new StoreError("funds");
    // In a batch, "coins-" can't lose a grant made at the same moment; coins can't go below 0 either.
    const batch = client.createBatch();
    batch.collection("users").update(uid, { [`${currency}-`]: amount, [ownedField]: [...owned, id], [wornField]: id });
    ledger(batch, uid, currency === "coins" ? -amount : 0, currency === "diamonds" ? -amount : 0, "store", `${wornField} ${id}`);
    await batch.send();
    return { [wornField]: id, [currency]: have - amount };
  });
}

/** Admin tool (scripts/grant-avatars.ts): every avatar and frame for sale to the account with this email. */
export async function grantAllAvatars(email: string) {
  const { id: uid } = await findPlayer(email);
  await forPlayer(uid, async () => {
    const client = await db();
    const user = await client.collection("users").getOne(uid, { fields: "avatars,frames" });
    const union = (owned: unknown, all: number[]) => [...new Set([...(Array.isArray(owned) ? owned : []), ...all])];
    await client.collection("users").update(uid, { avatars: union(user.avatars, avatarIds), frames: union(user.frames, frameIds) });
  });
  return { uid, count: avatarIds.length + frameIds.length };
}

/** For now, every new player starts with a gift. Given once, soon after his account appears. */
const WELCOME_GIFT = { coins: 500, diamonds: 20 }; // (his choice for the Play release, 2026-12-17)
const WELCOME_EVERY_MS = 10_000;

/** The game server calls this once, at start: new accounts get their welcome gift (those it missed while down, too). */
export function watchNewPlayers() {
  if (!pb) return;
  const tick = () => giveWelcomeGifts().catch((e) => console.error("welcome gifts failed", e));
  tick();
  setInterval(tick, WELCOME_EVERY_MS).unref();
}

/** Every account still waiting for its welcome gift gets it (every account copied from Firebase had his). */
export async function giveWelcomeGifts() {
  const client = await db();
  const { items } = await client.collection("users").getList(1, 100, { filter: "welcomeGift = false", fields: "id", skipTotal: true });
  for (const { id } of items) await giveWelcomeGift(id);
}

/** His gift (and his account's date and empty stats, if missing). Once. */
async function giveWelcomeGift(uid: string) {
  await forPlayer(uid, async () => {
    const client = await db();
    const user = await client.collection("users").getOne(uid);
    if (user.welcomeGift) return;
    const batch = client.createBatch(); // ("coins+" in a batch: see sell)
    batch.collection("users").update(uid, {
      "coins+": WELCOME_GIFT.coins,
      "diamonds+": WELCOME_GIFT.diamonds,
      welcomeGift: true,
      createdAt: user.createdAt || user.created,
      ...(user.stats ? {} : { stats: { games: 0, wins: 0, losses: 0 } }),
    });
    ledger(batch, uid, WELCOME_GIFT.coins, WELCOME_GIFT.diamonds, "welcome");
    await batch.send();
  });
}

/** Admin tool (scripts/grant-coins.ts): adds coins and diamonds to the account with this username. */
export async function grantCurrency(username: string, coins: number, diamonds: number) {
  if (username.includes("@")) throw new Error(`no player with the username ${username}`);
  const { id: uid } = await findPlayer(username).catch(() => {
    throw new Error(`no player with the username ${username}`);
  });
  const profile = await forPlayer(uid, async () => {
    const client = await db();
    const batch = client.createBatch();
    batch.collection("users").update(uid, { "coins+": coins, "diamonds+": diamonds });
    ledger(batch, uid, coins, diamonds, "admin", "script");
    await batch.send(); // (fails if it would take him below 0)
    return client.collection("users").getOne(uid);
  });
  return { name: String(profile.name || profile.username), coins: Number(profile.coins), diamonds: Number(profile.diamonds) };
}

/**
 * Admin tool (scripts/grant-coins.ts --all): the same coins and diamonds to every player. Returns how many
 * accounts; with [dryRun] it only counts them.
 */
export async function grantCurrencyToAll(coins: number, diamonds: number, dryRun = false) {
  const client = await db();
  const users = await client.collection("users").getFullList({ fields: "id", batch: 1000 });
  if (dryRun) return users.length;
  for (let i = 0; i < users.length; i += 50) {
    const batch = client.createBatch();
    for (const { id } of users.slice(i, i + 50)) { // (two requests each: 100 a batch at most)
      batch.collection("users").update(id, { "coins+": coins, "diamonds+": diamonds });
      ledger(batch, id, coins, diamonds, "admin", "everyone");
    }
    await batch.send();
  }
  return users.length;
}

/**
 * Hands out a mission's reward once: checks the player's progress for the current period, marks it
 * claimed, adds coins/XP/diamonds (the XP counts for this week's leaderboard too).
 */
export async function claimMission(idToken: string, id: string) {
  if (!pb) throw new ClaimError("accounts disabled");
  const { uid } = await signedIn(idToken);
  const now = missionsNow(plans.missions);
  const missions = [...now.daily, ...now.weekly];
  const mission = id === DAILY_BONUS.id ? { ...now.bonus, period: "daily" } : missions.find((m) => m.id === id);
  if (!mission) throw new ClaimError("unknown mission");
  const period = mission.period === "daily" ? dayKey() : weekKey();
  const week = weekKey();
  const reward = { coins: mission.coins, xp: mission.xp, diamonds: mission.diamonds };
  await forPlayer(uid, async () => {
    const client = await db();
    const progress = await maybe(client.collection("missions").getOne(missionsId(uid, period)));
    if (!claimable(id, (progress ?? {}) as Parameters<typeof claimable>[1], missions)) throw new ClaimError("not claimable");
    const user = await client.collection("users").getOne(uid, { fields: "name,username,avatar,frame,vip,vipPro" });
    const batch = client.createBatch();
    batch.collection("missions").upsert({
      id: missionsId(uid, period), user: uid, period, claimed: { ...(progress?.claimed ?? {}), [id]: true },
    });
    batch.collection("users").update(uid, { "coins+": reward.coins, "xp+": reward.xp, "diamonds+": reward.diamonds });
    ledger(batch, uid, reward.coins, reward.diamonds, "mission", id);
    batch.collection("leaderboard").upsert({
      id: leaderboardId(uid, week), week, user: uid, "xp+": reward.xp,
      name: user.name || user.username || "?", avatar: user.avatar ?? 0, frame: user.frame ?? 0, vip: vipLevel(user),
    });
    await batch.send();
  });
  return reward;
}

export class ProfileError extends Error {
  constructor(message: string, readonly status: 400 | 409) {
    super(message);
  }
}

export type ProfileChanges = { username?: unknown; name?: unknown; avatar?: unknown; frame?: unknown };

const USERNAME = /^[a-z0-9_]{3,16}$/;
const NAME = /^[A-Za-z0-9_]{3,16}$/; // a display name: the username's characters, in any case
const NAME_EVERY_MS = 24 * 60 * 60_000;
const PRO_NAME_EVERY_MS = 60 * 60_000; // a VIP Pro's
export const parseDate = (d: unknown) => (d ? Date.parse(String(d).replace(" ", "T")) : NaN);

/** A new player's first username and name (none: his username), checked before his account is made with them. */
function firstProfile(changes: ProfileChanges) {
  const username = typeof changes.username === "string" ? changes.username.trim().toLowerCase() : "";
  const name = typeof changes.name === "string" ? changes.name.trim() : username;
  if (!USERNAME.test(username) || hasBadWord(username, settings().badWords)) throw new ProfileError("username", 400);
  if (!NAME.test(name) || hasBadWord(name, settings().badWords)) throw new ProfileError("name", 400);
  return { username, name };
}

/**
 * What a player changes on his own profile (POST /api/profile): his name (3 to 16 letters, digits or _,
 * once per 24 hours, a VIP Pro once an hour), the avatar and frame he wears (free or owned ones), and his username once, if he has
 * none yet (a new player setting up his account; that first name doesn't count as a change). A new player's
 * account is made here, with his username and name (an e-mail login's once its e-mail is checked).
 */
export async function updateProfile(idToken: string, changes: ProfileChanges) {
  if (!pb) throw new ProfileError("accounts disabled", 409);
  const firebaseUser = await signedIn(idToken);
  await ensurePlayer(firebaseUser, () => firstProfile(changes));
  const { uid } = firebaseUser;
  return forPlayer(uid, async () => {
    const client = await db();
    const user = await client.collection("users").getOne(uid);
    const update: Record<string, unknown> = {};
    const settingUp = !user.username;
    // A field left out, or null, stays as it is. A name or a username must be text.
    const text = (value: unknown, field: string) => {
      if (typeof value !== "string") throw new ProfileError(field, 400);
      return value.trim();
    };
    if (changes.username != null) {
      const username = text(changes.username, "username").toLowerCase();
      if (!USERNAME.test(username) || hasBadWord(username, settings().badWords)) throw new ProfileError("username", 400);
      if (!settingUp && username !== user.username) throw new ProfileError("username set", 409);
      if (settingUp) update.username = username;
    }
    if (changes.name != null) {
      const name = text(changes.name, "name");
      if (!NAME.test(name) || hasBadWord(name, settings().badWords)) throw new ProfileError("name", 400); // (the owner's bad words)
      if (name !== user.name) {
        if (!settingUp && Date.now() - parseDate(user.nameChangedAt) < (user.vipPro === true ? PRO_NAME_EVERY_MS : NAME_EVERY_MS)) throw new ProfileError("too soon", 409);
        update.name = name;
        if (!settingUp) update.nameChangedAt = new Date().toISOString();
      }
    }
    const pro = user.vipPro === true ? storeNow(plans.store) : null; // VIP Pro wears VIP Pro's own items
    if (changes.avatar != null) {
      const avatar = Number(changes.avatar);
      const mine = [
        ...FREE_AVATARS, ...(Array.isArray(user.avatars) ? user.avatars : []), Number(user.avatar) || 0, ...(pro?.proAvatars ?? []),
      ];
      if (!Number.isInteger(avatar) || !mine.includes(avatar)) throw new ProfileError("avatar", 409);
      update.avatar = avatar;
    }
    if (changes.frame != null) {
      const frame = Number(changes.frame);
      const mine = [0, ...(Array.isArray(user.frames) ? user.frames : []), Number(user.frame) || 0, ...(pro?.proFrames ?? [])];
      if (!Number.isInteger(frame) || !mine.includes(frame)) throw new ProfileError("frame", 409);
      update.frame = frame;
    }
    let saved = user;
    if (Object.keys(update).length) {
      try {
        saved = await client.collection("users").update(uid, update);
      } catch (e) {
        if (e instanceof ClientResponseError && e.response?.data?.username) throw new ProfileError("username taken", 409);
        throw e;
      }
    }
    return {
      username: saved.username as string,
      name: saved.name as string,
      nameChangedAt: saved.nameChangedAt as string,
      avatar: Number(saved.avatar) || 0,
      frame: Number(saved.frame) || 0,
    };
  });
}

export type Where = { state: "online" | "in_game" | "offline"; game: string; room: string };

/** Where a player is (presence.ts decides): his presence row for his friends, users.room for the chat rule. */
export async function savePresence(uid: string, { state, game, room }: Where) {
  if (!pb) return;
  const client = await db();
  const batch = client.createBatch();
  batch.collection("presence").upsert({ id: uid, user: uid, state, game });
  batch.collection("users").update(uid, { room });
  await batch.send();
}

/** At start: nobody is connected yet, so nobody is online or in a room (a crash may have left some marked). */
export async function resetPresence() {
  if (!pb) return;
  const client = await db();
  const stale = await client.collection("presence").getFullList({ filter: 'state != "offline"', fields: "id", batch: 1000 });
  const inRooms = await client.collection("users").getFullList({ filter: 'room != ""', fields: "id", batch: 1000 });
  const writes = [
    ...stale.map(({ id }) => ["presence", id, { state: "offline", game: "" }] as const),
    ...inRooms.map(({ id }) => ["users", id, { room: "" }] as const),
  ];
  for (let i = 0; i < writes.length; i += 100) {
    const batch = client.createBatch();
    for (const [collection, id, body] of writes.slice(i, i + 100)) batch.collection(collection).update(id, body);
    await batch.send();
  }
}

/** Which of these players [idToken]'s player has blocked: their names. */
export async function blockedAmong(idToken: string, players: { uid: string; name: string }[]) {
  const { uid } = await signedIn(idToken);
  if (players.length === 0) return [];
  const client = await db();
  const rows = await client.collection("blocks").getFullList({ filter: client.filter("user = {:uid}", { uid }), fields: "blocked" });
  const mine = new Set(rows.map((r) => r.blocked));
  return [...new Map(players.filter((p) => mine.has(p.uid)).map((p) => [p.uid, p.name])).values()];
}

/** Whether [uid] is friends with any of [others] (friend rooms let their members' friends in). */
export async function isFriendOfAny(uid: string, others: string[]): Promise<boolean> {
  if (!pb || others.length === 0) return false;
  const client = await db();
  const params: Record<string, string> = { uid };
  others.forEach((o, i) => (params[`f${i}`] = o));
  const filter = client.filter(`user = {:uid} && (${others.map((_, i) => `friend = {:f${i}}`).join(" || ")})`, params);
  const { items } = await client.collection("friends").getList(1, 1, { filter, fields: "id", skipTotal: true });
  return items.length > 0;
}
