import assert from "assert";
import { ColyseusTestServer } from "@colyseus/testing";

import appConfig from "../src/app.config.js";
import { WerewolfState } from "../src/rooms/schema/WerewolfState.js";
import { chatLines, moderate, roomPeople } from "../src/rooms/moderate.js";
import { ANIM } from "../src/rooms/animator.js";

async function waitFor(condition: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 50));
  }
}

// One of each role with 5 players; the day debate is as short as allowed.
const ONE_OF_EACH = { wolves: 1, villagers: 1, seer: true, witch: true, protector: true, roundSeconds: 10 };
const STEP = 15_000; // a night step lasts 10s (night 1's first one 13.5s: it covers the card deal)

describe("WerewolfRoom", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;

  before(async () => {
    // As boot() does, but not on its 2568: a playground tunnel there would take these connections.
    await appConfig.listen(Number(process.env.WW_TEST_PORT ?? 2571)); // (another port: two test runs at once)
    colyseus = new ColyseusTestServer(appConfig);
  });
  after(async () => colyseus.shutdown());
  beforeEach(async () => await colyseus.cleanup());

  /**
   * A game started, up to night 1. A room that plays with a mayor opens on his election (a whole day): [mayor]
   * names who everyone votes for, by the roles dealt; without it nobody votes, so the village has no mayor.
   * [opened]: the phase the game opened on.
   */
  async function startGame(options: object = ONE_OF_EACH, players = 5, mayor?: (roles: string[]) => number) {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", options);
    const clients: any[] = [];
    for (let i = 0; i < players; i++) clients.push(await colyseus.connectTo(room)); // join order: clients[0] is host
    const rolesPromise = Promise.all(clients.map((c) => c.waitForMessage("role_assigned", STEP)));
    clients[0].send("start_game"); // roles are dealt after the 10s countdown
    const roles = (await rolesPromise).map((m: any) => m.role as string);
    const byRole = (role: string) => clients[roles.indexOf(role)];
    const opened = room.state.phase;
    if (opened === "mayor") {
      if (mayor) {
        const pick = clients[mayor(roles)].sessionId;
        for (const c of clients) c.send("day_vote", { targetId: pick });
        await waitFor(() => [...room.state.players.values()].every((p) => p.votedFor === pick));
      }
      // The election day's end, without waiting for it — and until everyone has heard the night fall: a test
      // that listens for the next event must not get the election's.
      const nightHeard = Promise.all(clients.map((c) => new Promise<void>((heard) => {
        c.onMessage("event", (e: any) => e.type === "night" && heard());
      })));
      (room as any).resolveMayor();
      await nightHeard;
    }
    return { room, clients, roles, byRole, opened };
  }

  it("deals the host's role mix, elects the mayor, then starts the night with the protector", async () => {
    const { room, roles, opened } = await startGame();
    assert.deepStrictEqual([...roles].sort(), ["protector", "seer", "villager", "werewolf", "witch"]);
    assert.strictEqual(opened, "mayor"); // the roles dealt, the election comes first
    assert.strictEqual(room.state.dayNumber, 1);
    assert.strictEqual(room.state.phase, "night");
    assert.strictEqual(room.state.nightStep, "protector");
    assert.strictEqual(room.state.nightRoles, "protector");
  });

  describe("with an animator", () => {
    const times = { ...ANIM };
    afterEach(() => Object.assign(ANIM, times));
    const MIX = { ...ONE_OF_EACH, animator: true, hunter: true, villagers: 2 };

    /** A game of [n] (the first one elected animator) on its first day. */
    async function firstDay(n = 7, options: object = MIX) {
      const room = await colyseus.createRoom<WerewolfState>("werewolf", options);
      const r = room as any;
      const clients: any[] = [];
      for (let i = 0; i < n; i++) clients.push(await colyseus.connectTo(room, { name: `P${i}`, playerId: `device${i}` }));
      const views: any[] = [];
      for (const [i, c] of clients.entries()) {
        c.onMessage("*", () => {});
        c.onMessage("state", (s: any) => (views[i] = s));
      }
      r.beginGame();
      const [boss] = clients;
      for (const c of clients) c.send("day_vote", { targetId: boss.sessionId });
      await waitFor(() => [...room.state.players.values()].every((p) => p.votedFor === boss.sessionId));
      r.resolveAnimator();
      const opened = room.state.phase;
      if (opened === "mayor") r.resolveMayor(); // (the animator's own debate: its test below)
      r.startDay();
      await waitFor(() => views[1]?.phase === "day" && views[0]?.animator?.id === boss.sessionId);
      const table = clients.slice(1);
      const anim = (msg: object) => boss.send("anim", msg);
      const byRole = (role: string) => table.find((c) => r.roles.get(c.sessionId) === role);
      const talk = (c: any) => r.phaseVoiceRightsOf(c.sessionId).talk;
      return { room, r, clients, boss, table, views, anim, byRole, talk, opened };
    }

    it("is elected first, before the deal and the mayor; he has no card, no vote, and can't be picked", async () => {
      const room = await colyseus.createRoom<WerewolfState>("werewolf", MIX);
      const r = room as any;
      const clients: any[] = [];
      for (let i = 0; i < 6; i++) clients.push(await colyseus.connectTo(room));
      const errors: any[] = [];
      clients[0].onMessage("error", (e: any) => errors.push(e));
      for (const c of clients) c.onMessage("*", () => {});
      r.beginGame();
      assert.deepStrictEqual([room.state.phase, r.roles.size, r.animView().candidates.length], ["animator", 0, 6]);
      assert.ok(room.state.phaseEndsAt - Date.now() > 55_000);
      clients[1].send("day_vote", { targetId: clients[2].sessionId });
      clients[3].send("day_vote", { targetId: clients[2].sessionId });
      clients[4].send("day_vote", { targetId: clients[5].sessionId });
      await waitFor(() => room.state.players.get(clients[4].sessionId)?.votedFor === clients[5].sessionId);
      await clients[5].leave(true); // (no card yet: he just isn't in this game)
      await waitFor(() => room.state.players.size === 5);
      assert.strictEqual(room.state.phase, "animator");
      r.resolveAnimator();
      const id = clients[2].sessionId;
      assert.deepStrictEqual([room.state.phase, r.anim.id, r.roles.size], ["mayor", id, 4]);
      assert.ok(!room.state.players.has(id) && !r.roles.has(id));
      assert.strictEqual(room.state.phaseEndsAt, 0); // (the mayor's debate is his: no length)
      assert.deepStrictEqual(r.phaseVoiceRightsOf(clients[0].sessionId), { talk: false, hear: true }); // (his debate: until he opens the mic)
      clients[0].send("day_vote", { targetId: id });
      clients[2].send("day_vote", { targetId: clients[0].sessionId }); // (no vote of his own)
      await new Promise((res) => setTimeout(res, 100));
      assert.ok([...room.state.players.values()].every((p) => !p.votedFor));
      r.resolveMayor();
      assert.strictEqual(room.state.phase, "night");
      assert.deepStrictEqual(r.phaseVoiceRightsOf(id), { talk: false, hear: false }); // the night is nobody's but the players'
      assert.deepStrictEqual([room.metadata.players], [5]);
    });

    it("the mayor's debate is his too: mics, then the vote one after another (no defence); then the night", async () => {
      const room = await colyseus.createRoom<WerewolfState>("werewolf", { ...MIX, animatorSees: true });
      const r = room as any;
      const clients: any[] = [];
      for (let i = 0; i < 6; i++) clients.push(await colyseus.connectTo(room));
      let eye: any = null;
      for (const c of clients) c.onMessage("*", () => {});
      clients[0].onMessage("anim_eye", (e: any) => (eye = e));
      r.beginGame();
      for (const c of clients) c.send("day_vote", { targetId: clients[0].sessionId });
      await waitFor(() => [...room.state.players.values()].every((p) => p.votedFor === clients[0].sessionId));
      r.resolveAnimator();
      assert.deepStrictEqual([room.state.phase, room.state.phaseEndsAt], ["mayor", 0]); // no time: his debate
      const table = clients.slice(1), ids = table.map((c) => c.sessionId);
      assert.ok(table.every((c) => !r.phaseVoiceRightsOf(c.sessionId).talk));
      table[0].send("day_vote", { targetId: ids[1] }); // (not the usual way)
      clients[0].send("anim", { do: "mic", targetId: ids[2], on: true });
      await waitFor(() => r.phaseVoiceRightsOf(ids[2]).talk);
      // He sees every card (the room's setting): the roles, the pack.
      await waitFor(() => eye !== null);
      assert.deepStrictEqual(Object.keys(eye.roles).sort(), [...ids].sort());
      assert.deepStrictEqual(eye.pack, r.packIds());
      clients[0].send("anim", { do: "reverse", on: true });
      clients[0].send("anim", { do: "voteSeconds", seconds: 0 });
      table[4].send("anim", { do: "run" }); // (the vote: only for those who run)
      await waitFor(() => r.anim.candidates.length === 1);
      clients[0].send("anim", { do: "vote", targetId: ids[1] });
      await waitFor(() => r.anim.voter === ids[1]);
      assert.deepStrictEqual(r.anim.order, [ids[0], ids[4], ids[3], ids[2]]);
      for (const i of [1, 0, 4, 3, 2]) {
        await waitFor(() => r.anim.voter === ids[i]);
        table[i].send("anim", { do: "confirm", targetId: ids[4] });
      }
      await waitFor(() => r.anim.stage === "elected");
      assert.strictEqual(room.state.mayorId, ids[4]); // (five votes: no defence in an election)
      clients[0].send("anim", { do: "night" }); // (his button: the elected has had his word)
      await waitFor(() => room.state.phase === "night");
    });

    it("a vote cancelled; without the setting he sees no card", async () => {
      const { r, table, anim, clients } = await firstDay();
      let eye = false;
      clients[0].onMessage("anim_eye", () => (eye = true));
      anim({ do: "vote", targetId: table[0].sessionId });
      await waitFor(() => r.anim.voter === table[0].sessionId);
      table[0].send("anim", { do: "confirm", targetId: table[1].sessionId });
      await waitFor(() => r.anim.voter === table[1].sessionId);
      anim({ do: "cancel" });
      await waitFor(() => r.anim.stage === "talk");
      assert.ok([...r.state.players.values()].every((p: any) => !p.votedFor));
      assert.strictEqual(r.state.phase, "day");
      await new Promise((res) => setTimeout(res, 200));
      assert.strictEqual(eye, false);
    });

    it("needs one more player; nobody voted: the host; too few left: back to the waiting room", async () => {
      const room = await colyseus.createRoom<WerewolfState>("werewolf", { ...MIX, wolves: 1, villagers: 1 });
      const r = room as any;
      const clients: any[] = [];
      for (let i = 0; i < 4; i++) clients.push(await colyseus.connectTo(room));
      const error = clients[0].waitForMessage("error");
      clients[0].send("start_game");
      assert.deepStrictEqual(((await error) as any).min, 5);
      clients.push(await colyseus.connectTo(room));
      r.beginGame();
      r.resolveAnimator();
      assert.strictEqual(r.anim.id, clients[0].sessionId);
      const other = await colyseus.createRoom<WerewolfState>("werewolf", MIX);
      const people: any[] = [];
      for (let i = 0; i < 5; i++) people.push(await colyseus.connectTo(other));
      (other as any).beginGame();
      await people[4].leave(true);
      await waitFor(() => other.state.phase === "lobby");
    });

    it("by day only those he lets talk are heard; hands, the debate, passing; he is always heard", async () => {
      const { r, table, boss, anim, talk, views } = await firstDay();
      assert.ok(table.every((c) => !talk(c)) && talk(boss));
      assert.strictEqual(views[1].phaseEndsAt, 0);
      table[2].send("anim", { do: "hand" });
      await waitFor(() => views[0].animator.hands.length === 1);
      anim({ do: "mic", targetId: table[2].sessionId, on: true });
      await waitFor(() => talk(table[2]));
      assert.deepStrictEqual(r.anim.hands, []);
      table[0].send("anim", { do: "mics", on: true }); // (only he can)
      anim({ do: "seconds", seconds: 30 });
      anim({ do: "floor", targetId: table[1].sessionId });
      await waitFor(() => talk(table[1]));
      assert.ok(!talk(table[0]) && r.anim.endsAt - Date.now() > 25_000);
      table[1].send("anim", { do: "pass" });
      await waitFor(() => talk(table[2]) && !talk(table[1]) && r.anim.speaker === table[2].sessionId);
      anim({ do: "next" });
      await waitFor(() => r.anim.passing);
      anim({ do: "next" });
      await waitFor(() => r.anim.speaker === table[3].sessionId);
      anim({ do: "previous" });
      await waitFor(() => r.anim.speaker === table[2].sessionId && views[0].animator.spoke.length === 1);
      const left = r.anim.endsAt;
      anim({ do: "more" });
      await waitFor(() => r.anim.endsAt - left >= 29_000);
      anim({ do: "stop" });
      await waitFor(() => r.anim.speaker === "" && r.anim.order.length === 0);
      anim({ do: "mics", on: false });
      await waitFor(() => table.every((c) => !talk(c)));
    });

    it("the vote in turn, 3 votes a defence, then the night by itself; a tie puts nobody out", async () => {
      const { room, r, table, anim, talk } = await firstDay();
      room.state.mayorId = table[1].sessionId;
      const [a, mayor, c, d, e, f] = table.map((t) => t.sessionId);
      anim({ do: "vote", targetId: a });
      await waitFor(() => r.anim.voter === a);
      assert.deepStrictEqual(r.anim.order, [c, d, e, f, mayor]);
      table[2].send("day_vote", { targetId: a }); // (not the usual way)
      const turn = async (i: number, target: string) => {
        await waitFor(() => r.anim.voter === table[i].sessionId);
        table[i].send("anim", { do: "confirm", targetId: target });
      };
      await turn(0, f);
      await turn(2, f);
      await turn(3, f);
      await waitFor(() => r.anim.defender === f);
      assert.ok(talk(table[5]) && !talk(table[0]));
      assert.strictEqual(room.state.players.get(c)!.votedFor, f);
      table[5].send("anim", { do: "pass" });
      await turn(4, c);
      await turn(5, c);
      await turn(1, c); // 4 against c (the mayor's counts twice): his own defence
      await waitFor(() => r.anim.defender === c);
      table[2].send("anim", { do: "pass" });
      await waitFor(() => !room.state.players.get(c)!.alive, 6_000);
      // (the card shown, then the night by itself 5 seconds later)
      await waitFor(() => room.state.phase === "night" || room.state.phase === "gameover" || room.state.phase === "hunter", 15_000);
      // Another room: a tie.
      const two = await firstDay();
      two.room.state.mayorId = "";
      const ids = two.table.map((t) => t.sessionId);
      two.anim({ do: "vote", targetId: ids[0] });
      for (let i = 0; i < 6; i++) {
        await waitFor(() => two.r.anim.voter === ids[i]);
        two.table[i].send("anim", { do: "confirm", targetId: ids[i < 2 ? 0 : i < 4 ? 1 : i] });
      }
      await waitFor(() => two.r.anim.stage === "tie", 6_000); // (his call)
      two.anim({ do: "night" });
      await waitFor(() => two.room.state.phase === "night", 6_000);
      assert.strictEqual([...two.room.state.players.values()].filter((p) => p.alive).length, 6);
    });

    it("eliminates anyone; a hunter: he says whether he shoots; then the day goes on", async function () {
      this.timeout(40_000);
      const { room, r, table, boss, anim, byRole, views } = await firstDay();
      const villager = byRole("villager"), hunter = byRole("hunter");
      anim({ do: "seconds", seconds: 300 });
      const talker = table.find((t) => t !== villager && t !== hunter);
      anim({ do: "floor", targetId: talker.sessionId });
      table[0].send("anim", { do: "out", targetId: talker.sessionId }); // (only he can)
      anim({ do: "out", targetId: villager.sessionId });
      await waitFor(() => room.state.phase === "reveal");
      assert.strictEqual(room.state.players.get(villager.sessionId)!.alive, false);
      await waitFor(() => room.state.phase === "day", 12_000);
      assert.ok(r.anim.speaker === talker.sessionId && r.anim.endsAt - Date.now() > 250_000); // his time waited
      anim({ do: "out", targetId: hunter.sessionId });
      await waitFor(() => views[0].animator.askShot === hunter.sessionId, 12_000);
      table[0].send("anim", { do: "shot", on: true }); // (only he answers)
      anim({ do: "shot", on: false });
      await waitFor(() => room.state.phase === "day", 6_000);
      assert.ok(r.publicLog.some((e: any) => e.type === "animator_no_shot"));
      assert.deepStrictEqual([room.state.shooterId, r.pendingShooters.length, room.state.players.get(hunter.sessionId)!.aiming], ["", 0, false]);
      assert.strictEqual(boss.sessionId, r.anim.id);
    });

    it("the hunter he put out may shoot", async function () {
      this.timeout(30_000);
      const { room, anim, byRole, views, r } = await firstDay();
      const hunter = byRole("hunter");
      anim({ do: "out", targetId: hunter.sessionId });
      await waitFor(() => views[0].animator.askShot === hunter.sessionId, 12_000);
      anim({ do: "shot", on: true });
      await waitFor(() => room.state.phase === "hunter" && room.state.shooterId === hunter.sessionId);
      assert.strictEqual(r.phaseVoiceRightsOf(hunter.sessionId).talk, true); // his last word
    });

    it("gone a minute, another is elected among the dead; nobody dead: a day as usual", async function () {
      this.timeout(40_000);
      ANIM.gone = 200;
      const { room, r, boss, table, byRole } = await firstDay();
      await boss.leave(true);
      await waitFor(() => r.anim === null);
      assert.ok(room.state.phase === "day" && room.state.phaseEndsAt > Date.now() + 100_000); // two minutes, every mic open
      assert.strictEqual(r.phaseVoiceRightsOf(table[0].sessionId).talk, true);
      const villager = byRole("villager");
      r.kill(villager.sessionId, "wolves");
      r.revealsPending = 0;
      r.startDay();
      assert.strictEqual(room.state.phase, "animator");
      assert.deepStrictEqual(r.animView().candidates, [villager.sessionId]);
      const voter = table.find((t) => t !== villager);
      voter.send("day_vote", { targetId: voter.sessionId }); // (alive: he plays)
      voter.send("day_vote", { targetId: villager.sessionId });
      await waitFor(() => room.state.players.get(voter.sessionId)!.votedFor === villager.sessionId);
      r.resolveAnimator();
      assert.deepStrictEqual([room.state.phase, r.anim.id, room.state.players.has(villager.sessionId)], ["day", villager.sessionId, true]);
      assert.deepStrictEqual(r.phaseVoiceRightsOf(villager.sessionId), { talk: true, hear: true });
      assert.strictEqual(r.inGraveyard(villager.sessionId), false);
    });

    it("comes back in time: still the animator; the players replace him by a majority, once he's away or not", async () => {
      ANIM.gone = 1_500;
      const { room, r, boss, table, views } = await firstDay();
      await boss.leave(true);
      await waitFor(() => views[1].animator.connected === false);
      const back = await colyseus.connectTo(room, { name: "P0", playerId: "device0", spectator: true });
      back.onMessage("*", () => {});
      await waitFor(() => r.anim.id === back.sessionId && r.animHere);
      assert.ok(!r.spectators.has(back.sessionId) && room.state.hostId === back.sessionId);
      await new Promise((res) => setTimeout(res, 1_700));
      assert.strictEqual(r.anim.id, back.sessionId);
      for (const t of table.slice(0, 3)) t.send("anim", { do: "replace" });
      await waitFor(() => r.anim.against.size === 3);
      table[0].send("anim", { do: "replace" }); // (taken back)
      await waitFor(() => r.anim.against.size === 2);
      for (const t of [table[0], table[3]]) t.send("anim", { do: "replace" }); // 4 of 6
      await waitFor(() => r.anim === null);
      assert.ok(r.spectators.has(back.sessionId));
    });

    it("the mayor's election his way: who runs (as many as he allows), their debate, the vote between them or nobody", async () => {
      const room = await colyseus.createRoom<WerewolfState>("werewolf", MIX);
      const r = room as any;
      const clients: any[] = [];
      for (let i = 0; i < 7; i++) clients.push(await colyseus.connectTo(room));
      for (const c of clients) c.onMessage("*", () => {});
      r.beginGame();
      for (const c of clients) c.send("day_vote", { targetId: clients[0].sessionId });
      await waitFor(() => [...room.state.players.values()].every((p) => p.votedFor === clients[0].sessionId));
      r.resolveAnimator();
      const boss = clients[0], table = clients.slice(1), ids = table.map((c) => c.sessionId);
      const anim = (msg: object) => boss.send("anim", msg);
      anim({ do: "seats", seconds: 2 });
      await waitFor(() => r.anim.seats === 2);
      for (const i of [3, 1, 4]) table[i].send("anim", { do: "run" }); // (the third: no room left)
      await waitFor(() => r.anim.candidates.length === 2);
      assert.deepStrictEqual(r.anim.candidates, [ids[3], ids[1]]);
      anim({ do: "seconds", seconds: 0 });
      anim({ do: "speeches" });
      await waitFor(() => r.anim.speaker === ids[3]);
      table[3].send("anim", { do: "pass" });
      await waitFor(() => r.anim.speaker === ids[1]);
      anim({ do: "vote", targetId: ids[0] });
      await waitFor(() => r.anim.voter === ids[0]);
      const vote = async (i: number, msg: object) => {
        await waitFor(() => r.anim.voter === ids[i]);
        table[i].send("anim", msg);
      };
      await vote(0, { do: "confirm", targetId: ids[5] }); // (not running: refused)
      await new Promise((res) => setTimeout(res, 100));
      assert.strictEqual(r.anim.voter, ids[0]);
      await vote(0, { do: "abstain" });
      await vote(1, { do: "confirm", targetId: ids[1] });
      await vote(2, { do: "confirm", targetId: ids[3] });
      await vote(3, { do: "confirm", targetId: ids[3] });
      await vote(4, { do: "confirm", targetId: ids[1] });
      await vote(5, { do: "abstain" });
      await waitFor(() => r.anim.stage === "tie");
      assert.deepStrictEqual([...r.anim.only].sort(), [ids[1], ids[3]].sort());
      anim({ do: "revote" });
      await waitFor(() => r.anim.stage === "talk");
      anim({ do: "vote", targetId: ids[2] });
      for (const i of [2, 3, 4, 5, 0, 1]) await vote(i, { do: "confirm", targetId: ids[3] });
      await waitFor(() => r.anim.stage === "elected");
      assert.strictEqual(room.state.mayorId, ids[3]);
      assert.strictEqual(r.phaseVoiceRightsOf(ids[3]).talk, true); // the new mayor talks…
      assert.strictEqual(room.state.phase, "mayor"); // …until the animator brings the night
      anim({ do: "night" });
      await waitFor(() => room.state.phase === "night");
    });

    it("his day: the mayor's side, a punishment, the night without a vote; after a vote 5 seconds; a tie waits for him", async function () {
      this.timeout(30_000);
      ANIM.after = 300;
      const { room, r, table, anim, views } = await firstDay(7, { ...MIX, raven: true });
      const ids = table.map((c: any) => c.sessionId);
      room.state.mayorId = ids[2];
      anim({ do: "seconds", seconds: 0 });
      anim({ do: "floor_side", on: false });
      await waitFor(() => r.anim.speaker === ids[3]);
      assert.strictEqual(r.anim.order.at(-1), ids[2]); // (the mayor last)
      anim({ do: "punish", targetId: ids[4] });
      anim({ do: "punish", targetId: ids[4] }); // (once a day)
      await waitFor(() => room.state.players.get(ids[4])!.voteBonus === 2);
      await new Promise((res) => setTimeout(res, 100));
      assert.strictEqual(room.state.players.get(ids[4])!.voteBonus, 2);
      assert.deepStrictEqual(r.animView().punished, [ids[4]]); // (his button: take it back)
      anim({ do: "punish", targetId: ids[4], on: false });
      await waitFor(() => room.state.players.get(ids[4])!.voteBonus === 0);
      assert.deepStrictEqual(r.animView().punished, []);
      anim({ do: "punish", targetId: ids[4] }); // (and again)
      await waitFor(() => room.state.players.get(ids[4])!.voteBonus === 2);
      // The raven chooses as the vote begins (not at night).
      const raven = table.find((c: any) => r.powerOf(c.sessionId) === "raven");
      const turn = raven.waitForMessage("mark_turn");
      anim({ do: "vote_side", on: true });
      await turn;
      assert.strictEqual(r.anim.stage, "marks");
      const target = ids.find((id: string) => id !== raven.sessionId && id !== ids[4])!;
      raven.send("mark", { targetId: target });
      await waitFor(() => r.anim.stage === "vote");
      assert.strictEqual(room.state.players.get(target)!.voteBonus, 2);
      assert.strictEqual(r.anim.voter, ids[1]); // (from the mayor's other side)
      anim({ do: "cancel" });
      await waitFor(() => r.anim.stage === "talk");
      anim({ do: "vote", targetId: ids[0] }); // (no raven again: his choice stays)
      await waitFor(() => r.anim.stage === "vote");
      assert.strictEqual(room.state.players.get(target)!.voteBonus, 2);
      // Two get the same votes: he decides.
      const order = [r.anim.voter, ...r.anim.order];
      for (const v of order) {
        await waitFor(() => r.anim.voter === v || r.anim.stage !== "vote");
        if (r.anim.stage !== "vote") break;
        r.anim.abstain(v); // (nobody votes: the punished and the raven's mark tie at 2)
      }
      await waitFor(() => r.anim.stage === "tie");
      assert.deepStrictEqual([...r.anim.only].sort(), [ids[4], target].sort());
      anim({ do: "night" }); // nobody out
      await waitFor(() => room.state.phase === "night");
      assert.strictEqual([...room.state.players.values()].filter((p) => !p.alive).length, 0);
      // The next day: a vote that puts someone out; the night by itself a moment later.
      r.startDay();
      await waitFor(() => views[1]?.phase === "day" && r.anim.stage === "talk");
      assert.deepStrictEqual([...r.anim.open], [ids[2]]); // the mayor's mic opens with the day
      anim({ do: "vote", targetId: ids[0] });
      await waitFor(() => r.anim.stage === "marks"); // (a new day: the raven again)
      raven.send("mark", { targetId: ids.find((id: string) => id !== raven.sessionId) });
      await waitFor(() => r.anim.stage === "vote");
      for (let i = 0; i < 12; i++) {
        if (r.anim.stage === "defence") r.anim.pass(r.anim.defender); // (3 votes: his defence, then on)
        else if (r.anim.voter) r.anim.confirm(r.anim.voter, ids[5]);
        else break;
      }
      // (ids[5]'s card is dealt at random: the last wolf ends the game, a hunter shoots first)
      await waitFor(() => r.anim.stage === "after" || room.state.phase !== "day", 3_000);
      await waitFor(() => ["night", "gameover", "hunter"].includes(room.state.phase), 8_000);
    });

    it("support: who the animator is; another one elected at once", async () => {
      const { room, r, boss, table } = await firstDay();
      assert.strictEqual(room.metadata.animator, "P0");
      assert.strictEqual(r.animatorId(), boss.sessionId);
      r.members.set(boss.sessionId, "uid-boss"); // (an account's: test clients have none)
      for (const [i, t] of table.entries()) r.members.set(t.sessionId, `uid-${i}`);
      const people = roomPeople(room.roomId).people as any[];
      assert.ok(people.length === 0 || people.every((p) => p.animator === false)); // (test clients: no accounts)
      await moderate(room.roomId, "animator");
      assert.strictEqual(r.anim, null);
      assert.ok(r.publicLog.some((e: any) => e.type === "animator_removed"));
      assert.strictEqual(room.metadata.animator, "-");
      assert.ok(r.spectators.has(boss.sessionId));
      await assert.rejects(moderate(room.roomId, "animator"), /no animator/);
    });

    it("a player who leaves in the middle of his turn loses it; a game without the setting is as it was", async () => {
      const { r, table, anim } = await firstDay();
      anim({ do: "vote", targetId: table[0].sessionId });
      await waitFor(() => r.anim.voter === table[0].sessionId);
      await table[0].leave(true);
      await waitFor(() => r.anim === null || r.anim.voter === table[1].sessionId || r.state.phase === "gameover");
      assert.strictEqual(r.anim.voter, table[1].sessionId);
      const plain = await colyseus.createRoom<WerewolfState>("werewolf", ONE_OF_EACH);
      assert.strictEqual((plain as any).animView(), null);
      const chat = await colyseus.createRoom<WerewolfState>("werewolf", { ...MIX, chat: true });
      assert.strictEqual((chat as any).animMode, false); // (nobody speaks in a chat room)
    });
  });

  describe("the purple wolf and the kidnapper wolf", () => {
    const MIX = { seer: false, protector: false, roundSeconds: 10, wolves: 1, villagers: 2, witch: true, purplewolf: true, kidnapper: true, mayor: false };

    it("the purple wolf gives his heart on night 1; the vote shows his card and he lives; a poison can't; his keeper's death can", async function () {
      this.timeout(40_000);
      const { room, byRole, clients } = await startGame(MIX, 6);
      const r = room as any;
      const purple = byRole("purplewolf");
      const keeper = clients.find((c: any) => c !== purple && r.roles.get(c.sessionId) === "villager");
      await waitFor(() => room.state.nightStep === "purple_wolf", 20_000);
      const told = purple.waitForMessage("role_assigned");
      purple.send("heart", { targetId: keeper.sessionId });
      assert.strictEqual(((await told) as any).heart, keeper.sessionId);
      assert.notStrictEqual(room.state.nightStep, "purple_wolf");
      // The village votes him out: his card is shown, he lives.
      r.completeVote(purple.sessionId, [purple.sessionId], "vote");
      assert.deepStrictEqual(
        [room.state.players.get(purple.sessionId)!.alive, room.state.players.get(purple.sessionId)!.revealedRole],
        [true, "purplewolf"],
      );
      assert.ok(r.publicLog.some((e: any) => e.type === "purple_saved"));
      r.kill(purple.sessionId, "witch"); // a village power: nothing
      assert.strictEqual(room.state.players.get(purple.sessionId)!.alive, true);
      r.kill(keeper.sessionId, "wolves"); // his keeper dies: so does he
      assert.strictEqual(room.state.players.get(purple.sessionId)!.alive, false);
    });

    it("the purple wolf: his keeper leaving (or put out) makes him a wolf like the others; the last two, his keeper killed: the wolves win", async function () {
      this.timeout(40_000);
      const { room, byRole, clients } = await startGame(MIX, 6);
      const r = room as any;
      const purple = byRole("purplewolf");
      const keeper = clients.find((c: any) => c !== purple && r.roles.get(c.sessionId) === "villager");
      r.giveHeart(purple.sessionId, keeper.sessionId);
      r.kill(keeper.sessionId, "quit"); // left the game: he lives, his heart his own again
      assert.deepStrictEqual([r.isAlive(purple.sessionId), r.hearts.has(purple.sessionId)], [true, false]);
      assert.ok(r.privateLogs.get(purple.sessionId).some((e: any) => e.type === "heart_free"));
      // The same when the animator puts his keeper out.
      const keeper3 = clients.find((c: any) => c !== purple && c !== keeper && r.roles.get(c.sessionId) === "villager");
      r.giveHeart(purple.sessionId, keeper3.sessionId);
      r.kill(keeper3.sessionId, "animator");
      assert.deepStrictEqual([r.isAlive(purple.sessionId), r.hearts.has(purple.sessionId)], [true, false]);
      r.completeVote(purple.sessionId, [purple.sessionId], "vote"); // the vote kills him now
      assert.strictEqual(r.isAlive(purple.sessionId), false);
      // Another game: only the purple wolf and his keeper left, the keeper killed by night.
      const next = await startGame(MIX, 6);
      const r2 = next.room as any;
      const purple2 = next.byRole("purplewolf");
      const keeper2 = next.clients.find((c: any) => c !== purple2 && r2.roles.get(c.sessionId) === "villager");
      r2.giveHeart(purple2.sessionId, keeper2.sessionId);
      for (const c of next.clients) if (c !== purple2 && c !== keeper2) r2.kill(c.sessionId, "wolves");
      r2.kill(keeper2.sessionId, "wolves");
      assert.strictEqual(r2.isAlive(purple2.sessionId), true); // (the village died first)
      assert.strictEqual(r2.endGameIfOver(), true);
      assert.strictEqual(next.room.state.winner, "werewolves");
    });

    it("the kidnapper wolf: once a game, the night he likes; the mayor hears; switch, the other dies; no switch, the kidnapped; no mayor: the kidnapped", async function () {
      this.timeout(40_000);
      const { room, byRole, clients } = await startGame(MIX, 7);
      const r = room as any;
      const kidnapper = byRole("kidnapper");
      const others = clients.filter((c: any) => c !== kidnapper).map((c: any) => c.sessionId);
      const [mayor, a, b, a2, b2] = others;
      room.state.mayorId = mayor;
      // The night stops after his step (with the witch dead it would go on by itself and settle the kidnapping first).
      r.startWitchSeerStep = (): void => void (room.state.nightStep = "");
      const kidnap = async (x: string, y: string) => {
        r.kidnapsUsed.clear(); // (each case: as if a new game's)
        r.state.phase = "night";
        r.startKidnapperStep();
        await waitFor(() => room.state.nightStep === "kidnapper");
        kidnapper.send("kidnap", { a: x, b: y });
        await waitFor(() => room.state.nightStep !== "kidnapper");
        r.phaseTimer?.clear();
      };
      // Not tonight: he passes, and keeps it.
      r.state.phase = "night";
      r.startKidnapperStep();
      await waitFor(() => room.state.nightStep === "kidnapper");
      kidnapper.send("power_pass");
      await waitFor(() => room.state.nightStep !== "kidnapper");
      r.phaseTimer?.clear();
      assert.deepStrictEqual([r.kidnaps, r.kidnapsUsed.has(kidnapper.sessionId)], [[], false]);
      await kidnap(a, b);
      // Used: his step never comes again.
      r.startKidnapperStep();
      assert.notStrictEqual(room.state.nightStep, "kidnapper");
      const asked = clients.find((c: any) => c.sessionId === mayor).waitForMessage("kidnap_ask");
      r.tellKidnaps();
      assert.deepStrictEqual(((await asked) as any).kidnaps, [{ a, b }]);
      assert.ok(r.privateLogs.get(mayor).some((e: any) => e.type === "kidnap_told"));
      room.state.phase = "day";
      clients.find((c: any) => c.sessionId === mayor).send("kidnap_switch", { on: true });
      await waitFor(() => r.kidnapSwitch === true);
      r.completeVote(null, [], "vote");
      assert.deepStrictEqual([r.isAlive(a), r.isAlive(b)], [true, false]); // switched: the other dies
      r.phaseTimer?.clear();
      // No switch: the kidnapped.
      await kidnap(a2, b2);
      r.tellKidnaps();
      r.completeVote(null, [], "vote");
      assert.deepStrictEqual([r.isAlive(a2), r.isAlive(b2)], [false, true]);
      r.phaseTimer?.clear();
      // No mayor: nobody switches.
      room.state.mayorId = "";
      await kidnap(a, b2);
      r.tellKidnaps();
      r.kidnapSwitch = true; // (nobody may ask it: it doesn't count)
      r.completeVote(null, [], "vote");
      assert.deepStrictEqual([r.isAlive(a), r.isAlive(b2)], [false, true]);
    });

    it("room settings: the pack knows the wild child; the seer sees only the side (a loner as a villager)", async function () {
      this.timeout(40_000);
      const mix = { witch: false, protector: false, roundSeconds: 10, wolves: 1, villagers: 0, seer: true, wildchild: true, whitewolf: true, mayor: false, wildKnown: true, seerTeam: true };
      const room = await colyseus.createRoom<WerewolfState>("werewolf", mix);
      const clients: any[] = [];
      for (let i = 0; i < 4; i++) clients.push(await colyseus.connectTo(room));
      const told = clients.map((c) => c.waitForMessage("role_assigned", STEP));
      clients[0].send("start_game");
      const roles = (await Promise.all(told)).map((m: any) => m);
      const r = room as any;
      const wolfAt = roles.findIndex((m: any) => m.role === "werewolf");
      const wild = clients[roles.findIndex((m: any) => m.role === "wildchild")].sessionId;
      assert.deepStrictEqual(roles[wolfAt].wildChildren, [wild]);
      assert.strictEqual(roles[roles.findIndex((m: any) => m.role === "seer")].wildChildren, undefined);
      const seer = clients[roles.findIndex((m: any) => m.role === "seer")];
      const white = clients[roles.findIndex((m: any) => m.role === "whitewolf")].sessionId;
      const wolf = clients[wolfAt].sessionId;
      for (const [target, side] of [[white, "villager"], [wolf, "werewolf"]] as [string, string][]) {
        r.state.phase = "night";
        r.state.nightStep = "witch_seer";
        r.awake.add(seer.sessionId);
        const seen = seer.waitForMessage("seer_result");
        seer.send("seer_peek", { targetId: target });
        const result: any = await seen;
        assert.deepStrictEqual([result.role, result.side], [side, true]);
      }
    });
  });

  it("support in a Werewolf room: a muted player's line goes nowhere, support's goes to everyone", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const a = await colyseus.connectTo(room), b = await colyseus.connectTo(room);
    const heard: any[] = [], errors: any[] = [];
    for (const c of [a, b]) c.onMessage("chat", (l: any) => heard.push(l));
    b.onMessage("error", (e: any) => errors.push(e.code));
    b.onMessage("admin_notice", () => {});
    await waitFor(() => room.clients.length === 2);
    (room.clients as any[]).forEach((c, i) => (c.auth = { account: { uid: `u${i}`, name: `P${i}`, avatar: 0, frame: 0 } }));
    await moderate(room.roomId, "mute", "u1");
    b.send("chat", { text: "can't" });
    await waitFor(() => errors.includes("admin_muted"));
    await moderate(room.roomId, "say", "", "Be kind");
    await waitFor(() => heard.length === 2);
    assert.deepStrictEqual(heard.map((l) => [l.from, l.text]), [["admin", "Be kind"], ["admin", "Be kind"]]);
    assert.deepStrictEqual(chatLines(room.roomId).map((l) => l.text), ["Be kind"]);
  });

  it("drops villagers first when fewer players join than the mix plans", async () => {
    const { room, roles } = await startGame({ maxPlayers: 8, wolves: 2, villagers: 3 });
    assert.strictEqual(room.state.maxPlayers, 8);
    assert.deepStrictEqual([...roles].sort(), ["protector", "seer", "werewolf", "werewolf", "witch"]);
  });

  it("only lets the host change settings, and validates them", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const host = await colyseus.connectTo(room);
    const guest = await colyseus.connectTo(room);
    guest.send("settings", { maxPlayers: 12 });
    host.send("settings", { roundSeconds: 1200 }); // 20 minutes, the longest day
    await waitFor(() => room.state.roundSeconds === 1200);
    host.send("settings", { roundSeconds: 1230, maxPlayers: 8 }); // past it: not taken
    await waitFor(() => room.state.maxPlayers === 8);
    assert.strictEqual(room.state.roundSeconds, 1200);
    host.send("settings", { roundSeconds: 90, maxPlayers: 99, roomType: "friends", witch: false });
    await waitFor(() => room.state.roundSeconds === 90);
    assert.notStrictEqual(room.state.maxPlayers, 12); // the guest's change was ignored
    assert.strictEqual(room.state.maxPlayers, 20); // clamped
    assert.strictEqual(room.state.roomType, "friends");
    assert.strictEqual(room.state.witch, false);
    host.send("settings", { roundSeconds: 45, stepSeconds: 30 }); // 45: not a 10s/30s-step value
    await waitFor(() => room.state.stepSeconds === 30);
    assert.strictEqual(room.state.roundSeconds, 90);
    host.send("settings", { stepSeconds: 70 }); // over a minute
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(room.state.stepSeconds, 30);

    // The narrator is off unless the host turns him on. Picking his own role is a VIP Pro's (a plain VIP's isn't).
    const r = room as any;
    assert.strictEqual(room.state.narrator, false);
    r.vips.add(host.sessionId);
    host.send("settings", { narrator: true, testRole: "seer" });
    await waitFor(() => room.state.narrator === true);
    assert.strictEqual(r.rolePicks.size, 0);
    r.vipPros.add(host.sessionId);
    host.send("settings", { testRole: "seer" });
    await waitFor(() => r.rolePicks.get(host.sessionId) === "seer");
    host.send("transfer_host", { targetId: guest.sessionId }); // still his once he isn't the host
    await waitFor(() => room.state.hostId === guest.sessionId);
    assert.strictEqual(r.rolePicks.get(host.sessionId), "seer");
  });

  it("counts down 10s before starting; the host can cancel; joining is closed meanwhile", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", ONE_OF_EACH);
    const clients: any[] = [];
    for (let i = 0; i < 4; i++) clients.push(await colyseus.connectTo(room));

    clients[0].send("start_game");
    await waitFor(() => room.state.phase === "starting");
    assert.ok(room.state.phaseEndsAt > Date.now() + 8_000);
    await assert.rejects(colyseus.connectTo(room), /started/);

    const cancelled = clients[1].waitForMessage("event");
    clients[0].send("cancel_start");
    await waitFor(() => room.state.phase === "lobby");
    assert.strictEqual(((await cancelled) as any).type, "start_cancelled");
  });

  it("keeps the event log on the server: waiting-room lines, host change, and a full log for newcomers", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const host = await colyseus.connectTo(room, { name: "Aya" });
    const other = await colyseus.connectTo(room, { name: "Bilal" });
    await host.leave();
    await waitFor(() => room.state.hostId === other.sessionId);

    // (Newcomers get this list in their join handshake — before a test could listen, so read it from the room.)
    const log: any[] = (room as any).publicLog;
    assert.deepStrictEqual(
      log.map((e) => [e.type, e.name]),
      [["created", "Aya"], ["joined", "Bilal"], ["left", "Aya"], ["new_host", "Bilal"]],
    );
  });

  it("kicks and bans a player until the host changes", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const host = await colyseus.connectTo(room, { playerId: "host-device" });
    const other = await colyseus.connectTo(room, { playerId: "other-device" });
    const guest = await colyseus.connectTo(room, { playerId: "guest-device" });

    const kicked = guest.waitForMessage("kicked");
    host.send("kick", { targetId: guest.sessionId });
    await kicked;
    await waitFor(() => !room.state.players.has(guest.sessionId));
    await assert.rejects(colyseus.connectTo(room, { playerId: "guest-device" }), /banned/);

    await host.leave(); // "other" becomes host → bans are lifted
    await waitFor(() => room.state.hostId === other.sessionId);
    const back = await colyseus.connectTo(room, { playerId: "guest-device" });
    assert.ok(room.state.players.has(back.sessionId));
  });

  it("lets spectators watch a running game without taking a seat", async () => {
    const { room } = await startGame();
    await assert.rejects(colyseus.connectTo(room, { playerId: "late" }), /started/);
    const watcher = await colyseus.connectTo(room, { spectator: true, playerId: "watcher" });
    await waitFor(() => room.state.spectators === 1);
    assert.strictEqual(room.state.players.size, 5);
    assert.ok(!room.state.players.has(watcher.sessionId));
  });

  it("kills a player who quits mid-game, but holds a dropped player's seat", async () => {
    const { room, clients } = await startGame();
    const [quitter, dropper] = [clients[1], clients[2]];

    const gone = clients[0].waitForMessage("player_gone");
    const reveal = clients[0].waitForMessage("death_reveal");
    await quitter.leave(true); // on purpose
    assert.strictEqual((await reveal).cause, "quit");
    const g: any = await gone;
    assert.strictEqual(g.id, quitter.sessionId);
    assert.strictEqual(g.reason, "quit");
    assert.strictEqual(room.state.players.get(quitter.sessionId)?.alive, false);

    dropper.reconnection.enabled = false; // like a killed app: the JS SDK would otherwise reconnect by itself
    await dropper.leave(false); // network drop / app killed
    await waitFor(() => room.state.players.get(dropper.sessionId)?.connected === false);
    assert.strictEqual(room.state.players.get(dropper.sessionId)?.alive, true); // seat held for 10 minutes
  });

  it("holds the seat again when a reconnect's connection dies before the app confirms it, with the same token", async () => {
    const { room, clients } = await startGame();
    const r = room as any;
    const c = clients[2], id = c.sessionId, token = c.reconnectionToken;
    c.reconnection.enabled = false;
    await c.leave(false);
    await waitFor(() => room.state.players.get(id)?.connected === false);

    // Back after a while, but the network dies again right as the server answers (before the app's ack).
    const onReconnect = r.onReconnect;
    r.onReconnect = function (client: any) {
      onReconnect.call(this, client);
      setImmediate(() => client.ref.terminate());
    };
    const back = await colyseus.sdk.reconnect(token);
    back.reconnection.enabled = false;
    r.onReconnect = onReconnect;
    await waitFor(() => room.state.players.get(id)?.connected === false);
    await new Promise((res) => setTimeout(res, 200));
    assert.strictEqual(room.state.players.get(id)?.alive, true); // not dead "after 20 minutes" on the spot

    // The token the app has (whether or not that answer reached it) still gets it back to its seat.
    const again = await colyseus.sdk.reconnect(token);
    assert.strictEqual(again.sessionId, id);
    await waitFor(() => room.state.players.get(id)?.connected === true);
    assert.strictEqual(again.reconnectionToken, token);
  });

  it("closes by itself a minute after every player's app is gone, with no winner; not while one is still here", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const clients: any[] = [];
    for (let i = 0; i < 2; i++) clients.push(await colyseus.connectTo(room));
    const r = room as any;
    const drop = async (c: any) => {
      c.reconnection.enabled = false; // like a killed app
      await c.leave(false);
      await waitFor(() => room.state.players.get(c.sessionId)?.connected === false);
    };
    await drop(clients[0]);
    assert.strictEqual(r.abandon.timer, null); // one player is still here
    await drop(clients[1]);
    assert.notStrictEqual(r.abandon.timer, null); // nobody: the minute starts
    r.abandon.end(); // …and it's up
    assert.strictEqual(room.state.phase, "gameover");
    assert.strictEqual(room.state.winner, "none");
  });

  it("gives VIP Pro players the roles they picked, the host or not; a VIP his Master card's, once a day", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", ONE_OF_EACH);
    const clients: any[] = [];
    for (let i = 0; i < 5; i++) clients.push(await colyseus.connectTo(room));
    const r = room as any;
    const [host, pro, vip, spent] = clients;
    for (const c of [host, pro]) r.vipPros.add(c.sessionId); // (their accounts' flags, read when they join)
    for (const c of [vip, spent]) r.vips.add(c.sessionId);
    r.roleCards.add(vip.sessionId); // his Master card isn't played today; the other VIP's is
    host.send("settings", { testRole: "witch" }); // the host, from the room's settings
    pro.send("pick_role", { role: "seer" }); // another player, from his own
    vip.send("pick_role", { role: "protector" }); // with his Master card
    spent.send("pick_role", { role: "werewolf" }); // nothing: his card is spent
    await waitFor(() => r.rolePicks.size === 3);
    const dealt = Promise.all([host, pro, vip].map((c) => c.waitForMessage("role_assigned", STEP)));
    host.send("start_game");
    assert.deepStrictEqual((await dealt).map((m: any) => m.role), ["witch", "seer", "protector"]);
    assert.strictEqual(r.roleCards.has(vip.sessionId), false); // played: spent for today
  });

  it("the same role picked: a VIP Pro before a VIP; two of the same rank, both random and nothing spent", async () => {
    const deal = async (picks: [string, boolean, string][]) => { // [name, VIP Pro (else a VIP with his card), role]
      const room = await colyseus.createRoom<WerewolfState>("werewolf", ONE_OF_EACH);
      const r = room as any;
      const clients: any[] = [];
      for (let i = 0; i < 5; i++) clients.push(await colyseus.connectTo(room));
      const by = new Map(picks.map(([name], i) => [name, clients[i + 1]])); // (the host, clients[0], picks nothing)
      for (const [name, pro, role] of picks) {
        const c = by.get(name);
        if (pro) r.vipPros.add(c.sessionId);
        else r.roleCards.add(c.sessionId);
        c.send("pick_role", { role });
      }
      await waitFor(() => r.rolePicks.size === picks.length);
      const dealt = Promise.all(clients.map((c) => c.waitForMessage("role_assigned", STEP)));
      clients[0].send("start_game");
      const roles = (await dealt).map((m: any) => m.role);
      const roleOf = (name: string) => roles[clients.indexOf(by.get(name))];
      const cardKept = (name: string) => r.roleCards.has(by.get(name).sessionId);
      return { roleOf, cardKept };
    };
    // Two VIP Pros on the seer: neither; the VIP who picked it too gets it. Two VIPs on the witch: neither, cards kept.
    const one = await deal([["proA", true, "seer"], ["proB", true, "seer"], ["vip", false, "seer"], ["vipA", false, "protector"]]);
    assert.deepStrictEqual([one.roleOf("vip"), one.cardKept("vip")], ["seer", false]);
    assert.notStrictEqual(one.roleOf("proA"), "seer");
    assert.notStrictEqual(one.roleOf("proB"), "seer");
    assert.strictEqual(one.roleOf("vipA"), "protector"); // (alone on it)
    const two = await deal([["vipA", false, "witch"], ["vipB", false, "witch"], ["pro", true, "protector"], ["vip", false, "protector"]]);
    assert.deepStrictEqual([two.cardKept("vipA"), two.cardKept("vipB")], [true, true]);
    assert.strictEqual(two.roleOf("pro"), "protector"); // the VIP Pro first…
    assert.notStrictEqual(two.roleOf("vip"), "protector");
    assert.strictEqual(two.cardKept("vip"), true); // …and the VIP keeps his card
  });

  it("support's ban mid-game: the player dies on the spot, removed by support, and is put out", async () => {
    const { room, clients } = await startGame();
    const r = room as any;
    const banned = clients[1];
    r.members.set(banned.sessionId, "uid-banned"); // (an account's: test clients have none)
    const gone = clients[0].waitForMessage("player_gone", STEP);
    r.removeBanned("uid-banned");
    const event: any = await gone;
    assert.deepStrictEqual([event.id, event.reason], [banned.sessionId, "banned"]);
    assert.strictEqual(room.state.players.get(banned.sessionId)?.alive, false);
  });

  it("plays a night: protector → wolves → witch sees the victim and revives it", async function () {
    this.timeout(30_000);
    const { room, byRole } = await startGame({ ...ONE_OF_EACH, narrator: true });
    const wolf = byRole("werewolf"), witch = byRole("witch"), seer = byRole("seer");
    const villager = byRole("villager"), protector = byRole("protector");

    protector.send("protect", { targetId: protector.sessionId });
    await waitFor(() => room.state.nightStep === "wolves");

    const witchTurn = witch.waitForMessage("witch_turn", STEP);
    wolf.send("wolf_target", { targetId: villager.sessionId });
    // Every wolf has voted: the pack's time drops to 5 seconds.
    await waitFor(() => room.state.phaseEndsAt - Date.now() <= 5_000);
    assert.strictEqual(room.state.nightStep, "wolves");
    // Nobody kills on the first night: she can only revive.
    assert.deepStrictEqual(await witchTurn, { victim: villager.sessionId, victims: [villager.sessionId], canPoison: false });
    witch.send("witch_poison", { targetId: seer.sessionId });
    assert.strictEqual(room.state.nightStep, "witch_seer");
    assert.strictEqual(room.state.nightRoles, "witch,seer");

    const peek = seer.waitForMessage("seer_result");
    seer.send("seer_peek", { targetId: wolf.sessionId });
    assert.strictEqual((await peek).role, "werewolf");

    const night = villager.waitForMessage("night_result");
    witch.send("witch_revive");
    witch.send("witch_pass");
    assert.deepStrictEqual(await night, { deaths: [], saved: true });
    assert.strictEqual(room.state.phase, "day"); // first night over: the mayor was elected before it
    assert.ok([...room.state.players.values()].every((p) => p.alive)); // her poison stayed in its vial
    assert.strictEqual((room as any).potions.get(witch.sessionId).poison, true);
    // The narrator told of the save, under the day's title.
    const types = ((room as any).publicLog as any[]).map((e) => e.type);
    const dawn = types.indexOf("day");
    assert.deepStrictEqual(types.slice(dawn, dawn + 3), ["day", "village_wakes", "witch_saved"]);
  });

  it("reveals each night death with its cause: the wolves' victim first, then the witch's poison", async function () {
    this.timeout(30_000);
    const { room, byRole } = await startGame();
    const wolf = byRole("werewolf"), witch = byRole("witch"), seer = byRole("seer");
    const villager = byRole("villager"), protector = byRole("protector");
    room.state.dayNumber = 2; // (not the first night: nobody kills on that one)

    protector.send("protect", { targetId: protector.sessionId });
    await waitFor(() => room.state.nightStep === "wolves");
    const witchTurn = witch.waitForMessage("witch_turn", STEP);
    wolf.send("wolf_target", { targetId: villager.sessionId });
    assert.strictEqual((await witchTurn).canPoison, true);

    const reveals: any[] = [];
    seer.onMessage("death_reveal", (d: any) => reveals.push(d));
    seer.send("seer_peek", { targetId: wolf.sessionId });
    witch.send("witch_poison", { targetId: seer.sessionId });
    witch.send("witch_pass");
    await waitFor(() => reveals.length === 2);
    const nameOf = (c: typeof seer) => room.state.players.get(c.sessionId)!.name;
    assert.deepStrictEqual(reveals, [
      { id: villager.sessionId, name: nameOf(villager), role: "villager", cause: "wolves", shooter: false, infected: false },
      { id: seer.sessionId, name: nameOf(seer), role: "seer", cause: "witch", shooter: false, infected: false },
    ]);
  });

  for (const narrator of [false, true]) {
    it(`hides the revive when the wolves attack the protected player; the narrator ${narrator ? "tells" : "is off: a secret"}`, async function () {
      this.timeout(30_000);
      const { room, byRole } = await startGame({ ...ONE_OF_EACH, narrator });
      const wolf = byRole("werewolf"), witch = byRole("witch"), villager = byRole("villager");

      byRole("protector").send("protect", { targetId: villager.sessionId });
      const witchTurn = witch.waitForMessage("witch_turn", STEP);
      await new Promise((r) => setTimeout(r, 50));
      wolf.send("wolf_target", { targetId: villager.sessionId });
      assert.deepStrictEqual(await witchTurn, { victim: null, victims: [], canPoison: false });

      byRole("seer").send("seer_peek", { targetId: wolf.sessionId });
      witch.send("witch_pass");
      await waitFor(() => room.state.phase === "day", STEP);
      const told = ((room as any).publicLog as any[]).filter((e) => e.type === "narrator").map((e) => e.what);
      assert.deepStrictEqual(told, narrator ? ["protected"] : []); // which kind of attack failed, never on whom
    });
  }

  it("lets wolves vote each other: the most-voted dies even if he's a wolf", async function () {
    this.timeout(30_000);
    const { room, clients, roles } = await startGame({ ...ONE_OF_EACH, wolves: 2, villagers: 0, protector: false });
    const [wolfA, wolfB] = clients.filter((_, i) => roles[i] === "werewolf");

    await waitFor(() => room.state.nightStep === "wolves");
    const seen = wolfB.waitForMessage("wolf_votes");
    wolfA.send("wolf_target", { targetId: wolfA.sessionId });
    assert.deepStrictEqual(await seen, { [wolfA.sessionId]: wolfA.sessionId }); // packmates see each vote
    wolfB.send("wolf_target", { targetId: wolfA.sessionId });

    const night = wolfB.waitForMessage("night_result", STEP + 12_000);
    await waitFor(() => room.state.nightStep === "witch_seer", STEP);
    for (const c of clients) {
      if (roles[clients.indexOf(c)] === "seer") c.send("seer_peek", { targetId: wolfB.sessionId });
      if (roles[clients.indexOf(c)] === "witch") c.send("witch_pass");
    }
    assert.deepStrictEqual((await night).deaths, [wolfA.sessionId]);
  });

  it("elects a mayor whose exclusion vote counts twice", async function () {
    this.timeout(45_000);
    const { room, byRole } = await startGame(ONE_OF_EACH, 5, (roles) => roles.indexOf("villager"));
    const [wolf, witch, seer] = [byRole("werewolf"), byRole("witch"), byRole("seer")];
    const [villager, protector] = [byRole("villager"), byRole("protector")];
    assert.strictEqual(room.state.mayorId, villager.sessionId); // elected before the first night

    // A quick night where nobody dies.
    protector.send("protect", { targetId: villager.sessionId });
    await waitFor(() => room.state.nightStep === "wolves");
    wolf.send("wolf_target", { targetId: villager.sessionId });
    await waitFor(() => room.state.nightStep === "witch_seer", STEP);
    seer.send("seer_peek", { targetId: wolf.sessionId });
    witch.send("witch_pass");

    await waitFor(() => room.state.phase === "day", STEP);
    const result = villager.waitForMessage("vote_result", STEP); // counted when the day ends
    villager.send("day_vote", { targetId: wolf.sessionId }); // mayor: 2 votes
    seer.send("day_vote", { targetId: witch.sessionId });
    witch.send("day_vote", { targetId: protector.sessionId });
    protector.send("day_vote", { targetId: seer.sessionId });
    wolf.send("day_vote", { targetId: wolf.sessionId }); // voting for yourself is allowed
    const r: any = await result;
    assert.strictEqual(r.excluded, wolf.sessionId);
    assert.strictEqual(r.votes, 3); // mayor ×2 + the wolf himself
    assert.strictEqual(r.day, 1);
    assert.strictEqual(r.mayorId, villager.sessionId);
    assert.strictEqual(r.ballots[seer.sessionId], witch.sessionId); // every ballot is kept for the history…
    assert.strictEqual(r.ballots[villager.sessionId], wolf.sessionId); // …those against whoever went out too
    assert.strictEqual(r.ballots[wolf.sessionId], wolf.sessionId);
    assert.deepStrictEqual((room as any).voteHistory.at(-1).ballots, r.ballots);
    assert.strictEqual(room.state.winner, "villagers");
    assert.ok(room.state.phaseEndsAt > Date.now() + 50_000); // the room closes a minute after the game

    // What someone arriving now gets: the whole game's log, lobby lines excluded.
    const types = ((room as any).publicLog as any[]).map((e) => e.type);
    assert.deepStrictEqual(types.slice(0, 3), ["mayor_election", "mayor", "night"]);
    assert.ok(types.includes("vote_result"));
    assert.strictEqual(types.at(-1), "game_over");
    assert.ok(!types.includes("your_role")); // private lines stay private
  });

  it("never lets the protector protect the same player two nights in a row", async function () {
    this.timeout(180_000);
    const { room, clients, roles, byRole } = await startGame({ ...ONE_OF_EACH, witch: false, villagers: 2 });
    const [protector, seer, wolf] = [byRole("protector"), byRole("seer"), byRole("werewolf")];
    const [villagerA, villagerB] = clients.filter((_, i) => roles[i] === "villager");

    // A night where the wolf attacks exactly the protected player: nobody dies.
    const quietNight = async (target: any) => {
      await waitFor(() => room.state.nightStep === "protector", 60_000);
      protector.send("protect", { targetId: target.sessionId });
      await waitFor(() => room.state.nightStep === "wolves");
      wolf.send("wolf_target", { targetId: target.sessionId });
      await waitFor(() => room.state.nightStep === "witch_seer", STEP);
      seer.send("seer_peek", { targetId: wolf.sessionId });
    };
    // A day where nobody votes (a tie would add 30 seconds to break it): nobody goes out.
    const quietDay = async () => {
      await waitFor(() => room.state.phase === "day", 60_000);
      await waitFor(() => room.state.phase === "night", STEP);
    };

    await quietNight(protector); // night 1: himself
    await quietDay();
    await quietNight(villagerA); // night 2: someone else
    await quietDay();

    await waitFor(() => room.state.nightStep === "protector", 60_000); // night 3: villager A again → refused
    const refused = protector.waitForMessage("error");
    protector.send("protect", { targetId: villagerA.sessionId });
    assert.deepStrictEqual(await refused, { code: "same_protect" });
    assert.strictEqual(room.state.nightStep, "protector");
  });

  it("lets a dead mayor name his successor", async function () {
    this.timeout(90_000);
    const mix = { ...ONE_OF_EACH, villagers: 2, protector: false };
    const { room, clients, roles, byRole } = await startGame(mix, 5, (roles) => roles.indexOf("villager"));
    const wolf = byRole("werewolf"), witch = byRole("witch"), seer = byRole("seer");
    const [mayor, heir] = clients.filter((_, i) => roles[i] === "villager");
    assert.strictEqual(room.state.mayorId, mayor.sessionId);

    // Quiet night (no protector in this mix): the witch revives the wolves' victim.
    await waitFor(() => room.state.nightStep === "wolves");
    wolf.send("wolf_target", { targetId: mayor.sessionId });
    await waitFor(() => room.state.nightStep === "witch_seer", STEP);
    seer.send("seer_peek", { targetId: wolf.sessionId });
    witch.send("witch_revive");
    witch.send("witch_pass");

    await waitFor(() => room.state.phase === "day", STEP);
    for (const c of clients) c.send("day_vote", { targetId: mayor.sessionId }); // the village votes its mayor out
    await waitFor(() => room.state.phase === "reveal", STEP); // the day ends, his card reveal plays first…
    await waitFor(() => room.state.phase === "succession", 6_000); // …then his 10s to name a successor
    assert.strictEqual(room.state.successionFrom, mayor.sessionId);

    const handover = heir.waitForMessage("mayor_result");
    mayor.send("mayor_successor", { targetId: heir.sessionId });
    assert.deepStrictEqual(await handover, { mayorId: heir.sessionId, successor: true });
    assert.strictEqual(room.state.mayorId, heir.sessionId);
    assert.strictEqual(room.state.phase, "night");
  });

  const NO_SPECIALS = { seer: false, witch: false, protector: false, roundSeconds: 10 };

  it("springs the wild hunter's trap on the wolf who attacks the trapped player; the detective compares teams", async function () {
    this.timeout(45_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, wildhunter: true, hunter: true, detective: true };
    const { room, byRole } = await startGame(mix);
    const [wolf, villager, detective] = [byRole("werewolf"), byRole("villager"), byRole("detective")];

    assert.strictEqual(room.state.nightStep, "wild_hunter"); // night 1: he wakes first
    byRole("wildhunter").send("trap", { targetId: villager.sessionId });
    await waitFor(() => room.state.nightStep === "wolves");
    wolf.send("wolf_target", { targetId: villager.sessionId });

    await waitFor(() => room.state.nightStep === "witch_seer", STEP);
    const checked = detective.waitForMessage("detective_result");
    detective.send("detective_check", { a: villager.sessionId, b: wolf.sessionId });
    assert.deepStrictEqual(await checked, { a: villager.sessionId, b: wolf.sessionId, same: false });
    // Checked players are never checked again; he only wakes while two unchecked players (not him) live.
    const r = room as any;
    const done = r.checkedBy(detective.sessionId);
    assert.ok(done.has(villager.sessionId) && done.has(wolf.sessionId));
    assert.strictEqual(r.canInvestigate(detective.sessionId), true); // wild hunter + hunter left
    r.detectiveKnown.get(detective.sessionId).push({ a: byRole("hunter").sessionId, b: wolf.sessionId, same: false });
    assert.strictEqual(r.canInvestigate(detective.sessionId), false);

    await waitFor(() => room.state.phase === "gameover"); // the only wolf is dead
    assert.strictEqual(room.state.players.get(wolf.sessionId)!.alive, false);
    assert.strictEqual(room.state.players.get(villager.sessionId)!.alive, true);
    assert.strictEqual(room.state.winner, "villagers");
  });

  it("lets a dead hunter take someone with him once the reveals are over", async function () {
    this.timeout(45_000);
    const { room, byRole } = await startGame({ ...NO_SPECIALS, wolves: 1, villagers: 2, hunter: true, bear: true });
    const [wolf, hunter] = [byRole("werewolf"), byRole("hunter")];

    await waitFor(() => room.state.nightStep === "wolves");
    wolf.send("wolf_target", { targetId: hunter.sessionId });
    await waitFor(() => room.state.phase === "reveal", STEP);
    assert.ok(room.state.phaseEndsAt - Date.now() > 3_000); // time for his card reveal
    await waitFor(() => room.state.phase === "hunter", 6_000);
    assert.strictEqual(room.state.shooterId, hunter.sessionId);
    assert.ok(room.state.players.get(room.state.shooterAim)?.alive); // already aimed at someone alive, for all to see
    hunter.send("hunter_aim", { targetId: wolf.sessionId });
    await waitFor(() => room.state.shooterAim === wolf.sessionId);

    const shot = wolf.waitForMessage("death_reveal");
    hunter.send("hunter_shoot", { targetId: wolf.sessionId });
    assert.strictEqual((await shot).cause, "hunter");
    assert.strictEqual(room.state.winner, "villagers");
  });

  it("spares Red Hood from the wolves while the hunter lives; the triple face peeks on night 1; the bear sniffs", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, hunter: true, redhood: true, bear: true, tripleface: true };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const [wolf, tripleFace] = [byRole("werewolf"), byRole("tripleface")];

    await waitFor(() => room.state.nightStep === "wolves");
    wolf.send("wolf_target", { targetId: byRole("redhood").sessionId });
    await waitFor(() => room.state.nightStep === "witch_seer", STEP);
    assert.strictEqual(room.state.nightRoles, "tripleface"); // a second seer tonight
    const peek = tripleFace.waitForMessage("seer_result");
    tripleFace.send("seer_peek", { targetId: wolf.sessionId });
    assert.strictEqual((await peek).role, "werewolf");

    await waitFor(() => room.state.phase === "day", 2 * STEP);
    assert.ok([...room.state.players.values()].every((p) => p.alive)); // Red Hood survived

    const bear = roles.indexOf("bear");
    const n = roles.length;
    const wolfNextToBear = [roles[(bear + 1) % n], roles[(bear - 1 + n) % n]].includes("werewolf");
    const types = ((room as any).publicLog as any[]).map((e) => e.type);
    assert.strictEqual(types.includes("bear_roar"), wolfNextToBear);
  });

  it("rewards signed-in players by whole minutes played; leaving alive is a loss; an expired room counts for nobody", async () => {
    const { room, clients, roles } = await startGame();
    const r = room as any;
    const ids: string[] = clients.map((c: any) => c.sessionId);
    ids.forEach((id, i) => r.accounts.set(id, `uid${i}`));
    r.gameStartedAt = Date.now() - 7.7 * 60_000; // a 7m42s game → 7 minutes
    const wolf = roles.indexOf("werewolf");
    const quitter = roles.indexOf("seer");
    r.quitAlive.set(ids[quitter], Date.now() - 2.5 * 60_000); // left alive after ~5 minutes

    const told = clients[0].waitForMessage("event");
    r.endGame("villagers");
    const byUid = Object.fromEntries(
      r.lastResults.map((x: any) => [x.uid, { role: x.role, won: x.won, minutes: x.minutes }]),
    );
    assert.deepStrictEqual(byUid[`uid${wolf}`], { role: "werewolf", won: false, minutes: 7 });
    assert.deepStrictEqual(byUid[`uid${quitter}`], { role: "seer", won: false, minutes: 5 });
    const winner = roles.indexOf("villager");
    assert.deepStrictEqual(byUid[`uid${winner}`], { role: "villager", won: true, minutes: 7 });

    const events = [await told, ...r.privateLogs.get(ids[0])].filter((e: any) => e.type === "reward");
    const expected = roles[0] === "werewolf" || ids[0] === ids[quitter]
      ? { xp: roles[0] === "werewolf" ? 7 : 5, coins: 0 }
      : { xp: 21, coins: 21 }; // winners: 3 XP + 3 coins a minute; losers: 1 XP
    assert.strictEqual(events[0].xp, expected.xp);
    assert.strictEqual(events[0].coins, expected.coins);

    r.lastResults = [];
    r.endGame(null); // the room expired
    assert.deepStrictEqual(r.lastResults, []);
  });

  it("gives voice rights by phase: night is wolves only, the dead and spectators never talk", async function () {
    this.timeout(30_000);
    const { room, byRole } = await startGame();
    const r = room as any;
    const rights = (c: any) => r.voiceRightsOf(c.sessionId);
    const [wolf, seer] = [byRole("werewolf"), byRole("seer")];
    assert.strictEqual(room.state.phase, "night");
    assert.deepStrictEqual(rights(wolf), { talk: true, hear: true });
    assert.deepStrictEqual(rights(seer), { talk: false, hear: false }); // villagers sleep: they hear nothing

    room.state.phase = "day";
    assert.deepStrictEqual(rights(seer), { talk: true, hear: true });
    room.state.phase = "judge";
    assert.deepStrictEqual(rights(seer), { talk: false, hear: true }); // the judge deciding: mics off
    room.state.phase = "day";
    room.state.players.get(seer.sessionId)!.alive = false;
    assert.deepStrictEqual(rights(seer), { talk: false, hear: true }); // the dead listen (by day)
    assert.ok(r.inGraveyard(seer.sessionId) && !r.inGraveyard(wolf.sessionId)); // the dead talk in the graveyard
    r.spectators.add("watcher");
    assert.deepStrictEqual(r.voiceRightsOf("watcher"), { talk: false, hear: true });
    room.state.phase = "night";
    assert.deepStrictEqual(r.voiceRightsOf("watcher"), { talk: false, hear: false });
  });

  it("keeps one seat per player: joining again replaces the old seat (and keeps host)", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const first = await colyseus.connectTo(room, { playerId: "phone-1", name: "Pablo" });
    await colyseus.connectTo(room, { playerId: "phone-2", name: "Ferhat" });
    assert.strictEqual(room.state.hostId, first.sessionId);
    const again = await colyseus.connectTo(room, { playerId: "phone-1", name: "Pablo" }); // his app gave up and retried
    await waitFor(() => room.state.players.size === 2);
    assert.ok(!room.state.players.has(first.sessionId));
    assert.strictEqual(room.state.hostId, again.sessionId);
  });

  it("lets only invited players into a private room, and never spectates a lobby", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const host = await colyseus.connectTo(room, { name: "Host" });
    host.send("settings", { roomType: "private" });
    await waitFor(() => room.state.roomType === "private");


    const r = room as any;
    await assert.rejects(r.checkRoomType(null), /private/); // a guest, not invited
    r.members.set(host.sessionId, "hostUid");
    await assert.rejects(r.checkRoomType({ uid: "friendUid", name: "F", avatar: 1 }), /private/);
    r.invited.add("friendUid");
    await r.checkRoomType({ uid: "friendUid", name: "F", avatar: 1 }); // invited: welcome
    await assert.rejects(colyseus.connectTo(room, { spectator: true }), /lobby/); // lobbies are joined, not watched
  });

  it("never lets the seer check the same player twice", async () => {
    const { room, byRole } = await startGame();
    const r = room as any;
    const [seer, wolf] = [byRole("seer"), byRole("werewolf")];
    r.known.set(seer.sessionId, { [wolf.sessionId]: "werewolf" }); // she saw him on an earlier night
    room.state.nightStep = "witch_seer";
    r.awake = new Set([seer.sessionId]);
    const refused = seer.waitForMessage("error");
    seer.send("seer_peek", { targetId: wolf.sessionId });
    assert.deepStrictEqual(await refused, { code: "already_seen" });
    assert.ok(r.awake.has(seer.sessionId)); // still her turn: she picks someone else
  });

  // ---- the special wolves ----

  it("shows the blue wolf as a simple villager the first time, himself the second, then never again", async () => {
    const mix = { wolves: 1, villagers: 1, seer: true, witch: false, protector: false, bluewolf: true };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    const [seer, blue] = [byRole("seer"), byRole("bluewolf")];
    const peek = async () => {
      room.state.nightStep = "witch_seer";
      r.awake = new Set([seer.sessionId, "someone"]); // "someone" keeps the step open
      const result = seer.waitForMessage("seer_result");
      seer.send("seer_peek", { targetId: blue.sessionId });
      return ((await result) as any).role;
    };
    assert.strictEqual(await peek(), "villager");
    assert.strictEqual(await peek(), "bluewolf");
    r.awake = new Set([seer.sessionId, "someone"]);
    const refused = seer.waitForMessage("error");
    seer.send("seer_peek", { targetId: blue.sessionId });
    assert.deepStrictEqual(await refused, { code: "already_seen" });
  });

  it("father wolf infects the pack's victim; the black wolf silences someone for the day", async function () {
    this.timeout(60_000);
    const mix = { wolves: 1, villagers: 2, seer: false, witch: false, protector: false, fatherwolf: true, blackwolf: true };
    const { room, clients, roles, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [wolf, father, black] = [byRole("werewolf"), byRole("fatherwolf"), byRole("blackwolf")];
    const [prey, muted] = clients.filter((_, i) => roles[i] === "villager");

    await waitFor(() => room.state.nightStep === "wolves", STEP);
    for (const w of [wolf, father, black]) w.send("wolf_target", { targetId: prey.sessionId });
    const turn = father.waitForMessage("father_turn", STEP);
    await waitFor(() => room.state.nightStep === "wolf_powers", STEP);
    assert.deepStrictEqual(await turn, { victim: prey.sessionId });
    const infected = prey.waitForMessage("infected");
    const silenced = muted.waitForMessage("silenced");
    father.send("infect", { infect: true });
    black.send("silence", { targetId: muted.sessionId });
    await infected;
    await silenced;

    assert.strictEqual(room.state.players.get(prey.sessionId)?.alive, true); // turned, not killed
    assert.ok(r.isPack(prey.sessionId));
    assert.strictEqual(r.teamOf(prey.sessionId), "wolves");
    assert.strictEqual(r.roles.get(prey.sessionId), "villager"); // keeps his role (the seer sees a villager)
    assert.strictEqual(room.state.players.get(muted.sessionId)?.silenced, true);

    // The silenced player can't vote, and nobody can vote against him.
    r.state.phase = "day";
    muted.send("day_vote", { targetId: wolf.sessionId });
    wolf.send("day_vote", { targetId: muted.sessionId });
    await new Promise((res) => setTimeout(res, 150));
    assert.strictEqual(room.state.players.get(muted.sessionId)?.votedFor, "");
    assert.strictEqual(room.state.players.get(wolf.sessionId)?.votedFor, "");
  });

  it("green wolf steals a role with a right guess; the victim becomes a simple villager", async () => {
    const mix = { wolves: 1, villagers: 1, seer: true, witch: false, protector: false, greenwolf: true };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    const [seer, green] = [byRole("seer"), byRole("greenwolf")];
    room.state.dayNumber = 2;
    r.wolfTarget = null;
    const turn = green.waitForMessage("green_turn");
    r.startGreenWolfStep(); // first of the night from night 2
    assert.deepStrictEqual(await turn, { left: 3 });
    // In the policeman's cage nothing is stolen: the guess is spent, and he doesn't learn if it was right.
    r.cages.set("a policeman", seer.sessionId);
    const kept = green.waitForMessage("green_result");
    green.send("green_guess", { targetId: seer.sessionId, role: "seer" });
    assert.deepStrictEqual(await kept, { targetId: seer.sessionId, role: "seer", right: false, left: 2, caged: true });
    assert.strictEqual(r.powerOf(seer.sessionId), "seer");
    r.cages.clear();
    r.startGreenWolfStep();
    const result = green.waitForMessage("green_result");
    green.send("green_guess", { targetId: seer.sessionId, role: "seer" });
    assert.deepStrictEqual(await result, { targetId: seer.sessionId, role: "seer", right: true, left: 1 });
    assert.strictEqual(r.powerOf(green.sessionId), "seer"); // wakes as the seer from now on…
    assert.strictEqual(r.teamOf(green.sessionId), "wolves"); // …still a wolf
    assert.strictEqual(r.roles.get(seer.sessionId), "villager");
  });

  it("the green wolf may steal the newer village powers too (the priest); never the doubler, wolfdog or brothers", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, priest: true, greenwolf: true, mayor: false };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    const [priest, green] = [byRole("priest"), byRole("greenwolf")];
    room.state.dayNumber = 2;
    r.wolfTarget = null;
    r.startGreenWolfStep();
    const result = green.waitForMessage("green_result");
    green.send("green_guess", { targetId: priest.sessionId, role: "priest" });
    assert.strictEqual(((await result) as any).right, true);
    assert.strictEqual(r.powerOf(green.sessionId), "priest");
    assert.strictEqual(r.roles.get(priest.sessionId), "villager");
    for (const never of ["doubler", "wolfdog", "brothers", "villager"]) {
      r.startGreenWolfStep();
      green.send("green_guess", { targetId: priest.sessionId, role: never });
      await new Promise((res) => setTimeout(res, 80));
      assert.strictEqual(r.greenLeft.get(green.sessionId), 2, never); // refused: no guess spent
    }
  });

  it("a stolen actor, gunner and servant: the cards left, the two bullets, and he stays a wolf", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, greenwolf: true, actor: true, gunner: true, servant: true, seer: true, mayor: false };
    const { room, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [green, actor, gunner, seer, villager] = ["greenwolf", "actor", "gunner", "seer", "villager"].map(byRole);
    const me = green.sessionId;
    room.state.dayNumber = 2;
    const guess = async (target: any, role: string) => {
      r.startGreenWolfStep();
      const result = green.waitForMessage("green_result");
      green.send("green_guess", { targetId: target.sessionId, role });
      return (await result) as any;
    };
    // The actor plays a witch's card tonight, two cards left: the thief plays that witch tonight (her potions), then he is
    // the actor, with the cards left.
    r.actorCards.set(actor.sessionId, ["fox", "raven"]);
    r.borrowed.set(actor.sessionId, "actor");
    r.powers.set(actor.sessionId, "witch");
    r.potions.set(actor.sessionId, { revive: true, poison: true });
    assert.strictEqual((await guess(actor, "witch")).right, false);
    assert.strictEqual((await guess(actor, "actor")).right, true);
    assert.deepStrictEqual(
      [r.powerOf(me), r.ownPower(me), r.actorCards.get(me), r.potions.has(me)],
      ["witch", "actor", ["fox", "raven"], true],
    );
    assert.deepStrictEqual([r.powerOf(actor.sessionId), r.borrowed.has(actor.sessionId)], ["villager", false]);
    r.borrowed.delete(me); // (the night over: the actor again)
    r.powers.set(me, "actor");

    // The gunner: his app is told the bullets, and he shoots by day, his green wolf's card shown.
    r.rob(me, gunner.sessionId);
    const told = green.waitForMessage("role_assigned");
    r.sendRole(me);
    assert.strictEqual(((await told) as any).bullets, 2);
    room.state.phase = "day";
    r.dayOpenedAt = 0;
    green.send("shoot", { targetId: villager.sessionId });
    await waitFor(() => !room.state.players.get(villager.sessionId)!.alive);
    assert.strictEqual(room.state.players.get(me)!.revealedRole, "greenwolf");

    // The servant's power, and a dead seer's role taken with it: he stays a wolf, seeing.
    r.powers.set(me, "servant");
    r.kill(seer.sessionId, "vote");
    room.state.phase = "night";
    room.state.nightStep = "witch_seer";
    r.awake = new Set([me, "someone"]);
    const inherited = green.waitForMessage("inherited");
    green.send("inherit", { targetId: seer.sessionId });
    await inherited;
    assert.deepStrictEqual([r.roles.get(me), r.powerOf(me), r.teamOf(me)], ["greenwolf", "seer", "wolves"]);
  });

  it("a servant taking over a dead actor plays the cards he left; a dead copy counts as the card he was dealt", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, servant: true, actor: true, doubler: true, witch: true, mayor: false };
    const { room, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [servant, actor, doubler, witch] = ["servant", "actor", "doubler", "witch"].map(byRole);
    const left = (c: any) => room.state.players.get(c.sessionId)!.dealtRole;
    assert.strictEqual(left(doubler), ""); // (alive: his card's a secret)
    r.roles.set(doubler.sessionId, "witch"); // he copied the witch
    r.powers.set(doubler.sessionId, "witch");
    r.kill(doubler.sessionId, "vote");
    assert.deepStrictEqual([left(doubler), room.state.players.get(doubler.sessionId)!.revealedRole], ["doubler", "witch"]);
    r.kill(witch.sessionId, "vote");
    assert.strictEqual(left(witch), "witch");
    r.actorCards.set(actor.sessionId, ["fox"]);
    r.kill(actor.sessionId, "vote");
    room.state.phase = "night";
    room.state.nightStep = "witch_seer";
    r.awake = new Set([servant.sessionId, "someone"]);
    const inherited = servant.waitForMessage("inherited");
    servant.send("inherit", { targetId: actor.sessionId });
    await inherited;
    assert.deepStrictEqual([r.powerOf(servant.sessionId), r.actorCards.get(servant.sessionId)], ["actor", ["fox"]]);
  });

  it("bloody mary strikes back at the side that killed her only; nothing when she left or died of love", async function () {
    this.timeout(90_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, bloodymary: true, killer: true, hunter: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [mary, wolf, killer, hunter] = ["bloodymary", "werewolf", "killer", "hunter"].map((x) => byRole(x).sessionId);
    const villager = clients.find((_: any, i: number) => roles[i] === "villager").sessionId;
    /** Killed by [cause] (of [by]): which of the four her hand can reach, the nights after. */
    const reach = (cause: string, by?: string) => {
      r.maryFoe.clear();
      room.state.players.get(mary)!.alive = true;
      r.kill(mary, cause, {}, by);
      return { wakes: r.bloodyMaries().includes(mary), hits: [wolf, killer, hunter, villager].filter((t) => r.maryHits(mary, t)) };
    };
    assert.deepStrictEqual(reach("wolves", wolf), { wakes: true, hits: [wolf] });
    assert.deepStrictEqual(reach("killer", killer), { wakes: true, hits: [killer] });
    assert.deepStrictEqual(reach("vote"), { wakes: true, hits: [hunter, villager] });
    assert.deepStrictEqual(reach("hunter", hunter), { wakes: true, hits: [hunter, villager] });
    assert.deepStrictEqual(reach("witch", wolf), { wakes: true, hits: [wolf] }); // (a power a wolf stole)
    for (const none of ["love", "quit", "timeout", "banned"]) assert.deepStrictEqual(reach(none), { wakes: false, hits: [] });
    // At night: a villager she points at lives, the wolf who ate her dies.
    reach("wolves", wolf);
    r.maryPicks.set(mary, villager);
    r.resolveNight();
    assert.strictEqual(room.state.players.get(villager)!.alive, true);
    r.maryPicks.set(mary, wolf);
    r.resolveNight();
    assert.strictEqual(room.state.players.get(wolf)!.alive, false);
  });

  it("coming back to the game: what he was already told (silenced, in love) comes marked as told again", async () => {
    const { room, clients } = await startGame({ ...NO_SPECIALS, wolves: 1, villagers: 3, mayor: false }, 4);
    const r = room as any;
    const [a, b, c] = clients;
    r.linkLovers(a.sessionId, b.sessionId);
    room.state.players.get(a.sessionId)!.silenced = true;
    r.tellSilenced(a.sessionId);
    r.lovers = [a.sessionId, b.sessionId];
    const got: any[] = [];
    const again = { sessionId: a.sessionId, send: (type: string, m: any) => got.push([type, m?.again === true]) };
    r.onReconnect(again);
    assert.deepStrictEqual(got.filter(([t]) => t === "silenced" || t === "lovers"), [["silenced", true], ["lovers", true]]);
    // Never told (away when it happened): told now, as new.
    room.state.players.get(c.sessionId)!.silenced = true;
    const first: any[] = [];
    r.onReconnect({ sessionId: c.sessionId, send: (type: string, m: any) => first.push([type, m?.again === true]) });
    assert.deepStrictEqual(first.filter(([t]) => t === "silenced"), [["silenced", false]]);
  });

  it("red wolf's pick sleeps through his turn; the white wolf wins alone", async () => {
    const mix = { wolves: 1, villagers: 1, seer: true, witch: false, protector: false, redwolf: true, whitewolf: true };
    const { room, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [seer, red, white] = [byRole("seer"), byRole("redwolf"), byRole("whitewolf")];
    r.paralysed.set(red.sessionId, seer.sessionId);
    r.startWitchSeerStep();
    assert.ok(!r.awake.has(seer.sessionId));
    assert.ok(r.isPack(white.sessionId) && r.isPack(red.sessionId));
    assert.strictEqual(r.teamOf(white.sessionId), "whitewolf");

    for (const [id, p] of room.state.players) if (id !== white.sessionId) p.alive = false;
    r.endGameIfOver();
    assert.strictEqual(room.state.winner, "whitewolf");
  });

  it("starts with special wolves or a loner only, but never without a village or an enemy", async () => {
    const { roles } = await startGame({ wolves: 0, villagers: 2, seer: true, witch: false, protector: false, whitewolf: true, redwolf: true }, 4);
    assert.deepStrictEqual([...roles].sort(), ["redwolf", "seer", "villager", "whitewolf"]); // a villager made room

    const room = await colyseus.createRoom<WerewolfState>("werewolf", { wolves: 0, villagers: 3, seer: true, witch: false, protector: false });
    const clients: any[] = [];
    for (let i = 0; i < 4; i++) clients.push(await colyseus.connectTo(room));
    const refused = clients[0].waitForMessage("error");
    clients[0].send("start_game");
    assert.deepStrictEqual(await refused, { code: "bad_mix" }); // no wolf, no loner
    assert.strictEqual(room.state.phase, "lobby");
  });

  // ---- cupid, wild child, dragon, barbé, dictator, judge ----

  const SIX = {
    wolves: 1, villagers: 1, seer: false, witch: false, protector: false,
    cupid: true, wildchild: true, dragon: true, barbe: true, dictator: true, judge: true,
  };

  it("cupid's lovers die together and win together as the last two from opposite sides", async () => {
    const { room, byRole } = await startGame(SIX, 8);
    const r = room as any;
    assert.strictEqual(room.state.nightStep, "cupid"); // night 1 opens with cupid
    const [wolf, villager, judge] = [byRole("werewolf"), byRole("villager"), byRole("judge")];
    r.linkLovers(judge.sessionId, villager.sessionId);
    r.kill(judge.sessionId, "vote");
    assert.strictEqual(room.state.players.get(villager.sessionId)?.alive, false); // broken heart

    r.linkLovers(wolf.sessionId, byRole("dragon").sessionId);
    for (const [id, p] of room.state.players) p.alive = id === wolf.sessionId || id === byRole("dragon").sessionId;
    r.endGameIfOver();
    assert.strictEqual(room.state.winner, "lovers");
  });

  it("the wild child becomes a wolf when his model dies", async () => {
    const { room, byRole } = await startGame(SIX, 8);
    const r = room as any;
    const [child, model] = [byRole("wildchild"), byRole("barbe")];
    r.chooseModel(child.sessionId, model.sessionId);
    const turned = child.waitForMessage("wild_turned");
    r.kill(model.sessionId, "vote");
    await turned;
    assert.ok(r.isPack(child.sessionId));
    assert.strictEqual(r.teamOf(child.sessionId), "wolves");
  });

  it("the protector's shield breaks the red wolf's spell and stops an infection; a silenced player can't write", async () => {
    const mix = { ...NO_SPECIALS, wolves: 0, villagers: 2, fatherwolf: true, redwolf: true, protector: true, mayor: false };
    const { room, clients, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [father, protector, villager] = [byRole("fatherwolf"), byRole("protector"), byRole("villager")];
    assert.strictEqual(room.state.protectorShield, true); // on unless the host turns it off

    // The red wolf's spell on the player the protector then shields: gone, he plays tonight after all.
    r.paralysed.set(byRole("redwolf").sessionId, villager.sessionId);
    assert.strictEqual(room.state.nightStep, "protector");
    protector.send("protect", { targetId: villager.sessionId });
    await waitFor(() => r.protects.get(protector.sessionId) === villager.sessionId);
    assert.strictEqual(r.paralysed.size, 0);

    // The father bites the shielded player: no infection, and his one infection is spent.
    r.wolfTarget = villager.sessionId;
    room.state.nightStep = "wolf_powers";
    r.powerActors = new Set([father.sessionId]);
    father.send("infect", { infect: true });
    await waitFor(() => r.infectionUsed.has(father.sessionId));
    assert.strictEqual(r.infected.has(villager.sessionId), false);
    assert.strictEqual(r.wolfVictim, null); // (and he wasn't bitten either)

    // The black wolf's victim: no voice, no vote, and no writing in the chat.
    room.state.phase = "day";
    room.state.players.get(clients[0].sessionId)!.silenced = true;
    const refused = clients[0].waitForMessage("error");
    clients[0].send("chat", { text: "hello" });
    assert.deepStrictEqual(await refused, { code: "silenced_chat" });
    assert.strictEqual(r.chatLog.length, 0);
  });

  it("the dragon's fire comes back after a wolf; a dead mayor stands until his successor is named", async () => {
    const { room, clients, byRole } = await startGame(SIX, 8);
    const r = room as any;
    const [dragon, wolf, villager] = [byRole("dragon"), byRole("werewolf"), byRole("villager")];
    const state = (c: any) => room.state.players.get(c.sessionId)!;

    // A dead mayor keeps standing (as the hunter does until his shot) while he names his successor.
    room.state.mayorId = villager.sessionId;
    r.kill(villager.sessionId, "wolves");
    assert.deepStrictEqual([state(villager).alive, state(villager).aiming], [false, true]);
    r.revealsPending = 0;
    r.afterDeaths(() => {});
    assert.strictEqual(room.state.phase, "succession");
    assert.strictEqual(state(villager).aiming, true);
    const heir = clients.find((c: any) => c !== villager && c !== wolf && c !== dragon);
    villager.send("mayor_successor", { targetId: heir.sessionId });
    await waitFor(() => room.state.mayorId === heir.sessionId);
    assert.strictEqual(state(villager).aiming, false);

    // The dragon burns a wolf: his fire comes back.
    room.state.phase = "night";
    room.state.nightStep = "witch_seer";
    r.awake = new Set([dragon.sessionId, "someone"]);
    dragon.send("dragon_fire", { targetId: wolf.sessionId });
    await waitFor(() => r.dragonFires.get(dragon.sessionId) === wolf.sessionId);
    assert.ok(r.spent.has(dragon.sessionId));
    r.resolveNight();
    assert.strictEqual(state(wolf).alive, false);
    assert.ok(!r.spent.has(dragon.sessionId));
  });

  it("a dead mayor or hunter whose app comes back while it's his turn still names the mayor, shoots, then lies down", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, hunter: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [hunter, wolf] = [byRole("hunter"), byRole("werewolf")];
    const [mayor, v2] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const seat = (id: string) => room.state.players.get(id)!;
    /** [c]'s app closes and opens again: a new seat id for the same player. */
    const comeBack = async (c: any) => {
      const playerId = r.playerIds.get(c.sessionId);
      await c.leave(true);
      await waitFor(() => !r.clients.getById(c.sessionId));
      const back = await colyseus.connectTo(room, { playerId });
      await waitFor(() => r.playerIds.get(back.sessionId) === playerId);
      return back;
    };

    // The mayor dies; his app comes back while he's to name his successor: he still names him, then lies down.
    room.state.mayorId = mayor.sessionId;
    r.kill(mayor.sessionId, "vote");
    r.revealsPending = 0;
    r.afterDeaths(() => {});
    assert.strictEqual(room.state.phase, "succession");
    const mayorBack = await comeBack(mayor);
    assert.strictEqual(room.state.successionFrom, mayorBack.sessionId);
    mayorBack.send("mayor_successor", { targetId: wolf.sessionId });
    await waitFor(() => room.state.mayorId === wolf.sessionId);
    assert.deepStrictEqual([seat(mayorBack.sessionId).alive, seat(mayorBack.sessionId).aiming], [false, false]);

    // The hunter dies; his app comes back during his shot: he still shoots, then lies down.
    r.kill(hunter.sessionId, "wolves");
    r.revealsPending = 0;
    r.afterDeaths(() => {});
    assert.strictEqual(room.state.phase, "hunter");
    const hunterBack = await comeBack(hunter);
    assert.strictEqual(room.state.shooterId, hunterBack.sessionId);
    hunterBack.send("hunter_shoot", { targetId: v2.sessionId });
    await waitFor(() => !seat(v2.sessionId).alive);
    assert.deepStrictEqual([seat(hunterBack.sessionId).alive, seat(hunterBack.sessionId).aiming], [false, false]);
  });

  it("a hunter put out of the room (the admin app, support): out at once, no shot", async () => {
    const { room, byRole } = await startGame({ ...NO_SPECIALS, wolves: 1, villagers: 3, hunter: true, mayor: false }, 5);
    const r = room as any;
    const hunter = byRole("hunter");
    r.members.set(hunter.sessionId, "uid-hunter"); // (an account's: test clients have none)
    r.removeBanned("uid-hunter");
    assert.strictEqual(room.state.players.get(hunter.sessionId)?.alive, false);
    assert.deepStrictEqual([r.pendingShooters, room.state.phase !== "hunter"], [[], true]);
  });

  it("watching: not a game my own living seat is in; a VIP Pro talking to the dead leaves a line in their chat", async () => {
    const { room, clients } = await startGame({ ...NO_SPECIALS, wolves: 1, villagers: 4, mayor: false }, 5);
    const r = room as any;
    // My seat is alive in this game: I come back to it, I don't watch (a living player would hear the dead).
    const mine = r.playerIds.get(clients[0].sessionId);
    await assert.rejects(colyseus.connectTo(room, { playerId: mine, spectator: true }), /seated/);

    const watcher = await colyseus.connectTo(room, { spectator: true });
    await waitFor(() => r.spectators.has(watcher.sessionId));
    watcher.send("spectator_speaking"); // not a VIP: nothing
    await new Promise((done) => setTimeout(done, 100));
    assert.strictEqual(r.deadChatLog.length, 0);
    r.vipPros.add(watcher.sessionId); // (VIP Pro talks to the dead while watching)
    const heard = watcher.waitForMessage("chat");
    watcher.send("spectator_speaking");
    const line: any = await heard;
    assert.deepStrictEqual([line.speaking, line.dead, line.text], [true, true, ""]);
    watcher.send("spectator_speaking"); // again within the minute: no second line
    await new Promise((done) => setTimeout(done, 100));
    assert.strictEqual(r.deadChatLog.length, 1);
  });

  it("the dragon burns once, at dawn", async () => {
    const { room, byRole } = await startGame(SIX, 8);
    const r = room as any;
    const [dragon, target] = [byRole("dragon"), byRole("villager")];
    room.state.nightStep = "witch_seer";
    r.awake = new Set([dragon.sessionId, "someone"]);
    dragon.send("dragon_fire", { targetId: target.sessionId });
    await waitFor(() => r.dragonFires.get(dragon.sessionId) === target.sessionId);
    assert.ok(r.spent.has(dragon.sessionId));
    r.resolveNight();
    assert.strictEqual(room.state.players.get(target.sessionId)?.alive, false);
  });

  it("the talking detective's verdict is told at dawn, under the day's title", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, detective: true, talkingDetective: true };
    const { room, clients, byRole } = await startGame(mix, 5);
    const r = room as any;
    const detective = byRole("detective");
    const [a, b] = clients.filter((c: any) => c !== detective);
    room.state.nightStep = "witch_seer";
    r.awake = new Set([detective.sessionId, "someone"]);
    detective.send("detective_check", { a: a.sessionId, b: b.sessionId });
    await waitFor(() => r.detectiveKnown.get(detective.sessionId)?.length === 1);
    const types = () => (r.publicLog as any[]).map((e) => e.type);
    assert.ok(!types().includes("detective_public")); // not during the night
    r.resolveNight();
    assert.deepStrictEqual(types().slice(types().indexOf("day"), types().indexOf("day") + 3), ["day", "village_wakes", "detective_public"]);
  });

  it("a dead hunter stands until he has shot", async () => {
    const { room, byRole } = await startGame({ ...NO_SPECIALS, wolves: 1, villagers: 3, hunter: true }, 5);
    const r = room as any;
    const [hunter, villager] = [byRole("hunter"), byRole("villager")];
    const state = () => room.state.players.get(hunter.sessionId)!;
    r.kill(hunter.sessionId, "wolves");
    assert.deepStrictEqual([state().alive, state().aiming], [false, true]);
    r.revealsPending = 0;
    r.afterDeaths(() => {});
    assert.strictEqual(room.state.shooterId, hunter.sessionId);
    // until he has shot he talks with the living, not among the dead
    assert.deepStrictEqual(r.voiceRightsOf(hunter.sessionId), { talk: true, hear: true });
    assert.ok(!r.inGraveyard(hunter.sessionId));
    // (a villager, so the game goes on: once it's over everyone talks again)
    hunter.send("hunter_shoot", { targetId: villager.sessionId });
    await waitFor(() => room.state.players.get(villager.sessionId)?.alive === false);
    assert.strictEqual(state().aiming, false);
    assert.strictEqual(r.voiceRightsOf(hunter.sessionId).talk, false);
    assert.ok(r.inGraveyard(hunter.sessionId));
  });

  it("barbé unmasks a wolf; the dictator dies with an innocent", async () => {
    const { room, byRole } = await startGame(SIX, 8);
    const r = room as any;
    const [barbe, wolf, dictator, villager] = [byRole("barbe"), byRole("werewolf"), byRole("dictator"), byRole("villager")];
    room.state.phase = "day";
    barbe.send("barbe_ask", { targetId: wolf.sessionId });
    await waitFor(() => room.state.players.get(wolf.sessionId)?.alive === false);
    assert.strictEqual(room.state.players.get(barbe.sessionId)?.alive, true);
    // The village won (the only wolf died): check the dictator's rule directly.
    const r2 = (await startGame(SIX, 8)).room as any;
    const d = [...r2.roles].find(([, role]: any) => role === "dictator")[0];
    const v = [...r2.roles].find(([, role]: any) => role === "villager")[0];
    r2.state.phase = "dictator"; // his moment at daybreak
    r2.handleDictator({ sessionId: d }, { targetId: v });
    assert.strictEqual(r2.state.players.get(d)?.alive, false);
    assert.strictEqual(r2.state.players.get(v)?.alive, false);
    assert.ok(dictator && villager);
  });

  it("the judge orders one final revote that can't hit the spared player", async () => {
    const { room, clients, byRole } = await startGame(SIX, 8);
    const r = room as any;
    const [judge, target] = [byRole("judge"), byRole("villager")];
    room.state.phase = "day";
    for (const p of room.state.players.values()) p.votedFor = target.sessionId;
    r.resolveVote();
    assert.strictEqual(room.state.phase, "judge");
    assert.strictEqual(room.state.judgeTarget, target.sessionId);
    judge.send("judge", { revote: true });
    await waitFor(() => room.state.phase === "day");
    assert.strictEqual(room.state.spared, target.sessionId);
    clients[0].send("day_vote", { targetId: target.sessionId });
    await new Promise((res) => setTimeout(res, 150));
    assert.strictEqual(room.state.players.get(clients[0].sessionId)?.votedFor, "");
  });

  it("the dictator says yes at night and gets his moment at daybreak; otherwise it's lost", async () => {
    const { room, byRole } = await startGame({ ...SIX, mayor: false }, 8);
    const r = room as any;
    const dictator = byRole("dictator");
    room.state.nightStep = "witch_seer";
    r.awake = new Set([dictator.sessionId, "someone"]);
    dictator.send("dictator_ready", { use: true });
    await waitFor(() => r.armed.has(dictator.sessionId));
    r.startDay();
    assert.strictEqual(room.state.phase, "dictator");
    r.phaseTimer.clear();
    r.openDebate();
    assert.strictEqual(room.state.phase, "day");
    assert.strictEqual(room.state.mayor, false); // no election in this room
  });

  it("talking seer tells the village the role (not the player), at dawn; barbé's innocent shows as a villager", async () => {
    const { room, byRole } = await startGame({ ...SIX, seer: true, talkingSeer: true, maxPlayers: 9 }, 9);
    const r = room as any;
    const [seer, judge, barbe] = [byRole("seer"), byRole("judge"), byRole("barbe")];
    room.state.nightStep = "witch_seer";
    r.awake = new Set([seer.sessionId, "someone"]);
    seer.send("seer_peek", { targetId: judge.sessionId });
    await waitFor(() => r.seerNews.length === 1);
    const types = () => (r.publicLog as any[]).map((e) => e.type);
    assert.ok(!types().includes("seer_public")); // not during the night
    r.resolveNight();
    assert.deepStrictEqual(types().slice(types().indexOf("day"), types().indexOf("day") + 3), ["day", "village_wakes", "seer_public"]);
    const told = (r.publicLog as any[]).find((e) => e.type === "seer_public");
    assert.deepStrictEqual([told.role, told.name], ["judge", undefined]);

    room.state.phase = "day";
    barbe.send("barbe_ask", { targetId: judge.sessionId });
    await waitFor(() => room.state.players.get(barbe.sessionId)?.alive === false);
    assert.strictEqual(room.state.players.get(judge.sessionId)?.revealedRole, "villager");
  });

  it("tapping your vote again takes it back; the trickster shows a card to all at dawn", async () => {
    const { room, clients, byRole } = await startGame({ ...SIX, trickster: true, maxPlayers: 9 }, 9);
    const r = room as any;
    const [a, b] = clients;
    room.state.phase = "day";
    a.send("day_vote", { targetId: b.sessionId });
    await waitFor(() => room.state.players.get(a.sessionId)?.votedFor === b.sessionId);
    a.send("day_vote", { targetId: b.sessionId });
    await waitFor(() => room.state.players.get(a.sessionId)?.votedFor === "");

    const [trickster, judge] = [byRole("trickster"), byRole("judge")];
    room.state.phase = "night";
    room.state.dayNumber = 2;
    room.state.nightStep = "witch_seer";
    r.awake = new Set([trickster.sessionId, "someone"]);
    trickster.send("trick", { targetId: judge.sessionId });
    await waitFor(() => r.tricks.has(judge.sessionId));
    r.morningNews();
    assert.strictEqual(room.state.players.get(judge.sessionId)?.revealedRole, "judge");
  });

  it("a dead player who left gets his seat back when he returns", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", { ...SIX });
    const clients: any[] = [];
    for (let i = 0; i < 8; i++) clients.push(await colyseus.connectTo(room, { playerId: `dev${i}` }));
    const dealt = Promise.all(clients.map((c) => c.waitForMessage("role_assigned", STEP)));
    clients[0].send("start_game");
    const roles = (await dealt).map((m: any) => m.role);
    const r = room as any;
    const seat = roles.indexOf("judge"); // not the only wolf: the game must go on
    const quitter = clients[seat];
    const role = r.roles.get(quitter.sessionId);
    await quitter.leave(true); // leaving mid-game: he dies
    await waitFor(() => room.state.players.get(quitter.sessionId)?.alive === false && !r.clients.getById(quitter.sessionId));
    const back = await colyseus.connectTo(room, { playerId: `dev${seat}`, spectator: true });
    await waitFor(() => room.state.players.has(back.sessionId));
    assert.ok(!room.state.players.has(quitter.sessionId));
    assert.strictEqual(r.roles.get(back.sessionId), role);
    assert.strictEqual(room.state.players.get(back.sessionId)?.alive, false);
    assert.strictEqual([...room.state.players.keys()].indexOf(back.sessionId), seat); // same place in the circle
  });

  it("a bitten seer joins the pack at once and still looks that same night", async () => {
    const mix = { wolves: 1, villagers: 1, seer: true, witch: false, protector: false, fatherwolf: true };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    const [seer, father, wolf] = [byRole("seer"), byRole("fatherwolf"), byRole("werewolf")];
    r.wolfVotes = new Map([[wolf.sessionId, seer.sessionId], [father.sessionId, seer.sessionId]]);
    r.wolfTarget = seer.sessionId;
    const told = seer.waitForMessage("infected");
    r.startWolfPowersStep();
    father.send("infect", { infect: true });
    await told; // right away, not at dawn
    assert.ok(r.isPack(seer.sessionId));
    await waitFor(() => room.state.nightStep === "witch_seer");
    assert.ok(r.awake.has(seer.sessionId)); // she still wakes as the seer tonight
  });

  // ---- fox, ancient, doubler, joker, raven, owl ----

  const SIX_MORE = {
    wolves: 1, villagers: 1, seer: true, witch: false, protector: false,
    fox: true, ancient: true, doubler: true, joker: true, raven: true, owl: true, maxPlayers: 9,
  };

  it("the fox smells three neighbours; a clean smell costs him his nose", async () => {
    const { room, byRole } = await startGame(SIX_MORE, 9);
    const r = room as any;
    const fox = byRole("fox");
    const seats = [...room.state.players.keys()];
    const wolfSeat = seats.indexOf(byRole("werewolf").sessionId);
    const smell = async (target: string) => {
      room.state.nightStep = "witch_seer";
      r.awake = new Set([fox.sessionId, "someone"]);
      const result = fox.waitForMessage("fox_result");
      fox.send("fox_smell", { targetId: target });
      return (await result) as any;
    };
    const nextToWolf = seats[(wolfSeat + 1) % seats.length];
    if (nextToWolf !== fox.sessionId) {
      const near = await smell(nextToWolf);
      assert.ok(near.wolf && near.ids.length === 3);
      assert.ok(!r.spent.has(fox.sessionId)); // a wolf found: he keeps his power
    }
    // Far from the wolf (3 seats away): clean, and he loses his power.
    const far = seats[(wolfSeat + 3) % seats.length];
    if (far !== fox.sessionId && !r.isPack(far)) {
      const clean = await smell(far);
      if (!clean.wolf) assert.ok(r.spent.has(fox.sessionId));
    }
  });

  it("the ancient survives one wolf attack; killed by the vote, the village loses its powers", async () => {
    const { room, byRole } = await startGame(SIX_MORE, 9);
    const r = room as any;
    const [ancient, wolf, seer] = [byRole("ancient"), byRole("werewolf"), byRole("seer")];
    r.wolfTarget = ancient.sessionId;
    r.wolfVotes = new Map([[wolf.sessionId, ancient.sessionId]]);
    r.finishWolfPowers();
    assert.strictEqual(r.wolfVictim, null); // first attack: he survives
    assert.ok(r.ancientUsed.has(ancient.sessionId));
    r.kill(ancient.sessionId, "vote");
    assert.strictEqual(r.powerOf(seer.sessionId), "villager"); // the seer's power is gone…
    assert.strictEqual(r.roles.get(seer.sessionId), "villager"); // …and her card with it: a simple villager now
  });

  it("the doubler copies a role; the joker sends someone else to die; the raven's +2 counts", async () => {
    const { room, clients, byRole } = await startGame(SIX_MORE, 9);
    const r = room as any;
    const [doubler, seer] = [byRole("doubler"), byRole("seer")];
    room.state.nightStep = "doubler";
    const copied = doubler.waitForMessage("doubler_result");
    doubler.send("copy", { targetId: seer.sessionId });
    assert.strictEqual(((await copied) as any).role, "seer");
    assert.strictEqual(r.powerOf(doubler.sessionId), "seer");

    const [joker, raven] = [byRole("joker"), byRole("raven")];
    room.state.players.get(joker.sessionId)!.voteBonus = 2; // the raven marked him
    assert.deepStrictEqual(r.withMarks([]), [joker.sessionId, joker.sessionId]);
    r.finishVote(joker.sessionId, [joker.sessionId]);
    assert.strictEqual(room.state.phase, "joker");
    joker.send("joker_pick", { targetId: raven.sessionId });
    await waitFor(() => room.state.players.get(raven.sessionId)?.alive === false);
    assert.strictEqual(room.state.players.get(joker.sessionId)?.alive, true);
    assert.ok(clients.length === 9);
  });

  it("the admin app's watcher gets the game at once and every role, unseen", async () => {
    const { room } = await startGame();
    (room as any).onAuth = async () => ({ account: null as null, admin: true }); // (a real admin is checked with Firebase)
    const admin = await colyseus.connectTo(room, { admin: true });
    const [state, god] = await Promise.all([admin.waitForMessage("state", 2000), admin.waitForMessage("god", 2000)]);
    assert.strictEqual((state as any).phase, room.state.phase);
    assert.strictEqual(Object.keys((god as any).roles).length, 5);
    // (The night tab has the new roles' moves too.)
    for (const key of ["lucky", "lookouts", "spirits", "lent", "borrowed", "bite", "chupa", "doused", "bandits", "meals"]) {
      assert.ok(key in (god as any).night, key);
    }
    assert.deepStrictEqual([room.state.players.size, room.state.spectators], [5, 0]);
  });

  it("god view is for admins only", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    await colyseus.connectTo(room);
    await assert.rejects(colyseus.connectTo(room, { admin: true, idToken: "not-an-admin" }), /admin/);
    assert.strictEqual(room.state.spectators, 0);
  });

  it("votes happen during the day; all voters but one cut the day to 30 seconds", async () => {
    const { room, clients } = await startGame({ ...ONE_OF_EACH, roundSeconds: 300 });
    const r = room as any;
    r.openDebate(); // a 5-minute day
    const voters = clients.filter((c: any) => room.state.players.get(c.sessionId)?.alive);
    for (const c of voters.slice(0, voters.length - 2)) c.send("day_vote", { targetId: voters[0].sessionId });
    await new Promise((res) => setTimeout(res, 200));
    assert.ok(room.state.phaseEndsAt - Date.now() > 60_000); // not yet
    voters[voters.length - 2].send("day_vote", { targetId: voters[0].sessionId }); // all but one
    await waitFor(() => room.state.phaseEndsAt - Date.now() <= 30_000);
    assert.strictEqual(room.state.phase, "day");
  });

  it("the one with votes leaves with under 30 seconds to go: back to 30, his votes gone; without votes: nothing changes", async () => {
    const { room, clients } = await startGame({ ...ONE_OF_EACH, wolves: 2, villagers: 3 }, 8);
    const r = room as any;
    r.openDebate(10_000);
    const living = clients.filter((c: any) => room.state.players.get(c.sessionId)?.alive);
    const [fled, next, nobody, ...others] = living;
    for (const c of others) c.send("day_vote", { targetId: fled.sessionId });
    fled.send("day_vote", { targetId: next.sessionId });
    await waitFor(() => room.state.players.get(others[0].sessionId)?.votedFor === fled.sessionId);
    // No votes on him: the clock goes on.
    r.lovers = null;
    await nobody.leave(true);
    await waitFor(() => room.state.players.get(nobody.sessionId)?.alive === false);
    assert.ok(room.state.phaseEndsAt - Date.now() <= 10_000);
    await fled.leave(true);
    await waitFor(() => room.state.players.get(fled.sessionId)?.alive === false);
    assert.strictEqual(room.state.phase, "day");
    assert.ok(room.state.phaseEndsAt - Date.now() > 25_000);
    assert.ok(others.every((c: any) => room.state.players.get(c.sessionId)?.votedFor === ""));
  });

  it("the mayor election is a whole day; a tie leaves the village without a mayor; then night 1", async () => {
    const { room, clients } = await startGame({ ...ONE_OF_EACH, roundSeconds: 300 });
    const r = room as any;
    r.state.dayNumber = 0;
    r.startMayorVote(); // (as the game opens)
    assert.ok(room.state.phaseEndsAt - Date.now() > 250_000); // as long as a day
    const [a, b] = clients;
    a.send("day_vote", { targetId: b.sessionId });
    b.send("day_vote", { targetId: a.sessionId });
    await waitFor(() => room.state.players.get(b.sessionId)?.votedFor === a.sessionId);
    r.resolveMayor();
    assert.strictEqual(room.state.mayorId, ""); // 1–1: no mayor
    assert.strictEqual(room.state.phase, "night");
    assert.strictEqual(room.state.dayNumber, 1);
  });

  it("the host hands the room over to a player at the table; the black wolf may silence himself", async () => {
    const mix = { ...NO_SPECIALS, wolves: 0, villagers: 4, blackwolf: true, mayor: false };
    const { room, clients, byRole, opened } = await startGame(mix, 5);
    assert.strictEqual(opened, "night"); // no mayor: straight to the first night
    const r = room as any;
    const [host, other] = clients;
    other.send("transfer_host", { targetId: other.sessionId }); // not his to give
    host.send("transfer_host", { targetId: "nobody" });
    host.send("transfer_host", { targetId: other.sessionId });
    await waitFor(() => room.state.hostId === other.sessionId);
    assert.strictEqual(r.publicLog.at(-1).type, "new_host");

    const black = byRole("blackwolf");
    await waitFor(() => room.state.nightStep === "wolves");
    black.send("wolf_target", { targetId: clients.find((c: any) => c !== black).sessionId });
    await waitFor(() => room.state.nightStep === "wolf_powers", STEP);
    black.send("silence", { targetId: black.sessionId });
    await waitFor(() => r.silences.get(black.sessionId) === black.sessionId);
  });

  it("the black wolf can't silence the mayor on night 1; the protector's shield stops a silence", async () => {
    const mix = { ...NO_SPECIALS, wolves: 0, villagers: 4, blackwolf: true, mayor: false };
    const { room, clients, byRole } = await startGame(mix, 5);
    const r = room as any;
    const black = byRole("blackwolf");
    const [mayor, other] = clients.filter((c: any) => c !== black);
    room.state.mayorId = mayor.sessionId; // (as if the village had elected him before the first night)
    await waitFor(() => room.state.nightStep === "wolves");
    black.send("wolf_target", { targetId: other.sessionId });
    await waitFor(() => room.state.nightStep === "wolf_powers", STEP);
    const refused = black.waitForMessage("error");
    black.send("silence", { targetId: mayor.sessionId });
    assert.deepStrictEqual(await refused, { code: "mayor_first_day" });
    room.state.dayNumber = 2; // from night 2 on, he may…
    r.protects.set("a-protector", mayor.sessionId); // …but the protector watches over him tonight
    black.send("silence", { targetId: mayor.sessionId });
    await waitFor(() => room.state.phase !== "night", STEP); // daybreak
    // The shield (on unless the host turns it off) stopped the silence; without it, he's silenced.
    assert.strictEqual(r.silences.get(black.sessionId), mayor.sessionId);
    assert.strictEqual(room.state.players.get(mayor.sessionId)?.silenced, false);
    room.state.protectorShield = false;
    r.morningNews();
    assert.strictEqual(room.state.players.get(mayor.sessionId)?.silenced, true);
  });

  it("dusk and dawn: nobody talks or hears in the village until the voice server has done it", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, mayor: false };
    const { room, clients, roles } = await startGame(mix, 4);
    const r = room as any;
    await waitFor(() => room.state.phase === "night");
    const rights = () => clients.map((c: any) => r.voiceRightsOf(c.sessionId));
    r.voiceGate = true; // (the voice server hasn't confirmed yet)
    assert.ok(rights().every((v: any) => !v.talk && !v.hear));
    r.voiceGate = false; // confirmed: the pack talks and hears, the others hear nothing
    assert.deepStrictEqual(
      rights(),
      roles.map((role: string) => (role === "werewolf" ? { talk: true, hear: true } : { talk: false, hear: false })),
    );
  });

  it("after the game, the host's new room takes the table: Play again gets in, even a private one", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const host = await colyseus.connectTo(room, { playerId: "host-device" });
    const other = await colyseus.connectTo(room, { playerId: "other-device" });
    (room as any).endGame(null);
    await waitFor(() => room.state.phase === "gameover");

    // His new room: private this time. A room someone else hosts doesn't count, nor a guest's word.
    const next = await colyseus.createRoom<WerewolfState>("werewolf", { roomType: "private" });
    await colyseus.connectTo(next, { playerId: "host-device" });
    const foreign = await colyseus.createRoom<WerewolfState>("werewolf", {});
    await colyseus.connectTo(foreign, { playerId: "someone-else" });
    host.send("recreated", { roomId: foreign.roomId });
    other.send("recreated", { roomId: next.roomId });
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(room.state.nextRoomId, "");

    host.send("recreated", { roomId: next.roomId });
    await waitFor(() => room.state.nextRoomId === next.roomId);
    await assert.rejects(colyseus.connectTo(next, { playerId: "stranger" }), /private/);
    await colyseus.connectTo(next, { playerId: "other-device" }); // "Play again"
    assert.strictEqual(next.state.players.size, 2);

    // The old room: its host gone for good, the next player still there takes it.
    await host.leave();
    await waitFor(() => room.state.hostId === other.sessionId);
  });

  it("the host's invite takes his kick back; another player's doesn't", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const host = await colyseus.connectTo(room, { playerId: "host-device" });
    const other = await colyseus.connectTo(room, { playerId: "other-device" });
    const guest = await colyseus.connectTo(room, { playerId: "guest-device" });
    const r = room as any;
    r.members.set(host.sessionId, "host-uid").set(other.sessionId, "other-uid"); // as with accounts

    const kicked = guest.waitForMessage("kicked");
    host.send("kick", { targetId: guest.sessionId });
    await kicked;
    await waitFor(() => !room.state.players.has(guest.sessionId));
    other.send("invite", { uid: "guest-device" });
    await waitFor(() => r.invited.has("guest-device"));
    await assert.rejects(colyseus.connectTo(room, { playerId: "guest-device" }), /banned/);
    host.send("invite", { uid: "guest-device" });
    await waitFor(() => !r.banned.has("guest-device"));
    const back = await colyseus.connectTo(room, { playerId: "guest-device" });
    assert.ok(room.state.players.has(back.sessionId));
  });

  it("the dead and the spectators write to each other; the living never read it", async () => {
    const { room, clients } = await startGame();
    const heardByLiving: any[] = [];
    for (const c of clients) c.onMessage("chat", (m: any) => heardByLiving.push(m));
    const [w1, w2] = [
      await colyseus.connectTo(room, { spectator: true, playerId: "w1" }),
      await colyseus.connectTo(room, { spectator: true, playerId: "w2" }),
    ];
    await waitFor(() => room.state.spectators === 2);
    for (const w of [w1, w2]) w.onMessage("chat_history", () => {});
    const got = w2.waitForMessage("chat");
    w1.send("chat", { text: "who is the wolf?" });
    const line: any = await got;
    assert.strictEqual(line.text, "who is the wolf?");
    assert.strictEqual(line.dead, true);
    assert.strictEqual(line.from, w1.sessionId);
    assert.strictEqual(typeof line.avatar, "number"); // a line keeps its writer's look
    await new Promise((r) => setTimeout(r, 150));
    assert.deepStrictEqual(heardByLiving, []);
    // Someone who comes to watch later reads what was said in the graveyard.
    const w3 = await colyseus.connectTo(room, { spectator: true, playerId: "w3" });
    const histories: any[] = [];
    w3.onMessage("chat_history", (h: any) => histories.push(h));
    await waitFor(() => histories.some((h) => h.some((l: any) => l.dead && l.text === "who is the wolf?")));
  });

  it("the ancient killed by the village: its special players become simple villagers, the wolves keep everything", async () => {
    const { room, byRole } = await startGame({ wolves: 1, villagers: 1, seer: true, witch: true, ancient: true, roundSeconds: 10 });
    const r = room as any;
    const [seer, witch, wolf, ancient] = [byRole("seer"), byRole("witch"), byRole("werewolf"), byRole("ancient")];
    const cursed = seer.waitForMessage("cursed");
    const card = seer.waitForMessage("role_assigned");
    r.kill(ancient.sessionId, "vote");
    await cursed;
    assert.strictEqual((await card).role, "villager"); // his card too
    assert.strictEqual(r.roles.get(seer.sessionId), "villager");
    assert.strictEqual(r.roles.get(witch.sessionId), "villager");
    assert.strictEqual(r.potions.has(witch.sessionId), false);
    assert.strictEqual(r.roles.get(wolf.sessionId), "werewolf");
    assert.strictEqual(r.roles.get(ancient.sessionId), "ancient"); // the dead show what they were
  });

  it("seat numbers are a room setting, off until the host turns them on", async () => {
    const room = await colyseus.createRoom<WerewolfState>("werewolf", {});
    const host = await colyseus.connectTo(room);
    assert.strictEqual(room.state.seatNumbers, false);
    host.send("settings", { seatNumbers: true });
    await waitFor(() => room.state.seatNumbers === true);
  });

  it("seat numbers: the game names every seat by its number (the host 1), the names come back when it ends", async () => {
    const { room, clients } = await startGame({ ...ONE_OF_EACH, seatNumbers: true });
    const names = () => clients.map((c: any) => room.state.players.get(c.sessionId)!.name);
    assert.deepStrictEqual(names(), ["1", "2", "3", "4", "5"]);
    (room as any).endGame(null);
    assert.ok(names().every((n: string) => !/^\d$/.test(n)));
  });

  it("a day that ends on a tie gets 30 more seconds, once; still tied, nobody goes", async () => {
    const { room, clients } = await startGame();
    const r = room as any;
    const [a, b, c, d] = clients.map((x: any) => x.sessionId);
    r.openDebate(60_000); // (straight to a day)
    const events: any[] = [];
    clients[0].onMessage("event", (e: any) => events.push(e));
    room.state.players.get(a)!.votedFor = c;
    room.state.players.get(b)!.votedFor = d;
    r.resolveVote(); // the day's time is up: 1 against 1
    assert.strictEqual(room.state.phase, "day");
    assert.ok(room.state.phaseEndsAt - Date.now() > 25_000 && room.state.phaseEndsAt - Date.now() <= 30_000);
    await waitFor(() => events.some((e) => e.type === "vote_tie_extra"));
    r.resolveVote(); // still tied after the extra time
    assert.notStrictEqual(room.state.phase, "day");
    assert.strictEqual([...room.state.players.values()].filter((p) => !p.alive).length, 0);
  });

  it("the dead hear nothing of the night and read no more of the pack's chat, a dead wolf included", async () => {
    const { room, clients, byRole } = await startGame({ wolves: 2, villagers: 1, seer: true, witch: true, protector: false, roundSeconds: 10 });
    const r = room as any;
    const wolves = clients.filter((x: any) => r.isPack(x.sessionId));
    const [alive, dead] = wolves;
    const villager = byRole("villager");
    room.state.players.get(dead.sessionId)!.alive = false;
    room.state.players.get(villager.sessionId)!.alive = false;
    assert.strictEqual(room.state.phase, "night");
    assert.deepStrictEqual(r.voiceRightsOf(dead.sessionId), { talk: false, hear: false });
    assert.deepStrictEqual(r.voiceRightsOf(villager.sessionId), { talk: false, hear: false });
    assert.deepStrictEqual(r.voiceRightsOf(alive.sessionId), { talk: true, hear: true });
    const read: any[] = [];
    dead.onMessage("chat", (m: any) => read.push(m));
    villager.onMessage("chat", (m: any) => read.push(m));
    const got = alive.waitForMessage("chat");
    alive.send("chat", { text: "who do we eat?" });
    assert.strictEqual(((await got) as any).wolvesOnly, true);
    await new Promise((res) => setTimeout(res, 150));
    assert.deepStrictEqual(read.filter((m) => m.wolvesOnly), []);
    assert.ok(!r.chatFor(dead.sessionId).some((l: any) => l.wolvesOnly));
    assert.ok(r.chatFor(alive.sessionId).some((l: any) => l.wolvesOnly));
  });

  it("a doubler's copy plays his new role that same night, beside the player he copied", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, protector: true, doubler: true, mayor: false };
    const { room, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [doubler, protector, villager, wolf] = [byRole("doubler"), byRole("protector"), byRole("villager"), byRole("werewolf")];
    assert.strictEqual(room.state.nightStep, "doubler");
    doubler.send("copy", { targetId: protector.sessionId });
    // The protectors' step waits for both of them.
    await waitFor(() => room.state.nightStep === "protector");
    assert.deepStrictEqual([...r.acting].sort(), [doubler.sessionId, protector.sessionId].sort());
    doubler.send("protect", { targetId: villager.sessionId });
    await waitFor(() => r.protects.size === 1);
    assert.strictEqual(room.state.nightStep, "protector"); // the other one hasn't chosen yet
    protector.send("protect", { targetId: wolf.sessionId });
    await waitFor(() => room.state.nightStep === "wolves");
    assert.strictEqual(r.protects.get(doubler.sessionId), villager.sessionId);
    assert.strictEqual(r.protects.get(protector.sessionId), wolf.sessionId);
  });

  it("a doubler who copies a loner (the alien) becomes a simple villager, not a second alien", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, alien: true, doubler: true, mayor: false };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    const [doubler, alien] = [byRole("doubler"), byRole("alien")];
    assert.strictEqual(room.state.nightStep, "doubler");
    const result = doubler.waitForMessage("doubler_result");
    doubler.send("copy", { targetId: alien.sessionId });
    assert.strictEqual(((await result) as any).role, "villager");
    assert.strictEqual(r.roles.get(doubler.sessionId), "villager");
    assert.strictEqual(r.powerOf(doubler.sessionId), "villager");
    assert.strictEqual(r.teamOf(doubler.sessionId), "village");
    assert.strictEqual(r.roles.get(alien.sessionId), "alien"); // the alien keeps his card
  });

  it("the idiot survives his first vote, card shown; the seer wolf reads a card in secret; the hunter wolf shoots when he dies", async () => {
    const mix = { ...NO_SPECIALS, wolves: 0, villagers: 2, idiot: true, juniorwolf: true, seerwolf: true, talkingSeer: true, mayor: false };
    const { room, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [idiot, junior, seerWolf] = [byRole("idiot"), byRole("juniorwolf"), byRole("seerwolf")];
    const state = (c: any) => room.state.players.get(c.sessionId)!;

    // The seer wolf wakes with the seer's crowd: the exact card of someone outside the pack, and not a word to the village.
    r.startWitchSeerStep();
    assert.ok(r.awake.has(seerWolf.sessionId));
    seerWolf.send("seer_peek", { targetId: junior.sessionId }); // a packmate: refused
    const seen = seerWolf.waitForMessage("seer_result");
    seerWolf.send("seer_peek", { targetId: idiot.sessionId });
    assert.deepStrictEqual(await seen, { targetId: idiot.sessionId, role: "idiot", isWerewolf: false });
    assert.ok(!(r.publicLog as any[]).some((e) => e.type === "seer_public"));

    // The first vote against the idiot shows his card and lets him live; the next one kills him.
    r.completeVote(idiot.sessionId, [idiot.sessionId], "vote");
    assert.strictEqual(state(idiot).alive, true);
    assert.strictEqual(state(idiot).revealedRole, "idiot");
    assert.strictEqual(r.voteHistory.at(-1).excluded, null);
    assert.ok((r.publicLog as any[]).some((e) => e.type === "idiot_saved"));
    r.completeVote(idiot.sessionId, [idiot.sessionId], "vote");
    assert.strictEqual(state(idiot).alive, false);

    // The hunter wolf dies: a last shot, like the hunter's.
    r.kill(junior.sessionId, "vote");
    assert.ok(r.pendingShooters.includes(junior.sessionId));
    assert.strictEqual(state(junior).aiming, true);
  });

  it("the big bad wolf takes a second victim the witch can't save: from night 2, while the pack is whole", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, bigbadwolf: true, witch: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [big, wolf, witch] = [byRole("bigbadwolf"), byRole("werewolf"), byRole("witch")];
    const [first, second] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const alive = (c: any) => room.state.players.get(c.sessionId)!.alive;

    // Night 1: he only hunts with the pack.
    const quiet = witch.waitForMessage("witch_turn");
    r.endWolvesStep();
    assert.strictEqual(room.state.nightStep, "witch_seer");
    await quiet;

    // Night 2: after the hunt, a victim of his own — not the pack's pick.
    room.state.dayNumber = 2;
    r.wolfVotes.set(wolf.sessionId, first.sessionId);
    const turn = big.waitForMessage("bigbad_turn");
    r.endWolvesStep();
    assert.strictEqual(room.state.nightStep, "big_bad_wolf");
    assert.deepStrictEqual(await turn, { blocked: first.sessionId });
    const shown = witch.waitForMessage("witch_turn");
    big.send("bigbad_kill", { targetId: first.sessionId }); // refused
    big.send("bigbad_kill", { targetId: second.sessionId });
    // The witch is shown the pack's victim only: she saves him, and the other one dies all the same.
    assert.strictEqual(((await shown) as any).victim, first.sessionId);
    witch.send("witch_revive");
    witch.send("witch_pass");
    await waitFor(() => !alive(second));
    assert.strictEqual(alive(first), true);

    // A wolf is dead: no second victim any more.
    room.state.players.get(wolf.sessionId)!.alive = false;
    room.state.dayNumber = 4;
    r.endWolvesStep();
    assert.notStrictEqual(room.state.nightStep, "big_bad_wolf");
  });

  it("the two brothers know each other, can't be infected, the survivor shoots; the knight's sword takes the first wolf on his left", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, fatherwolf: true, knight: true, brothers: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    assert.strictEqual(roles.filter((x: string) => x === "brothers").length, 2); // one switch, two cards
    const [a, b] = clients.filter((_: any, i: number) => roles[i] === "brothers");
    const [father, knight] = [byRole("fatherwolf"), byRole("knight")];
    const alive = (id: string) => room.state.players.get(id)!.alive;
    assert.deepStrictEqual(r.brothersOf(a.sessionId), [b.sessionId]);
    assert.deepStrictEqual(r.privateLogs.get(a.sessionId)[0].brothers, [room.state.players.get(b.sessionId)!.name]);
    assert.strictEqual(r.isHunter(b.sessionId), false);

    // The father's bite doesn't turn a brother: he dies of it, and the infection is spent.
    r.wolfTarget = a.sessionId;
    r.wolfVotes.set(father.sessionId, a.sessionId);
    room.state.nightStep = "wolf_powers";
    r.powerActors = new Set([father.sessionId]);
    father.send("infect", { infect: true });
    await waitFor(() => !alive(a.sessionId));
    assert.ok(r.infectionUsed.has(father.sessionId) && !r.infected.has(a.sessionId));
    // His brother takes up the gun: he'll shoot when he dies.
    assert.strictEqual(r.isHunter(b.sessionId), true);
    assert.ok(r.privateLogs.get(b.sessionId).some((e: any) => e.type === "brother_avenger"));

    // The wolves kill the knight: the first living wolf after him round the table dies of his sword that same morning.
    const seats = [...room.state.players.keys()];
    const from = seats.indexOf(knight.sessionId);
    const [cut, spared] = [...seats.slice(from + 1), ...seats.slice(0, from)].filter((id) => r.isPack(id));
    r.wolfVictim = knight.sessionId;
    r.resolveNight();
    assert.strictEqual(alive(knight.sessionId), false);
    assert.strictEqual(alive(cut), false);
    assert.strictEqual(alive(spared), true);
    assert.ok((r.publicLog as any[]).some((e) => e.type === "death" && e.cause === "knight"));
  });

  it("the wolfdog picks his side on night 1; the two brothers leave a small table together", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, wolfdog: true, mayor: false };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    const [dog, wolf] = [byRole("wolfdog"), byRole("werewolf")];
    assert.strictEqual(room.state.nightStep, "wolfdog"); // before anyone else
    assert.strictEqual(r.teamOf(dog.sessionId), "village"); // …and saying nothing leaves him there
    const told = dog.waitForMessage("role_assigned");
    dog.send("wolfdog_side", { wolves: true });
    assert.deepStrictEqual(((await told) as any).pack.sort(), [dog.sessionId, wolf.sessionId].sort());
    assert.strictEqual(r.teamOf(dog.sessionId), "wolves");
    assert.strictEqual(room.state.nightStep, "wolves"); // he hunts with them this very night
    assert.ok(r.privateLogs.get(wolf.sessionId).some((e: any) => e.type === "wolfdog_joined"));

    // Four seats for five cards: the brothers go together (never one without the other), a villager takes the free seat.
    const small = await colyseus.createRoom<WerewolfState>("werewolf", { ...NO_SPECIALS, wolves: 2, villagers: 0, seer: true, brothers: true });
    for (let i = 0; i < 4; i++) await colyseus.connectTo(small);
    (small as any).assignRoles();
    assert.deepStrictEqual([...(small as any).roles.values()].sort(), ["seer", "villager", "werewolf", "werewolf"]);
  });

  it("the policeman's cage: no power for the caged player, a caged wolf sits the hunt out, nothing bites him", async () => {
    const mix = { ...NO_SPECIALS, wolves: 2, villagers: 1, policeman: true, seer: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [policeman, seer] = [byRole("policeman"), byRole("seer")];
    const [caged, free] = clients.filter((_: any, i: number) => roles[i] === "werewolf");
    assert.strictEqual(room.state.nightStep, "policeman"); // before the powers and the hunt
    policeman.send("cage", { targetId: policeman.sessionId }); // never himself
    const told = caged.waitForMessage("caged");
    policeman.send("cage", { targetId: caged.sessionId });
    await told;
    await waitFor(() => room.state.nightStep === "wolves");

    // The caged wolf's vote doesn't count; nothing can bite (or infect) him tonight.
    caged.send("wolf_target", { targetId: seer.sessionId });
    free.send("wolf_target", { targetId: policeman.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    assert.ok(!r.wolfVotes.has(caged.sessionId));
    assert.ok(!r.holders("werewolf").includes(caged.sessionId));
    assert.strictEqual(r.bites(caged.sessionId), false);
    assert.deepStrictEqual(r.nightNews, ["caged"]);

    // The next night: out of the cage, and never the same player twice in a row.
    r.startNight();
    assert.strictEqual(room.state.nightStep, "policeman");
    assert.ok(r.holders("werewolf").includes(caged.sessionId));
    const refused = policeman.waitForMessage("error");
    policeman.send("cage", { targetId: caged.sessionId });
    assert.deepStrictEqual(await refused, { code: "same_cage" });
  });

  it("the cat dies at a wolf's house; the little girl shows the hunter a side; the shepherd counts sheep, the rabbit chocolates", async () => {
    const mix = {
      ...NO_SPECIALS, wolves: 1, villagers: 1, cat: true, littlegirl: true, shepherd: true, rabbit: true, hunter: true,
      whitewolf: true, talkingShepherd: true, mayor: false,
    };
    const { room, byRole } = await startGame(mix, 8);
    const r = room as any;
    const [cat, girl, shepherd, rabbit, hunter, wolf, villager, white] =
      ["cat", "littlegirl", "shepherd", "rabbit", "hunter", "werewolf", "villager", "whitewolf"].map(byRole);
    const state = (c: any) => room.state.players.get(c.sessionId)!;
    assert.strictEqual(room.state.extraOptions, "talkingShepherd");

    r.startWitchSeerStep();
    for (const c of [cat, girl, shepherd, rabbit]) assert.ok(r.awake.has(c.sessionId));
    // The hunter (and only he) learns which side the little girl's pick is on. For these four, the white wolf is a wolf.
    const shown = hunter.waitForMessage("girl_known");
    girl.send("girl_pick", { targetId: white.sessionId });
    assert.deepStrictEqual(await shown, { [white.sessionId]: true });
    // Three sheep, two chocolates, each to a different player; the cat picks the wrong house.
    shepherd.send("gifts", { targets: [white.sessionId, villager.sessionId] }); // not three: refused
    shepherd.send("gifts", { targets: [white.sessionId, villager.sessionId, hunter.sessionId] });
    rabbit.send("gifts", { targets: [wolf.sessionId, villager.sessionId] });
    cat.send("cat_sleep", { targetId: white.sessionId });
    await waitFor(() => !state(cat).alive); // everyone done: dawn

    const log = r.publicLog as any[];
    const death = log.find((e) => e.type === "death" && e.cause === "cat");
    assert.strictEqual(death.house, state(white).name); // everyone learns whose house it was
    // The wolf kept one sheep: the village hears the shepherd's count (a room setting), not the rabbit's.
    assert.deepStrictEqual(log.filter((e) => e.type === "gifts_public").map((e) => [e.role, e.count]), [["shepherd", 2]]);
    const mine = (c: any) => r.privateLogs.get(c.sessionId).find((e: any) => e.type === "gifts_back");
    assert.deepStrictEqual([mine(shepherd).count, mine(shepherd).lost, mine(rabbit).count], [2, false, 1]);

    // All three sheep back: no wolf found, and the shepherd's power is gone. No living hunter: the little girl sleeps.
    r.gifts = [{ by: shepherd.sessionId, role: "shepherd", count: 3 }];
    r.catVisits.clear();
    r.resolveNight();
    assert.ok(r.spent.has(shepherd.sessionId));
    state(hunter).alive = false;
    r.startWitchSeerStep();
    assert.ok(!r.awake.has(girl.sessionId) && !r.awake.has(shepherd.sessionId) && r.awake.has(rabbit.sessionId));

    // Both chocolates eaten: no wolf found, and the rabbit's power is gone too.
    r.gifts = [{ by: rabbit.sessionId, role: "rabbit", count: 2 }];
    r.resolveNight();
    assert.ok(r.spent.has(rabbit.sessionId));
    r.startWitchSeerStep();
    assert.ok(!r.awake.has(rabbit.sessionId));
  });

  it("the cat at the house the pack attacks: a ward keeps both alive, a witch's potion only the owner, else both die (house hidden)", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, cat: true, mayor: false, catHouseHidden: true };
    const { room, clients, roles, byRole } = await startGame(mix, 5);
    const r = room as any;
    const cat = byRole("cat").sessionId;
    const [v1, v2, v3] = clients.filter((_: any, i: number) => roles[i] === "villager").map((c: any) => c.sessionId);
    const alive = (id: string) => room.state.players.get(id)!.alive;
    const night = (house: string, victim: string | null, set: () => void = () => {}) => {
      r.catVisits.clear();
      r.catVisits.set(cat, house);
      r.wolfVictim = victim;
      r.revived = null;
      r.protects.clear();
      set();
      r.resolveNight();
    };
    // A protector's ward over the house: the pack's attack came to nothing (no victim), both live.
    night(v1, null, () => r.protects.set("ward", v1));
    assert.deepStrictEqual([alive(cat), alive(v1)], [true, true]);
    // A witch's potion: the owner lives, the cat dies.
    night(v2, v2, () => (r.revived = v2));
    assert.deepStrictEqual([alive(cat), alive(v2)], [false, true]);
    // (The cat back, for the last case.) The pack's attack: both die; the room hides whose house it was.
    room.state.players.get(cat)!.alive = true;
    night(v3, v3);
    assert.deepStrictEqual([alive(cat), alive(v3)], [false, false]);
    const deaths = (r.publicLog as any[]).filter((e) => e.type === "death" && e.cause === "cat");
    assert.ok(deaths.length === 2 && deaths.every((e) => e.house === undefined));
  });

  it("the green wolf steals a newer power and what it carries (the gunner's bullets)", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, greenwolf: true, gunner: true, mayor: false };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    const [green, gunner] = ["greenwolf", "gunner"].map((x) => byRole(x).sessionId);
    r.shots.set(gunner, 1); // one bullet fired already
    r.rob(green, gunner);
    assert.deepStrictEqual([r.powerOf(green), r.powerOf(gunner), r.shots.get(green), r.shots.has(gunner)], ["gunner", "villager", 1, false]);
  });

  it("the priest's holy water kills a wolf or the priest; the alchemist's poison; the mirror sends a villager's attack back", async () => {
    const mix = { ...NO_SPECIALS, wolves: 2, villagers: 1, priest: true, alchemist: true, mirror: true, whitewolf: true, mayor: false };
    const { room, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [priest, alchemist, mirror, wolf, villager, white] =
      ["priest", "alchemist", "mirror", "werewolf", "villager", "whitewolf"].map(byRole);
    const state = (c: any) => room.state.players.get(c.sessionId)!;
    const causes = () => Object.fromEntries((r.publicLog as any[]).filter((e) => e.type === "death").map((e) => [e.name, e.cause]));

    // Never on the first night.
    r.startWitchSeerStep();
    assert.ok(!r.awake.has(priest.sessionId) && !r.awake.has(alchemist.sessionId));

    // Night 2. The alchemist poisons the mirror: it comes back at him. The priest throws at a villager: the priest dies.
    room.state.dayNumber = 2;
    r.startWitchSeerStep();
    assert.ok(r.awake.has(priest.sessionId) && r.awake.has(alchemist.sessionId));
    r.infected.add(alchemist.sessionId); // (a wolf now: the mirror sends his poison back all the same)
    alchemist.send("flask", { targetId: mirror.sessionId });
    priest.send("flask", { targetId: villager.sessionId });
    await waitFor(() => !state(priest).alive);
    assert.deepStrictEqual([state(alchemist).alive, state(mirror).alive, state(villager).alive], [false, true, true]);
    assert.strictEqual(causes()[state(alchemist).name], "mirror");
    assert.strictEqual(causes()[state(priest).name], "priest_fail");
    assert.ok(r.spent.has(mirror.sessionId) && r.spent.has(priest.sessionId)); // one reflection, one flask

    // (Both back on their feet, to try the other outcomes.)
    state(alchemist).alive = state(priest).alive = true;
    // On a wolf, the holy water kills. A protector's ward stops the alchemist's poison.
    r.protects = new Map([["someone", villager.sessionId]]);
    r.flasks = [
      { by: priest.sessionId, target: wolf.sessionId, role: "priest" },
      { by: alchemist.sessionId, target: villager.sessionId, role: "alchemist" },
    ];
    r.resolveNight();
    assert.deepStrictEqual([state(wolf).alive, state(priest).alive, state(villager).alive], [false, true, true]);
    assert.strictEqual(causes()[state(wolf).name], "priest");
    // The wild hunter's trap on the poisoned player: the alchemist dies instead.
    r.protects = new Map();
    r.traps = new Set([villager.sessionId]);
    r.flasks = [{ by: alchemist.sessionId, target: villager.sessionId, role: "alchemist" }];
    r.resolveNight();
    assert.deepStrictEqual([state(alchemist).alive, state(villager).alive], [false, true]);
    // For the holy water the white wolf is a wolf like the others.
    r.traps = new Set();
    r.flasks = [{ by: priest.sessionId, target: white.sessionId, role: "priest" }];
    r.resolveNight();
    assert.deepStrictEqual([state(white).alive, state(priest).alive], [false, true]);
  });

  it("a protector's ward stops the dragon's fire, the white wolf and the holy water, not the guitarist's song", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, dragon: true, priest: true, guitarist: true, whitewolf: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [dragon, priest, guitarist, wolf] = ["dragon", "priest", "guitarist", "werewolf"].map(byRole);
    const [villager, other] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const alive = (c: any) => room.state.players.get(c.sessionId)!.alive;

    // The ward on a villager and on the wolf: the fire, the white wolf's kill and the holy water come to nothing.
    r.protects = new Map([["a", villager.sessionId], ["b", wolf.sessionId]]);
    r.dragonFires = new Map([[dragon.sessionId, villager.sessionId]]);
    r.whiteTargets = new Set([wolf.sessionId]);
    r.flasks = [{ by: priest.sessionId, target: wolf.sessionId, role: "priest" }];
    r.spent.add(dragon.sessionId); // (as when he picks)
    r.resolveNight();
    assert.deepStrictEqual([villager, wolf, dragon, priest].map(alive), [true, true, true, true]);
    assert.ok(r.spent.has(dragon.sessionId)); // his fire is gone all the same: it took nobody

    // The guitarist's song still kills a protected player.
    r.dragonFires = new Map();
    r.whiteTargets = new Set();
    r.flasks = [];
    r.strums = [{ by: guitarist.sessionId, targets: [villager.sessionId, other.sessionId], role: "villager" }];
    r.resolveNight();
    assert.deepStrictEqual([villager, other].map(alive), [false, false]);
  });

  it("the puppet takes the first dead pack wolf's role; the servant takes a dead village player's, fresh", async () => {
    const mix = { ...NO_SPECIALS, wolves: 2, villagers: 1, servant: true, puppet: true, seer: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [servant, puppet, seer] = ["servant", "puppet", "seer"].map(byRole);
    const [wolf, other] = clients.filter((_: any, i: number) => roles[i] === "werewolf");
    assert.strictEqual(r.teamOf(puppet.sessionId), "village"); // until a wolf dies
    r.startWitchSeerStep();
    assert.ok(!r.awake.has(servant.sessionId)); // nobody is dead: nothing to take over

    // The first wolf of the pack dies: the puppet becomes that wolf, and the pack is told.
    const turned = puppet.waitForMessage("puppet_turned");
    r.kill(wolf.sessionId, "vote");
    assert.strictEqual(((await turned) as any).role, "werewolf");
    assert.deepStrictEqual([r.roles.get(puppet.sessionId), r.teamOf(puppet.sessionId)], ["werewolf", "wolves"]);
    assert.ok(r.privateLogs.get(other.sessionId).some((e: any) => e.type === "puppet_joined"));

    // A village player dies: his role is the servant's to take, never the dead wolf's. She sees this very night.
    r.kill(seer.sessionId, "vote");
    assert.deepStrictEqual(r.heirlooms(), [seer.sessionId]);
    r.startWitchSeerStep();
    assert.ok(r.awake.has(servant.sessionId));
    servant.send("inherit", { targetId: wolf.sessionId }); // refused
    const hers = servant.waitForMessage("inherited");
    servant.send("inherit", { targetId: seer.sessionId });
    assert.deepStrictEqual(await hers, { targetId: seer.sessionId, role: "seer", now: true });
    assert.deepStrictEqual([r.powerOf(servant.sessionId), r.teamOf(servant.sessionId)], ["seer", "village"]);
    assert.ok(r.holders("seer").includes(servant.sessionId));
    assert.ok(r.awake.has(servant.sessionId)); // still awake: her new role plays tonight
  });

  it("no wolf alive (a loner plays on): the pack doesn't wake at night", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, alien: true, mayor: false };
    const { room, byRole } = await startGame(mix, 4);
    const r = room as any;
    r.kill(byRole("werewolf").sessionId, "vote");
    const steps = () => (r.publicLog as any[]).filter((e) => e.type === "step" && e.role === "werewolf").length;
    const before = steps();
    r.startWolvesStep();
    assert.notStrictEqual(room.state.nightStep, "wolves");
    assert.strictEqual(steps(), before);
  });

  it("a servant who takes a triple face over starts it again: a seer that night, a witch the next, then a hunter", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, servant: true, tripleface: true, mayor: false };
    const { room, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [servant, face] = ["servant", "tripleface"].map(byRole);
    room.state.dayNumber = 3; // the dead triple face was a hunter by now
    r.kill(face.sessionId, "vote");
    r.startWitchSeerStep();
    const hers = servant.waitForMessage("inherited");
    servant.send("inherit", { targetId: face.sessionId });
    assert.strictEqual(((await hers) as any).now, true);
    assert.ok(r.awake.has(servant.sessionId) && !r.isHunter(servant.sessionId));
    assert.strictEqual(r.faceNight(servant.sessionId), 1); // a seer tonight
    room.state.dayNumber = 4;
    r.startWitchSeerStep();
    assert.ok(r.witchActors.has(servant.sessionId)); // a witch, both potions
    assert.deepStrictEqual(r.potions.get(servant.sessionId), { revive: true, poison: true });
    room.state.dayNumber = 5;
    assert.ok(r.isHunter(servant.sessionId));
  });

  it("the chameleon wolf, voted against while another is put out, takes the role of the first villager who voted him", async () => {
    const mix = { ...NO_SPECIALS, wolves: 0, villagers: 2, chameleonwolf: true, seer: true, hunter: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [chameleon, seer, hunter] = ["chameleonwolf", "seer", "hunter"].map(byRole);
    const [out, villager] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const state = (c: any) => room.state.players.get(c.sessionId)!;
    room.state.phase = "day";
    r.clearVotes();
    const vote = async (voter: any, target: any) => {
      voter.send("day_vote", { targetId: target.sessionId });
      await waitFor(() => state(voter).votedFor === target.sessionId);
    };
    await vote(seer, chameleon); // the first to vote him
    await vote(hunter, chameleon);
    for (const voter of [out, villager, chameleon]) await vote(voter, out);

    const robbed = seer.waitForMessage("role_stolen");
    r.resolveVote();
    assert.deepStrictEqual(await robbed, { by: "chameleonwolf" });
    assert.strictEqual(state(out).alive, false);
    assert.deepStrictEqual([r.powerOf(chameleon.sessionId), r.teamOf(chameleon.sessionId)], ["seer", "wolves"]);
    assert.deepStrictEqual([r.roles.get(seer.sessionId), r.powerOf(hunter.sessionId)], ["villager", "hunter"]);
    assert.strictEqual(r.idsWithRole("chameleonwolf").length, 0); // once
  });

  it("the alien names roles by day: right kills at once, a wrong guess too many kills him", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, alien: true, seer: true, mayor: false };
    const { room, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [alien, seer, villager] = ["alien", "seer", "villager"].map(byRole);
    const state = (c: any) => room.state.players.get(c.sessionId)!;
    const causes = () => Object.fromEntries((r.publicLog as any[]).filter((e) => e.type === "death").map((e) => [e.name, e.cause]));
    const guess = async (target: any, role: string) => {
      const answer = alien.waitForMessage("alien_result");
      alien.send("alien_guess", { targetId: target.sessionId, role });
      return answer;
    };
    assert.strictEqual(r.teamOf(alien.sessionId), "alien"); // a side of his own
    room.state.phase = "day";
    alien.send("alien_guess", { targetId: seer.sessionId, role: "piper" }); // not in this game: refused
    alien.send("alien_guess", { targetId: seer.sessionId, role: "alien" }); // never another loner
    // Wrong, on a village role: one of his five is gone. As often as he likes in a day.
    assert.deepStrictEqual(await guess(seer, "villager"), { targetId: seer.sessionId, role: "villager", right: false, village: 4, wolves: 3 });
    assert.strictEqual((await guess(villager, "werewolf") as any).wolves, 2);
    // Right: that player dies at once.
    assert.strictEqual((await guess(seer, "seer") as any).right, true);
    assert.strictEqual(state(seer).alive, false);
    assert.strictEqual(causes()[state(seer).name], "alien");
    // No wrong guess left on wolves: the next one is his own death.
    room.state.phase = "day";
    r.alienLeft.get(alien.sessionId).wolves = 0;
    await guess(villager, "werewolf");
    assert.strictEqual(state(alien).alive, false);
    assert.strictEqual(causes()[state(alien).name], "alien_fail");
  });

  it("the bomber's bomb goes round at daybreak and blows on its last holder; a loner alone at last wins", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, bomber: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [bomber, wolf] = ["bomber", "werewolf"].map(byRole);
    const [first, second, third] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const state = (c: any) => room.state.players.get(c.sessionId)!;

    r.startWitchSeerStep();
    assert.ok(!r.awake.has(bomber.sessionId)); // never on the first night
    room.state.dayNumber = 2;
    r.startWitchSeerStep();
    bomber.send("bomb_plant", { targetId: first.sessionId, count: 1 }); // two holders at least
    bomber.send("bomb_plant", { targetId: first.sessionId, count: 2 });
    // Daybreak: everyone sees who holds it. Only he can hand it on; on its second holder it blows.
    await waitFor(() => room.state.phase === "bomb");
    assert.strictEqual(room.state.bombHolder, first.sessionId);
    second.send("bomb_pass", { targetId: third.sessionId }); // not his to pass
    first.send("bomb_pass", { targetId: wolf.sessionId });
    await waitFor(() => !state(wolf).alive);
    assert.ok((r.publicLog as any[]).some((e) => e.type === "death" && e.cause === "bomb"));

    // A longer one: it can't go straight back to the player it came from.
    r.bombs = [{ target: first.sessionId, count: 3 }];
    r.nextBomb();
    first.send("bomb_pass", { targetId: second.sessionId });
    await waitFor(() => room.state.bombHolder === second.sessionId);
    assert.ok(!r.bombTargets(second.sessionId).includes(first.sessionId));
    second.send("bomb_pass", { targetId: first.sessionId }); // refused
    second.send("bomb_pass", { targetId: third.sessionId });
    await waitFor(() => !state(third).alive);

    // The bomber, the last one standing: his game.
    for (const c of [first, second]) state(c).alive = false;
    assert.strictEqual(r.endGameIfOver(), true);
    assert.strictEqual(room.state.winner, "bomber");
  });

  it("the piper charms two a night and wins when all are charmed; the guitarist's song; neither bite nor poison kills them", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, piper: true, guitarist: true, witch: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [piper, guitarist, witch, wolf] = ["piper", "guitarist", "witch", "werewolf"].map(byRole);
    const [first, second] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const state = (c: any) => room.state.players.get(c.sessionId)!;
    // The pack's bite comes to nothing on them, and nobody is told (the narrator only says an attack failed).
    assert.strictEqual(r.bites(piper.sessionId), false);
    assert.deepStrictEqual(r.nightNews, ["immune"]);

    room.state.dayNumber = 2;
    r.startWitchSeerStep();
    for (const c of [piper, guitarist, witch]) assert.ok(r.awake.has(c.sessionId));
    const spell = first.waitForMessage("charmed");
    piper.send("charm", { targets: [first.sessionId] }); // two at a time while two are left
    piper.send("charm", { targets: [first.sessionId, second.sessionId] });
    assert.deepStrictEqual(((await spell) as any).ids.sort(), [first.sessionId, second.sessionId].sort()); // they see each other
    // The guitarist names a role and two players: the wolf is one of them, so both die. The witch's poison does nothing to the piper.
    guitarist.send("strum", { targets: [wolf.sessionId, first.sessionId], role: "werewolf" });
    witch.send("witch_poison", { targetId: piper.sessionId });
    await waitFor(() => !state(wolf).alive);
    assert.deepStrictEqual([state(first).alive, state(piper).alive], [false, true]);
    assert.ok((r.publicLog as any[]).filter((e) => e.type === "death").every((e) => e.cause === "guitarist"));

    // Everyone still alive is under the spell: the piper wins at once.
    assert.strictEqual(r.endGameIfOver(), false);
    r.charmed.add(guitarist.sessionId).add(witch.sessionId);
    assert.strictEqual(r.endGameIfOver(), true);
    assert.strictEqual(room.state.winner, "piper");
  });

  it("the killer stabs from night 2, after the wolves: the witch never sees it, a ward stops him, the trap turns on him; no bite kills him or the bomber", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, killer: true, bomber: true, witch: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [killer, bomber, witch] = ["killer", "bomber", "witch"].map(byRole);
    const [first, second, third] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const alive = (c: any) => room.state.players.get(c.sessionId)!.alive;
    assert.strictEqual(r.teamOf(killer.sessionId), "killer"); // a side of his own
    assert.deepStrictEqual([r.bites(killer.sessionId), r.bites(bomber.sessionId)], [false, false]);
    r.nightNews = [];

    const early = witch.waitForMessage("witch_turn");
    r.startKillerStep(); // night 1: he sleeps
    assert.notStrictEqual(room.state.nightStep, "killer");
    await early;
    room.state.dayNumber = 2;
    r.startKillerStep();
    assert.strictEqual(room.state.nightStep, "killer");
    const turn = witch.waitForMessage("witch_turn");
    killer.send("knife", { targetId: killer.sessionId }); // not himself
    killer.send("knife", { targetId: first.sessionId });
    assert.strictEqual(((await turn) as any).victim, null); // the witch is never shown his victim
    r.resolveNight();
    assert.strictEqual(alive(first), false);
    assert.ok((r.publicLog as any[]).some((e) => e.type === "death" && e.cause === "killer"));

    // A protector's ward stops the knife (the narrator's "came to nothing"); on the trapped player he dies himself.
    r.knives = new Map([[killer.sessionId, second.sessionId]]);
    r.protects = new Map([[third.sessionId, second.sessionId]]);
    r.nightNews = [];
    r.resolveNight();
    assert.strictEqual(alive(second), true);
    assert.deepStrictEqual(r.nightNews, ["protected"]);
    r.knives = new Map([[killer.sessionId, third.sessionId]]);
    r.protects = new Map();
    r.traps = new Set([third.sessionId]);
    r.resolveNight();
    assert.deepStrictEqual([alive(third), alive(killer)], [true, false]);
  });

  it("the red wolf's spell does nothing to a loner, and nobody is told; a ward stops the witch's poison, an infected protector's too", async () => {
    const mix = { ...NO_SPECIALS, wolves: 0, villagers: 1, redwolf: true, alien: true, protector: true, witch: true, mayor: false };
    const { room, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [red, alien, protector, witch, villager] = ["redwolf", "alien", "protector", "witch", "villager"].map(byRole);
    room.state.dayNumber = 2;
    r.startRedWolfStep();
    red.send("paralyse", { targetId: alien.sessionId });
    await waitFor(() => r.paralysed.size === 1);
    assert.strictEqual(r.isParalysed(alien.sessionId), false);
    assert.ok(r.privateLogs.get(red.sessionId).some((e: any) => e.type === "paralysed_confirm"));
    assert.ok(!(r.privateLogs.get(alien.sessionId) ?? []).some((e: any) => e.type === "paralysed"));

    r.infect(protector.sessionId);
    assert.ok(r.holders("protector").includes(protector.sessionId)); // infected, he still guards
    r.protects = new Map([[protector.sessionId, villager.sessionId]]);
    r.poisons = new Map([[witch.sessionId, villager.sessionId]]);
    r.resolveNight();
    assert.strictEqual(room.state.players.get(villager.sessionId)!.alive, true);
  });

  it("the servant takes an infected player's role, not his infection; a dead wolfdog shows the side he chose", async () => {
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 1, servant: true, seer: true, wolfdog: true, mayor: false };
    const { room, clients, byRole } = await startGame(mix, 5);
    const r = room as any;
    const [servant, seer, wolfdog] = ["servant", "seer", "wolfdog"].map(byRole);
    const reveals: any[] = [];
    clients[0].onMessage("death_reveal", (m: any) => reveals.push(m));
    r.infect(seer.sessionId);
    r.kill(seer.sessionId, "vote");
    assert.deepStrictEqual(r.heirlooms(), [seer.sessionId]);
    room.state.dayNumber = 2;
    r.startWitchSeerStep();
    const hers = servant.waitForMessage("inherited");
    servant.send("inherit", { targetId: seer.sessionId });
    await hers;
    assert.deepStrictEqual(
      [r.powerOf(servant.sessionId), r.teamOf(servant.sessionId), r.infected.has(servant.sessionId)],
      ["seer", "village", false],
    );

    r.turned.add(wolfdog.sessionId); // he went with the wolves
    r.kill(wolfdog.sessionId, "vote");
    await waitFor(() => reveals.some((m) => m.id === wolfdog.sessionId));
    assert.strictEqual(reveals.find((m) => m.id === wolfdog.sessionId).wolfdogWolves, true);
    assert.strictEqual(reveals.find((m) => m.id === seer.sessionId).wolfdogWolves, undefined);
  });

  it("the mayor election is in the vote log; the host can close the day's chat to the living; emojis by day, the dead's among the dead", async () => {
    const { room, clients, roles } = await startGame({ ...ONE_OF_EACH, mayor: true, noLivingChat: true }, 5, () => 1);
    const r = room as any;
    assert.deepStrictEqual([r.mayorVote.mayor, r.mayorVote.excluded], [true, clients[1].sessionId]);
    assert.strictEqual(Object.keys(r.mayorVote.ballots).length, 5);
    assert.strictEqual(r.voteHistory.length, 0); // not a day's vote

    const wolf = clients[roles.indexOf("werewolf")];
    const [writer, reader] = clients.filter((c: any) => c !== wolf);
    const lines = () => r.chatLog.length + r.wolfChatLog.length;
    wolf.send("chat", { text: "tonight?" }); // night: the pack keeps its chat
    await waitFor(() => r.wolfChatLog.length === 1);
    room.state.phase = "day";
    const refused = writer.waitForMessage("error");
    writer.send("chat", { text: "hello" });
    assert.deepStrictEqual(await refused, { code: "living_chat_off" });
    assert.strictEqual(lines(), 1);

    const seen: any[] = [];
    const mine: any[] = [];
    reader.onMessage("emoji", (m: any) => seen.push(m));
    writer.onMessage("emoji", (m: any) => mine.push(m));
    writer.send("emoji", { id: "heart" });
    await waitFor(() => seen.length === 1);
    room.state.phase = "night";
    r.emojiAt.clear();
    writer.send("emoji", { id: "gg" }); // the living show nothing at night
    await new Promise((done) => setTimeout(done, 200));
    room.state.players.get(writer.sessionId)!.alive = false;
    writer.send("emoji", { id: "sob" }); // dead: for the dead only
    await waitFor(() => mine.length === 2);
    assert.deepStrictEqual(seen, [{ from: writer.sessionId, id: "heart" }]);
    assert.deepStrictEqual(mine.map((m) => m.id), ["heart", "sob"]);
  });

  it("a host who leaves mid-game: the room keeps his face in the lists, and he's its host again when he comes back", async () => {
    const { room, clients } = await startGame({ ...ONE_OF_EACH, wolves: 2, villagers: 0 }); // (the only wolf leaving would end it)
    const host = clients[0];
    const listed = () => (room as any).metadata.host;
    const name = room.state.players.get(host.sessionId)!.name;
    assert.strictEqual(listed(), name);
    await host.leave(true);
    await waitFor(() => room.state.players.get(host.sessionId)?.alive === false);
    assert.strictEqual(listed(), name);
    const back = await colyseus.connectTo(room, { spectator: true, playerId: host.sessionId });
    await waitFor(() => room.state.players.has(back.sessionId));
    assert.strictEqual(room.state.hostId, back.sessionId);
    assert.strictEqual(listed(), name);
  });

  it("holds a dropped spectator's place a while, as a player's seat", async () => {
    const { room } = await startGame();
    const watcher = await colyseus.connectTo(room, { spectator: true, playerId: "watcher" });
    await waitFor(() => room.state.spectators === 1);
    watcher.reconnection.enabled = false; // like an app in the background: the connection goes
    await watcher.leave(false);
    await new Promise((done) => setTimeout(done, 300));
    assert.ok((room as any).spectators.has(watcher.sessionId));
  });

  // ---- the rules spec's wolf team (batch 1, 2026-11) ----

  it("the wolf cub's revenge adds a hunt; the witch saves either victim; the sleepers wake", async function () {
    this.timeout(60_000);
    const mix = {
      ...NO_SPECIALS, wolves: 1, villagers: 3, witch: true, wolfcub: true, dreamwolf: true, fangface: true, wolfsummoner: true, mayor: false, maxPlayers: 9,
    };
    const { room, clients, roles, byRole } = await startGame(mix, 9);
    const r = room as any;
    const [wolf, cub, dream, fang, summoner, witch] = ["werewolf", "wolfcub", "dreamwolf", "fangface", "wolfsummoner", "witch"].map(byRole);
    const [v1, v2, v3] = clients.filter((_: any, i: number) => roles[i] === "villager");
    // The dream wolf and Fang Face sleep apart: the pack knows them, they don't hunt or talk with it.
    assert.deepStrictEqual([r.asleep(dream.sessionId), r.asleep(fang.sessionId), r.nightPack(dream.sessionId)], [true, true, false]);
    assert.ok(r.packIds().includes(dream.sessionId));
    // The cub dies: the dream wolf wakes; the next hunt takes two.
    r.kill(cub.sessionId, "vote");
    assert.deepStrictEqual([r.cubRevenge, r.asleep(dream.sessionId)], [true, false]);
    r.startWolvesStep();
    assert.strictEqual(room.state.nightStep, "wolves");
    wolf.send("wolf_target", { targetId: v1.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    const more = wolf.waitForMessage("hunt_more");
    r.endWolvesStep();
    assert.deepStrictEqual([room.state.nightStep, ((await more) as any).taken], ["wolves_more", [v1.sessionId]]);
    dream.send("wolf_target", { targetId: v1.sessionId }); // the pack's already: refused
    dream.send("wolf_target", { targetId: v2.sessionId });
    await waitFor(() => r.moreHunts[0].votes.size === 1);
    assert.strictEqual(r.moreHunts[0].votes.get(dream.sessionId), v2.sessionId);
    const turn = witch.waitForMessage("witch_turn", STEP);
    r.endWolvesStep();
    assert.deepStrictEqual(((await turn) as any).victims, [v1.sessionId, v2.sessionId]);
    // She saves the second; the first dies.
    const night = v1.waitForMessage("night_result");
    witch.send("witch_revive", { targetId: v2.sessionId });
    witch.send("witch_pass");
    assert.deepStrictEqual(((await night) as any).deaths, [v1.sessionId]);
    assert.ok(r.isAlive(v2.sessionId) && r.isAlive(v3.sessionId));
    assert.strictEqual(r.cubRevenge, false);
    // The last wolf alive: Fang Face wakes and hunts alone.
    for (const w of [wolf, dream, summoner]) r.kill(w.sessionId, "vote");
    assert.deepStrictEqual([r.asleep(fang.sessionId), r.nightPack(fang.sessionId)], [false, true]);
  });

  it("a fruit brute alone can't hunt; the minion knows the wolves, wins only with them; the sorceress finds the seer", async function () {
    this.timeout(60_000);
    const mix = {
      ...NO_SPECIALS, wolves: 0, villagers: 2, seer: true, fruitbrute: true, fangface: true, minion: true, sorceress: true, mayor: false,
    };
    const { room, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [brute, fang, minion, sorc, seer] = ["fruitbrute", "fangface", "minion", "sorceress", "seer"].map(byRole);
    assert.deepStrictEqual([...r.minionSaw].sort(), [brute.sessionId, fang.sessionId].sort());
    const told = r.privateLogs.get(minion.sessionId).find((e: any) => e.type === "your_role");
    assert.strictEqual(told.wolves.length, 2);
    assert.deepStrictEqual([r.teamOf(minion.sessionId), r.isPack(minion.sessionId), r.teamOf(sorc.sessionId)], ["wolves", false, "wolves"]);
    // The sorceress asks of a player: is this the seer?
    r.startWitchSeerStep();
    assert.ok(r.awake.has(sorc.sessionId));
    const found = sorc.waitForMessage("sorceress_result");
    sorc.send("sorceress_peek", { targetId: seer.sessionId });
    assert.deepStrictEqual(await found, { targetId: seer.sessionId, seer: true });
    // Fang Face sleeps while the fruit brute lives; the fruit brute alone among the wolves can't kill.
    assert.ok(r.asleep(fang.sessionId));
    r.kill(fang.sessionId, "vote");
    r.startWolvesStep();
    assert.notStrictEqual(room.state.nightStep, "wolves");
    // The seer dead: the sorceress's power is spent.
    const card = sorc.waitForMessage("role_assigned");
    r.kill(seer.sessionId, "vote");
    assert.strictEqual(((await card) as any).spent, true);
    assert.ok(!r.witchSeerActors().others.includes(sorc.sessionId));
    // The last wolf dies: the minion and the sorceress don't keep the game going, the village wins.
    r.kill(brute.sessionId, "vote");
    assert.ok(r.endGameIfOver());
    assert.strictEqual(room.state.winner, "villagers");
  });

  it("the cursed bitten joins the pack; the shaman's spell and the trickster's disguise fool the seer; the junior's link; the sasquatch", async function () {
    this.timeout(90_000);
    const mix = {
      ...NO_SPECIALS, maxPlayers: 10, wolves: 1, villagers: 2, seer: true, witch: true, cursed: true, sasquatch: true, wolfshaman: true,
      juniorwerewolf: true, wolftrickster: true, mayor: false,
    };
    const { room, clients, roles, byRole } = await startGame(mix, 10);
    const r = room as any;
    const [wolf, shaman, junior, trickster, cursed, sasquatch, seer, witch] = [
      "werewolf", "wolfshaman", "juniorwerewolf", "wolftrickster", "cursed", "sasquatch", "seer", "witch",
    ].map(byRole);
    const [v1, v2] = clients.filter((_: any, i: number) => roles[i] === "villager");
    // Night 1: the pack bites the cursed; the shaman enchants v1, the junior links v2, the trickster takes the look.
    r.startWolvesStep();
    wolf.send("wolf_target", { targetId: cursed.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    const turns = [shaman, junior, trickster].map((c, i) => c.waitForMessage(["shaman_turn", "junior_turn", "trickster_turn"][i]));
    r.endWolvesStep();
    const [, , trick] = (await Promise.all(turns)) as any[];
    assert.deepStrictEqual([room.state.nightStep, trick.victim], ["wolf_powers", cursed.sessionId]);
    const turned = cursed.waitForMessage("turned_wolf");
    const witchTurn = witch.waitForMessage("witch_turn", STEP);
    shaman.send("enchant", { targetId: v1.sessionId });
    junior.send("link", { targetId: v2.sessionId });
    trickster.send("disguise", { take: true });
    // He doesn't die: he's a wolf now, and the witch has no victim to save.
    assert.deepStrictEqual(await turned, { how: "cursed" });
    assert.deepStrictEqual(((await witchTurn) as any).victims, []);
    assert.deepStrictEqual([r.teamOf(cursed.sessionId), r.seenAs(cursed.sessionId)], ["wolves", "werewolf"]);
    const peek = seer.waitForMessage("seer_result");
    seer.send("seer_peek", { targetId: v1.sessionId }); // under the shaman's spell: one of the game's wolf cards
    const spell = (await peek) as any;
    assert.ok(["werewolf", "wolfshaman", "juniorwerewolf", "wolftrickster"].includes(spell.role), spell.role);
    assert.ok(spell.isWerewolf);
    const night = v1.waitForMessage("night_result");
    witch.send("witch_pass");
    assert.deepStrictEqual(((await night) as any).deaths, []);
    assert.ok(!r.spent.has(trickster.sessionId)); // his victim lived: the disguise is still his
    assert.strictEqual(r.links.get(junior.sessionId), v2.sessionId);

    // The junior werewolf dies: his linked player goes with him.
    const linked = v2.waitForMessage("death_reveal");
    r.kill(junior.sessionId, "vote");
    assert.ok(!r.isAlive(v2.sessionId));
    assert.strictEqual(((await linked) as any).cause, "vote"); // (the junior's own reveal first)
    // A day the vote put nobody out: the sasquatch joins the pack, and the second night falls.
    const sasq = sasquatch.waitForMessage("turned_wolf");
    r.completeVote(null, [], "vote");
    assert.deepStrictEqual(await sasq, { how: "sasquatch" });
    assert.strictEqual(r.teamOf(sasquatch.sessionId), "wolves");

    // Night 2: the pack kills v1 and the trickster takes his look — v1's card shows the trickster's.
    await waitFor(() => room.state.nightStep === "wolves", 15_000);
    wolf.send("wolf_target", { targetId: v1.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    const trickTurn = trickster.waitForMessage("trickster_turn");
    r.endWolvesStep();
    await trickTurn;
    trickster.send("disguise", { take: true });
    shaman.send("power_pass");
    await waitFor(() => room.state.nightStep === "witch_seer");
    const reveal = witch.waitForMessage("death_reveal");
    witch.send("witch_pass");
    seer.send("seer_peek", { targetId: trickster.sessionId });
    const shown = (await reveal) as any;
    assert.deepStrictEqual([shown.id, shown.role], [v1.sessionId, "wolftrickster"]);
    assert.deepStrictEqual([r.seenAs(trickster.sessionId), r.spent.has(trickster.sessionId)], ["villager", true]);
  });

  it("the shadow wolf's secret vote: from then on nobody sees who votes for whom, only the result", async function () {
    this.timeout(30_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, shadowwolf: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 5);
    const r = room as any;
    const shadow = byRole("shadowwolf");
    const [a, b, c] = clients.filter((_: any, i: number) => roles[i] === "villager");
    r.openDebate();
    a.send("day_vote", { targetId: b.sessionId });
    await waitFor(() => room.state.players.get(a.sessionId)?.votedFor === b.sessionId);
    const mine = a.waitForMessage("secret_vote");
    shadow.send("shadow");
    assert.deepStrictEqual(await mine, { mine: b.sessionId }); // his own vote, to him only
    assert.ok([...room.state.players.values()].every((p) => !p.votedFor)); // off the table
    c.send("day_vote", { targetId: b.sessionId });
    await waitFor(() => r.hiddenVotes.size === 2);
    assert.strictEqual(room.state.players.get(c.sessionId)?.votedFor, "");
    const result = a.waitForMessage("vote_result");
    r.resolveVote();
    const res = (await result) as any;
    assert.deepStrictEqual([res.excluded, res.ballots], [b.sessionId, {}]);
    assert.ok(r.publicLog.some((e: any) => e.type === "shadow_vote"));
    assert.ok(r.spent.has(shadow.sessionId));
  });

  // ---- the rules spec's village night roles (batch 2, 2026-11) ----

  it("the leprechaun's luck moves the pack's bite; the lookout sees the wolf; the spirit seer and the insomniac at dawn", async function () {
    this.timeout(60_000);
    const mix = {
      ...NO_SPECIALS, wolves: 1, villagers: 3, leprechaun: true, lookout: true, insomniac: true, spiritseer: true, mayor: false,
      maxPlayers: 8,
    };
    const { room, clients } = await startGame(mix, 8);
    const r = room as any;
    // The table, seat by seat (the deal rearranged): the marked villager sits between the wolf and the leprechaun.
    const seats = [...room.state.players.keys()];
    const layout = ["werewolf", "villager", "leprechaun", "lookout", "villager", "insomniac", "villager", "spiritseer"];
    layout.forEach((role, i) => {
      r.roles.set(seats[i], role);
      r.powers.set(seats[i], role);
    });
    const c = seats.map((id) => clients.find((x: any) => x.sessionId === id));
    r.lastLucky.set(seats[2], seats[3]); // (last night's mark)
    r.startLeprechaunStep();
    assert.strictEqual(room.state.nightStep, "leprechaun");
    const refused = c[2].waitForMessage("error");
    c[2].send("lucky", { targetId: seats[3] }); // not the same player two nights in a row
    assert.deepStrictEqual(await refused, { code: "same_lucky" });
    c[2].send("lucky", { targetId: seats[1] });
    await waitFor(() => room.state.nightStep === "wolves");
    c[0].send("wolf_target", { targetId: seats[1] });
    await waitFor(() => r.wolfVotes.size === 1);
    r.endWolvesStep();
    // Not on the wolf beside him: the bite goes to his other neighbour, the leprechaun himself.
    assert.strictEqual(r.wolfTarget, seats[2]);
    await waitFor(() => room.state.nightStep === "witch_seer");
    assert.deepStrictEqual([...r.awake].sort(), [seats[3], seats[7]].sort());
    const [saw, spirit, insomniac] = [[3, "lookout_result"], [7, "spirit_result"], [5, "insomniac_result"]].map(([i, m]) =>
      c[i as number].waitForMessage(m as string));
    const night = c[1].waitForMessage("night_result");
    c[3].send("lookout", { targetId: seats[2] });
    c[7].send("spirit_peek", { a: seats[0], b: seats[6] });
    assert.deepStrictEqual(await saw, { targetId: seats[2], ids: [seats[0]] }); // the wolf came, after the luck
    assert.deepStrictEqual(await spirit, { ids: [seats[0], seats[6]], yes: true }); // the wolf killed tonight
    assert.deepStrictEqual(await insomniac, { yes: false }); // her two neighbours, plain villagers, slept
    assert.deepStrictEqual(((await night) as any).deaths, [seats[2]]);
  });

  it("the beholder and the count at the deal; the medium asks the dead; bloody mary; the fortune card; the loudmouth", async function () {
    this.timeout(60_000);
    const mix = {
      ...NO_SPECIALS, wolves: 2, villagers: 0, seer: true, loudmouth: true, fortuneteller: true, medium: true, bloodymary: true,
      beholder: true, count: true, mayor: false, maxPlayers: 9,
    };
    const { room, clients, roles, byRole } = await startGame(mix, 9);
    const r = room as any;
    const [loud, teller, medium, mary, beholder, count, seer] = [
      "loudmouth", "fortuneteller", "medium", "bloodymary", "beholder", "count", "seer",
    ].map(byRole);
    const v = beholder; // (the fortune card's holder)
    const wolves = clients.filter((_: any, i: number) => roles[i] === "werewolf");
    // The beholder learns the seer; the count, the wolves on each half of the table.
    const told = r.privateLogs.get(beholder.sessionId).find((e: any) => e.type === "your_role");
    assert.deepStrictEqual(told.seers, [r.nameOf(seer.sessionId)]);
    const seats = [...room.state.players.keys()];
    const i = seats.indexOf(count.sessionId);
    const round = seats.map((_, k) => seats[(i + 1 + k) % 9]).slice(0, -1);
    const left = round.slice(0, 4), right = round.slice(4).reverse();
    const isWolf = (id: string) => roles[clients.findIndex((c: any) => c.sessionId === id)] === "werewolf";
    assert.deepStrictEqual(r.countSaw.get(count.sessionId), {
      left, right, leftWolves: left.filter(isWolf).length, rightWolves: right.filter(isWolf).length,
    });
    // Bloody mary died: she wakes with the medium, the loudmouth and the fortune teller.
    r.kill(mary.sessionId, "wolves"); // (the pack: her hand reaches a wolf)
    r.startWitchSeerStep();
    for (const c of [loud, teller, medium, mary]) assert.ok(r.awake.has(c.sessionId));
    const question = mary.waitForMessage("medium_question");
    medium.send("medium_ask", { targetId: mary.sessionId, text: "  Is the wolf on my left?  " });
    assert.deepStrictEqual(await question, { text: "Is the wolf on my left?" });
    const answer = medium.waitForMessage("medium_answer");
    mary.send("medium_reply", { yes: true });
    assert.deepStrictEqual(await answer, { targetId: mary.sessionId, yes: true });
    const night = v.waitForMessage("night_result");
    mary.send("mary_pick", { targetId: wolves[0].sessionId });
    loud.send("shout", { targetId: wolves[1].sessionId });
    teller.send("fortune_card", { targetId: v.sessionId });
    seer.send("seer_peek", { targetId: v.sessionId });
    const res = (await night) as any;
    assert.deepStrictEqual(res.deaths, [wolves[0].sessionId]);
    assert.ok(r.publicLog.some((e: any) => e.type === "death" && e.cause === "bloodymary"));
    assert.strictEqual(r.cards.get(v.sessionId), 1);
    // By day the card shows its holder's true card to everyone.
    await waitFor(() => room.state.phase === "day", 15_000);
    v.send("play_card");
    await waitFor(() => room.state.players.get(v.sessionId)?.revealedRole === "beholder");
    assert.ok(r.publicLog.some((e: any) => e.type === "card_played"));
    // The loudmouth dies: his pick's card is shown.
    r.kill(loud.sessionId, "vote");
    assert.strictEqual(room.state.players.get(wolves[1].sessionId)?.revealedRole, "werewolf");
    assert.ok(r.isAlive(wolves[1].sessionId));
    assert.ok(r.publicLog.some((e: any) => e.type === "loudmouth_reveal"));
  });

  // ---- the rules spec's village passives and day powers (batch 3, 2026-11) ----

  it("the room's actorPicks: the actor picks his three cards from the roles nobody was dealt, then plays one; late, three at random", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, seer: true, drunk: true, actor: true, actorPicks: true, mayor: false };
    const { room, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [actor, drunk] = ["actor", "drunk"].map(byRole);
    // No cards yet: his choices, every night power nobody was dealt (the drunk's to come excluded).
    const choices: string[] = r.actorChoices.get(actor.sessionId);
    assert.ok(!r.actorCards.has(actor.sessionId));
    assert.ok(choices.length >= 3 && !choices.includes("seer") && !choices.includes(r.drunkAs.get(drunk.sessionId)));
    const told = actor.waitForMessage("role_assigned");
    r.startActorStep();
    assert.strictEqual(room.state.nightStep, "actor");
    assert.ok(room.state.phaseEndsAt - Date.now() > room.state.stepSeconds * 1000 + 15_000); // (his 20 seconds more)
    // Two cards, a dealt role or one twice: refused. Three of his choices: his cards.
    for (const roles of [choices.slice(0, 2), ["seer", choices[0], choices[1]], [choices[0], choices[0], choices[1]]]) actor.send("actor_pick", { roles });
    actor.send("actor_pick", { roles: choices.slice(0, 3) });
    await waitFor(() => r.actorCards.has(actor.sessionId));
    assert.deepStrictEqual([r.actorCards.get(actor.sessionId), r.actorChoices.has(actor.sessionId)], [choices.slice(0, 3), false]);
    await told;
    // He plays one of them tonight, as usual.
    const card = choices.slice(0, 3).find((c) => r.playableTonight(c));
    actor.send("act_card", { role: card });
    await waitFor(() => r.powerOf(actor.sessionId) === card);

    // Another actor who doesn't pick in time: three of his choices, at random, once the step is over.
    r.powers.set(actor.sessionId, "actor"); // (dawn: an actor again)
    r.actorCards.delete(actor.sessionId);
    r.actorChoices.set(actor.sessionId, ["seer", "protector", "lookout", "fox"]);
    r.startActorStep();
    r.afterStep();
    const late: string[] = r.actorCards.get(actor.sessionId);
    assert.ok(late.length === 3 && late.every((c) => ["seer", "protector", "lookout", "fox"].includes(c)) && !r.actorChoices.size);
  });

  it("the ghost starts alive; the actor plays a card a night; the tough guy's wound; the diseased; the drunk", async function () {
    this.timeout(90_000);
    const mix = {
      ...NO_SPECIALS, wolves: 1, villagers: 1, toughguy: true, diseased: true, drunk: true, actor: true, ghost: true, mayor: false,
    };
    const { room, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [wolf, tough, sick, drunk, actor, ghost] = ["werewolf", "toughguy", "diseased", "drunk", "actor", "ghost"].map(byRole);
    // The ghost starts alive, a villager like any other.
    assert.deepStrictEqual([r.isAlive(ghost.sessionId), room.state.players.get(ghost.sessionId)?.revealedRole], [true, ""]);
    // Three cards for the actor, a role for the drunk: none of them dealt, none twice.
    const cards = r.actorCards.get(actor.sessionId);
    const hidden = r.drunkAs.get(drunk.sessionId);
    assert.strictEqual(new Set([...cards, hidden]).size, 4);
    assert.ok([...cards, hidden].every((c: string) => !r.dealt.has(c)));
    assert.strictEqual(r.seenAs(drunk.sessionId), "villager");

    // Night 1: the actor plays the seer's card; the pack bites the tough guy, who lives (wounded).
    r.actorCards.set(actor.sessionId, ["seer", "protector", "lookout"]);
    r.startActorStep();
    actor.send("act_card", { role: "seer" });
    await waitFor(() => r.powerOf(actor.sessionId) === "seer");
    r.startWolvesStep();
    wolf.send("wolf_target", { targetId: tough.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    const wound = tough.waitForMessage("wounded", STEP);
    const night1 = wolf.waitForMessage("night_result", STEP);
    r.endWolvesStep();
    await waitFor(() => room.state.nightStep === "witch_seer");
    actor.send("seer_peek", { targetId: sick.sessionId });
    await wound;
    assert.deepStrictEqual(((await night1) as any).deaths, []);
    assert.deepStrictEqual([r.powerOf(actor.sessionId), r.actorCards.get(actor.sessionId)], ["actor", ["protector", "lookout"]]);

    // Night 2: the pack eats the diseased; the tough guy dies of his wound.
    r.completeVote(null, [], "vote");
    await waitFor(() => room.state.nightStep === "actor", 15_000);
    actor.send("power_pass");
    await waitFor(() => room.state.nightStep === "wolves", 15_000);
    const night2 = wolf.waitForMessage("night_result", STEP);
    wolf.send("wolf_target", { targetId: sick.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    r.endWolvesStep();
    assert.deepStrictEqual([...((await night2) as any).deaths].sort(), [sick.sessionId, tough.sessionId].sort());
    assert.ok(r.publicLog.some((e: any) => e.type === "death" && e.cause === "wounds"));

    // Night 3: the pack is sick, no hunt; the drunk wakes up with his role.
    const sober = drunk.waitForMessage("drunk_sober", 15_000);
    r.completeVote(null, [], "vote");
    assert.deepStrictEqual(await sober, { role: hidden });
    assert.strictEqual(r.roles.get(drunk.sessionId), hidden);
    await waitFor(() => r.privateLogs.get(wolf.sessionId).some((e: any) => e.type === "pack_sick"), 30_000); // (his role may wake first)
    assert.notStrictEqual(room.state.nightStep, "wolves");
  });

  it("by day: the gunner shoots, the troublemaker's two votes, the flower child's save, the ghost's vote", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, gunner: true, troublemaker: true, flowerchild: true, ghost: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [wolf, gunner, trouble, flower, ghost] = ["werewolf", "gunner", "troublemaker", "flowerchild", "ghost"].map(byRole);
    const [v1, v2] = clients.filter((_: any, i: number) => roles[i] === "villager");
    r.kill(ghost.sessionId, "vote"); // the ghost is dead: from now on he votes from the grave
    room.state.dayNumber = 2; // (no shot on the first day)
    r.openDebate();
    // The gunner waits a few seconds into the day, then shoots once: everyone sees who he is.
    const early = gunner.waitForMessage("error");
    gunner.send("shoot", { targetId: v1.sessionId });
    assert.deepStrictEqual(await early, { code: "gun_wait" });
    r.dayOpenedAt -= 11_000;
    gunner.send("shoot", { targetId: v1.sessionId });
    await waitFor(() => !r.isAlive(v1.sessionId));
    assert.strictEqual(room.state.players.get(gunner.sessionId)?.revealedRole, "gunner");
    assert.ok(r.publicLog.some((e: any) => e.type === "death" && e.cause === "gunner"));
    await waitFor(() => room.state.phase === "day", 15_000); // (two cards to reveal: the ghost's, v1's)
    gunner.send("shoot", { targetId: v2.sessionId }); // one a day
    // Two votes today; the ghost votes from the grave.
    trouble.send("trouble");
    await waitFor(() => r.troubleDay === 2);
    for (const c of [ghost, wolf, gunner]) c.send("day_vote", { targetId: v2.sessionId });
    await waitFor(() => room.state.players.get(ghost.sessionId)?.votedFor === v2.sessionId);
    assert.ok(r.isAlive(v2.sessionId));
    // The vote puts v2 out: the flower child saves him; the second vote follows.
    r.resolveVote();
    assert.deepStrictEqual([room.state.phase, room.state.judgeTarget], ["flower", v2.sessionId]);
    flower.send("flower", { save: true });
    await waitFor(() => room.state.phase === "day");
    assert.ok(r.isAlive(v2.sessionId));
    assert.ok(r.publicLog.some((e: any) => e.type === "flower_saved"));
    assert.ok(r.publicLog.some((e: any) => e.type === "trouble_second"));
    // The second vote: the wolf goes out, the village wins.
    for (const c of [ghost, gunner, trouble, flower, v2]) c.send("day_vote", { targetId: wolf.sessionId });
    await waitFor(() => room.state.players.get(v2.sessionId)?.votedFor === wolf.sessionId);
    const result = wolf.waitForMessage("vote_result");
    r.resolveVote();
    assert.ok(Object.keys(((await result) as any).ballots).includes(ghost.sessionId));
    await waitFor(() => room.state.phase === "gameover");
    assert.strictEqual(room.state.winner, "villagers");
  });

  // ---- the rules spec's solo roles (batch 4, 2026-11) ----

  it("the vampires bite and turn; the arsonist douses then burns; the bandit recruits or kills; the chupacabra; the cannibal's hunger", async function () {
    this.timeout(90_000);
    const mix = {
      ...NO_SPECIALS, wolves: 1, villagers: 3, vampire: true, chupacabra: true, arsonist: true, bandit: true, cannibal: true,
      mayor: false, maxPlayers: 9,
    };
    const { room, clients, roles, byRole } = await startGame(mix, 9);
    const r = room as any;
    const [wolf, vamp, chupa, arson, bandit, cannibal] = ["werewolf", "vampire", "chupacabra", "arsonist", "bandit", "cannibal"].map(byRole);
    const [v1, v2, v3] = clients.filter((_: any, i: number) => roles[i] === "villager");
    // Night 1: the vampire, the arsonist and the bandit (alone) wake; the killers wait for night 2.
    r.startWitchSeerStep();
    assert.deepStrictEqual([vamp, arson, bandit].map((c) => r.awake.has(c.sessionId)), [true, true, true]);
    assert.deepStrictEqual([chupa, cannibal].map((c) => r.awake.has(c.sessionId)), [false, false]);
    const night1 = wolf.waitForMessage("night_result");
    vamp.send("bite", { targetId: v1.sessionId });
    arson.send("douse", { targets: [v2.sessionId, v3.sessionId] });
    bandit.send("bandit_pick", { targetId: wolf.sessionId, recruit: true }); // a wolf: refused
    assert.deepStrictEqual(((await night1) as any).deaths, []);
    // v1 is a vampire from this dawn.
    assert.deepStrictEqual([r.roles.get(v1.sessionId), r.teamOf(v1.sessionId)], ["vampire", "vampire"]);
    assert.deepStrictEqual([...r.doused].sort(), [v2.sessionId, v3.sessionId].sort());
    assert.ok(r.privateLogs.get(bandit.sessionId).some((e: any) => e.type === "recruit_refused"));

    // Night 2: the two vampires vote. The pack's bite can't touch the cannibal; the vampires' bite fails on the wolf,
    // and their bite is gone for good (the wolf isn't told).
    r.completeVote(null, [], "vote");
    await waitFor(() => room.state.nightStep === "wolves", 15_000);
    wolf.send("wolf_target", { targetId: cannibal.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    r.endWolvesStep();
    await waitFor(() => room.state.nightStep === "witch_seer", 15_000);
    const night2 = wolf.waitForMessage("night_result");
    vamp.send("bite", { targetId: wolf.sessionId });
    v1.send("bite", { targetId: wolf.sessionId });
    chupa.send("chupa_pick", { targetId: v2.sessionId }); // not a wolf, and a wolf lives: nothing
    arson.send("ignite");
    bandit.send("bandit_pick", { targetId: chupa.sessionId, recruit: false });
    cannibal.send("power_pass"); // he waits: hungrier
    assert.deepStrictEqual([...((await night2) as any).deaths].sort(), [v2.sessionId, v3.sessionId, chupa.sessionId].sort());
    assert.ok(!r.privateLogs.get(wolf.sessionId).some((e: any) => e.type === "vampire_tried"));
    assert.ok(r.fangsGone && r.privateLogs.get(vamp.sessionId).some((e: any) => e.type === "fangs_gone"));
    assert.strictEqual(r.hunger.get(cannibal.sessionId), 1);

    // Night 3: the vampires sleep now; the cannibal eats two at once.
    r.completeVote(null, [], "vote");
    await waitFor(() => room.state.nightStep === "wolves", 15_000);
    r.endWolvesStep();
    await waitFor(() => room.state.nightStep === "witch_seer", 15_000);
    assert.ok(!r.awake.has(vamp.sessionId) && !r.awake.has(v1.sessionId));
    const night3 = wolf.waitForMessage("night_result");
    cannibal.send("eat", { targets: [wolf.sessionId, bandit.sessionId] });
    for (const c of [vamp, v1, arson, bandit]) c.send("power_pass");
    assert.deepStrictEqual([...((await night3) as any).deaths].sort(), [wolf.sessionId, bandit.sessionId].sort());
    assert.ok(r.publicLog.some((e: any) => e.type === "death" && e.cause === "cannibal"));
  });

  it("the sects; the necromancer raises the seer for a night; the sectarian wins before the village", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, seer: true, sectarian: true, necromancer: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [wolf, seer, sect, necro] = ["werewolf", "seer", "sectarian", "necromancer"].map(byRole);
    const [v1, v2] = clients.filter((_: any, i: number) => roles[i] === "villager");
    // Everyone is in a sect, three and three.
    assert.strictEqual(r.sects.size, 6);
    assert.deepStrictEqual([...r.sects.values()].filter((x: string) => x === "sun").length, 3);
    // The seer dies; the necromancer raises her and looks tonight, then is a necromancer again.
    r.kill(seer.sessionId, "vote");
    const turn = necro.waitForMessage("necro_turn");
    r.startNecromancerStep();
    assert.deepStrictEqual(await turn, { corpses: [seer.sessionId] });
    necro.send("raise", { targetId: seer.sessionId });
    await waitFor(() => r.powerOf(necro.sessionId) === "seer");
    r.startWitchSeerStep();
    const saw = necro.waitForMessage("seer_result");
    const night = wolf.waitForMessage("night_result");
    necro.send("seer_peek", { targetId: wolf.sessionId });
    assert.strictEqual(((await saw) as any).role, "werewolf");
    await night;
    assert.deepStrictEqual([r.powerOf(necro.sessionId), r.corpses()], ["necromancer", []]);
    // The sects, set: the sectarian, the necromancer and v1 against the wolf, v2 and the seer.
    r.sects = new Map([
      [sect.sessionId, "sun"], [necro.sessionId, "sun"], [v1.sessionId, "sun"],
      [wolf.sessionId, "moon"], [v2.sessionId, "moon"], [seer.sessionId, "moon"],
    ]);
    r.kill(v2.sessionId, "vote");
    assert.ok(!r.endGameIfOver()); // (the wolf lives)
    r.kill(wolf.sessionId, "vote");
    assert.ok(r.endGameIfOver());
    assert.strictEqual(room.state.winner, "sectarian"); // before the village's win
  });

  it("every loner holds the game open; no wolf's power touches them, the priest's holy water does (his rules, 2026-11-11)", async function () {
    this.timeout(60_000);
    const mix = {
      ...NO_SPECIALS, wolves: 0, villagers: 2, juniorwerewolf: true, priest: true, killer: true, sectarian: true, necromancer: true,
      mayor: false,
    };
    const { room, clients, roles, byRole } = await startGame(mix, 7);
    const r = room as any;
    const [junior, priest, killer, sect, necro] = ["juniorwerewolf", "priest", "killer", "sectarian", "necromancer"].map(byRole);
    const [v1, v2] = clients.filter((_: any, i: number) => roles[i] === "villager");
    const alive = (c: any) => room.state.players.get(c.sessionId)!.alive;
    // The sectarian and the necromancer: no bite (nor infection) on them any more.
    assert.deepStrictEqual([r.bites(sect.sessionId), r.bites(necro.sessionId)], [false, false]);
    // The priest's holy water kills a loner, and the priest lives.
    r.flasks = [{ by: priest.sessionId, target: killer.sessionId, role: "priest" }];
    r.resolveNight();
    assert.deepStrictEqual([alive(killer), alive(priest)], [false, true]);
    // The junior werewolf's link doesn't take a loner with him.
    r.sects = new Map(clients.map((c: any) => [c.sessionId, c === v1 ? "moon" : "sun"])); // (v1 keeps the sectarian from winning)
    r.links.set(junior.sessionId, sect.sessionId);
    r.kill(junior.sessionId, "vote");
    assert.ok(alive(sect));
    // No wolf left, but the sectarian and the necromancer live: the village hasn't won.
    assert.ok(!r.endGameIfOver());
    r.kill(sect.sessionId, "vote");
    assert.ok(!r.endGameIfOver()); // (the necromancer)
    for (const c of [priest, v1, v2]) r.kill(c.sessionId, "vote");
    assert.ok(r.endGameIfOver());
    assert.strictEqual(room.state.winner, "necromancer"); // the last one standing
  });

  // ---- the wolf summoner plays a dead wolf's power (his change, 2026-11-09) ----

  it("the summoner plays a dead father wolf's infection, once a game; a dead wolf with nothing left isn't his to call", async function () {
    this.timeout(60_000);
    const mix = {
      ...NO_SPECIALS, maxPlayers: 9, wolves: 2, villagers: 3, wolfsummoner: true, fatherwolf: true, blackwolf: true, shadowwolf: true,
      mayor: false,
    };
    const { room, clients, roles, byRole } = await startGame(mix, 9);
    const r = room as any;
    const [summoner, father, black, shadow] = ["wolfsummoner", "fatherwolf", "blackwolf", "shadowwolf"].map(byRole);
    const [wolf, plain] = clients.filter((_: any, i: number) => roles[i] === "werewolf");
    const [v1] = clients.filter((_: any, i: number) => roles[i] === "villager");
    for (const w of [plain, father, black, shadow]) r.kill(w.sessionId, "vote");
    // A plain werewolf has no power to lend.
    const callable = [father, black, shadow].map((c) => c.sessionId).sort();
    assert.deepStrictEqual(r.summonable().sort(), callable);
    room.state.dayNumber = 2;
    const turn = summoner.waitForMessage("summon_turn");
    r.startSummonerStep();
    assert.strictEqual(room.state.nightStep, "wolf_summoner");
    assert.deepStrictEqual(Object.keys(((await turn) as any).wolves).sort(), callable);
    summoner.send("summon", { targetId: father.sessionId });
    await waitFor(() => room.state.nightStep === "wolves");
    assert.strictEqual(r.powerOf(summoner.sessionId), "fatherwolf");
    // He hunts with the pack, then infects its victim as the father would have.
    wolf.send("wolf_target", { targetId: v1.sessionId });
    summoner.send("wolf_target", { targetId: v1.sessionId });
    await waitFor(() => r.wolfVotes.size === 2);
    const fatherTurn = summoner.waitForMessage("father_turn");
    r.endWolvesStep();
    assert.deepStrictEqual(await fatherTurn, { victim: v1.sessionId });
    assert.strictEqual(r.moreHunts.length, 0); // (no extra hunt any more)
    const night = v1.waitForMessage("night_result");
    summoner.send("infect", { infect: true });
    assert.deepStrictEqual(((await night) as any).deaths, []);
    assert.ok(r.infected.has(v1.sessionId));
    // At dawn he's a wolf summoner again, his summoning spent.
    assert.deepStrictEqual([r.powerOf(summoner.sessionId), r.spent.has(summoner.sessionId)], ["wolfsummoner", true]);
  });

  it("a summoned green wolf steals for the dead green wolf, and the summoner plays the stolen witch that night", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, witch: true, wolfsummoner: true, greenwolf: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [wolf, summoner, green, witch] = ["werewolf", "wolfsummoner", "greenwolf", "witch"].map(byRole);
    const [v1, v2] = clients.filter((_: any, i: number) => roles[i] === "villager");
    r.kill(green.sessionId, "vote");
    room.state.dayNumber = 2;
    r.startSummonerStep();
    const greenTurn = summoner.waitForMessage("green_turn");
    summoner.send("summon", { targetId: green.sessionId });
    await greenTurn;
    assert.strictEqual(room.state.nightStep, "green_wolf");
    summoner.send("green_guess", { targetId: witch.sessionId, role: "witch" });
    await waitFor(() => r.powerOf(summoner.sessionId) === "witch");
    // The power is the dead green wolf's; the witch is a simple villager now.
    assert.deepStrictEqual([r.powerOf(green.sessionId), r.roles.get(witch.sessionId)], ["witch", "villager"]);
    await waitFor(() => room.state.nightStep === "wolves");
    wolf.send("wolf_target", { targetId: v1.sessionId });
    await waitFor(() => r.wolfVotes.size === 1);
    const witchTurn = summoner.waitForMessage("witch_turn", STEP);
    r.endWolvesStep();
    assert.strictEqual(((await witchTurn) as any).victim, v1.sessionId);
    const night = v1.waitForMessage("night_result");
    summoner.send("witch_poison", { targetId: v2.sessionId });
    summoner.send("witch_pass");
    assert.deepStrictEqual([...((await night) as any).deaths].sort(), [v1.sessionId, v2.sessionId].sort());
    assert.deepStrictEqual([r.powerOf(summoner.sessionId), r.spent.has(summoner.sessionId)], ["wolfsummoner", true]);
  });

  it("a stolen hunter's power can't play tonight: the hunter loses it, the dead green wolf keeps it", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 2, hunter: true, wolfsummoner: true, greenwolf: true, mayor: false };
    const { room, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [summoner, green, hunter] = ["wolfsummoner", "greenwolf", "hunter"].map(byRole);
    r.kill(green.sessionId, "vote");
    room.state.dayNumber = 2;
    r.startSummonerStep();
    const greenTurn = summoner.waitForMessage("green_turn");
    summoner.send("summon", { targetId: green.sessionId });
    await greenTurn;
    const result = summoner.waitForMessage("green_result");
    summoner.send("green_guess", { targetId: hunter.sessionId, role: "hunter" });
    assert.strictEqual(((await result) as any).right, true);
    assert.deepStrictEqual(
      [r.powerOf(green.sessionId), r.roles.get(hunter.sessionId), r.powerOf(summoner.sessionId), r.spent.has(summoner.sessionId)],
      ["hunter", "villager", "wolfsummoner", true],
    );
  });

  it("a summoned shadow wolf: the next day's vote is secret", async function () {
    this.timeout(60_000);
    const mix = { ...NO_SPECIALS, wolves: 1, villagers: 3, wolfsummoner: true, shadowwolf: true, mayor: false };
    const { room, clients, roles, byRole } = await startGame(mix, 6);
    const r = room as any;
    const [summoner, shadow] = ["wolfsummoner", "shadowwolf"].map(byRole);
    const [a, b] = clients.filter((_: any, i: number) => roles[i] === "villager");
    r.kill(shadow.sessionId, "vote");
    room.state.dayNumber = 2;
    r.startSummonerStep();
    summoner.send("summon", { targetId: shadow.sessionId });
    await waitFor(() => r.shadowSummoned);
    assert.ok(r.spent.has(summoner.sessionId));
    const mine = a.waitForMessage("secret_vote");
    r.openDebate();
    await mine;
    a.send("day_vote", { targetId: b.sessionId });
    await waitFor(() => r.hiddenVotes?.size === 1);
    assert.strictEqual(room.state.players.get(a.sessionId)?.votedFor, "");
    assert.ok(r.publicLog.some((e: any) => e.type === "shadow_vote"));
  });
});
