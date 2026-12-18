import assert from "assert";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import PocketBase, { ClientResponseError, type RecordModel } from "pocketbase";
import { ColyseusTestServer } from "@colyseus/testing";

import appConfig from "../src/app.config.js";
import * as accounts from "../src/accounts.js";
import * as clans from "../src/clans.js";
import * as pro from "../src/clanPro.js";
import * as adminTools from "../src/admin.js";
import { avatarIds, frameIds } from "../src/avatars.js";
import { dayKey, weekKey } from "../src/missions.js";
import { cleanEvents, cleanMissionPlan, cleanSettings, cleanStorePlan, cleanTiers } from "../src/plans.js";
import { appClosed, appOpened, enterRoom, hiddenFriends, leaveRoom, presenceSaved, roommates } from "../src/presence.js";
import { vanishChats } from "../src/chat.js";
import * as groups from "../src/groups.js";
import * as flames from "../src/flames.js";
import * as stories from "../src/stories.js";
import * as calls from "../src/calls.js";
import { kickFromApp } from "../src/rooms/PresenceRoom.js";
import { importFirebase, type FirebaseExport } from "../scripts/firebaseImport.js";

/**
 * The PocketBase side, on a real PocketBase built from pocketbase/pb_migrations: its access rules, the
 * exchange of Firebase ID tokens for PocketBase ones, what the game server writes there, and the copy from
 * Firebase. Needs the pocketbase executable, so it's skipped unless POCKETBASE_BIN points to it:
 *   POCKETBASE_BIN=/path/to/pocketbase npx mocha -r tsx test/pocketbase.test.ts --exit --timeout 60000
 */
const BIN = process.env.POCKETBASE_BIN;
const MIGRATIONS = fileURLToPath(new URL("../pocketbase/pb_migrations", import.meta.url));
const PORT = 8097;
const URL_ = `http://127.0.0.1:${PORT}`;
const SUPERUSER = { email: "server@test.local", password: "server-pass-123" };
const GAME_PORT = 2574;

/**
 * Firebase Auth, stood in for: its ID tokens are "firebase:" and the account they belong to. Anything else
 * is refused, as an expired, forged or other project's token is by the real check (firebaseVerifier,
 * tested at the end on what it refuses without Google's keys).
 */
type FirebaseAccount = { uid: string; email: string; provider?: string; emailVerified?: boolean };
const firebaseToken = ({ uid, email, provider = "password", emailVerified = false }: FirebaseAccount) =>
  `firebase:${Buffer.from(JSON.stringify({ uid, email, provider, emailVerified })).toString("base64url")}`;
const firebase: accounts.VerifyToken = async (token) => {
  if (!token.startsWith("firebase:")) throw new Error("not a Firebase ID token");
  const { uid, email, provider, emailVerified } = JSON.parse(Buffer.from(token.slice(9), "base64url").toString());
  return { uid, email: String(email).toLowerCase(), provider, emailVerified };
};

