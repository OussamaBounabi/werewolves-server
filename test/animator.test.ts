import assert from "assert";
import { ANIM, Animator, type AnimatorTable } from "../src/rooms/animator.js";

/** A table of five, a to e (b is the mayor); its clock is moved by hand. */
function table() {
  const t = {
    alive: ["a", "b", "c", "d", "e"],
    defends: true,
    quiet: new Set<string>(),
    votes: new Map<string, string>(),
    over: 0,
    timers: [] as { ms: number; then: () => void }[],
  };
  const api: AnimatorTable = {
    living: () => t.alive,
    mayTalk: (id) => t.alive.includes(id) && !t.quiet.has(id),
    voters: () => t.alive.filter((id) => !t.quiet.has(id)),
    mayVote: (id) => t.alive.includes(id) && !t.quiet.has(id),
    mayBeVoted: (id) => t.alive.includes(id) && !t.quiet.has(id),
    mayor: () => "b",
    clearVotes: () => t.votes.clear(),
    vote: (voter, target) => void t.votes.set(voter, target),
    tally: (id) => [...t.votes].reduce((n, [v, x]) => n + (x === id ? (v === "b" ? 2 : 1) : 0), 0),
    defends: () => t.defends,
    voteOver: () => void t.over++,
    after: (ms, then) => {
      const timer = { ms, then };
      t.timers.push(timer);
      return { clear: () => void (t.timers = t.timers.filter((x) => x !== timer)) };
    },
  };
  const ring = () => {
    const timer = t.timers.shift();
    assert.ok(timer, "no timer runs");
    timer.then();
  };
  const a = new Animator("anim", api);
  a.day();
  return { t, a, ring };
}