describe("PocketBase", function () {
  let server: ChildProcess | undefined;
  let dir = "";
  let admin: PocketBase;
  let seq = 0;

  before(async function () {
    if (!BIN) return this.skip();
    dir = mkdtempSync(join(tmpdir(), "pb-test-"));
    execFileSync(BIN, ["migrate", "up", "--dir", dir, "--migrationsDir", MIGRATIONS], { stdio: "ignore" });
    execFileSync(BIN, ["superuser", "upsert", SUPERUSER.email, SUPERUSER.password, "--dir", dir], { stdio: "ignore" });
    // (--automigrate=false: the tests change collections, which must not write migration files into the repo)
    server = spawn(BIN, [
      "serve", "--http", `127.0.0.1:${PORT}`, "--dir", dir, "--migrationsDir", MIGRATIONS, "--automigrate=false",
    ], { stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${URL_}/api/health`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    admin = new PocketBase(URL_);
    admin.autoCancellation(false);
    await admin.collection("_superusers").authWithPassword(SUPERUSER.email, SUPERUSER.password);
    accounts.connectAccounts(URL_, SUPERUSER.email, SUPERUSER.password, firebase);
  });

  after(async () => {
    // Gone before its folder is: on Windows a running PocketBase keeps its files.
    if (server && server.exitCode === null) {
      const gone = new Promise((done) => server!.once("exit", done));
      server.kill();
      await gone;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A player as the app holds him: [idToken], his Firebase ID token (for the game server); [token], the
   * PocketBase token it was exchanged for; [pb], a PocketBase client signed in with it.
   */
  type Player = { id: string; idToken: string; token: string; pb: PocketBase; email: string; username: string };

  /**
   * A new player's first launch: signed up on Firebase (his e-mail checked), his username, name and a free avatar
   * picked (his account is made then), his ID token exchanged. His welcome gift is still to come.
   */
  async function newcomer(account: Partial<FirebaseAccount> = {}) {
    const n = ++seq;
    const id = account.uid ?? `Fb${String(n).padStart(26, "0")}`; // 28 characters, like Firebase's uids
    const email = account.email ?? `p${n}@test.local`;
    const idToken = firebaseToken({ emailVerified: true, ...account, uid: id, email });
    const username = `player_${n}`;
    await accounts.updateProfile(idToken, { username, name: `Player_${n}`, avatar: 103 });
    const { token, record } = (await accounts.exchangeToken(idToken)) as { token: string; record: RecordModel };
    const pb = new PocketBase(URL_);
    pb.autoCancellation(false);
    pb.authStore.save(token, record);
    return { n, id, idToken, token, pb, email, username };
  }

  /** A player as most are: a username, a name, a free avatar (and his welcome gift already had). */
  async function player(): Promise<Player> {
    const { n, ...p } = await newcomer();
    await admin.collection("users").update(p.id, { welcomeGift: true });
    return p;
  }

  async function befriend(a: Player, b: Player) {
    await admin.collection("friends").create({ user: a.id, friend: b.id });
    await admin.collection("friends").create({ user: b.id, friend: a.id });
  }

  const user = (id: string) => admin.collection("users").getOne(id);
  const waitFor = async (ok: () => Promise<boolean>) => {
    for (let i = 0; i < 50; i++) if (await ok()) return; else await new Promise((r) => setTimeout(r, 100));
    throw new Error("timed out");
  };
  const refused = (p: Promise<unknown>) => assert.rejects(p, (e: any) => e instanceof ClientResponseError && e.status >= 400);

  const result = (uid: string, won: boolean, extra: Partial<accounts.GameResult> = {}): accounts.GameResult => ({
    uid, role: "werewolf", side: "wolf", won, minutes: 10, survived: true, name: "Wolfie", avatar: 103, frame: 0, ...extra,
  });

  describe("accounts", () => {
    it("exchanges a Firebase ID token for a PocketBase token of the same player, his account made with his name", async () => {
      const uid = "ExchangeFirebaseUid000000001";
      const google = { uid, email: "Ex@Test.local", provider: "google.com", emailVerified: true };
      const accountsOf = async (id: string) => (await admin.collection("users").getList(1, 1, { filter: `id = "${id}"` })).totalItems;
      // A new player: no account until he picks his username (an e-mail login: once he has tapped Firebase's link).
      assert.deepStrictEqual(await accounts.exchangeToken(firebaseToken(google)), { setup: true, verified: true });
      const mail = { uid: "MailFirebaseUid0000000000001", email: "mail@test.local" };
      assert.deepStrictEqual(await accounts.exchangeToken(firebaseToken(mail)), { setup: true, verified: false });
      await assert.rejects(accounts.updateProfile(firebaseToken(mail), { username: "mail_1", name: "Mail" }), /unverified/);
      await assert.rejects(accounts.updateProfile(firebaseToken(google), { username: "No Spaces", name: "Ex" }), /username/);
      await assert.rejects(accounts.updateProfile(firebaseToken(google), { username: "ex_1", name: "@" }), /name/);
      await assert.rejects(accounts.updateProfile(firebaseToken(google), { avatar: 103 }), /username/); // (no username, no account)
      assert.deepStrictEqual([await accountsOf(uid), await accountsOf(mail.uid)], [0, 0]);
      await accounts.updateProfile(firebaseToken(google), { username: "Ex_1", name: "Ex_One" });
      const before = Date.now();
      const first = (await accounts.exchangeToken(firebaseToken(google))) as { token: string; expires: number; record: RecordModel };
      assert.strictEqual(first.record.id, uid);
      // Good for an hour, like his Firebase ID token: the app exchanges again then, and at each launch.
      assert.ok(Math.abs(first.expires - (before + 3600_000)) < 5_000, `${first.expires - before} ms`);
      const me = await user(uid);
      assert.deepStrictEqual(
        [me.email, me.verified, me.emailVisibility, me.username, me.name, me.coins, me.welcomeGift],
        ["ex@test.local", true, false, "ex_1", "Ex_One", 0, false],
      );
      const info = await admin.collection("private_info").getOne(uid);
      assert.deepStrictEqual([info.email, info.provider, info.createdAt], ["ex@test.local", "google.com", me.createdAt]);
      // The PocketBase token is him, for what the rules let him do. Not refreshable: a refresh gives it back.
      const pb = new PocketBase(URL_);
      pb.authStore.save(first.token, first.record);
      assert.strictEqual((await pb.collection("private_info").getOne(uid)).email, "ex@test.local");
      assert.strictEqual((await pb.collection("users").authRefresh()).token, first.token);
      // His next launch: the same account, a new token. His e-mail follows Firebase's.
      await new Promise((r) => setTimeout(r, 1100)); // (tokens count whole seconds)
      const next = (await accounts.exchangeToken(firebaseToken({ ...google, email: "new@test.local" }))) as typeof first;
      assert.deepStrictEqual([next.record.id, next.expires > first.expires], [uid, true]);
      assert.deepStrictEqual([(await user(uid)).email, (await admin.collection("private_info").getOne(uid)).email], ["new@test.local", "new@test.local"]);
      // Set up twice at once (a slow network): one account. The username another has: refused, no account made.
      const twin = { uid: "TwinLaunchFirebaseUid0000001", email: "twin@test.local", emailVerified: true };
      const both = await Promise.all([1, 2].map(() => accounts.updateProfile(firebaseToken(twin), { username: "twin_1", name: "Twin" })));
      assert.deepStrictEqual([both.map((x) => x.username), await accountsOf(twin.uid)], [["twin_1", "twin_1"], 1]);
      const copy = { uid: "CopyFirebaseUid0000000000001", email: "copy@test.local", emailVerified: true };
      await assert.rejects(accounts.updateProfile(firebaseToken(copy), { username: "twin_1", name: "Copy" }), /username taken/);
      assert.strictEqual(await accountsOf(copy.uid), 0);
      // Refused: no token, or not a Firebase ID token (a PocketBase one neither); a Firebase account without
      // an e-mail; an e-mail another account has (one deleted from Firebase but not from PocketBase).
      for (const bad of ["", "garbage", first.token]) await assert.rejects(accounts.exchangeToken(bad), accounts.AuthError);
      await assert.rejects(accounts.exchangeToken(firebaseToken({ uid: "PhoneFirebaseUid000000000001", email: "" })), accounts.AuthError);
      const taken = (e: any) => e instanceof accounts.ProfileError && e.status === 409;
      const stranger = { uid: "TakenFirebaseUid000000000001", email: "new@test.local", emailVerified: true };
      await assert.rejects(accounts.updateProfile(firebaseToken(stranger), { username: "stranger_1", name: "Stranger" }), taken);
      assert.strictEqual(await accountsOf(stranger.uid), 0);
      await assert.rejects(accounts.exchangeToken(firebaseToken({ ...google, email: "twin@test.local" })), taken);
      assert.strictEqual((await user(uid)).email, "new@test.local");
    });

    it("lets nobody log in to PocketBase or sign up on it, and a player change nothing on his account", async () => {
      const methods = await new PocketBase(URL_).collection("users").listAuthMethods();
      assert.deepStrictEqual([methods.password.enabled, methods.oauth2.enabled, methods.otp.enabled, methods.mfa.enabled], [false, false, false, false]);
      const p = await player();
      const other = await player();
      // No sign-up: not as a guest, not with a player's token.
      const signUp = { email: "guest@test.local", password: "guest-pass-1", passwordConfirm: "guest-pass-1", username: "guest_1" };
      await refused(new PocketBase(URL_).collection("users").create(signUp));
      await refused(p.pb.collection("users").create(signUp));
      // Nothing on his own account: the game server writes it.
      for (const change of [
        { name: "Renamed" }, { avatar: 104 }, { coins: 5 }, { vip: true }, { welcomeGift: false }, { emailVisibility: true },
        { email: "x@test.local" }, { password: "new-pass-12", passwordConfirm: "new-pass-12" },
      ]) {
        await refused(p.pb.collection("users").update(p.id, change));
      }
      await refused(p.pb.collection("users").update(other.id, { name: "Renamed" }));
      // Profiles are visible to signed-in players, not their e-mail; not to strangers. His own e-mail, he sees.
      const seen = await p.pb.collection("users").getOne(other.id);
      assert.strictEqual(seen.username, other.username);
      assert.ok(!seen.email);
      assert.strictEqual((await p.pb.collection("users").getOne(p.id)).email, p.email);
      await refused(new PocketBase(URL_).collection("users").getOne(p.id));
      // No password login, even on an account whose password is known (a superuser set it).
      const q = await newcomer();
      await admin.collection("users").update(q.id, { password: "known-pass-1", passwordConfirm: "known-pass-1" });
      await refused(new PocketBase(URL_).collection("users").authWithPassword(q.email, "known-pass-1"));
      // He can delete his account (the app deletes his Firebase one next).
      await p.pb.collection("users").delete(p.id);
      await refused(user(p.id));
    });

    it("knows a player by his Firebase ID token, as before: his profile, or refused", async () => {
      const p = await player();
      await admin.collection("users").update(p.id, { vip: true, frame: 2 });
      assert.deepStrictEqual(await accounts.accountFor(p.idToken), { uid: p.id, name: `Player_${p.username.slice(7)}`, avatar: 103, frame: 2, vip: true, vipPro: false, roleCardDay: "", roleCardUsed: 0, roomLook: null, coins: 0, xp: 0 });
      for (const bad of ["", "garbage", p.token]) await assert.rejects(accounts.accountFor(bad), accounts.AuthError); // (his PocketBase token)
      // No profile: no username picked yet (no account then), or an old account made before its username was.
      const fresh = { idToken: firebaseToken({ uid: "FreshFirebaseUid000000000001", email: "fresh@test.local" }) };
      await assert.rejects(accounts.accountFor(fresh.idToken), /no profile/);
      const old = await player();
      await admin.collection("users").update(old.id, { username: "" });
      await assert.rejects(accounts.accountFor(old.idToken), /no profile/);
      const boss = firebaseToken({ uid: "NeverLaunchedFirebaseUid0001", email: "boss@test.local" });
      await assert.rejects(accounts.accountFor(boss), /no profile/);
      // Admins: the e-mail in their Firebase ID token, PocketBase account or not.
      process.env.ADMIN_EMAILS = `someone@else.com, ${p.email.toUpperCase()}, Boss@Test.local`;
      assert.strictEqual(await accounts.isAdmin(p.idToken), true);
      assert.strictEqual(await accounts.isAdmin(boss), true);
      assert.strictEqual(await accounts.isAdmin(fresh.idToken), false);
      assert.strictEqual(await accounts.isAdmin(p.token), false);
      assert.strictEqual(await accounts.isAdmin("garbage"), false);
      delete process.env.ADMIN_EMAILS;
    });

    it("updates a profile: the name once a day, free or owned avatars and frames, a username only once", async () => {
      const p = await player();
      await admin.collection("users").update(p.id, { avatars: [601], frames: [3] });
      const changed = await accounts.updateProfile(p.idToken, { name: "  New_Name ", avatar: 601, frame: 3 });
      assert.deepStrictEqual([changed.name, changed.avatar, changed.frame], ["New_Name", 601, 3]);
      await assert.rejects(accounts.updateProfile(p.idToken, { name: "Again" }), /too soon/);
      await accounts.updateProfile(p.idToken, { name: "New_Name", avatar: 104, frame: 0 }); // same name: not a change
      await assert.rejects(accounts.updateProfile(p.idToken, { avatar: 602 }), /avatar/);
      await assert.rejects(accounts.updateProfile(p.idToken, { frame: 4 }), /frame/);
      for (const name of ["", "Al", "x".repeat(17), "Two Words", "dash-ed", "Amélie", 12345, true, ["Bob_1"]]) {
        await assert.rejects(accounts.updateProfile(p.idToken, { name }), (e: any) => e instanceof accounts.ProfileError && e.status === 400, String(name));
      }
      await assert.rejects(accounts.updateProfile(p.idToken, { username: 12345 }), (e: any) => e.status === 400);
      // null, like a field left out, stays as it is (a client that sends every field).
      const kept = await accounts.updateProfile(p.idToken, { name: null, username: null, frame: null, avatar: 601 });
      assert.deepStrictEqual([kept.name, kept.username, kept.avatar], ["New_Name", p.username, 601]);
      await assert.rejects(accounts.updateProfile(p.idToken, { username: "other_name" }), /username set/);
      await admin.collection("users").update(p.id, { nameChangedAt: new Date(Date.now() - 25 * 3600_000).toISOString() });
      assert.strictEqual((await accounts.updateProfile(p.idToken, { name: "Third" })).name, "Third");
      // A VIP Pro: every hour.
      await admin.collection("users").update(p.id, { vipPro: true, nameChangedAt: new Date(Date.now() - 50 * 60_000).toISOString() });
      await assert.rejects(accounts.updateProfile(p.idToken, { name: "Fourth" }), /too soon/);
      await admin.collection("users").update(p.id, { nameChangedAt: new Date(Date.now() - 61 * 60_000).toISOString() });
      assert.strictEqual((await accounts.updateProfile(p.idToken, { name: "Fourth" })).name, "Fourth");
      // A new player's first username and name (that name isn't a change): his account is made with them.
      const g = firebaseToken({ uid: "GamerFirebaseUid000000000001", email: "gamer@test.local", provider: "google.com", emailVerified: true });
      await assert.rejects(accounts.updateProfile(g, { username: p.username }), /taken/);
      await assert.rejects(accounts.updateProfile(g, { username: "No Spaces" }), /username/);
      const set = await accounts.updateProfile(g, { username: "Gamer_1", name: "Gamer", avatar: 104 });
      assert.deepStrictEqual([set.username, set.name, set.nameChangedAt, set.avatar], ["gamer_1", "Gamer", "", 104]);
      await accounts.updateProfile(g, { name: "Gamer_Two" }); // his first change
      await assert.rejects(accounts.updateProfile(g, { name: "Gamer_Three" }), /too soon/);
      assert.strictEqual((await accounts.accountFor(g)).name, "Gamer_Two");
      for (const bad of ["garbage", p.token]) await assert.rejects(accounts.updateProfile(bad, { name: "Nope" }), accounts.AuthError);
    });

    it("gives each new account its welcome gift once, with its date and private info", async () => {
      const p = await newcomer();
      await accounts.giveWelcomeGifts();
      await accounts.giveWelcomeGifts();
      const me = await user(p.id);
      assert.deepStrictEqual([me.coins, me.diamonds, me.welcomeGift], [500, 20, true]);
      assert.deepStrictEqual(me.stats, { games: 0, wins: 0, losses: 0 });
      assert.ok(Math.abs(Date.parse(me.createdAt.replace(" ", "T")) - Date.now()) < 60_000, me.createdAt);
      const info = await p.pb.collection("private_info").getOne(p.id);
      assert.deepStrictEqual([info.email, info.provider, info.createdAt], [p.email, "password", me.createdAt]);
      const other = await player();
      await refused(other.pb.collection("private_info").getOne(p.id));
      await refused(p.pb.collection("private_info").update(p.id, { birthDate: "2000-01-01" }));
    });
  });

  describe("what the game server writes", () => {
    it("records game results: XP, coins, stats, missions and the week's leaderboard, none lost when they cross", async () => {
      const wolf = await player();
      const villager = await player();
      await accounts.recordResults([
        result(wolf.id, true, { name: "Wolfie", frame: 1 }),
        result(villager.id, false, { role: "seer", side: "village", survived: false, minutes: 4, name: "Seer" }),
      ]);
      const w = await user(wolf.id);
      assert.deepStrictEqual([w.xp, w.coins], [30, 30]);
      assert.ok(w.stats.recent[0].at > 0);
      delete w.stats.recent[0].at;
      delete w.stats.nightGames; // (run between midnight and 5 in Algiers)
      assert.deepStrictEqual(w.stats, {
        games: 1, wins: 1, wolfGames: 1, wolfWins: 1, minutes: 10, roles: { werewolf: { games: 1, wins: 1 } },
        byGame: { werewolf: { games: 1, wins: 1, minutes: 10 } }, streak: 1, bestStreak: 1,
        recent: [{ game: "werewolf", won: true, minutes: 10, xp: 30 }],
      });
      const v = await user(villager.id);
      assert.deepStrictEqual([v.xp, v.coins, v.stats.losses, v.stats.villageWins, v.stats.roles.seer], [4, 0, 1, 0, { games: 1, wins: 0 }]);
      const today = await wolf.pb.collection("missions").getOne(`${wolf.id}_${dayKey()}`);
      assert.deepStrictEqual([today.games, today.wins, today.wolfWins, today.survived, today.minutes], [1, 1, 1, 1, 10]);
      await wolf.pb.collection("missions").getOne(`${wolf.id}_${weekKey()}`);
      await refused(villager.pb.collection("missions").getOne(`${wolf.id}_${dayKey()}`)); // his own only
      const board = await villager.pb.collection("leaderboard").getFullList({ filter: `week = "${weekKey()}"`, sort: "-xp" });
      assert.deepStrictEqual(board.filter((r) => r.user === wolf.id).map((r) => [r.id, r.xp, r.name, r.frame]), [[`${wolf.id}_${weekKey()}`, 30, "Wolfie", 1]]);
      // Five games ending at once for him.
      await Promise.all(Array.from({ length: 5 }, () => accounts.recordResults([result(wolf.id, true)])));
      const after = await user(wolf.id);
      assert.deepStrictEqual([after.xp, after.coins, after.stats.games, after.stats.roles.werewolf.wins], [180, 180, 6, 6]);
      assert.strictEqual((await admin.collection("leaderboard").getOne(`${wolf.id}_${weekKey()}`)).xp, 180);
    });

    it("records a table game: per game, no role; the wheel's 2× XP doubles the XP only", async () => {
      const p = await player();
      accounts.recordTable("domino", [{ uid: p.id, name: "D", avatar: 101, frame: 0 }, { uid: "", name: "bot", avatar: 0, frame: 0 }], [p.id], Date.now() - 5 * 60_000);
      await waitFor(async () => (await user(p.id)).stats?.byGame?.domino?.games === 1);
      const u = await user(p.id);
      assert.deepStrictEqual([u.xp, u.coins, u.stats.roles, u.stats.byGame.domino], [15, 15, undefined, { games: 1, wins: 1, minutes: 5 }]);
      await admin.collection("users").update(p.id, { boostUntil: new Date(Date.now() + 60_000).toISOString().replace("T", " ") });
      await accounts.recordResults([{ uid: p.id, game: "chess", won: true, minutes: 2, name: "D", avatar: 101, frame: 0 }]);
      assert.deepStrictEqual([(await user(p.id)).xp, (await user(p.id)).coins], [15 + 12, 15 + 6]);
    });

    it("gives the daily reward once a day, the next day after; the wheel free once, then for diamonds", async () => {
      const p = await player();
      assert.deepStrictEqual(await accounts.claimDaily(p.idToken), { day: 1, at: dayKey(), streak: 1, coins: 200, diamonds: 0 });
      await assert.rejects(accounts.claimDaily(p.idToken), /not claimable/);
      // Taken yesterday as day 6: today is day 7, the chest.
      const yesterday = dayKey(Date.now() - 86_400_000);
      await admin.collection("users").update(p.id, { daily: { day: 6, at: yesterday, streak: 6 }, coins: 0, diamonds: 0 });
      const both = await Promise.allSettled([accounts.claimDaily(p.idToken), accounts.claimDaily(p.idToken)]);
      assert.deepStrictEqual(both.map((b) => b.status).sort(), ["fulfilled", "rejected"]);
      assert.deepStrictEqual([(await user(p.id)).diamonds, (await user(p.id)).daily.streak], [50, 7]);
      // The wheel: free, then 10 diamonds; refused without them.
      assert.strictEqual((await accounts.spinWheel(p.idToken)).paid, 0);
      await admin.collection("users").update(p.id, { diamonds: 10 });
      const paid = await accounts.spinWheel(p.idToken);
      assert.strictEqual(paid.paid, 10);
      assert.strictEqual((await user(p.id)).diamonds, paid.prize.kind === "diamonds" ? paid.prize.amount : 0);
      await admin.collection("users").update(p.id, { diamonds: 0 });
      await assert.rejects(accounts.spinWheel(p.idToken), /not enough diamonds/);
      assert.deepStrictEqual((await user(p.id)).wheel, { day: dayKey(), used: 1 });
    });

    it("sells coin packs for diamonds", async () => {
      const p = await player();
      await admin.collection("users").update(p.id, { coins: 0, diamonds: 60 });
      assert.deepStrictEqual(await accounts.buyCoins(p.idToken, 0), accounts.COIN_PACKS[0]);
      await assert.rejects(accounts.buyCoins(p.idToken, 0), /funds/);
      await assert.rejects(accounts.buyCoins(p.idToken, 9), /unknown/);
      assert.deepStrictEqual([(await user(p.id)).coins, (await user(p.id)).diamonds], [5000, 10]);
    });

    it("pays an achievement once its goal is reached, once only", async () => {
      const p = await player();
      await assert.rejects(accounts.claimAchievement(p.idToken, "firstWin"), /not claimable/);
      await admin.collection("users").update(p.id, { coins: 0, stats: { wins: 1, games: 1 } });
      assert.deepStrictEqual(await accounts.claimAchievement(p.idToken, "firstWin"), { coins: 200, diamonds: 0 });
      await assert.rejects(accounts.claimAchievement(p.idToken, "firstWin"), /not claimable/);
      await assert.rejects(accounts.claimAchievement(p.idToken, "clan"), /not claimable/); // no clans yet
      const me = await user(p.id);
      assert.deepStrictEqual([me.coins, me.achievements], [200, ["firstWin"]]);
    });

    it("clans: made for diamonds from level 5, joined by their rule, run by roles, left, ended", async () => {
      const look = { name: `Wolves ${++seq}`, tag: `W${seq % 100}`, motto: "", shape: "shield", color: 0, join: "request", minLevel: 1 };
      const [lead, a, b, c] = [await player(), await player(), await player(), await player()];
      await assert.rejects(clans.createClan(lead.idToken, look), /level/);
      await admin.collection("users").update(lead.id, { xp: 1600, diamonds: 150 });
      const { id } = await clans.createClan(lead.idToken, look);
      assert.deepStrictEqual([(await user(lead.id)).diamonds, (await user(lead.id)).clan], [50, id]);
      await assert.rejects(clans.createClan(lead.idToken, look), /in a clan/);
      // On request: a's request, taken by the leader; b is invited past it (a friend of a's).
      assert.deepStrictEqual(await clans.joinClan(a.idToken, id), { joined: false, requested: true });
      assert.strictEqual((await lead.pb.collection("clan_requests").getFullList()).length, 1); // his clan's requests
      await clans.answerRequest(lead.idToken, a.id, true);
      await befriend(a, b);
      await clans.inviteToClan(a.idToken, b.id);
      assert.deepStrictEqual(await clans.joinClan(b.idToken, id), { joined: true, requested: false });
      assert.strictEqual((await admin.collection("clans").getOne(id)).members, 3);
      // Roles: only below oneself.
      await assert.rejects(clans.changeMember(a.idToken, b.id, "kick"), /not allowed/); // a is a member
      assert.deepStrictEqual(await clans.changeMember(lead.idToken, a.id, "promote"), { role: "elder" });
      assert.deepStrictEqual(await clans.changeMember(lead.idToken, a.id, "promote"), { role: "coLeader" });
      await assert.rejects(clans.changeMember(a.idToken, a.id, "promote"), /not allowed/);
      await assert.rejects(clans.changeMember(a.idToken, b.id, "promote").then(() => clans.changeMember(a.idToken, b.id, "promote")), /not allowed/); // not to his own rank
      // The chat: members write their own lines; others can't read them.
      await a.pb.collection("clan_messages").create({ clan: id, user: a.id, kind: "text", text: "hi" });
      await refused(a.pb.collection("clan_messages").create({ clan: id, user: a.id, kind: "joined" }));
      await refused(c.pb.collection("clan_messages").create({ clan: id, user: c.id, kind: "text", text: "x" }));
      assert.strictEqual((await c.pb.collection("clan_messages").getFullList()).length, 0);
      assert.ok((await b.pb.collection("clan_messages").getFullList()).some((m) => m.text === "hi"));
      // Members' games: the clan's XP.
      await accounts.recordResults([{ uid: b.id, game: "chess", won: true, minutes: 10, name: "B", avatar: 0, frame: 0 }]);
      assert.strictEqual((await admin.collection("clans").getOne(id)).xp, 30);
      const thisWeek = await admin.collection("clan_weeks").getOne(`${id}_${weekKey()}`);
      assert.strictEqual(thisWeek.points, 30);
      assert.strictEqual((await admin.collection("clan_scores").getOne(`${id}_${b.id}_${weekKey()}`)).points, 30);
      // Last week's chest: a clan of 20 seats, 20,500 points (silver at 20,000): b played, a didn't.
      const last = weekKey(Date.now() - 7 * 86_400_000);
      await admin.collection("clan_weeks").create({ id: `${id}_${last}`, clan: id, week: last, points: 20_500 });
      await admin.collection("clan_scores").create({ id: `${id}_${b.id}_${last}`, clan: id, user: b.id, week: last, points: 800 });
      const [bCoins, aCoins] = [(await user(b.id)).coins, (await user(a.id)).coins];
      await clans.clanWeek({});
      // Into the clan's wallet (800 for the one who played), nothing to the members yet.
      assert.deepStrictEqual([(await user(b.id)).coins - bCoins, (await user(a.id)).coins - aCoins], [0, 0]);
      assert.deepStrictEqual([(await admin.collection("clans").getOne(id)).coins, (await admin.collection("clans").getOne(id)).diamonds], [800, 5]);
      assert.deepStrictEqual((await b.pb.collection("clan_wallet").getFullList()).map((w) => [w.kind, w.coins, w.diamonds, w.players]), [["week", 800, 5, 1]]);
      // Only the leader gives it out, no more than it holds, to a member.
      await assert.rejects(clans.payFromClan(b.idToken, b.id, 100, 0), /not allowed/);
      await assert.rejects(clans.payFromClan(lead.idToken, b.id, 801, 0), /funds/);
      await assert.rejects(clans.payFromClan(lead.idToken, b.id, 0, 0), /invalid/);
      const stranger = await player();
      await assert.rejects(clans.payFromClan(lead.idToken, stranger.id, 1, 0), /invalid/);
      await assert.rejects(clans.payFromClan(lead.idToken, [b.id, stranger.id], 1, 0), /invalid/);
      await assert.rejects(clans.payFromClan(lead.idToken, [], 1, 0), /invalid/);
      await assert.rejects(clans.payFromClan(lead.idToken, [lead.id, b.id], 401, 0), /funds/); // (800 in it: not enough for both)
      await clans.payFromClan(lead.idToken, b.id, 300, 2);
      assert.strictEqual((await user(b.id)).coins - bCoins, 300);
      assert.deepStrictEqual([(await admin.collection("clans").getOne(id)).coins, (await admin.collection("clans").getOne(id)).diamonds], [500, 3]);
      assert.strictEqual((await b.pb.collection("notices").getFullList({ filter: 'kind = "clanPay"' })).length, 1);
      assert.deepStrictEqual((await a.pb.collection("clan_wallet").getFullList({ sort: "-created,-id", filter: 'kind = "pay"' })).map((w) => [w.coins, w.user]), [[-300, b.id]]);
      // Any member puts in from his own money, no more than he has.
      await admin.collection("users").update(b.id, { coins: 1000, diamonds: 10 });
      await assert.rejects(clans.giveToClan(b.idToken, 1001, 0), /funds/);
      await assert.rejects(clans.giveToClan(b.idToken, 0, 0), /invalid/);
      await assert.rejects(clans.giveToClan(b.idToken, -5, 0), /invalid/);
      await clans.giveToClan(b.idToken, 400, 3);
      assert.deepStrictEqual([(await user(b.id)).coins, (await user(b.id)).diamonds], [600, 7]);
      assert.deepStrictEqual([(await admin.collection("clans").getOne(id)).coins, (await admin.collection("clans").getOne(id)).diamonds], [900, 6]);
      const [given] = await a.pb.collection("clan_wallet").getFullList({ filter: 'kind = "give"' });
      assert.deepStrictEqual([given.coins, given.diamonds, given.user], [400, 3, b.id]);
      await assert.rejects(clans.giveToClan(stranger.idToken, 1, 0), /not in a clan/);
      await clans.payFromClan(lead.idToken, lead.id, 400, 3); // (the wallet as it was)
      // A member can't write the wallet's history or his clan's money.
      await assert.rejects(b.pb.collection("clan_wallet").create({ clan: id, kind: "week", coins: 1 }));
      await assert.rejects(b.pb.collection("clans").update(id, { coins: 999999 }));
      // Reactions: one each, the same again takes it back, not on another clan's or an unknown line.
      const said = (await b.pb.collection("clan_messages").getFullList({ filter: 'text = "hi"' }))[0];
      await clans.reactClanLine(a.idToken, said.id, "👍");
      await clans.reactClanLine(b.idToken, said.id, "❤️");
      assert.deepStrictEqual((await a.pb.collection("clan_messages").getOne(said.id)).reactions, { [a.id]: "👍", [b.id]: "❤️" });
      await clans.reactClanLine(b.idToken, said.id, "❤️");
      assert.deepStrictEqual((await a.pb.collection("clan_messages").getOne(said.id)).reactions, { [a.id]: "👍" });
      await assert.rejects(clans.reactClanLine(b.idToken, said.id, "💩"), /invalid/);
      // A member writes a reply himself, not its reactions, nor a room line.
      const reply = await a.pb.collection("clan_messages").create({ clan: id, user: a.id, kind: "text", text: "yes", replyTo: said.id });
      assert.strictEqual(reply.replyTo, said.id);
      await assert.rejects(a.pb.collection("clan_messages").create({ clan: id, user: a.id, kind: "text", text: "x", reactions: { [b.id]: "👍" } }));
      await assert.rejects(a.pb.collection("clan_messages").create({ clan: id, user: a.id, kind: "room", data: { roomId: "r", game: "domino" } }));
      await assert.rejects(a.pb.collection("clan_messages").create({ clan: id, user: a.id, kind: "voice", text: "x" })); // (no sound)
      const [chest] = await b.pb.collection("notices").getFullList({ filter: 'kind = "clanChest"' });
      assert.deepStrictEqual([chest.data.chest, chest.data.rank], [1, 1]);
      await clans.clanWeek({ clanWeek: last }); // once only
      assert.strictEqual((await admin.collection("clans").getOne(id)).coins, 500);
      // The leader leaves: the co-leader leads; he waits 24 hours to join again.
      await clans.leaveClan(lead.idToken);
      assert.strictEqual((await admin.collection("clan_members").getFirstListItem(`user = "${a.id}"`)).role, "leader");
      await admin.collection("clans").update(id, { join: "open" });
      await assert.rejects(clans.joinClan(lead.idToken, id), /wait/);
      // A kick, then the last one out ends the clan.
      await clans.changeMember(a.idToken, b.id, "kick");
      assert.strictEqual((await user(b.id)).clan, "");
      const aCoinsBefore = (await user(a.id)).coins;
      await clans.leaveClan(a.idToken);
      await assert.rejects(admin.collection("clans").getOne(id));
      assert.strictEqual((await user(a.id)).coins - aCoinsBefore, 500); // what was left in the wallet
    });

    it("a Pro clan: by its leader or sponsor; 7 days' notice; the store from the wallet; what Pro gives", async () => {
      const lead = await player(), sponsor = await player(), member = await player();
      await admin.collection("users").update(lead.id, { xp: 1_000_000, diamonds: 500 });
      for (const m of [sponsor, member]) await admin.collection("users").update(m.id, { xp: 1_000_000 });
      const { id } = await clans.createClan(lead.idToken, { name: `Pro ${lead.id.slice(0, 8)}`, tag: lead.id.slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, "A"), motto: "", shape: "shield", color: 0, join: "open", minLevel: 1 });
      await clans.joinClan(sponsor.idToken, id);
      await clans.joinClan(member.idToken, id);
      const clan = () => admin.collection("clans").getOne(id);
      assert.strictEqual((await clan()).pro, false);
      await assert.rejects(pro.buyClanItem(lead.idToken, "shape.wolf"), /not pro/);
      await assert.rejects(pro.announce(lead.idToken, "hello"), /not pro/);
      // The sponsor needs VIP Pro; one at a time.
      await assert.rejects(pro.sponsorClan(sponsor.idToken), /vip pro/);
      await accounts.grantVip(sponsor.id, "pro", 30);
      await pro.sponsorClan(sponsor.idToken);
      assert.deepStrictEqual([(await clan()).pro, (await clan()).sponsor], [true, sponsor.id]);
      await accounts.grantVip(member.id, "pro", 30);
      await assert.rejects(pro.sponsorClan(member.idToken), /sponsored/);
      assert.ok((await lead.pb.collection("clan_messages").getFullList({ filter: 'kind = "sponsor"' })).length === 1);
      // Only the leader buys, from the wallet, once; a member can't touch it.
      await admin.collection("clans").update(id, { coins: 5000, diamonds: 900 });
      await assert.rejects(pro.buyClanItem(member.idToken, "shape.wolf"), /not allowed/);
      await assert.rejects(pro.buyClanItem(lead.idToken, "badge.16"), /invalid/);
      await pro.buyClanItem(lead.idToken, "shape.wolf");
      await assert.rejects(pro.buyClanItem(lead.idToken, "shape.wolf"), /owned/);
      await assert.rejects(pro.buyClanItem(lead.idToken, "row.1"), /funds/);
      assert.strictEqual((await clan()).coins, 2000);
      assert.strictEqual((await user(lead.id)).diamonds, 500 - 100); // (the clan cost him 100; the store takes nothing from him)
      const [bought] = await member.pb.collection("clan_wallet").getFullList({ filter: 'kind = "buy"' });
      assert.deepStrictEqual([bought.coins, bought.note], [-3000, "shape.wolf"]);
      // Wearing: what it owns, or what's free; a pack gives all its places.
      await assert.rejects(pro.wearClanItem(lead.idToken, "fx", "fx.1"), /not owned/);
      await assert.rejects(pro.wearClanItem(lead.idToken, "fx", "shape.wolf"), /invalid/);
      await pro.wearClanItem(lead.idToken, "shape", "shape.wolf");
      await pro.wearClanItem(lead.idToken, "badge", "badge.1"); // (free)
      await assert.rejects(pro.wearClanPack(lead.idToken, "moon_wolf"), /not owned/);
      await pro.buyClanItem(lead.idToken, "pack.moon_wolf");
      await pro.wearClanPack(lead.idToken, "moon_wolf");
      const worn = (await clan()).equipped;
      assert.deepStrictEqual([worn.color, worn.fx, worn.banner, worn.lounge, worn.pin], ["color.moon", "fx.11", "banner.moon_wolf", undefined, undefined]);
      await assert.rejects(pro.buyClanItem(lead.idToken, "enter.1"), /invalid/); // (out of the store)
      assert.strictEqual((await clan()).diamonds, 100);
      await assert.rejects(member.pb.collection("clans").update(id, { pro: true }));
      // An announcement a day, polls, the calendar.
      await pro.announce(lead.idToken, "war tonight");
      await assert.rejects(pro.announce(lead.idToken, "again"), /today/);
      await assert.rejects(pro.announce(member.idToken, "me"), /not allowed/);
      await pro.newPoll(lead.idToken, "When?", ["Friday", "Saturday"]);
      await assert.rejects(pro.newPoll(lead.idToken, "When?", ["Only one"]), /invalid/);
      const [poll] = await member.pb.collection("clan_messages").getFullList({ filter: 'kind = "poll"' });
      await pro.votePoll(member.idToken, poll.id, 1);
      await pro.votePoll(lead.idToken, poll.id, 0);
      assert.deepStrictEqual((await admin.collection("clan_messages").getOne(poll.id)).data.votes, { [member.id]: 1, [lead.id]: 0 });
      await pro.votePoll(member.idToken, poll.id, 1); // (again: taken back)
      assert.deepStrictEqual((await admin.collection("clan_messages").getOne(poll.id)).data.votes, { [lead.id]: 0 });
      await assert.rejects(pro.votePoll(member.idToken, poll.id, 2), /invalid/);
      await pro.addClanEvent(lead.idToken, "Clan match", Date.now() + 86_400_000);
      await assert.rejects(pro.addClanEvent(lead.idToken, "Past", Date.now() - 1000), /invalid/);
      const [event] = await member.pb.collection("clan_events").getFullList();
      assert.strictEqual(event.title, "Clan match");
      await assert.rejects(pro.deleteClanEvent(member.idToken, event.id), /not allowed/);
      await pro.deleteClanEvent(lead.idToken, event.id);
      await pro.pinSecond(lead.idToken, "second");
      assert.strictEqual((await clan()).pinned2, "second");
      // Members-only: the same Pro clan; a stranger stays out.
      const stranger = await player();
      assert.deepStrictEqual([await pro.sameProClan(member.id, [lead.id]), await pro.sameProClan(stranger.id, [lead.id])], [true, false]);
      // The sponsor stops: 7 days' notice, its things stay; then Pro pauses; a sponsor brings it all back.
      await pro.stopSponsoring(sponsor.idToken);
      assert.strictEqual((await clan()).pro, true); // (not yet)
      assert.ok((await clan()).proEnds);
      await admin.collection("clans").update(id, { proEnds: "2020-01-01 00:00:00.000Z" });
      await pro.clanProTick();
      assert.deepStrictEqual([(await clan()).pro, (await clan()).proEnds], [false, ""]);
      assert.ok((await clan()).owned.includes("shape.wolf"));
      await assert.rejects(pro.buyClanItem(lead.idToken, "shape.crown"), /not pro/);
      await pro.sponsorClan(member.idToken);
      assert.deepStrictEqual([(await clan()).pro, (await clan()).equipped.color], [true, "color.moon"]);
      // He leaves the clan: no more sponsor; his VIP Pro is the leader's now.
      await clans.leaveClan(member.idToken);
      assert.strictEqual((await clan()).sponsor, "");
      assert.ok((await clan()).proEnds);
      await accounts.grantVip(lead.id, "pro", 30);
      assert.deepStrictEqual([(await clan()).pro, (await clan()).proEnds], [true, ""]);
    });

    it("sells avatars and frames for what the player has, once each, never below 0", async () => {
      const p = await player();
      await assert.rejects(accounts.buyAvatar(p.idToken, 101), /funds/);
      await admin.collection("users").update(p.id, { coins: 700, diamonds: 200 });
      // Two buys at once, money for one.
      const buys = await Promise.allSettled([accounts.buyAvatar(p.idToken, 101), accounts.buyAvatar(p.idToken, 102)]);
      assert.deepStrictEqual(buys.map((b) => b.status).sort(), ["fulfilled", "rejected"]);
      const me = await user(p.id);
      assert.strictEqual(me.coins, 200);
      assert.strictEqual(me.avatars.length, 1);
      assert.strictEqual(me.avatar, me.avatars[0]);
      await assert.rejects(accounts.buyAvatar(p.idToken, me.avatar), /owned/);
      await assert.rejects(accounts.buyAvatar(p.idToken, 103), /free/);
      await assert.rejects(accounts.buyAvatar(p.idToken, 9999), /unknown/);
      assert.deepStrictEqual(await accounts.buyFrame(p.idToken, 2), { frame: 2, diamonds: 50 });
      assert.deepStrictEqual([(await user(p.id)).frames, (await user(p.id)).frame], [[2], 2]);
      for (const bad of ["garbage", p.token]) await assert.rejects(accounts.buyAvatar(bad, 101), accounts.AuthError);
      await assert.rejects(accounts.buyAvatar(firebaseToken({ uid: "NoAccountFirebaseUid00000001", email: "none@test.local" }), 101), /no profile/);
    });

    it("hands out a mission's reward once, when it's done", async () => {
      const p = await player();
      await assert.rejects(accounts.claimMission(p.idToken, "d_win1"), /not claimable/);
      await accounts.recordResults([result(p.id, true)]);
      assert.deepStrictEqual(await accounts.claimMission(p.idToken, "d_win1"), { coins: 40, xp: 20, diamonds: 0 });
      await assert.rejects(accounts.claimMission(p.idToken, "d_win1"), /not claimable/);
      await assert.rejects(accounts.claimMission(p.idToken, "nope"), /unknown/);
      await assert.rejects(accounts.claimMission(p.token, "d_win1"), accounts.AuthError);
      const me = await user(p.id);
      assert.deepStrictEqual([me.xp, me.coins], [30 + 20, 30 + 40]);
      const today = await admin.collection("missions").getOne(`${p.id}_${dayKey()}`);
      assert.deepStrictEqual([today.claimed, today.wins], [{ d_win1: true }, 1]);
      assert.strictEqual((await admin.collection("leaderboard").getOne(`${p.id}_${weekKey()}`)).xp, 50);
    });

    it("keeps presence: online with the app open, in_game in a room, offline when gone; reset at start", async () => {
      const p = await player();
      const friend = await player();
      const presence = async () => {
        await presenceSaved();
        const row = await friend.pb.collection("presence").getOne(p.id);
        return [row.state, row.game, (await user(p.id)).room];
      };
      appOpened(p.id);
      assert.deepStrictEqual(await presence(), ["online", "", ""]);
      // A friends list's presence: one request (and the same filter for a realtime subscription).
      await befriend(p, friend);
      const stranger = await player();
      const friendsOf = (q: Player) => q.pb.collection("presence").getFullList({ filter: `user.friends_via_friend.user ?= "${q.id}"` });
      assert.deepStrictEqual((await friendsOf(friend)).map((r) => [r.id, r.state]), [[p.id, "online"]]);
      assert.deepStrictEqual(await friendsOf(stranger), []);
      enterRoom(p.id, "rummy", "ROOM1");
      assert.deepStrictEqual(await presence(), ["in_game", "rummy", "ROOM1"]);
      enterRoom(p.id, "werewolf", "ROOM2");
      leaveRoom(p.id, "ROOM2");
      assert.deepStrictEqual(await presence(), ["in_game", "rummy", "ROOM1"]);
      leaveRoom(p.id, "ROOM1");
      assert.deepStrictEqual(await presence(), ["online", "", ""]);
      appClosed(p.id);
      assert.deepStrictEqual(await presence(), ["offline", "", ""]);
      await refused(p.pb.collection("presence").update(p.id, { state: "online" }));
      // A crash left him marked: the next start clears it.
      await admin.collection("presence").update(p.id, { state: "in_game", game: "ludo" });
      await admin.collection("users").update(p.id, { room: "GONE" });
      await accounts.resetPresence();
      assert.deepStrictEqual(await presence(), ["offline", "", ""]);
    });

    it("runs the admin tools: coins by username or for everyone, every avatar, VIP", async () => {
      const p = await player();
      const before = (await user(p.id)).coins;
      assert.deepStrictEqual(await accounts.grantCurrency(p.username, 100, 5), { name: `Player_${p.username.slice(7)}`, coins: before + 100, diamonds: 5 });
      await assert.rejects(accounts.grantCurrency(p.username, -1_000_000, 0));
      await assert.rejects(accounts.grantCurrency("nobody_here", 1, 1), /no player/);
      const count = await accounts.grantCurrencyToAll(1, 0, true);
      assert.strictEqual(count, (await admin.collection("users").getList(1, 1)).totalItems);
      assert.strictEqual(await accounts.grantCurrencyToAll(1, 0), count);
      assert.strictEqual((await user(p.id)).coins, before + 101);
      assert.deepStrictEqual(await accounts.grantAllAvatars(p.email), { uid: p.id, count: avatarIds.length + frameIds.length });
      const me = await user(p.id);
      assert.deepStrictEqual([me.avatars.length, me.frames.length], [avatarIds.length, frameIds.length]);
      assert.strictEqual(await accounts.setVip(p.email, "vip"), p.username);
      assert.deepStrictEqual([(await user(p.id)).vip, (await user(p.id)).vipPro], [true, false]);
      await accounts.setVip(p.username, "pro"); // a VIP Pro is a VIP too
      assert.deepStrictEqual([(await user(p.id)).vip, (await user(p.id)).vipPro], [true, true]);
      await accounts.setVip(p.username.toUpperCase(), "off");
      assert.deepStrictEqual([(await user(p.id)).vip, (await user(p.id)).vipPro], [false, false]);
    });

    it("runs the admin tools without FIREBASE_PROJECT_ID, where players are only guests", async () => {
      const p = await player();
      try {
        accounts.connectAccounts(URL_, SUPERUSER.email, SUPERUSER.password, null); // (as the scripts may run)
        assert.strictEqual(accounts.accountsEnabled, false);
        assert.strictEqual(await accounts.setVip(p.username, "vip"), p.username);
        assert.strictEqual((await accounts.grantCurrency(p.username, 5, 0)).coins, 5);
        await assert.rejects(accounts.accountFor(p.idToken), accounts.AuthError);
        await assert.rejects(accounts.exchangeToken(p.idToken), accounts.AuthError);
      } finally {
        accounts.connectAccounts(URL_, SUPERUSER.email, SUPERUSER.password, firebase);
      }
      assert.strictEqual(accounts.accountsEnabled, true);
    });
  });

  describe("friends and chat", () => {
    it("blocking: no search, no friend request, either way; only his own list; gone when he unblocks", async () => {
      const [me, him, other] = [await player(), await player(), await player()];
      // (as the app: those who blocked the one searching, left out by their ids)
      const search = async (q: Player, who: Player) => {
        const hide = await q.pb.collection("blocks").getFullList({ filter: `blocked = "${q.id}"`, fields: "user" });
        return q.pb.collection("users").getFullList({ filter: [`id = "${who.id}"`, ...hide.map((b) => `id != "${b.user}"`)].join(" && "), fields: "id" });
      };
      assert.strictEqual((await search(him, me)).length, 1);
      const block = await me.pb.collection("blocks").create({ user: me.id, blocked: him.id });
      await refused(him.pb.collection("blocks").create({ user: me.id, blocked: other.id })); // (not in my name)
      assert.deepStrictEqual(await search(him, me), []); // he doesn't find me
      assert.strictEqual((await search(other, me)).length, 1); // anyone else does
      assert.strictEqual((await search(me, him)).length, 1); // and I still find him
      assert.deepStrictEqual(await other.pb.collection("blocks").getFullList(), []); // no one else reads it
      await refused(him.pb.collection("blocks").update(block.id, { blocked: other.id }));
      await refused(him.pb.collection("friend_requests").create({ from: him.id, to: me.id }));
      await refused(me.pb.collection("friend_requests").create({ from: me.id, to: him.id })); // unblock first
      await other.pb.collection("friend_requests").create({ from: other.id, to: me.id }); // anyone else may
      assert.deepStrictEqual(await accounts.blockedAmong(me.idToken, [{ uid: him.id, name: "Him" }, { uid: other.id, name: "Other" }]), ["Him"]);
      await refused(him.pb.collection("blocks").delete(block.id));
      await me.pb.collection("blocks").delete(block.id);
      assert.strictEqual((await search(him, me)).length, 1);
      await him.pb.collection("friend_requests").create({ from: him.id, to: me.id });
    });

    it("makes friends: a request, then both rows by the one who accepts; not twice, not to oneself", async () => {
      const a = await player();
      const b = await player();
      const c = await player();
      await refused(a.pb.collection("friend_requests").create({ from: a.id, to: a.id }));
      await refused(a.pb.collection("friend_requests").create({ from: b.id, to: c.id }));
      const request = await a.pb.collection("friend_requests").create({ from: a.id, to: b.id });
      assert.strictEqual((await b.pb.collection("friend_requests").getFullList()).length, 1);
      assert.strictEqual((await c.pb.collection("friend_requests").getFullList()).length, 0);
      await refused(a.pb.collection("friends").create({ user: a.id, friend: b.id })); // the requester can't
      await refused(c.pb.collection("friends").create({ user: c.id, friend: a.id })); // nor anyone without a request
      const accept = b.pb.createBatch();
      accept.collection("friends").create({ user: b.id, friend: a.id });
      accept.collection("friends").create({ user: a.id, friend: b.id });
      accept.collection("friend_requests").delete(request.id);
      await accept.send();
      assert.strictEqual((await a.pb.collection("friends").getFullList({ filter: `user = "${a.id}"` })).length, 1);
      assert.strictEqual((await c.pb.collection("friends").getFullList()).length, 0);
      await refused(a.pb.collection("friend_requests").create({ from: a.id, to: b.id })); // already friends
      await refused(b.pb.collection("friend_requests").create({ from: b.id, to: a.id }));
      assert.strictEqual(await accounts.isFriendOfAny(a.id, [c.id, b.id]), true);
      assert.strictEqual(await accounts.isFriendOfAny(a.id, [c.id]), false);
      // Unfriending: either side deletes both rows.
      for (const row of await a.pb.collection("friends").getFullList()) await a.pb.collection("friends").delete(row.id);
      assert.strictEqual(await accounts.isFriendOfAny(b.id, [a.id]), false);
    });

    it("lets friends chat, never while both are in the same game room, and lists conversations with unread counts", async () => {
      const a = await player();
      const b = await player();
      const c = await player();
      await befriend(a, b);
      const send = (from: Player, to: Player, fields: Record<string, unknown> = {}) =>
        from.pb.collection("messages").create({ from: from.id, to: to.id, text: "hello", ...fields });
      await send(a, b, { text: "hi B" });
      await refused(send(a, c)); // not friends
      await refused(send(a, b, { from: b.id })); // as someone else
      await refused(send(a, b, { firebaseAt: new Date().toISOString() }));
      // Both in the same werewolf room: no chat (anti-cheat). Different rooms, or only one in a room: fine.
      enterRoom(a.id, "werewolf", "SAME");
      enterRoom(b.id, "werewolf", "SAME");
      await presenceSaved();
      await refused(send(a, b));
      await refused(send(b, a));
      leaveRoom(b.id, "SAME");
      await presenceSaved();
      await send(b, a, { text: "back" });
      enterRoom(b.id, "rummy", "OTHER");
      await presenceSaved();
      await send(b, a, { text: "from another room" });
      leaveRoom(a.id, "SAME");
      leaveRoom(b.id, "OTHER");
      await presenceSaved();
      // Invites and voice messages.
      await refused(send(a, b, { type: "invite" }));
      await send(a, b, { type: "invite", text: "join me", roomId: "ROOMX", roomHost: "A" });
      const audio = new File([new Uint8Array(2000)], "v.m4a", { type: "audio/mp4" });
      await refused(send(a, b, { type: "voice", text: "🎤", seconds: 0, voice: audio }));
      await refused(send(a, b, { type: "voice", text: "🎤", seconds: 3 })); // no audio
      await refused(send(a, b, { text: "text with a file", voice: audio }));
      await refused(send(a, b, { type: "voice", text: "🎤", seconds: 3, wave: "12a" }));
      await refused(send(a, b, { type: "voice", text: "🎤", seconds: 3, voice: new File([new Uint8Array(614_401)], "big.m4a") }));
      const voice = await send(a, b, { type: "voice", text: "🎤 Voice message (0:03)", seconds: 3, wave: "0123456789", voice: audio });
      assert.ok(voice.voice);
      await refused(c.pb.collection("messages").getOne(voice.id));
      assert.strictEqual((await b.pb.collection("messages").getFullList()).length, 5);
      // The conversation list: one request.
      const list = async (p: Player) => (await p.pb.collection("conversations").getFullList({ filter: 'updatedAt != ""', sort: "-updatedAt" }));
      let [forB] = await list(b);
      // (The invite is left out: the app shows invitations in its requests box.)
      assert.deepStrictEqual([forB.friend, forB.lastFrom, forB.lastType, forB.lastMessage, forB.unread, forB.seen], [a.id, a.id, "voice", "🎤 Voice message (0:03)", 2, false]);
      assert.deepStrictEqual((await list(a)).map((r) => [r.friend, r.unread, r.seen]), [[b.id, 2, false]]);
      assert.strictEqual((await list(c)).length, 0);
      // B reads: his unread count drops, A sees "seen". Readable by the friend, not by anyone else.
      const read = await b.pb.collection("chat_reads").create({ user: b.id, friend: a.id });
      [forB] = await list(b);
      assert.strictEqual(forB.unread, 0);
      assert.strictEqual((await list(a))[0].seen, true);
      assert.strictEqual((await a.pb.collection("chat_reads").getOne(read.id)).user, b.id);
      await refused(c.pb.collection("chat_reads").getOne(read.id));
      await refused(c.pb.collection("chat_reads").create({ user: c.id, friend: a.id })); // not his friend
      await refused(a.pb.collection("chat_reads").update(read.id, {})); // not his
      await new Promise((r) => setTimeout(r, 5));
      await send(a, b, { text: "one more" });
      assert.deepStrictEqual([(await list(b))[0].unread, (await list(a))[0].seen], [1, false]);
      await new Promise((r) => setTimeout(r, 5));
      await b.pb.collection("chat_reads").update(read.id, {}); // read again: an empty update moves `at`
      assert.deepStrictEqual([(await list(b))[0].unread, (await list(a))[0].seen], [0, true]);
      // Deleting a message for everyone: its writer turns it into a "deleted" mark, the sound gone with it.
      // Nobody else can, nothing else can be changed, and the mark stays (the other player sees one was removed).
      const gone: Record<string, unknown> = { type: "deleted", text: "-", voice: null, wave: "", seconds: 0 };
      await refused(b.pb.collection("messages").update(voice.id, gone)); // not his
      await refused(a.pb.collection("messages").update(voice.id, { text: "edited" }));
      await refused(a.pb.collection("messages").update(voice.id, { ...gone, text: "something else" }));
      await refused(a.pb.collection("messages").update(voice.id, { ...gone, to: c.id }));
      const mark = await a.pb.collection("messages").update(voice.id, gone);
      assert.deepStrictEqual([mark.type, mark.text, mark.voice, mark.wave], ["deleted", "-", "", ""]);
      await refused(a.pb.collection("messages").update(voice.id, gone)); // once
      await refused(a.pb.collection("messages").delete(voice.id));
      assert.strictEqual((await b.pb.collection("messages").getOne(voice.id)).type, "deleted");
      const oops = await send(a, b, { text: "oops" });
      await a.pb.collection("messages").update(oops.id, { type: "deleted", text: "-" });
      assert.deepStrictEqual([(await list(b))[0].lastType, (await list(b))[0].unread], ["deleted", 1]);
      // Reactions: each player his own (one of six), nothing else with it, none on a deleted mark; taken back with "".
      const hi = await send(a, b, { text: "hi again" });
      await b.pb.collection("messages").update(hi.id, { toReaction: "❤️" });
      await a.pb.collection("messages").update(hi.id, { fromReaction: "😆" });
      await refused(b.pb.collection("messages").update(hi.id, { fromReaction: "👍" })); // not his side
      await refused(a.pb.collection("messages").update(hi.id, { toReaction: "👍" }));
      await refused(b.pb.collection("messages").update(hi.id, { toReaction: "👍", text: "changed" }));
      await refused(b.pb.collection("messages").update(hi.id, { toReaction: "🍕" })); // not one of the six
      await refused(c.pb.collection("messages").update(hi.id, { toReaction: "👍" }));
      await refused(b.pb.collection("messages").update(oops.id, { toReaction: "👍" })); // a deleted mark
      await b.pb.collection("messages").update(hi.id, { toReaction: "" });
      const reacted = await a.pb.collection("messages").getOne(hi.id);
      assert.deepStrictEqual([reacted.fromReaction, reacted.toReaction, reacted.text], ["😆", "", "hi again"]);
      // A reply names the message it answers.
      assert.strictEqual((await send(b, a, { text: "hey", replyTo: hi.id })).replyTo, hi.id);
    });

    it("pins and mutes a conversation for oneself only; invitations stay out of its last line and unread count", async () => {
      const a = await player();
      const b = await player();
      await befriend(a, b);
      await a.pb.collection("messages").create({ from: a.id, to: b.id, text: "hi" });
      await a.pb.collection("messages").create({ from: a.id, to: b.id, type: "invite", text: "join me", roomId: "R", roomHost: "A" });
      const row = async (p: Player) => (await p.pb.collection("conversations").getFullList())[0];
      let forB = await row(b);
      assert.deepStrictEqual([forB.lastMessage, forB.lastType, forB.unread, forB.pinned, forB.muted], ["hi", "", 1, false, false]);
      const prefs = await b.pb.collection("chat_prefs").create({ user: b.id, friend: a.id, pinned: true, muted: true });
      forB = await row(b);
      assert.deepStrictEqual([forB.pinned, forB.muted, (await row(a)).pinned], [true, true, false]);
      // His own: his friend can't read, change or make them for him.
      await refused(a.pb.collection("chat_prefs").getOne(prefs.id));
      await refused(a.pb.collection("chat_prefs").update(prefs.id, { muted: false }));
      await refused(a.pb.collection("chat_prefs").create({ user: b.id, friend: a.id }));
      await refused(b.pb.collection("chat_prefs").update(prefs.id, { friend: b.id }));
      await refused(b.pb.collection("chat_prefs").create({ user: b.id, friend: a.id })); // one per conversation
      await b.pb.collection("chat_prefs").update(prefs.id, { muted: false });
      assert.strictEqual((await row(b)).muted, false);
    });

    it("message requests: a VIP Pro writes to a non-friend; accepted, they chat (not friends); deleted or blocked, no more", async () => {
      const [pro, b, c, d] = [await player(), await player(), await player(), await player()];
      await accounts.grantVip(pro.id, "pro", 30);
      const ask = (from: Player, to: Player, fields: Record<string, unknown> = {}) =>
        from.pb.collection("message_requests").create({ from: from.id, to: to.id, text: "salut!", ...fields });
      const send = (from: Player, to: Player) => from.pb.collection("messages").create({ from: from.id, to: to.id, text: "hi" });
      const rows = async (p: Player) => (await p.pb.collection("conversations").getFullList()).map((r) => [r.friend, r.request]);
      await refused(ask(b, c)); // not VIP Pro
      await refused(send(b, c));
      await refused(ask(pro, b, { state: "accepted" })); // only b answers it
      await refused(ask(pro, b, { from: c.id }));
      await refused(send(pro, b)); // the request first
      const q = await ask(pro, b);
      await refused(ask(pro, b)); // one a pair
      await send(pro, b);
      await send(pro, b);
      assert.deepStrictEqual([await rows(pro), await rows(b)], [[[b.id, "sent"]], []]); // b: in his requests box only
      assert.strictEqual((await b.pb.collection("message_requests").getFullList({ filter: 'state = ""' }))[0].text, "salut!");
      await refused(send(b, pro)); // not before accepting
      await refused(pro.pb.collection("message_requests").update(q.id, { state: "accepted" })); // not his to answer
      await refused(c.pb.collection("message_requests").getOne(q.id));
      await b.pb.collection("message_requests").update(q.id, { state: "accepted" });
      await refused(b.pb.collection("message_requests").update(q.id, { state: "deleted" })); // once
      await send(b, pro);
      await b.pb.collection("chat_reads").create({ user: b.id, friend: pro.id });
      assert.deepStrictEqual([await rows(pro), await rows(b)], [[[b.id, "accepted"]], [[pro.id, "accepted"]]]);
      assert.strictEqual((await b.pb.collection("conversations").getFullList())[0].unread, 0);
      // Accepted: not friends (a friend request is still needed).
      assert.strictEqual((await b.pb.collection("friends").getFullList()).length, 0);
      // Deleted: nothing more from him. Blocked: nothing either way.
      const q2 = await ask(pro, c);
      await c.pb.collection("message_requests").update(q2.id, { state: "deleted" });
      await refused(send(pro, c));
      await b.pb.collection("blocks").create({ user: b.id, blocked: pro.id });
      await refused(send(pro, b));
      await refused(send(b, pro));
      await ask(pro, d);
      await d.pb.collection("blocks").create({ user: d.id, blocked: pro.id }); // blocked while waiting
      await refused(send(pro, d));
      // Friends later: one conversation, the friends' one.
      await befriend(pro, c);
      assert.deepStrictEqual((await rows(c)).map((r) => r[1]), [""]);
    });

    it("disappearing chats: seen ones go 24 h later unless saved or kept; either player switches it, with a line", async () => {
      const [a, b] = [await player(), await player()];
      await befriend(a, b);
      const send = (fields: Record<string, unknown> = {}) => a.pb.collection("messages").create({ from: a.id, to: b.id, text: "hi", ...fields });
      const [seen, saved] = [await send(), await send(), await send()];
      await refused(send({ saved: true })); // saved by holding it, afterwards
      await refused(send({ seenAt: new Date().toISOString() }));
      await b.pb.collection("messages").update(saved.id, { saved: true }); // either player
      await refused(b.pb.collection("messages").update(saved.id, { saved: false, text: "edited" }));
      await refused(b.pb.collection("messages").update(saved.id, { seenAt: "" }));
      const read = await b.pb.collection("chat_reads").create({ user: b.id, friend: a.id });
      const unseenLater = await send(); // after b's read
      const t0 = Date.now();
      await vanishChats(t0); // marks what b has read as seen now
      const seenAt = (await admin.collection("messages").getOne(seen.id)).seenAt;
      assert.ok(seenAt, "seen");
      assert.strictEqual((await admin.collection("messages").getOne(unseenLater.id)).seenAt, "");
      await vanishChats(t0 + 23 * 3_600_000); // not a day yet
      assert.strictEqual((await a.pb.collection("messages").getFullList()).length, 4);
      await vanishChats(t0 + 25 * 3_600_000);
      assert.deepStrictEqual((await a.pb.collection("messages").getFullList({ sort: "created" })).map((m) => m.id), [saved.id, unseenLater.id]);
      // Keep: one row a pair (the smaller id first), either player switches it; a line says so (not unread, not last).
      const [one, two] = [a.id, b.id].sort();
      await refused(a.pb.collection("chat_modes").create({ user1: two, user2: one, keep: true }));
      const mode = await a.pb.collection("chat_modes").create({ user1: one, user2: two, keep: true });
      await refused(a.pb.collection("chat_modes").create({ user1: one, user2: two, keep: false }));
      await a.pb.collection("messages").create({ from: a.id, to: b.id, type: "vanish_off", text: "Chats are kept" });
      const forB = (await b.pb.collection("conversations").getFullList())[0];
      assert.deepStrictEqual([forB.keep, forB.lastType, forB.unread], [true, "", 1]);
      const later = await send();
      await b.pb.collection("chat_reads").update(read.id, {});
      await vanishChats(Date.now());
      await vanishChats(Date.now() + 25 * 3_600_000);
      assert.ok((await a.pb.collection("messages").getFullList()).some((m) => m.id === later.id), "kept");
      await b.pb.collection("chat_modes").update(mode.id, { keep: false });
      await refused(b.pb.collection("chat_modes").update(mode.id, { user1: b.id }));
      await vanishChats(Date.now() + 25 * 3_600_000);
      assert.ok(!(await a.pb.collection("messages").getFullList()).some((m) => m.id === later.id), "gone once switched");
    });

    it("groups: made with friends (invited, they answer), chatted in, run by admins; the last admin out hands over", async () => {
      const [a, b, c, d, e] = [await player(), await player(), await player(), await player(), await player()];
      await befriend(a, b);
      await befriend(a, c);
      await befriend(b, e);
      await assert.rejects(groups.createGroup(a.idToken, { name: "Squad", members: [b.id, d.id] }), /not a friend/);
      await assert.rejects(groups.createGroup(a.idToken, { name: " ", members: [b.id] }), /invalid/);
      const { id } = await groups.createGroup(a.idToken, { name: "Squad", emoji: "🐺", color: 3, members: [b.id, c.id] });
      const row = async (p: Player) => (await p.pb.collection("group_chats").getFullList())[0];
      assert.deepStrictEqual([(await row(b)).name, (await row(b)).invited, (await row(a)).admin], ["Squad", true, true]);
      const say = (p: Player, text = "hi") => p.pb.collection("group_messages").create({ group: id, from: p.id, type: "text", text });
      await refused(say(b)); // invited: not yet
      await refused(say(d)); // not in it
      assert.strictEqual((await b.pb.collection("group_messages").getFullList()).length, 0);
      const mineOf = async (p: Player) => (await p.pb.collection("group_members").getFullList({ filter: `user = "${p.id}"` }))[0];
      await refused(b.pb.collection("group_members").update((await mineOf(b)).id, { admin: true }));
      await refused(b.pb.collection("group_members").update((await mineOf(c)).id, { invited: false })); // not his
      await b.pb.collection("group_members").update((await mineOf(b)).id, { invited: false }); // yes
      await c.pb.collection("group_members").delete((await mineOf(c)).id); // no
      await refused(a.pb.collection("group_members").delete((await mineOf(a)).id)); // leaving goes through the server
      const hi = await say(a);
      await say(b, "yo");
      await refused(b.pb.collection("group_messages").create({ group: id, from: b.id, type: "system", text: "x" }));
      await refused(b.pb.collection("group_messages").update(hi.id, { text: "edited" }));
      assert.deepStrictEqual([(await row(b)).unread, (await row(b)).lastMessage, (await row(b)).members], [1, "yo", 2]);
      await b.pb.collection("group_members").update((await mineOf(b)).id, { readAt: new Date().toISOString(), muted: true });
      assert.deepStrictEqual([(await row(b)).unread, (await row(b)).muted], [0, true]);
      await groups.reactGroupLine(b.idToken, hi.id, "❤️");
      await groups.saveGroupLine(b.idToken, hi.id, true);
      const got = await a.pb.collection("group_messages").getOne(hi.id);
      assert.deepStrictEqual([got.reactions, got.saved], [{ [b.id]: "❤️" }, true]);
      // A member adds his friends (invited); only an admin removes, renames, switches keep, names admins.
      await assert.rejects(groups.addToGroup(b.idToken, id, [c.id]), /not a friend/); // a's friend, not b's
      await groups.addToGroup(b.idToken, id, [e.id]);
      await assert.rejects(groups.removeFromGroup(b.idToken, id, e.id), /not allowed/);
      await assert.rejects(groups.editGroup(b.idToken, id, { name: "Mine" }), /not allowed/);
      await groups.removeFromGroup(a.idToken, id, e.id);
      await groups.editGroup(a.idToken, id, { name: "Night owls", emoji: "🦉", color: 5 });
      // Vanishing: 24 h after sent unless saved; a group that keeps them keeps them.
      const old = await say(a, "old");
      await vanishChats(Date.now() + 25 * 3_600_000);
      let left = (await a.pb.collection("group_messages").getFullList()).map((m) => m.id);
      assert.ok(left.includes(hi.id) && !left.includes(old.id), "saved stays, the rest goes");
      await groups.keepGroup(a.idToken, id, true);
      const kept = await say(a, "kept");
      await vanishChats(Date.now() + 25 * 3_600_000);
      left = (await a.pb.collection("group_messages").getFullList()).map((m) => m.id);
      assert.ok(left.includes(kept.id), "kept");
      // The last admin out: the member there the longest becomes admin; the last one out ends the group.
      await groups.leaveGroup(a.idToken, id);
      assert.strictEqual((await mineOf(b)).admin, true);
      await groups.leaveGroup(b.idToken, id);
      await assert.rejects(admin.collection("groups").getOne(id));
    });

    it("flames: to friends and a group, seen twice then gone; unopened, gone in a day; streaks, lost and restored", async () => {
      const [a, b, c, d] = [await player(), await player(), await player(), await player()];
      await befriend(a, b);
      await befriend(a, c);
      await befriend(b, c);
      const { id: group } = await groups.createGroup(a.idToken, { name: "Squad", members: [b.id, c.id] });
      for (const p of [b, c]) {
        const row = (await p.pb.collection("group_members").getFullList({ filter: `user = "${p.id}"` }))[0];
        await p.pb.collection("group_members").update(row.id, { invited: false });
      }
      const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(500).fill(0)])], "f.jpg", { type: "image/jpeg" });
      const upload = (p: Player) => p.pb.collection("flame_media").create({ from: p.id, media: jpeg(), kind: "photo", overlay: { caption: "hi" } });
      await refused(b.pb.collection("flame_media").create({ from: a.id, media: jpeg(), kind: "photo" })); // as someone else
      const media = await upload(a);
      await refused(a.pb.collection("messages").create({ from: a.id, to: b.id, type: "flame", text: "🔥", flame: media.id }));
      await assert.rejects(flames.sendFlame(b.idToken, { media: media.id, to: [a.id] }), /invalid/); // not his
      await flames.sendFlame(a.idToken, { media: media.id, to: [b.id, d.id], groups: [group], text: "Flame" });
      const toB = (await b.pb.collection("messages").getFullList({ filter: 'type = "flame"' }))[0];
      assert.deepStrictEqual([toB.text, toB.views, toB.flame], ["🔥 Flame", 0, media.id]);
      assert.strictEqual((await d.pb.collection("messages").getFullList()).length, 0); // not his friend: nothing sent
      await b.pb.collection("flame_media").getOne(media.id); // his to see
      await refused(d.pb.collection("flame_media").getOne(media.id));
      await refused(b.pb.collection("messages").update(toB.id, { views: 0 })); // only through the server
      assert.deepStrictEqual([(await flames.viewFlame(b.idToken, { message: toB.id })).views, (await flames.viewFlame(b.idToken, { message: toB.id })).views], [1, 2]);
      await assert.rejects(flames.viewFlame(b.idToken, { message: toB.id }), /gone/);
      await assert.rejects(flames.viewFlame(c.idToken, { message: toB.id }), /invalid/); // not his
      // The group's copy: each member twice; then the media is gone for everyone.
      const line = (await c.pb.collection("group_messages").getFullList({ filter: 'type = "flame"' }))[0];
      for (const p of [b, b, c]) await flames.viewFlame(p.idToken, { line: line.id });
      await admin.collection("flame_media").getOne(media.id); // c's replay still to come
      await flames.viewFlame(c.idToken, { line: line.id });
      await assert.rejects(admin.collection("flame_media").getOne(media.id));
      assert.strictEqual((await b.pb.collection("messages").getOne(toB.id)).flame, ""); // its message: gone
      // A screenshot tried: a line to its sender (and in a group).
      await b.pb.collection("messages").create({ from: b.id, to: a.id, type: "screenshot", text: "📵" });
      await c.pb.collection("group_messages").create({ group, from: c.id, type: "screenshot", text: "📵" });
      // Unopened in a day: gone.
      const unopened = await upload(a);
      await flames.sendFlame(a.idToken, { media: unopened.id, to: [c.id] });
      await flames.dropOldFlames(Date.now() + 25 * 3_600_000);
      await assert.rejects(admin.collection("flame_media").getOne(unopened.id));
      // Streaks: a day both sent one adds a day; the next day too; a day missed: lost, then restored for diamonds.
      const [u1, u2] = [a.id, b.id].sort();
      const streak = async () => (await a.pb.collection("streaks").getFullList({ filter: `user1 = "${u1}" && user2 = "${u2}"` }))[0];
      assert.strictEqual((await streak()).count, 0); // a sent, b not yet
      const client = admin;
      await flames.flameSent(client, b.id, a.id);
      assert.strictEqual((await streak()).count, 1);
      const tomorrow = Date.now() + 86_400_000;
      await flames.flameSent(client, a.id, b.id, tomorrow);
      await flames.flameSent(client, b.id, a.id, tomorrow);
      assert.strictEqual((await streak()).count, 2);
      await refused(a.pb.collection("streaks").update((await streak()).id, { count: 99 }));
      const twoDaysAgo = new Date(Date.now() + 3_600_000 - 2 * 86_400_000).toISOString().slice(0, 10);
      await admin.collection("streaks").update((await streak()).id, { lastDay: twoDaysAgo }); // yesterday missed
      await assert.rejects(flames.restoreStreak(b.idToken, a.id), /funds|invalid/);
      await admin.collection("users").update(b.id, { diamonds: 60 });
      const back = await flames.restoreStreak(b.idToken, a.id);
      assert.deepStrictEqual([back.count, back.free, (await user(b.id)).diamonds], [2, false, 10]);
      await assert.rejects(flames.restoreStreak(b.idToken, a.id), /invalid/); // nothing lost now
    });

    it("stories: friends see them but the hidden; seen by and reactions for their owner; notes; game moments; a day", async () => {
      const [a, b, c, d] = [await player(), await player(), await player(), await player()];
      await befriend(a, b);
      await befriend(a, c);
      const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(500).fill(0)])], "s.jpg", { type: "image/jpeg" });
      await refused(a.pb.collection("stories").create({ user: a.id, kind: "game", data: { won: true } })); // the server's
      await refused(a.pb.collection("stories").create({ user: a.id, kind: "photo" })); // no picture
      await refused(a.pb.collection("stories").create({ user: a.id, kind: "text", text: "" }));
      await refused(b.pb.collection("stories").create({ user: a.id, kind: "text", text: "hi" })); // as someone else
      await a.pb.collection("story_hides").create({ user: a.id, hidden: c.id });
      assert.strictEqual((await c.pb.collection("story_hides").getFullList()).length, 0); // a's list is his own
      const s1 = await a.pb.collection("stories").create({ user: a.id, kind: "photo", media: jpeg(), overlay: { caption: "gg" }, hidden: [c.id] });
      const s2 = await a.pb.collection("stories").create({ user: a.id, kind: "text", text: "UNO tonight?", color: 2 });
      const seen = async (p: Player) => (await p.pb.collection("stories").getFullList({ filter: `user = "${a.id}"` })).map((s) => s.id).sort();
      assert.deepStrictEqual(await seen(b), [s1.id, s2.id].sort());
      assert.deepStrictEqual(await seen(c), [s2.id]); // hidden from the first
      assert.deepStrictEqual(await seen(d), []); // not a friend
      await refused(c.pb.collection("story_views").create({ story: s1.id, user: c.id }));
      await refused(d.pb.collection("story_views").create({ story: s2.id, user: d.id }));
      await refused(a.pb.collection("story_views").create({ story: s2.id, user: a.id })); // my own
      const view = await b.pb.collection("story_views").create({ story: s1.id, user: b.id });
      await b.pb.collection("story_views").update(view.id, { reaction: "❤️" });
      await refused(b.pb.collection("story_views").update(view.id, { story: s2.id }));
      const views = await a.pb.collection("story_views").getFullList({ filter: `story = "${s1.id}"` });
      assert.deepStrictEqual(views.map((v) => [v.user, v.reaction]), [[b.id, "❤️"]]);
      assert.strictEqual((await c.pb.collection("story_views").getFullList()).length, 0);
      await refused(b.pb.collection("stories").update(s1.id, { hidden: [] })); // not his
      await refused(a.pb.collection("stories").update(s1.id, { text: "x" })); // only who it's hidden from changes
      await a.pb.collection("stories").update(s1.id, { hidden: [] }); // shown to c after all
      assert.deepStrictEqual(await seen(c), [s1.id, s2.id].sort());
      await b.pb.collection("messages").create({ from: b.id, to: a.id, type: "story", text: "nice!" }); // a reply
      // Notes: friends read them.
      await a.pb.collection("notes").create({ user: a.id, text: "Werewolf at 9? 🐺" });
      await refused(b.pb.collection("notes").create({ user: a.id, text: "x" }));
      assert.deepStrictEqual((await b.pb.collection("notes").getFullList()).map((n) => n.text), ["Werewolf at 9? 🐺"]);
      assert.strictEqual((await d.pb.collection("notes").getFullList()).length, 0);
      // A game moment: from the game's log only, hidden as the rest.
      const log = await admin.collection("game_log").create({
        game: "uno", minutes: 12, players: [{ uid: a.id, name: "A", won: true }, { uid: b.id, name: "B", won: false }], uids: `${a.id} ${b.id}`,
      });
      const { games } = await stories.myMoments(a.idToken);
      assert.deepStrictEqual(games.map((g) => [g.id, g.game, g.won, g.players]), [[log.id, "uno", true, 2]]);
      await assert.rejects(stories.shareMoment(d.idToken, log.id), /invalid/);
      const { id } = await stories.shareMoment(a.idToken, log.id);
      assert.deepStrictEqual((await b.pb.collection("stories").getOne(id)).data, { game: "uno", won: true, role: "", minutes: 12, players: 2 });
      await assert.rejects(c.pb.collection("stories").getOne(id));
      // A day later: gone.
      await stories.dropOldStories(Date.now() + 25 * 3_600_000);
      assert.strictEqual((await admin.collection("stories").getFullList({ filter: `user = "${a.id}"` })).length, 0);
      assert.strictEqual((await admin.collection("notes").getFullList({ filter: `user = "${a.id}"` })).length, 0);
    });

    it("calls: ring a friend, answer, hang up (a line in our chat); declined, cancelled, missed, busy; throws", async () => {
      const [a, b, c, d] = [await player(), await player(), await player(), await player()];
      await befriend(a, b);
      await befriend(a, c);
      const callLines = async (p: Player, other: Player) =>
        (await p.pb.collection("messages").getFullList({ filter: `type = "call" && (from = "${other.id}" || to = "${other.id}")`, sort: "created" }))
          .map((m) => m.text);
      await assert.rejects(calls.startCall(a.idToken, { to: d.id }), /invalid/); // not a friend
      const { id } = await calls.startCall(a.idToken, { to: b.id, video: true });
      assert.deepStrictEqual([(await b.pb.collection("calls").getOne(id)).state, (await b.pb.collection("calls").getOne(id)).video], ["ringing", true]);
      await refused(c.pb.collection("calls").getOne(id)); // not his
      await refused(b.pb.collection("calls").update(id, { state: "active" })); // the server's
      await assert.rejects(calls.startCall(a.idToken, { to: c.id }), /busy_me/); // one call at a time
      assert.deepStrictEqual(await calls.startCall(c.idToken, { to: a.id }).then((r) => r.busy), true); // a is busy
      assert.deepStrictEqual(await callLines(a, c), ["📞"]); // c's call: missed
      await assert.rejects(calls.answerCall(a.idToken, id), /invalid/); // not the caller's to answer
      await calls.answerCall(b.idToken, id);
      await assert.rejects(calls.answerCall(b.idToken, id), /gone/);
      assert.strictEqual((await a.pb.collection("calls").getOne(id)).state, "active");
      await refused(a.pb.collection("messages").create({ from: a.id, to: b.id, type: "call", text: "📞 99 min" }));
      // A throw: VIP Pro (the owner's default), and its coins.
      await assert.rejects(calls.throwInCall(a.idToken, { id, item: "egg" }), /throw_pro/);
      await admin.collection("users").update(a.id, { vipPro: true, coins: 500 });
      await calls.throwInCall(a.idToken, { id, item: "egg" });
      assert.ok((await user(a.id)).coins < 500);
      await calls.endCall(b.idToken, id);
      const done = await a.pb.collection("calls").getOne(id);
      assert.deepStrictEqual([done.state, done.outcome], ["ended", "answered"]);
      await assert.rejects(calls.throwInCall(a.idToken, { id, item: "egg" }), /invalid/); // over
      // Declined, cancelled, missed: the icon alone.
      const declined = await calls.startCall(a.idToken, { to: b.id });
      await calls.endCall(b.idToken, declined.id);
      const cancelled = await calls.startCall(a.idToken, { to: b.id });
      await calls.endCall(a.idToken, cancelled.id);
      const missed = await calls.startCall(a.idToken, { to: b.id });
      await calls.endStaleCalls(Date.now() + calls.RING_MS + 20_000);
      const outcomes = await Promise.all([declined.id, cancelled.id, missed.id].map((x) => b.pb.collection("calls").getOne(x)));
      assert.deepStrictEqual(outcomes.map((o) => o.outcome), ["declined", "cancelled", "missed"]);
      assert.deepStrictEqual(await callLines(b, a), ["📹 1 min", "📞", "📞", "📞"]);
    });

    it("calls with more people: a group's rings its members; people added; a clan's stage and hands", async () => {
      const [a, b, c, d, e] = [await player(), await player(), await player(), await player(), await player()];
      for (const [x, y] of [[a, b], [a, c], [b, c], [a, e]] as [Player, Player][]) await befriend(x, y);
      const { id: group } = await groups.createGroup(a.idToken, { name: "Squad", members: [b.id, c.id] });
      for (const p of [b, c]) {
        const row = (await p.pb.collection("group_members").getFullList({ filter: `user = "${p.id}"` }))[0];
        await p.pb.collection("group_members").update(row.id, { invited: false });
      }
      const states = async (p: Player, call: string) =>
        Object.fromEntries((await p.pb.collection("call_people").getFullList({ filter: `call = "${call}"` })).map((r) => [r.user, r.state]));
      // A group's call: it rings b and c; b joins; c starting one joins the same.
      const { id } = await calls.startGroupCall(a.idToken, { group });
      assert.deepStrictEqual(await states(b, id), { [a.id]: "in", [b.id]: "ringing", [c.id]: "ringing" });
      await refused(d.pb.collection("calls").getOne(id)); // not his group
      await assert.rejects(calls.joinCall(d.idToken, id), /invalid/);
      await calls.joinCall(b.idToken, id);
      assert.strictEqual((await calls.startGroupCall(c.idToken, { group })).id, id);
      await calls.endCall(a.idToken, id); // a leaves: b and c talk on
      assert.strictEqual((await b.pb.collection("calls").getOne(id)).state, "active");
      await calls.endCall(b.idToken, id);
      await calls.endCall(c.idToken, id); // the last one out
      assert.strictEqual((await b.pb.collection("calls").getOne(id)).state, "ended");
      const lines = await c.pb.collection("group_messages").getFullList({ filter: `group = "${group}" && type = "system"` });
      assert.strictEqual(lines.some((l) => l.data?.kind === "call"), true);
      // Two friends, then a third added: one hanging up leaves the other two talking.
      const duo = await calls.startCall(a.idToken, { to: e.id });
      await calls.answerCall(e.idToken, duo.id);
      await assert.rejects(calls.addToCall(a.idToken, { id: duo.id, users: [d.id] }), /invalid/); // not his friend
      await calls.addToCall(a.idToken, { id: duo.id, users: [b.id] });
      await calls.joinCall(b.idToken, duo.id);
      await calls.endCall(e.idToken, duo.id);
      assert.strictEqual((await a.pb.collection("calls").getOne(duo.id)).state, "active");
      await calls.endCall(a.idToken, duo.id); // b alone: over
      assert.strictEqual((await b.pb.collection("calls").getOne(duo.id)).state, "ended");
      // A clan's call: an elder or above starts it; members join to listen once 8 talk; hands; the stage.
      await admin.collection("users").update(a.id, { xp: 1_000_000, diamonds: 500 });
      for (const p of [b, c]) await admin.collection("users").update(p.id, { xp: 1_000_000 });
      const look = { name: `Call ${a.id.slice(-6)}`, tag: `C${a.id.slice(-3)}`, motto: "", shape: "shield", color: 0, join: "open", minLevel: 1 };
      const { id: clan } = await clans.createClan(a.idToken, look);
      await clans.joinClan(b.idToken, clan);
      await clans.joinClan(c.idToken, clan);
      await assert.rejects(calls.startClanCall(b.idToken, {}), /rank/); // a member
      const clanCall = await calls.startClanCall(a.idToken, {});
      assert.strictEqual(clanCall.talk, true);
      assert.strictEqual((await b.pb.collection("calls").getOne(clanCall.id)).clan, clan); // every member sees it
      await refused(d.pb.collection("calls").getOne(clanCall.id));
      const joined = await calls.joinCall(b.idToken, clanCall.id);
      assert.strictEqual(joined.talk, true); // (room on the stage)
      await calls.setStage(a.idToken, { id: clanCall.id, user: b.id, talk: false }); // down to listen
      await calls.raiseHand(b.idToken, { id: clanCall.id, up: true });
      const bRow = async () => (await c.pb.collection("call_people").getFullList({ filter: `call = "${clanCall.id}" && user = "${b.id}"` }))[0];
      assert.deepStrictEqual([(await bRow()).talk, (await bRow()).hand], [false, true]);
      await assert.rejects(calls.setStage(b.idToken, { id: clanCall.id, user: b.id, talk: true }), /invalid/); // not his to do
      await calls.setStage(a.idToken, { id: clanCall.id, user: b.id, talk: true });
      assert.deepStrictEqual([(await bRow()).talk, (await bRow()).hand], [true, false]);
      for (const p of [a, b]) await calls.endCall(p.idToken, clanCall.id);
      assert.strictEqual((await c.pb.collection("calls").getOne(clanCall.id)).state, "ended");
    });

    it("looking offline: his friends see him offline (in a room too); back on: online", async () => {
      const a = await player();
      const row = async () => {
        await presenceSaved();
        return (await admin.collection("presence").getOne(a.id).catch((): null => null))?.state ?? "none";
      };
      appOpened(a.id);
      assert.strictEqual(await row(), "online");
      await accounts.setNotify(a.idToken, { online: false });
      assert.strictEqual(await row(), "offline");
      enterRoom(a.id, "uno", `hide-${a.id}`);
      assert.strictEqual(await row(), "offline");
      assert.strictEqual((await user(a.id)).room, `hide-${a.id}`); // (the chat's rule still knows)
      // A VIP Pro friend sees through it (where he plays, never his room); a plain friend doesn't.
      const [pro, plain] = [await player(), await player()];
      await befriend(a, pro);
      await befriend(a, plain);
      await admin.collection("users").update(pro.id, { vipPro: true });
      assert.deepStrictEqual(await hiddenFriends(pro.idToken), { friends: [{ uid: a.id, state: "in_game", game: "uno" }] });
      assert.deepStrictEqual(await hiddenFriends(plain.idToken), { friends: [] });
      await accounts.setNotify(a.idToken, { online: true });
      assert.strictEqual(await row(), "in_game");
      assert.deepStrictEqual(await hiddenFriends(pro.idToken), { friends: [] }); // (seen by everyone again)
      leaveRoom(a.id, `hide-${a.id}`);
      appClosed(a.id);
      await presenceSaved();
    });

    it("calls: a friend already in a call gets a call waiting; he adds the caller to his call", async () => {
      const [a, b, c] = [await player(), await player(), await player()];
      for (const [x, y] of [[a, b], [a, c]] as [Player, Player][]) await befriend(x, y);
      const { id } = await calls.startCall(a.idToken, { to: b.id });
      await calls.answerCall(b.idToken, id);
      const waiting = await calls.startCall(c.idToken, { to: a.id });
      assert.deepStrictEqual(["waiting" in waiting && waiting.waiting, (await a.pb.collection("calls").getOne(waiting.id)).state], [true, "ringing"]);
      await assert.rejects(calls.mergeCall(b.idToken, waiting.id), /gone/); // not his
      await calls.mergeCall(a.idToken, waiting.id);
      assert.strictEqual((await c.pb.collection("calls").getOne(waiting.id)).state, "ended");
      assert.strictEqual((await c.pb.collection("messages").getFullList({ filter: `type = "call" && from = "${c.id}"` })).length, 0);
      const cRow = (await c.pb.collection("call_people").getFullList({ filter: `call = "${id}" && user = "${c.id}"` }))[0];
      assert.strictEqual(cRow.state, "ringing"); // (his app moves there)
      await calls.joinCall(c.idToken, id);
      for (const p of [c, b, a]) await calls.endCall(p.idToken, id);
      assert.strictEqual((await a.pb.collection("calls").getOne(id)).state, "ended");
    });

    it("calls: never two players of the same game room in one call (anti-cheat)", async () => {
      const [a, b, c] = [await player(), await player(), await player()];
      for (const [x, y] of [[a, b], [a, c]] as [Player, Player][]) await befriend(x, y);
      const room = `same-${a.id}`;
      const state = async (id: string) => (await a.pb.collection("calls").getOne(id)).state;
      const mine = async (p: Player, id: string) =>
        (await p.pb.collection("call_people").getFullList({ filter: `call = "${id}" && user = "${p.id}"` }))[0]?.state;
      const soon = async (cond: () => Promise<boolean>) => {
        for (let i = 0; i < 50 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 100));
        assert.ok(await cond());
      };
      enterRoom(a.id, "werewolf", room);
      enterRoom(b.id, "werewolf", room);
      await assert.rejects(calls.startCall(a.idToken, { to: b.id }), /same_room/);
      leaveRoom(b.id, room);
      const { id } = await calls.startCall(a.idToken, { to: b.id });
      enterRoom(b.id, "werewolf", room); // (while it rings)
      await assert.rejects(calls.answerCall(b.idToken, id), /same_room/);
      leaveRoom(b.id, room);
      await calls.answerCall(b.idToken, id);
      enterRoom(c.id, "werewolf", room);
      await assert.rejects(calls.addToCall(a.idToken, { id, users: [c.id] }), /same_room/);
      leaveRoom(c.id, room);
      await calls.addToCall(a.idToken, { id, users: [c.id] });
      enterRoom(c.id, "werewolf", room);
      await assert.rejects(calls.joinCall(c.idToken, id), /same_room/);
      leaveRoom(c.id, room);
      await calls.joinCall(c.idToken, id);
      // In it, then into a room with someone of the call: out of it (the others talk on; two of us: over).
      enterRoom(c.id, "werewolf", room);
      await soon(async () => (await mine(c, id)) === "left");
      assert.strictEqual(await state(id), "active");
      enterRoom(b.id, "werewolf", room);
      await soon(async () => (await state(id)) === "ended");
      for (const p of [a, b, c]) leaveRoom(p.id, room);
      await presenceSaved();
    });

    it("the clan's wallet: the same to every member at once (more than one lot), one line in its history", async () => {
      const people: Player[] = [];
      for (let i = 0; i < 22; i++) people.push(await player());
      const row = await admin.collection("clans").create({ name: `Pay ${++seq}`, tag: `P${seq % 100}`, shape: "shield", color: 0, join: "open", minLevel: 1, members: 22, coins: 230, diamonds: 22 });
      for (const [i, p] of people.entries()) {
        await admin.collection("clan_members").create({ clan: row.id, user: p.id, role: i === 0 ? "leader" : "member" });
        await admin.collection("users").update(p.id, { clan: row.id, coins: 0, diamonds: 0 });
      }
      const ids = people.map((p) => p.id);
      await assert.rejects(clans.payFromClan(people[0].idToken, ids, 11, 0), /funds/); // (242: 230 in it)
      assert.deepStrictEqual((await user(ids[5])).coins, 0);
      await clans.payFromClan(people[0].idToken, ids, 10, 1);
      for (const id of ids) assert.deepStrictEqual([(await user(id)).coins, (await user(id)).diamonds], [10, 1]);
      const clan = await admin.collection("clans").getOne(row.id);
      assert.deepStrictEqual([clan.coins, clan.diamonds], [10, 0]);
      const lines = await people[3].pb.collection("clan_wallet").getFullList();
      assert.deepStrictEqual(lines.map((w) => [w.kind, w.coins, w.diamonds, w.players, w.user]), [["pay", -220, -22, 22, ""]]);
    });

    it("clan and group chats: nothing written while someone of it is in my game room (anti-cheat)", async () => {
      const [a, b, c] = [await player(), await player(), await player()];
      for (const [x, y] of [[a, b], [a, c]] as [Player, Player][]) await befriend(x, y);
      const row = await admin.collection("clans").create({ name: `Same ${++seq}`, tag: `S${seq % 100}`, shape: "shield", color: 0, join: "open", minLevel: 1, members: 3, pro: true });
      for (const p of [a, b, c]) {
        await admin.collection("clan_members").create({ clan: row.id, user: p.id, role: p === a ? "leader" : "member" });
        await admin.collection("users").update(p.id, { clan: row.id });
      }
      const { id: group } = await groups.createGroup(a.idToken, { name: "Same", members: [b.id] });
      const seat = (await b.pb.collection("group_members").getFullList({ filter: `user = "${b.id}"` }))[0];
      await b.pb.collection("group_members").update(seat.id, { invited: false });
      const say = (p: Player) => p.pb.collection("clan_messages").create({ clan: row.id, user: p.id, kind: "text", text: "hi" });
      const tell = (p: Player) => p.pb.collection("group_messages").create({ group, from: p.id, type: "text", text: "hi" });
      const media = await admin.collection("flame_media").create({ from: a.id, kind: "photo", media: new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(500).fill(0)])], "a.jpg", { type: "image/jpeg" }) });
      const flame = () => flames.sendFlame(a.idToken, { media: media.id, to: [], groups: [group], text: "Flame" });
      const room = `clan-${a.id}`;
      for (const p of [a, b, c]) await say(p);
      for (const p of [a, b]) await tell(p);
      // A clanmate alone in a room, or in another one: he writes.
      enterRoom(a.id, "uno", room);
      enterRoom(b.id, "uno", `${room}2`);
      await presenceSaved();
      for (const p of [a, b, c]) await say(p);
      for (const p of [a, b]) await tell(p);
      // c (of the clan, not of the group) comes into a's room: the clan's chat is off for both, not the group's.
      enterRoom(c.id, "uno", room);
      await presenceSaved();
      assert.deepStrictEqual(roommates(a.id), [c.id]);
      for (const p of [a, c]) await refused(say(p));
      await assert.rejects(pro.announce(a.idToken, "psst"), /same_room/);
      await assert.rejects(pro.newPoll(a.idToken, "Who?", ["me", "you"]), /same_room/);
      await assert.rejects(clans.pinClan(a.idToken, "psst"), /same_room/);
      await say(b);
      for (const p of [a, b]) await tell(p);
      await flame();
      // b too: the group's as well.
      leaveRoom(b.id, `${room}2`);
      enterRoom(b.id, "uno", room);
      await presenceSaved();
      for (const p of [a, b, c]) await refused(say(p));
      for (const p of [a, b]) await refused(tell(p));
      await assert.rejects(flame(), /same_room/);
      // Out of it: they write again.
      for (const p of [a, b, c]) leaveRoom(p.id, room);
      await presenceSaved();
      for (const p of [a, b, c]) await say(p);
      for (const p of [a, b]) await tell(p);
    });

    it("takes one report per reporter and target, never about oneself, and lets no player read them", async () => {
      const a = await player();
      const b = await player();
      const report = { target: b.id, reporter: a.id, reason: "insults", context: "in game R1" };
      await a.pb.collection("reports").create(report);
      await refused(a.pb.collection("reports").create({ ...report, reason: "spam" }));
      await refused(a.pb.collection("reports").create({ ...report, target: a.id }));
      await refused(a.pb.collection("reports").create({ ...report, reporter: b.id, target: a.id }));
      await refused(a.pb.collection("reports").create({ ...report, target: a.id, reporter: b.id }));
      await refused(b.pb.collection("reports").create({ target: a.id, reporter: b.id, reason: "rude" }));
      await refused(b.pb.collection("reports").create({ target: a.id, reporter: b.id, reason: "other", context: "x".repeat(101) }));
      await b.pb.collection("reports").create({ target: a.id, reporter: b.id, reason: "other" });
      await refused(a.pb.collection("reports").getFullList());
      assert.strictEqual((await admin.collection("reports").getFullList({ filter: `reporter = "${a.id}" || reporter = "${b.id}"` })).length, 2);
    });
  });

  describe("one phone per account", () => {
    it("the last phone he signs in on has it: the other is refused, old apps are let in, its push token is its own", async () => {
      const [p, q] = [await player(), await player()];
      const open = (claim: boolean | undefined, phone: string) => accounts.exchangeToken(p.idToken, "1.0.38", phone, "en", claim);
      assert.strictEqual(((await open(true, "phone-one111")) as { moved: boolean }).moved, false); // (his first phone)
      assert.strictEqual(((await open(false, "phone-one111")) as { moved: boolean }).moved, false);
      assert.strictEqual(((await open(true, "phone-two222")) as { moved: boolean }).moved, true); // signed in on another
      await assert.rejects(open(false, "phone-one111"), accounts.ElsewhereError); // the first phone signs out
      await open(undefined, "phone-one111"); // an old app (no claim): as before, and the account is back on it
      await assert.rejects(open(false, "phone-two222"), accounts.ElsewhereError);
      // A phone's token is the account's signed in on it last, and his only one; signing out takes it off.
      await accounts.savePushToken(p.idToken, "token-of-phone-one");
      await accounts.savePushToken(q.idToken, "token-of-phone-one");
      await accounts.savePushToken(q.idToken, "token-of-phone-two");
      assert.deepStrictEqual([(await user(p.id)).pushTokens, (await user(q.id)).pushTokens], [[], ["token-of-phone-two"]]);
      await accounts.forgetPushToken(q.idToken, "token-of-phone-two");
      assert.deepStrictEqual((await user(q.id)).pushTokens, []);
    });
  });

  describe("support (the admin app)", () => {
    const exchange = (p: Player, device?: string) => accounts.exchangeToken(p.idToken, "1.0.12", device);
    const banned = (phone: boolean, check: (e: accounts.BanError) => boolean = () => true) => (e: unknown) =>
      e instanceof accounts.BanError && e.phone === phone && check(e);

    it("bans an account for days or for good, or its phone with every account on it; lifts them all", async () => {
      const p = await player();
      await exchange(p, "phone-aaa111");
      assert.strictEqual((await user(p.id)).device, "phone-aaa111");
      await accounts.adminBan(p.id, 3, "insults", false);
      const inThreeDays = (e: accounts.BanError) => e.reason === "insults" && Date.parse(e.until.replace(" ", "T")) > Date.now() + 2.9 * 86_400_000;
      await assert.rejects(exchange(p, "phone-aaa111"), banned(false, inThreeDays));
      await assert.rejects(accounts.accountFor(p.idToken), banned(false)); // (the rooms check it too)
      // His phone as well: another account is refused on it, not on another phone.
      await accounts.adminBan(p.id, -1, "cheating", true);
      const q = await player();
      await assert.rejects(exchange(q, "phone-aaa111"), banned(true, (e) => e.until.startsWith("9999") && e.reason === "cheating"));
      const newOnIt = firebaseToken({ uid: "NewOnBannedPhoneFirebaseUid1", email: "nb@test.local", emailVerified: true });
      await assert.rejects(accounts.exchangeToken(newOnIt, "1.0.12", "phone-aaa111"), banned(true)); // (no account yet)
      await exchange(q, "phone-bbb222");
      const bans = await accounts.adminBans();
      assert.deepStrictEqual([bans.accounts.some((b) => b.uid === p.id), bans.phones.some((b) => b.uid === p.id)], [true, true]);
      assert.deepStrictEqual(await accounts.adminBan(p.id, 0, "", false), { phoneKnown: true });
      await exchange(p, "phone-aaa111");
      await exchange(q, "phone-aaa111");
      await assert.rejects(accounts.adminBan(p.id, -2, "", false), /days/);
    });

    it("a ban of his phone bans every phone he has opened the app on, and lifts them all", async () => {
      const [p, q] = [await player(), await player()];
      for (const phone of ["phone-ccc333", "phone-ddd444", "phone-ccc333"]) await exchange(p, phone);
      assert.deepStrictEqual((await user(p.id)).devices, ["phone-ccc333", "phone-ddd444"]);
      await accounts.adminBan(p.id, 2, "", true);
      for (const phone of ["phone-ccc333", "phone-ddd444"]) await assert.rejects(exchange(q, phone), banned(true));
      await exchange(q, "phone-eee555");
      assert.strictEqual((await accounts.adminBans()).phones.filter((b) => b.uid === p.id).length, 1); // (one line)
      await accounts.adminBan(p.id, 0, "", false);
      for (const phone of ["phone-ccc333", "phone-ddd444"]) await exchange(q, phone);
    });

    it("sends a player messages and warnings: he reads his own and marks them read, and may change nothing else", async () => {
      const [p, other] = [await player(), await player()];
      await accounts.adminNotice(p.id, "warning", "  Mind your words  ");
      await assert.rejects(accounts.adminNotice(p.id, "shout", "x"));
      await assert.rejects(accounts.adminNotice(p.id, "message", "  "));
      const [n] = await p.pb.collection("notices").getFullList();
      assert.deepStrictEqual([n.kind, n.text, n.readAt], ["warning", "Mind your words", ""]);
      await refused(other.pb.collection("notices").getOne(n.id));
      await refused(p.pb.collection("notices").update(n.id, { text: "nothing" }));
      await refused(p.pb.collection("notices").update(n.id, { user: other.id }));
      await refused(p.pb.collection("notices").create({ user: p.id, kind: "message", text: "hi" }));
      await refused(p.pb.collection("notices").delete(n.id));
      await p.pb.collection("notices").update(n.id, { readAt: new Date().toISOString() });
      assert.ok((await admin.collection("notices").getOne(n.id)).readAt);
      assert.deepStrictEqual((await accounts.adminPlayer(p.id)).notices.map((x) => x.kind), ["warning"]);
    });

    it("lists the reported players, the most reported first, with why, by whom and how many warnings", async () => {
      const [a, b, c, d] = [await player(), await player(), await player(), await player()];
      for (const by of [a, b, c]) {
        await by.pb.collection("reports").create({ target: d.id, reporter: by.id, reason: by === c ? "spam" : "insults" });
      }
      await a.pb.collection("reports").create({ target: c.id, reporter: a.id, reason: "afk" });
      await accounts.adminNotice(d.id, "warning", "Stop");
      const list = (await accounts.adminReports()).filter((r) => [c.id, d.id].includes(r.uid));
      assert.deepStrictEqual(list.map((r) => [r.uid, r.reports, r.reasons, r.warnings]), [
        [d.id, 3, { insults: 2, spam: 1 }, 1],
        [c.id, 1, { afk: 1 }, 0],
      ]);
      const names = [a, b, c].map((p) => `Player_${p.username.slice(7)}`).sort();
      assert.deepStrictEqual((await accounts.adminPlayer(d.id)).reports.map((r) => r.by).sort(), names);
    });

    it("keeps each player's conversation with support: he writes his side, support answers, nobody else reads it", async () => {
      const [p, other] = [await player(), await player()];
      await p.pb.collection("support_messages").create({ user: p.id, text: "My coins are gone" });
      await refused(p.pb.collection("support_messages").create({ user: p.id, text: "fake", fromSupport: true }));
      await refused(p.pb.collection("support_messages").create({ user: other.id, text: "as him" }));
      const thread = async () => (await accounts.supportThreads()).filter((t) => t.uid === p.id).map((t) => [t.last, t.waiting]);
      assert.deepStrictEqual(await thread(), [["My coins are gone", true]]);
      await accounts.supportReply(p.id, "  Sent them back  ");
      assert.deepStrictEqual(await thread(), [["Sent them back", false]]);
      const mine = await p.pb.collection("support_messages").getFullList({ sort: "created" });
      assert.deepStrictEqual(mine.map((m) => [m.fromSupport, m.text]), [[false, "My coins are gone"], [true, "Sent them back"]]);
      assert.strictEqual((await other.pb.collection("support_messages").getFullList()).length, 0);
      assert.deepStrictEqual((await accounts.supportThread(p.id)).messages.map((m) => m.text), ["My coins are gone", "Sent them back"]);
      // A picture with his message: his to download with a file token, and the admin app's; nobody else's.
      const form = new FormData();
      form.append("user", p.id);
      form.append("text", "📷");
      form.append("media", new Blob([Buffer.from("GIF89a")], { type: "image/gif" }), "shot.gif");
      const shot = await p.pb.collection("support_messages").create(form);
      const media = (await accounts.supportThread(p.id)).messages.at(-1)!;
      assert.deepStrictEqual([media.id, media.text, media.media], [shot.id, "📷", shot.media]);
      const where = await accounts.supportMedia(shot.id);
      assert.strictEqual((await fetch(`${URL_}${where.path}?token=${where.token}`)).status, 200);
      assert.strictEqual((await fetch(p.pb.files.getURL(shot, shot.media, { token: await p.pb.files.getToken() }))).status, 200);
      assert.ok((await fetch(`${URL_}${where.path}`)).status >= 400); // (no token: protected)
      await assert.rejects(accounts.supportMedia(mine[0].id), /no media/);
      const big = new FormData();
      big.append("user", p.id);
      big.append("text", "🎬");
      big.append("media", new Blob([Buffer.alloc(21 * 1024 * 1024)], { type: "video/mp4" }), "long.mp4");
      await refused(p.pb.collection("support_messages").create(big)); // (over 20 MB)
    });
  });

  describe("VIP, the weekly store, the missions' plan and the ranking's prizes", () => {
    const DAY = 86_400_000;
    const at = (date: string) => Date.parse(date.replace(" ", "T"));

    it("makes a player VIP or VIP Pro for days (added to what he has) or for good; their time runs out", async () => {
      const p = await player();
      await accounts.grantVip(p.id, "vip", 7);
      let u = await user(p.id);
      assert.ok(u.vip && !u.vipPro && at(u.vipUntil) > Date.now() + 6.9 * DAY);
      await accounts.grantVip(p.id, "vip", 3); // added to the 7
      u = await user(p.id);
      assert.ok(at(u.vipUntil) > Date.now() + 9.9 * DAY);
      await accounts.grantVip(p.id, "pro", 30); // VIP Pro is VIP too: his own 10 VIP days run on after it
      u = await user(p.id);
      assert.ok(u.vip && u.vipPro && at(u.vipProUntil) > Date.now() + 29.9 * DAY && at(u.vipUntil) > Date.now() + 39.9 * DAY);
      await accounts.grantVip(p.id, "pro", null); // for good
      u = await user(p.id);
      assert.deepStrictEqual([u.vip, u.vipPro, u.vipUntil, u.vipProUntil], [true, true, "", ""]);
      await assert.rejects(accounts.grantVip(p.id, "vip", 0), /days/);
      await accounts.grantVip(p.id, "off", null);
      u = await user(p.id);
      assert.deepStrictEqual([u.vip, u.vipPro], [false, false]);
      // Time's up: the flags go off, and a VIP Pro avatar he doesn't own goes back to a free one.
      const q = await player();
      const past = "2020-01-01 00:00:00.000Z";
      await admin.collection("users").update(q.id, { vip: true, vipPro: true, vipUntil: past, vipProUntil: past, avatar: 601 });
      await accounts.savePlan("store", cleanStorePlan({ proAvatars: [601] }));
      await accounts.expireVips();
      u = await user(q.id);
      assert.deepStrictEqual([u.vip, u.vipPro, u.avatar], [false, false, 103]);
      await accounts.savePlan("store", cleanStorePlan({}));
    });

    it("sells only this week's items at the week's price; a VIP Pro wears VIP Pro's own for nothing", async () => {
      const p = await player();
      await admin.collection("users").update(p.id, { coins: 1000, diamonds: 0 });
      await accounts.savePlan("store", cleanStorePlan({
        start: weekKey(),
        weeks: [{ avatars: [301], frames: [], cards: [] }],
        prices: { avatars: { 301: { amount: 700, currency: "coins" } } },
        proAvatars: [501],
      }));
      await assert.rejects(accounts.buyAvatar(p.idToken, 302), (e: any) => e instanceof accounts.StoreError && e.message === "not on sale");
      await assert.rejects(accounts.buyAvatar(p.idToken, 501), /not on sale/); // VIP Pro's: never sold
      await accounts.buyAvatar(p.idToken, 301);
      assert.strictEqual((await user(p.id)).coins, 300);
      await assert.rejects(accounts.updateProfile(p.idToken, { avatar: 501 }), /avatar/);
      await accounts.grantVip(p.id, "pro", 1);
      await accounts.updateProfile(p.idToken, { avatar: 501 });
      assert.strictEqual((await user(p.id)).avatar, 501);
      await accounts.savePlan("store", cleanStorePlan({}));
    });

    it("pays today's planned missions (not the usual ones), and doubles a VIP's coins from games, not his XP", async () => {
      const p = await player();
      await accounts.savePlan("missions", cleanMissionPlan({
        daysStart: dayKey(), days: [[{ id: "m1", counter: "games", target: 1, coins: 42 }]], weeksStart: weekKey(), weeks: [],
      }));
      await accounts.recordResults([result(p.id, false)]);
      await assert.rejects(accounts.claimMission(p.idToken, "d_play3"), /unknown mission/);
      assert.deepStrictEqual(await accounts.claimMission(p.idToken, "m1"), { coins: 42, xp: 0, diamonds: 0 });
      await accounts.savePlan("missions", cleanMissionPlan({}));
      // A VIP wins double coins (10 minutes won: 30 coins, twice) but the same 30 XP as anyone; his badge in the ranking.
      await accounts.grantVip(p.id, "vip", 1);
      const before = await user(p.id);
      await accounts.recordResults([result(p.id, true)]);
      const after = await user(p.id);
      assert.deepStrictEqual([after.xp - before.xp, after.coins - before.coins], [30, 60]);
      assert.strictEqual((await admin.collection("leaderboard").getOne(`${p.id}_${weekKey()}`)).vip, "vip");
    });

    it("turns his clan notifications off and on (one at a time, the other kept); a clan line pushed once", async () => {
      const p = await player();
      assert.deepStrictEqual(await accounts.setNotify(p.idToken, { clanChat: false, other: false }), { notify: { clanChat: false } });
      assert.deepStrictEqual(await accounts.setNotify(p.idToken, { clanRooms: false }), { notify: { clanChat: false, clanRooms: false } });
      assert.deepStrictEqual(await accounts.setNotify(p.idToken, { clanChat: true }), { notify: { clanChat: true, clanRooms: false } });
      assert.deepStrictEqual((await user(p.id)).notify, { clanChat: true, clanRooms: false });
      await assert.rejects(accounts.pushClanLine(p.idToken, "nosuchline12345"));
    });

    it("deletes chat messages older than the cutoff (voice files too) and keeps the newer ones", async () => {
      const [a, b] = [await player(), await player()];
      await befriend(a, b);
      const audio = new File([new Uint8Array(2000)], "v.m4a", { type: "audio/mp4" });
      const old = await a.pb.collection("messages").create({ from: a.id, to: b.id, type: "voice", text: "🎤", seconds: 3, voice: audio });
      await new Promise((r) => setTimeout(r, 20));
      const cutoff = Date.now();
      await new Promise((r) => setTimeout(r, 20));
      const kept = await a.pb.collection("messages").create({ from: a.id, to: b.id, text: "new" });
      await accounts.deleteMessagesBefore(cutoff);
      assert.deepStrictEqual((await b.pb.collection("messages").getFullList()).map((m) => m.id), [kept.id]);
      const file = await fetch(admin.files.getURL(old, old.voice, { token: await admin.files.getToken() }));
      assert.strictEqual(file.status, 404);
    });

    it("Monday: last week's best win their prizes, each told in a message; the 1st: VIP Pro diamonds; each once", async () => {
      const [a, b, vip, plainVip] = [await player(), await player(), await player(), await player()];
      await accounts.grantVip(vip.id, "pro", 5);
      await accounts.grantVip(plainVip.id, "vip", 5);
      const last = weekKey(Date.now() - 7 * DAY);
      for (const [p, xp] of [[a, 900], [b, 800]] as const) {
        await admin.collection("leaderboard").create({ id: `${p.id}_${last}`, week: last, user: p.id, xp, name: "x", avatar: 103 });
      }
      await accounts.savePlan("rewards", cleanTiers([{ from: 1, to: 1, coins: 500, vipDays: 3 }, { from: 2, to: 2, diamonds: 50 }]));
      await admin.collection("admin_config").delete("done").catch(() => {}); // (the clans' week wrote one already)
      await admin.collection("admin_config").create({ id: "done", data: { rewardWeek: weekKey(Date.now() - 14 * DAY), gemsMonth: "2000-01" } });
      const before = await Promise.all([a, b, vip].map((p) => user(p.id)));
      await accounts.runSchedules();
      const after = await Promise.all([a, b, vip].map((p) => user(p.id)));
      assert.strictEqual(after[0].coins - before[0].coins, 500);
      assert.ok(after[0].vip && at(after[0].vipUntil) > Date.now() + 2.9 * DAY);
      assert.strictEqual(after[1].diamonds - before[1].diamonds, 50);
      assert.strictEqual(after[2].diamonds - before[2].diamonds, accounts.VIP_DIAMONDS);
      assert.strictEqual((await user(plainVip.id)).diamonds, 0); // a plain VIP: none
      const [prize] = await a.pb.collection("notices").getFullList({ filter: 'kind = "reward"' });
      assert.deepStrictEqual(prize.data, { rank: 1, week: last, coins: 500, diamonds: 0, vipDays: 3 });
      assert.strictEqual((await vip.pb.collection("notices").getFullList({ filter: 'kind = "gems"' })).length, 1);
      // Once: another round gives nothing more.
      await accounts.runSchedules();
      assert.strictEqual((await user(a.id)).coins, after[0].coins);
      assert.strictEqual((await user(vip.id)).diamonds, after[2].diamonds);
      await accounts.savePlan("rewards", []);
    });
  });

  describe("rooms and HTTP", () => {
    let colyseus: ColyseusTestServer<typeof appConfig>;
    before(async () => {
      await appConfig.listen(GAME_PORT);
      colyseus = new ColyseusTestServer(appConfig);
    });
    after(async () => colyseus && (await colyseus.shutdown()));

    const until = async (cond: () => Promise<boolean>, ms = 5000) => {
      const deadline = Date.now() + ms;
      while (!(await cond()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.ok(await cond(), "timed out");
    };
    const state = async (p: Player) => {
      await presenceSaved();
      return (await admin.collection("presence").getOne(p.id).catch((): null => null))?.state ?? "none";
    };

    it("lets a player into a game as himself by his Firebase ID token, and refuses any other token with 4401", async () => {
      const p = await player();
      const room: any = await colyseus.createRoom("rummy", {});
      const client = await colyseus.connectTo(room, { idToken: p.idToken });
      await assert.rejects(colyseus.connectTo(room, { idToken: p.token }), /auth/); // his PocketBase token isn't one
      const seat = room.seats.find((s: any) => s.uid === p.id);
      assert.strictEqual(seat?.name, `Player_${p.username.slice(7)}`);
      await until(async () => (await state(p)) === "in_game");
      assert.deepStrictEqual([(await admin.collection("presence").getOne(p.id)).game, (await user(p.id)).room], ["rummy", room.roomId]);
      await client.leave();
      await until(async () => (await state(p)) === "offline");
      assert.strictEqual((await user(p.id)).room, "");
    });

    it("shows a player online while his app is in the presence room", async () => {
      const p = await player();
      await assert.rejects(colyseus.sdk.joinOrCreate("presence", { idToken: "garbage" }), /auth/);
      await assert.rejects(colyseus.sdk.joinOrCreate("presence", {}), /auth/);
      const app = await colyseus.sdk.joinOrCreate("presence", { idToken: p.idToken });
      await until(async () => (await state(p)) === "online");
      await app.leave();
      await until(async () => (await state(p)) === "offline");
    });

    it("passes chat signals (typing, the chat open) to that player's apps only, from whoever sent them", async () => {
      const [a, b, c] = [await player(), await player(), await player()];
      const join = async (p: Player) => {
        const app = await colyseus.sdk.joinOrCreate("presence", { idToken: p.idToken });
        const got: any[] = [];
        app.onMessage("chat", (m) => got.push(m));
        return { app, got };
      };
      const [appA, appB, appC] = [await join(a), await join(b), await join(c)];
      appA.app.send("chat", { to: b.id, typing: true, here: true, from: c.id }); // (its own "from" is ignored)
      appA.app.send("chat", { to: 42 });
      await until(async () => appB.got.length === 1);
      assert.deepStrictEqual(appB.got[0], { from: a.id, typing: true, here: true });
      for (let i = 0; i < 10; i++) appA.app.send("chat", { to: b.id, here: true }); // more than 4 a second: dropped
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(appB.got.length <= 5);
      assert.deepStrictEqual([appA.got.length, appC.got.length], [0, 0]);
      for (const x of [appA, appB, appC]) await x.app.leave();
    });

    it("refuses a banned player at the exchange (until when, why) and in the presence room, which puts him out", async () => {
      const p = await player();
      const app = await colyseus.sdk.joinOrCreate("presence", { idToken: p.idToken });
      const left = new Promise<number>((done) => app.onLeave((code) => done(code)));
      await accounts.adminBan(p.id, 7, "spam", false);
      kickFromApp(p.id);
      assert.strictEqual(await left, 4403);
      await assert.rejects(colyseus.sdk.joinOrCreate("presence", { idToken: p.idToken }), /banned/);
      const res = await fetch(`http://127.0.0.1:${GAME_PORT}/api/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken: p.idToken }),
      });
      const body = await res.json();
      assert.deepStrictEqual([res.status, body.error, body.reason, body.phone], [403, "banned", "spam", false]);
      assert.ok(Date.parse(body.until.replace(" ", "T")) > Date.now() + 6.9 * 86_400_000);
      for (const path of ["/api/admin/reports", "/api/admin/bans", `/api/admin/player?uid=${p.id}`]) {
        assert.strictEqual((await fetch(`http://127.0.0.1:${GAME_PORT}${path}`, { headers: { authorization: `Bearer ${p.idToken}` } })).status, 403);
      }
    });

    it("answers the admin's store with every usual price an object (the web layer writes a shared one as text)", async () => {
      const p = await player();
      process.env.ADMIN_EMAILS = p.email;
      const res = await fetch(`http://127.0.0.1:${GAME_PORT}/api/admin/store`, { headers: { authorization: `Bearer ${p.idToken}` } });
      delete process.env.ADMIN_EMAILS;
      const text = await res.text();
      assert.strictEqual(res.status, 200);
      assert.ok(!text.includes("[Circular"), text.slice(0, 300));
      for (const price of Object.values(JSON.parse(text).defaults.avatars)) assert.strictEqual(typeof price, "object");
    });

    it("answers /api/auth/exchange and /api/profile", async () => {
      const p = await player();
      const post = (path: string, body: unknown, token?: string) =>
        fetch(`http://127.0.0.1:${GAME_PORT}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(body),
        });
      const exchanged = await post("/api/auth/exchange", { idToken: p.idToken });
      assert.strictEqual(exchanged.status, 200);
      const { token, expires, record } = await exchanged.json();
      assert.deepStrictEqual([record.id, record.username, expires > Date.now() + 3500_000], [p.id, p.username, true]);
      const pb = new PocketBase(URL_);
      pb.authStore.save(token, record);
      assert.strictEqual((await pb.collection("private_info").getOne(p.id)).email, p.email);
      for (const body of [{}, { idToken: "" }, { idToken: 42 }]) assert.strictEqual((await post("/api/auth/exchange", body)).status, 400);
      assert.strictEqual((await post("/api/auth/exchange", { idToken: "garbage" })).status, 401);
      assert.strictEqual((await post("/api/auth/exchange", { idToken: token })).status, 401); // a PocketBase token
      const sameEmail = firebaseToken({ uid: "SameEmailFirebaseUid00000001", email: p.email, emailVerified: true });
      assert.deepStrictEqual(await (await post("/api/auth/exchange", { idToken: sameEmail })).json(), { setup: true, verified: true });
      assert.strictEqual((await post("/api/profile", { username: "same_1", name: "Same" }, sameEmail)).status, 409); // (his e-mail: another account's)
      const ok = await post("/api/profile", { avatar: 104 }, p.idToken);
      assert.strictEqual(ok.status, 200);
      assert.strictEqual((await ok.json()).avatar, 104);
      assert.strictEqual((await post("/api/profile", { avatar: 601 }, p.idToken)).status, 409);
      assert.strictEqual((await post("/api/profile", { name: "" }, p.idToken)).status, 400);
      assert.strictEqual((await post("/api/profile", { avatar: 104 }, "garbage")).status, 401);
      assert.strictEqual((await post("/api/profile", { avatar: 104 }, p.token)).status, 401);
      assert.strictEqual((await post("/api/profile", { avatar: 104 })).status, 400);
      assert.strictEqual((await post("/api/avatars/buy", { id: 101 }, "garbage")).status, 401);
    });
  });

  describe("the admin app's round (2026-10-31)", () => {
    it("records where every coin comes from; the owner gives or takes with a reason the player reads", async () => {
      const p = await player();
      await accounts.claimDaily(p.idToken);
      await accounts.recordResults([result(p.id, true, { game: "ludo", role: undefined, side: undefined })]);
      const log = await adminTools.walletHistory(p.id, 1);
      assert.deepStrictEqual(log.items.map((r) => [r.source, r.coins, r.diamonds]), [["game", 30, 0], ["daily", 200, 0]]);
      const now = await adminTools.adminWallet(p.id, -100, 7, "Sorry for the lost game");
      assert.deepStrictEqual(now, { coins: (await user(p.id)).coins, diamonds: (await user(p.id)).diamonds });
      const notice = await admin.collection("notices").getFirstListItem(`user = "${p.id}"`, { sort: "-created" });
      assert.deepStrictEqual([notice.kind, notice.text], ["message", "-100 coins, +7 diamonds: Sorry for the lost game"]);
      assert.strictEqual((await adminTools.walletHistory(p.id, 1)).items[0].source, "admin");
      await assert.rejects(adminTools.adminWallet(p.id, -1_000_000, 0, "too much"), /hasn't that much/);
      await assert.rejects(adminTools.adminWallet(p.id, 5, 0, " "), /reason/);
      const history = await adminTools.gameHistory("", p.id, 1);
      assert.deepStrictEqual(history.items.map((g) => [g.game, g.minutes, (g.players as any[])[0].won]), [["ludo", 10, true]]);
      assert.ok((await adminTools.gameHistory("ludo", "", 1)).total >= 1);
      const eco = await adminTools.economy(1);
      assert.ok(eco.sources.daily.coinsIn >= 200 && eco.sources.admin.coinsOut >= 100 && eco.players > 0);
    });

    it("an event doubles a game's coins while it's on; the owner's daily reward and wheel are what players get", async () => {
      const p = await player();
      const hour = 3_600_000;
      await accounts.savePlan("events", cleanEvents([
        { kind: "coins", factor: 3, start: new Date(Date.now() - hour).toISOString(), end: new Date(Date.now() + hour).toISOString(), games: ["domino"] },
      ]));
      await accounts.recordResults([result(p.id, true, { game: "domino", role: undefined, side: undefined })]);
      await accounts.recordResults([result(p.id, true, { game: "rummy", role: undefined, side: undefined })]);
      const games = (await adminTools.walletHistory(p.id, 1)).items.map((r) => r.coins);
      assert.deepStrictEqual(games, [30, 90], "rummy as usual, domino ×3");
      const days = Array.from({ length: 7 }, () => ({ coins: 0, diamonds: 3 }));
      const wheel = { prizes: Array.from({ length: 8 }, () => ({ kind: "coins", amount: 77, weight: 1 })), price: 4, free: 0, vipFree: 0 };
      await accounts.savePlan("settings", cleanSettings({ daily: days, wheel }, null));
      assert.deepStrictEqual(await accounts.claimDaily(p.idToken).then((g) => [g.coins, g.diamonds]), [0, 3]);
      await admin.collection("users").update(p.id, { diamonds: 10 });
      const spun = await accounts.spinWheel(p.idToken);
      assert.deepStrictEqual([spun.paid, spun.prize], [4, { kind: "coins", amount: 77, weight: 1 }], "no free spin: paid");
      assert.strictEqual((await user(p.id)).diamonds, 6);
      await accounts.savePlan("events", []);
      await accounts.savePlan("settings", {});
    });

    it("moderators: the owner adds one by his username, he is staff but no owner, and is taken away", async () => {
      const [owner, mod] = [await player(), await player()];
      process.env.ADMIN_EMAILS = owner.email;
      assert.deepStrictEqual(await accounts.adminRole(owner.idToken), { uid: owner.id, email: owner.email, role: "owner" });
      assert.strictEqual(await accounts.adminRole(mod.idToken), null);
      await adminTools.setStaff(mod.username, true);
      assert.strictEqual((await accounts.adminRole(mod.idToken))?.role, "moderator");
      assert.strictEqual(await accounts.isAdmin(mod.idToken), true, "he may watch rooms");
      await adminTools.logAction({ uid: owner.id, email: owner.email, role: "owner" }, "wallet", mod.id, { coins: 5 });
      assert.strictEqual((await adminTools.adminLog(1, mod.id)).items[0].action, "wallet");
      await adminTools.setStaff(mod.id, false);
      assert.strictEqual(await accounts.adminRole(mod.idToken), null);
      delete process.env.ADMIN_EMAILS;
    });

    it("clans: support clears an offensive name, takes a clan out of the ranking, puts a member out, disbands it", async () => {
      const [lead, member] = [await player(), await player()];
      await admin.collection("users").update(lead.id, { xp: 10_000, diamonds: 500 });
      const look = { name: "Bad Clan", tag: "BAD", motto: "rude", shape: "shield", color: 1, join: "open", minLevel: 1 };
      const { id } = await clans.createClan(lead.idToken, look);
      await clans.joinClan(member.idToken, id);
      assert.deepStrictEqual((await adminTools.walletHistory(lead.id, 1)).items.map((r) => [r.source, r.diamonds]), [["clan", -100]]);
      const cleared = (await clans.adminClanAct(id, "clear", {})) as { name: string; tag: string };
      const after = await admin.collection("clans").getOne(id);
      assert.deepStrictEqual([after.name, after.tag, after.motto], [cleared.name, cleared.tag, ""]);
      await clans.adminClanAct(id, "points", { points: 1234 });
      const week = weekKey();
      assert.strictEqual((await member.pb.collection("clan_weeks").getOne(`${id}_${week}`)).points, 1234);
      await clans.adminClanAct(id, "ranking", { off: true });
      await refused(member.pb.collection("clan_weeks").getOne(`${id}_${week}`)); // (the apps' ranking no longer lists it)
      assert.strictEqual((await clans.adminClan(id)).noRanking, true);
      await clans.adminClanAct(id, "kick", { uid: member.id });
      assert.strictEqual((await user(member.id)).clan, "");
      assert.strictEqual((await clans.adminClans("", "xp", 1)).items.some((c) => c.id === id), true);
      await clans.adminClanAct(id, "disband", { reason: "names" });
      assert.strictEqual((await user(lead.id)).clan, "");
      await refused(admin.collection("clans").getOne(id));
    });

    it("a reported friend chat is kept with the report: the two players' last messages", async () => {
      const [a, b] = [await player(), await player()];
      await befriend(a, b);
      await a.pb.collection("messages").create({ from: a.id, to: b.id, type: "text", text: "you are an idiot" });
      await b.pb.collection("messages").create({ from: b.id, to: a.id, type: "text", text: "reported" });
      await b.pb.send("/api/collections/reports/records", { method: "POST", body: { target: a.id, reporter: b.id, reason: "insults", context: "chat" } });
      await adminTools.snapReports();
      const queue = await adminTools.reportQueue(false, 1);
      const r = queue.items.find((x) => x.target.uid === a.id)!;
      assert.deepStrictEqual((r.snapshot as any).chat.map((m: any) => m.text), ["you are an idiot", "reported"]);
      await adminTools.handleReport(r.id, true);
      assert.ok((await adminTools.reportQueue(true, 1)).items.some((x) => x.id === r.id));
    });

    it("signs of cheating: three accounts on one phone; bad words refused in names", async () => {
      const ps = [await player(), await player(), await player()];
      for (const p of ps) await admin.collection("users").update(p.id, { device: "one-phone-123" });
      const { flags } = await adminTools.cheatFlags();
      const phone = flags.find((f) => f.kind === "phone" && f.players.some((x) => x.uid === ps[0].id));
      assert.deepStrictEqual(phone?.players.map((x) => x.uid).sort(), ps.map((p) => p.id).sort());
      await accounts.savePlan("settings", cleanSettings({ badWords: ["idiot"] }, null));
      await assert.rejects(accounts.updateProfile(ps[0].idToken, { name: "Big_1d10t" }), /name/);
      await accounts.savePlan("settings", {});
    });

    it("counts the apps' crashes by message, stack and version", async () => {
      const crash = { message: "Null check operator used on a null value", stack: "#0 Foo.bar (package:x/a.dart:10:5)\n#1 main", version: "1.0.25" };
      await adminTools.recordCrash("1.2.3.4", crash);
      await adminTools.recordCrash("1.2.3.4", { ...crash, stack: "#0 Foo.bar (package:x/a.dart:11:9)\n#1 main" }); // (another line: the same)
      await adminTools.recordCrash("1.2.3.4", { ...crash, version: "1.0.26" });
      const list = await adminTools.crashList(1);
      assert.deepStrictEqual(list.items.filter((c) => c.message === crash.message).map((c) => [c.version, c.count]).sort(), [["1.0.25", 2], ["1.0.26", 1]]);
      assert.ok(Array.isArray((await adminTools.retention()).rows));
      assert.ok(Object.keys((await adminTools.versions()).all).length > 0);
    });
  });

  describe("moving from Firebase", () => {
    const t = (minute: number) => new Date(Date.UTC(2026, 8, 1, 12, minute));
    const A = "AnnaFirebaseUid0000000000001"; // 28 characters, like Firebase's
    const G = "GusFirebaseUid00000000000002";
    const N = "NoraFirebaseUid0000000000003"; // signed up, never made a profile
    const chatId = [A, G].sort().join("_");
    const exported = (): FirebaseExport => ({
      authUsers: [
        { uid: A, email: "Anna@Example.com", emailVerified: false, provider: "password", created: t(0) },
        { uid: G, email: "gus@example.com", emailVerified: true, provider: "google.com", created: t(1) },
        { uid: N, email: "nora@example.com", emailVerified: false, provider: "password", created: t(2) },
      ],
      users: [
        { id: A, data: {
          username: "Anna", usernameLower: "anna", name: " Anna ", avatar: 103, frame: 2, avatars: [101, 601], frames: [2],
          xp: 120, coins: 3400, diamonds: 50, rankPoints: 7, stats: { games: 9, wins: 4, losses: 5 }, room: "OLD",
          vip: true, welcomeGift: true, nameChangedAt: t(5), createdAt: t(0),
        } },
        { id: G, data: {
          username: "gus", usernameLower: "gus", name: "Gus, whose name is far too long", avatar: 104, xp: 0, coins: -5,
          diamonds: 0, rankPoints: 0, stats: { games: 0, wins: 0, losses: 0 }, nameChangedAt: t(6), createdAt: t(1),
        } },
        { id: "OrphanProfile000000000000004", data: { username: "ghost", usernameLower: "ghost" } },
      ],
      privateInfo: [{ id: A, data: { email: "anna@example.com", provider: "password", createdAt: t(0), birthDate: "1999-05-04" } }],
      missions: [{ uid: A, id: "d-2026-09-01", data: { games: 3, wins: 1, claimed: { d_play3: true } } }],
      friends: [{ uid: A, id: G, data: { since: t(3) } }, { uid: G, id: A, data: { since: t(3) } }],
      chatReads: [{ uid: G, id: A, data: { at: t(12) } }, { uid: A, id: G, data: { at: t(20) } }],
      usernames: [{ id: "anna", data: { uid: A } }, { id: "gus", data: { uid: A } }],
      friendRequests: [
        { id: `${N}_${A}`, data: { from: N, to: A, createdAt: t(4) } },
        { id: `${A}_${G}`, data: { from: A, to: G, createdAt: t(2) } }, // they're friends since
      ],
      chats: [{ id: chatId, data: { members: [A, G], lastMessage: "join me", lastFrom: A, updatedAt: t(15) } }],
      messages: [ // (not in order)
        { chatId, id: "msg3aaaaaaaaaaaaaaaa", data: { from: A, text: "join me", type: "invite", roomId: "ROOM1", roomHost: "Anna", at: t(15) } },
        { chatId, id: "msg1aaaaaaaaaaaaaaaa", data: { from: A, text: "hi Gus", at: t(10) } },
        { chatId, id: "msg2aaaaaaaaaaaaaaaa", data: { from: G, text: "🎤 Voice message (0:07)", type: "voice", seconds: 7, wave: "0123", at: t(11) } },
      ],
      leaderboard: [
        { week: "w-2026-08-31", id: A, data: { xp: 300, name: "Anna", avatar: 103, frame: 2 } },
        { week: "w-2026-08-31", id: G, data: { xp: 10, name: "Gus, whose name is far too long", avatar: 104, frame: 0 } },
        { week: "w-2026-09-07", id: G, data: { xp: 5, name: "🔥".repeat(17), avatar: 104, frame: 0 } }, // 17 characters
        { week: "w-2026-09-07", id: A, data: { xp: 5, name: "abcdefghijklmno🔥", avatar: 103, frame: 0 } }, // 16
      ],
      reports: [
        { id: `${G}_${A}`, data: { target: G, reporter: A, reason: "insults", context: "bad words", createdAt: t(16) } },
        { id: `${A}_${G}`, data: { target: A, reporter: G, reason: "weird", context: "", createdAt: t(17) } },
      ],
    });
    const voice = async (chat: string, id: string) => (chat === chatId && id === "msg2aaaaaaaaaaaaaaaa" ? new Uint8Array(3000).fill(7) : null);
    const quiet = () => {};

    it("checks an export without writing anything (--dry)", async () => {
      const problems = await importFirebase(null, exported(), { dry: true, log: quiet });
      assert.ok(problems.some((p) => p.includes("OrphanProfile")));
      assert.strictEqual((await admin.collection("users").getList(1, 1, { filter: `id = "${A}"` })).totalItems, 0);
    });

    it("copies accounts, profiles, friends, missions, the leaderboard, reports and chats, keeping ids and order", async () => {
      const problems = await importFirebase(admin, exported(), { voice, log: quiet });
      const anna = await user(A);
      assert.deepStrictEqual(
        [anna.email, anna.username, anna.name, anna.avatars, anna.coins, anna.vip, anna.room, anna.welcomeGift, anna.verified],
        ["anna@example.com", "anna", "Anna", [101, 601], 3400, true, "", true, false],
      );
      assert.deepStrictEqual([anna.createdAt, anna.nameChangedAt], [t(0).toISOString().replace("T", " "), t(5).toISOString().replace("T", " ")]);
      const gus = await user(G);
      assert.deepStrictEqual([gus.name, gus.coins, gus.verified], ["gus", 0, true]); // his name didn't fit
      assert.strictEqual(gus.nameChangedAt, ""); // so he may pick another at once
      const nora = await user(N);
      assert.deepStrictEqual([nora.username, nora.welcomeGift], ["", true]);
      // Nothing to log in to PocketBase with: no Google link (and a random password, with password login off).
      assert.strictEqual((await admin.collection("_externalAuths").getList(1, 1, { filter: `recordRef = "${G}"` })).totalItems, 0);
      const info = await admin.collection("private_info").getOne(A);
      assert.deepStrictEqual([info.birthDate, info.provider], ["1999-05-04", "password"]);
      assert.strictEqual((await admin.collection("private_info").getOne(G)).provider, "google.com");
      assert.strictEqual((await admin.collection("missions").getOne(`${A}_d-2026-09-01`)).games, 3);
      assert.strictEqual((await admin.collection("leaderboard").getOne(`${A}_w-2026-08-31`)).xp, 300);
      assert.strictEqual((await admin.collection("leaderboard").getOne(`${G}_w-2026-08-31`)).name, "Gus, whose name ");
      assert.strictEqual((await admin.collection("leaderboard").getOne(`${G}_w-2026-09-07`)).name, "🔥".repeat(16));
      assert.strictEqual((await admin.collection("leaderboard").getOne(`${A}_w-2026-09-07`)).name, "abcdefghijklmno🔥");
      assert.ok(!problems.some((p) => p.includes(`players/${A}: name`)), "a 16-character name with an emoji isn't cut");
      assert.strictEqual((await admin.collection("friends").getFullList({ filter: `user = "${A}" || user = "${G}"` })).length, 2);
      const requests = await admin.collection("friend_requests").getFullList({ filter: `to = "${A}" || to = "${G}"` });
      assert.deepStrictEqual(requests.map((r) => [r.from, r.to]), [[N, A]]);
      const reports = await admin.collection("reports").getFullList({ filter: `reporter = "${A}" || reporter = "${G}"`, sort: "created" });
      assert.deepStrictEqual(reports.map((r) => r.reason), ["insults", "other"]);
      // Messages: same ids, in their original order, the voice's audio with it.
      const messages = await admin.collection("messages").getFullList({ filter: `from = "${A}" || from = "${G}"`, sort: "created" });
      assert.deepStrictEqual(messages.map((m) => m.id), ["msg1aaaaaaaaaaaaaaaa", "msg2aaaaaaaaaaaaaaaa", "msg3aaaaaaaaaaaaaaaa"]);
      assert.ok(messages[1].voice);
      assert.deepStrictEqual([messages[2].type, messages[2].roomId, messages[2].firebaseAt], ["invite", "ROOM1", t(15).toISOString().replace("T", " ")]);
      // Gus read up to minute 12; Anna's invite (15) isn't in the list (the app's requests box shows invitations): her
      // voice message (11) is the last, read. Anna read everything; Gus hasn't seen her voice message's answer.
      const conv = async (who: string) => (await admin.collection("conversations").getFirstListItem(`user = "${who}"`));
      assert.deepStrictEqual([(await conv(G)).unread, (await conv(G)).lastMessage, (await conv(G)).updatedAt], [0, "🎤 Voice message (0:07)", t(11).toISOString().replace("T", " ")]);
      assert.deepStrictEqual([(await conv(A)).unread, (await conv(A)).seen], [0, false]);
      for (const expected of [
        "OrphanProfile", `users/${G}: name "Gus, whose name is far too long" isn't 3 to 16 letters, digits or _: his username "gus" instead`,
        "cut to 16 characters", `users/${A}: name " Anna " had spaces around it: "Anna"`, "coins -5 raised to 0", "usernames/gus", 'reason "weird"',
      ]) {
        assert.ok(problems.some((p) => p.includes(expected)), `missing problem: ${expected}`);
      }
      // Run again (after a failure): nothing twice.
      const lines: string[] = [];
      await importFirebase(admin, exported(), { voice, log: (l) => lines.push(l) });
      assert.ok(lines.includes("users: 0 copied, 3 already there"), lines.join("\n"));
      assert.ok(lines.includes("messages: 0 copied, 3 already there"), lines.join("\n"));
      assert.strictEqual((await admin.collection("messages").getFullList({ filter: `from = "${A}" || from = "${G}"` })).length, 3);
    });

    it("lands a copied player on his copied account at his first launch; a later sign-up sets up first", async () => {
      const anna = { uid: A, email: "anna@example.com" }; // (Firebase still has her, logins and all)
      const { token, record } = (await accounts.exchangeToken(firebaseToken(anna))) as { token: string; record: RecordModel };
      assert.deepStrictEqual([record.id, record.username, record.coins], [A, "anna", 3400]);
      const pb = new PocketBase(URL_);
      pb.authStore.save(token, record);
      assert.deepStrictEqual((await pb.collection("friends").getFullList({ filter: `user = "${A}"` })).map((f) => f.friend), [G]);
      assert.strictEqual((await pb.collection("private_info").getOne(A)).birthDate, "1999-05-04");
      assert.strictEqual((await accounts.accountFor(firebaseToken(anna))).name, "Anna");
      await accounts.giveWelcomeGifts(); // she had hers on Firebase
      assert.strictEqual((await user(A)).coins, 3400);
      // Firebase verified her e-mail since the copy: her account follows.
      await accounts.exchangeToken(firebaseToken({ ...anna, emailVerified: true }));
      assert.strictEqual((await user(A)).verified, true);
      // Signed up on Firebase after the copy: a new player, set up first (his e-mail, then his username).
      const late = await accounts.exchangeToken(firebaseToken({ uid: "LateFirebaseUid0000000000005", email: "late@example.com" }));
      assert.deepStrictEqual(late, { setup: true, verified: false });
    });
  });
});

describe("Firebase ID tokens", () => {
  it("are checked with the project id alone, and what isn't one of its own is refused before any key is needed", async () => {
    const verify = accounts.firebaseVerifier("demo-playroom");
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://securetoken.google.com/demo-playroom", aud: "demo-playroom", sub: "SomeFirebaseUid", iat: now, exp: now + 3600, auth_time: now };
    const other = { ...claims, iss: "https://securetoken.google.com/another-project", aud: "another-project" };
    const jwt = (header: object, payload: object) =>
      [header, payload].map((o) => Buffer.from(JSON.stringify(o)).toString("base64url")).join(".") + ".c2lnbmF0dXJl";
    for (const bad of ["", "garbage", jwt({ alg: "HS256", kid: "k" }, claims), jwt({ alg: "RS256" }, claims), jwt({ alg: "RS256", kid: "k" }, other)]) {
      await assert.rejects(verify(bad), Error, bad);
    }
  });
});