describe("the animator", () => {
  it("opens and closes mics; a raised hand falls once he's heard", () => {
    const { a } = table();
    assert.ok(!a.talks("a"));
    a.hand("c");
    a.hand("a");
    a.hand("e");
    a.hand("e"); // (lowered again)
    assert.deepStrictEqual(a.hands, ["c", "a"]);
    a.mic("c", true);
    assert.deepStrictEqual([a.talks("c"), a.hands], [true, ["a"]]);
    a.mics(true);
    assert.ok(["a", "b", "c", "d", "e"].every((id) => a.talks(id)));
    a.mics(false);
    assert.ok(!a.talks("c"));
  });

  it("the debate goes round by itself with a set length, skipping who can't talk, and stops once round", () => {
    const { t, a, ring } = table();
    t.quiet.add("e");
    a.seconds = 30;
    a.floor("a");
    assert.deepStrictEqual([a.speaker, a.order, t.timers[0].ms], ["a", ["c", "d", "e", "b"], 30_000]); // (b, the mayor, last)
    ring();
    assert.strictEqual(a.speaker, "c");
    ring();
    assert.strictEqual(a.speaker, "d");
    a.pass("c"); // not his turn
    assert.strictEqual(a.speaker, "d");
    a.pass("d"); // done early: e is silenced, so the mayor
    assert.deepStrictEqual([a.speaker, a.endsAt, t.timers.length], ["b", 0, 0]); // his turn: no length
    a.pass("b");
    assert.deepStrictEqual([a.speaker, a.order], ["", []]);
  });

  it("next: ten seconds more, pressed again at once; no length: until next or he passes", () => {
    const { t, a, ring } = table();
    a.seconds = 0;
    a.floor("a");
    assert.deepStrictEqual([a.speaker, a.endsAt, t.timers.length], ["a", 0, 0]); // as long as he likes
    a.next();
    assert.deepStrictEqual([a.speaker, a.passing, t.timers[0].ms], ["a", true, ANIM.pass]);
    ring();
    assert.deepStrictEqual([a.speaker, a.passing], ["c", false]);
    a.next();
    a.next();
    assert.deepStrictEqual([a.speaker, t.timers.length], ["d", 0]);
    a.pass("d"); // no length: his pass gives it to the next one all the same
    assert.strictEqual(a.speaker, "e");
    a.mics(false); // everyone quiet: the debate stops
    assert.deepStrictEqual([a.speaker, a.order], ["", []]);
  });

  it("the vote: one after another from the player he names, the mayor last, five seconds each", () => {
    const { t, a, ring } = table();
    a.mic("a", true);
    a.startVote("d");
    assert.deepStrictEqual([a.voter, a.order, a.talks("a"), t.timers[0].ms], ["d", ["e", "a", "c", "b"], false, ANIM.vote]);
    a.confirm("e", "a"); // not his turn
    assert.strictEqual(t.votes.size, 0);
    a.confirm("d", "a");
    assert.deepStrictEqual([t.votes.get("d"), a.voter], ["a", "e"]);
    a.pick("e", "c");
    a.pick("e", "nobody");
    ring(); // not confirmed in time: the one he tapped
    assert.deepStrictEqual([t.votes.get("e"), a.voter], ["c", "a"]);
    ring(); // nobody tapped: an empty vote
    assert.deepStrictEqual([t.votes.has("a"), a.voter], [false, "c"]);
    a.confirm("c", "c"); // (himself: allowed)
    assert.deepStrictEqual([a.voter, t.over], ["b", 0]);
    a.confirm("b", "e");
    assert.deepStrictEqual([a.voter, a.stage, t.over, t.timers.length], ["", "talk", 1, 0]);
  });

  it("three votes: he defends himself once, as long as he likes; the animator can stop him", () => {
    const { t, a, ring } = table();
    a.startVote("a");
    a.confirm("a", "e");
    a.confirm("c", "e");
    a.confirm("d", "e");
    assert.deepStrictEqual([a.stage, a.defender, a.voter, a.endsAt, t.timers.length], ["defence", "e", "", 0, 0]);
    assert.ok(a.talks("e") && !a.talks("a"));
    a.floor("a"); // no debate meanwhile
    assert.strictEqual(a.speaker, "");
    a.next();
    assert.strictEqual(t.timers[0].ms, ANIM.pass);
    ring();
    assert.deepStrictEqual([a.stage, a.defender, a.voter], ["vote", "", "e"]);
    a.confirm("e", "d");
    a.confirm("b", "e"); // (5 against e: he has had his defence)
    assert.deepStrictEqual([a.stage, t.over], ["talk", 1]);
    // The mayor's counts twice; he passes himself.
    a.startVote("b");
    a.confirm("c", "a");
    a.confirm("d", "e");
    a.confirm("e", "e");
    a.confirm("a", "c");
    a.confirm("b", "c"); // 1 + 2
    assert.deepStrictEqual([a.stage, a.defender, t.over], ["defence", "c", 1]);
    a.pass("c");
    assert.deepStrictEqual([a.stage, t.over], ["talk", 2]);
  });

  it("his times: no limit to a vote (next ends it), ten seconds; a defence's length", () => {
    const { t, a, ring } = table();
    a.voteSeconds = 0;
    a.startVote("a");
    assert.deepStrictEqual([a.voter, a.endsAt, t.timers.length], ["a", 0, 0]); // (as long as he takes)
    a.pick("a", "c");
    a.next(); // the animator moves on: what he tapped counts
    assert.deepStrictEqual([t.votes.get("a"), a.voter], ["c", "c"]);
    a.next(); // nothing tapped: an empty vote
    assert.deepStrictEqual([t.votes.has("c"), a.voter], [false, "d"]);
    a.voteSeconds = 10;
    a.confirm("d", "c");
    assert.deepStrictEqual([a.voter, t.timers[0].ms], ["e", 10_000]);
    a.defenceSeconds = 60;
    a.confirm("e", "c"); // (c: three)
    assert.deepStrictEqual([a.defender, t.timers[0].ms], ["c", 60_000]);
    ring(); // his time is up
    assert.deepStrictEqual([a.stage, a.voter], ["vote", "b"]);
  });

  it("a vote started by mistake: cancelled, nothing kept, the debate goes on", () => {
    const { t, a } = table();
    a.startVote("a");
    a.confirm("a", "c");
    a.cancelVote();
    assert.deepStrictEqual([a.stage, a.voter, a.order, t.votes.size, t.timers.length, t.over], ["talk", "", [], 0, 0, 0]);
    a.floor("b");
    assert.strictEqual(a.speaker, "b");
  });

  it("the other way round the table: from b, then a; the mayor still last", () => {
    const { a } = table();
    a.reverse = true;
    a.seconds = 0;
    a.floor("c");
    assert.deepStrictEqual(a.order, ["a", "e", "d", "b"]); // (the mayor last)
    a.startVote("d"); // (the one talking stops)
    assert.deepStrictEqual([a.speaker, a.voter, a.order], ["", "d", ["c", "a", "e", "b"]]);
  });

  it("the mayor's election: no defence, however many votes", () => {
    const { t, a } = table();
    t.defends = false;
    a.startVote("a");
    for (const v of ["a", "c", "d", "e", "b"]) a.confirm(v, "c");
    assert.deepStrictEqual([a.stage, a.defender, t.over], ["talk", "", 1]);
  });

  it("the mayor's side: from his neighbour one way or the other, him last; him alone; his mic in the second round", () => {
    const { a } = table();
    a.seconds = 30;
    a.floorFromMayor(false);
    assert.deepStrictEqual([a.speaker, a.order], ["c", ["d", "e", "a", "b"]]);
    a.mics(false);
    a.floorFromMayor(true);
    assert.deepStrictEqual([a.speaker, a.order], ["a", ["e", "d", "c", "b"]]);
    a.mics(false);
    a.floor("b"); // (the mayor himself: he alone, no length)
    assert.deepStrictEqual([a.speaker, a.order, a.endsAt], ["b", [], 0]);
    a.mics(false);
    a.mic("b", true);
    a.mic("c", true);
    a.floor("a");
    a.solo("d"); // the debate stops; d alone, and the mayor's mic still: nobody else's
    assert.deepStrictEqual([[...a.open], a.speaker, a.order, a.talks("d"), a.talks("c")], [["b"], "d", [], true, false]);
    a.mic("b", false);
    a.solo("e");
    assert.deepStrictEqual([[...a.open], a.speaker], [[], "e"]);
    a.voteFromMayor(true);
    assert.deepStrictEqual([a.voter, a.order], ["a", ["e", "d", "c", "b"]]);
  });

  it("a raised hand: lowered and raised again at once, as often as he likes", () => {
    const { a } = table();
    a.hand("c");
    a.hand("c"); // (lowered)
    a.hand("c");
    assert.deepStrictEqual(a.hands, ["c"]);
  });

  it("the second round: the debate's length (none: no length); the one talking tapped again, it's over", () => {
    const { t, a, ring } = table();
    a.seconds = 120;
    a.solo("c");
    assert.deepStrictEqual([a.speaker, a.order, t.timers[0].ms, a.talks("c"), a.talks("d")], ["c", [], 120_000, true, false]);
    ring(); // his two minutes are over: nobody talks
    assert.deepStrictEqual([a.speaker, a.talks("c")], ["", false]);
    a.seconds = 0;
    a.solo("d");
    assert.deepStrictEqual([a.speaker, a.endsAt, t.timers.length], ["d", 0, 0]); // as long as he likes
    a.solo("e"); // another: e's turn now
    assert.deepStrictEqual([a.speaker, a.talks("d")], ["e", false]);
    a.solo("e"); // tapped again: over
    assert.deepStrictEqual([a.speaker, a.talks("e"), a.order], ["", false, []]);
  });

  it("the debate's buttons: previous (the one before, then on again), 30 seconds more, stop", () => {
    const { t, a, ring } = table();
    a.previous(); // (no debate: nothing)
    assert.strictEqual(a.speaker, "");
    a.seconds = 60;
    a.floor("a");
    ring();
    ring();
    assert.deepStrictEqual([a.speaker, a.spoke], ["d", ["a", "c"]]);
    t.quiet.add("c"); // silenced since: skipped going back
    a.previous();
    assert.deepStrictEqual([a.speaker, a.order, a.spoke, t.timers[0].ms], ["a", ["d", "e", "b"], [], 60_000]);
    a.previous(); // nobody before a
    assert.strictEqual(a.speaker, "a");
    ring();
    assert.strictEqual(a.speaker, "d"); // on again where it was
    const left = a.endsAt - Date.now();
    a.more();
    assert.ok(a.endsAt - Date.now() - left >= ANIM.more - 50 && t.timers.length === 1 && t.timers[0].ms > ANIM.more);
    a.next(); // 10 seconds left…
    a.more(); // …and 30 more on them
    assert.deepStrictEqual([a.passing, Math.round((a.endsAt - Date.now()) / 1000)], [false, (ANIM.pass + ANIM.more) / 1000]);
    a.stop();
    assert.deepStrictEqual([a.speaker, a.order, a.spoke, t.timers.length, a.talks("d")], ["", [], [], 0, false]);
    a.seconds = 0;
    a.floor("a");
    a.more(); // no length: nothing to add
    assert.deepStrictEqual([a.endsAt, t.timers.length], [0, 0]);
  });

  it("running for mayor: as many as he allows; their debate in that order; only them to vote for, or nobody", () => {
    const { t, a } = table();
    t.defends = false;
    a.seats = 2;
    a.runs("d");
    a.runs("a");
    a.runs("e"); // (full)
    a.runs("a"); // (withdrawn)
    a.runs("c");
    assert.deepStrictEqual(a.candidates, ["d", "c"]);
    a.seconds = 0;
    a.speeches();
    assert.deepStrictEqual([a.speaker, a.order], ["d", ["c"]]);
    a.pass("d");
    assert.strictEqual(a.speaker, "c");
    a.only = a.candidates;
    a.startVote("a");
    a.confirm("a", "e"); // (not running)
    assert.strictEqual(a.voter, "a");
    a.abstain("a"); // nobody
    assert.deepStrictEqual([t.votes.has("a"), a.voter], [false, "c"]);
    for (const v of ["c", "d", "e", "b"]) a.confirm(v, "d");
    assert.strictEqual(t.over, 1);
    // A tie: the vote again, only between the tied.
    a.revote(["c", "d"]);
    assert.deepStrictEqual([a.stage, a.only, a.candidates, t.votes.size], ["talk", ["c", "d"], ["d", "c"], 0]);
  });

  it("a death or a shot: the turn waits, then goes on with those still there", () => {
    const { t, a } = table();
    a.seconds = 60;
    a.floor("a");
    a.pause();
    assert.deepStrictEqual([a.endsAt, t.timers.length], [0, 0]);
    t.alive = ["a", "c", "d", "e"]; // b died
    a.resume();
    assert.ok((a.speaker as string) === "a" && t.timers[0].ms > 59_000 && t.timers[0].ms <= 60_000);
    a.pause();
    t.alive = ["c", "d", "e"]; // the speaker himself
    a.resume();
    assert.ok((a.speaker as string) === "c" && a.endsAt - Date.now() > 59_900); // his own whole minute
    a.day();
    a.startVote("c");
    a.pause();
    t.alive = ["d", "e"];
    a.resume();
    assert.deepStrictEqual([a.voter, t.timers.length, t.timers[0].ms], ["d", 1, ANIM.vote]);
    a.confirm("d", "e");
    t.alive = ["d"];
    a.refresh(); // (e left: nobody else to vote)
    assert.strictEqual(t.over, 1);
  });
});
