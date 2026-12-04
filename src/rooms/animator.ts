/**
 * The animator's day in a Werewolf room (a room setting): who may talk, whose turn it is to debate, and the vote, one
 * player after another. The room keeps the rules (who lives, who votes, what a vote does): see [AnimatorTable].
 */

/** Its times, in ms (tests shorten them). */
export const ANIM = {
  elect: 60_000, // electing the animator
  vote: 5_000, // each voter's turn
  pass: 10_000, // "next": the one speaking has this long left
  gone: 60_000, // he's away: waited for, then another is elected
  shot: 15_000, // does the hunter he put out shoot? (no answer: yes)
};
/** The debate's length per player he may set, in seconds (0: until he moves on, or the player passes). */
export const ANIM_SECONDS = [0, 15, 30, 45, 60, 90, 120, 180, 240, 300];
/** Each voter's time (0: until he confirms, or the animator moves on). */
export const ANIM_VOTE_SECONDS = [0, 5, 10, 30];
/** A defence's length (0: until he passes, or the animator stops him). */
export const ANIM_DEFENCE_SECONDS = [0, 30, 60, 120, 180, 300];
const DEFENCE_VOTES = 3;

export interface AnimatorTable {
  /** Everyone alive, in the order of their seats. */
  living(): string[];
  /** Alive, here, and not silenced: he may be given the debate. */
  mayTalk(id: string): boolean;
  /** Everyone with a vote today, in the order of their seats. */
  voters(): string[];
  /** Still has a vote, and is here to cast it. */
  mayVote(id: string): boolean;
  mayBeVoted(id: string): boolean;
  mayor(): string;
  clearVotes(): void;
  vote(voter: string, target: string): void;
  /** The votes against him so far (the mayor's counts twice). */
  tally(id: string): number;
  /** Three votes give a defence (not in the mayor's election). */
  defends(): boolean;
  /** Everyone has voted. */
  voteOver(): void;
  after(ms: number, then: () => void): { clear(): void };
}

export class Animator {
  stage: "talk" | "vote" | "defence" = "talk";
  open = new Set<string>(); // the mics he opened
  hands: string[] = []; // raised, the first one first
  speaker = ""; // whose debate it is
  voter = ""; // whose vote it is
  defender = ""; // who defends himself
  endsAt = 0; // their time (0: none)
  passing = false; // "next" pressed once
  order: string[] = []; // who comes after (the debate's, or the vote's)
  seconds = 60;
  voteSeconds = 5;
  defenceSeconds = 0;
  reverse = false; // the turns go the other way round the table
  against = new Set<string>(); // who wants another animator
  private picked = ""; // the voter's choice, not confirmed
  private defended = new Set<string>(); // one defence a vote
  private timer: { clear(): void } | null = null;
  private left = 0; // paused: the speaker's time left

  constructor(public id: string, private table: AnimatorTable) {}

  talks(id: string) {
    return this.speaker === id || this.defender === id || this.open.has(id);
  }

  view() {
    const { stage, hands, speaker, voter, defender, endsAt, passing, order, seconds, voteSeconds, defenceSeconds, reverse } = this;
    return {
      stage, open: [...this.open], hands, speaker, voter, defender, endsAt, passing, order, seconds, voteSeconds, defenceSeconds,
      reverse, against: [...this.against],
    };
  }

  /** A new day: everyone quiet, nobody's turn. */
  day() {
    this.close();
    this.stage = "talk";
    this.open.clear();
    this.hands = [];
    this.order = [];
  }

  /** Nothing runs any more. */
  close() {
    this.timer?.clear();
    this.speaker = this.voter = this.defender = this.picked = "";
    this.endsAt = this.left = 0;
    this.passing = false;
  }

  /** Something else happens (a death, a shot): the turn waits. */
  pause() {
    this.timer?.clear();
    this.left = this.endsAt ? Math.max(1, this.endsAt - Date.now()) : 0;
    this.endsAt = 0;
  }

  /** …and goes on, with those still there. */
  resume() {
    const was = this.speaker || this.voter || this.defender, left = this.left;
    this.left = 0;
    this.refresh();
    if ((this.speaker || this.voter || this.defender) !== was) return; // (gone: the next one's turn has begun)
    if (this.voter) this.runFor(this.voteSeconds, () => this.cast(this.picked));
    else if (this.speaker && left) this.run(left, () => this.advance());
    else if (this.defender && left) this.run(left, () => this.endDefence());
  }

  /** Someone died, left or came back: whoever can't go on loses his turn. */
  refresh() {
    const living = new Set(this.table.living());
    this.open = new Set([...this.open].filter((id) => living.has(id)));
    this.hands = this.hands.filter((id) => living.has(id));
    this.against = new Set([...this.against].filter((id) => living.has(id)));
    if (this.speaker && !living.has(this.speaker)) this.advance();
    else if (this.defender && !living.has(this.defender)) this.endDefence();
    else if (this.voter && !this.table.voters().includes(this.voter)) this.nextVoter();
  }

  /** A seat under a new connection. */
  moved(old: string, id: string) {
    if (this.id === old) this.id = id;
  }

  // ---- mics and hands ----

  mic(id: string, on: boolean) {
    if (!on) {
      this.open.delete(id);
      return;
    }
    this.open.add(id);
    this.lower(id);
  }

  /** Everyone may talk, or nobody (the debate stops too). */
  mics(on: boolean) {
    this.open = new Set(on ? this.table.living() : []);
    if (on) this.hands = [];
    else if (this.stage === "talk") {
      this.close();
      this.order = [];
    }
  }

  hand(id: string) {
    if (this.hands.includes(id)) this.lower(id);
    else this.hands.push(id);
  }

  private lower(id: string) {
    this.hands = this.hands.filter((h) => h !== id);
  }

  // ---- the debate ----

  /** The debate is [id]'s, then, round the table, the others' (each in turn when there's a length, else at "next"). */
  floor(id: string) {
    if (this.stage !== "talk") return;
    this.order = round(this.table.living(), id, this.reverse).slice(1);
    this.speak(id);
  }

  private speak(id: string) {
    this.timer?.clear();
    this.speaker = id;
    this.passing = false;
    this.endsAt = 0;
    this.lower(id);
    if (this.seconds) this.run(this.seconds * 1000, () => this.advance());
  }

  /** On to the next one who may talk; nobody left: the debate is over. */
  private advance() {
    this.timer?.clear();
    this.speaker = "";
    this.endsAt = 0;
    this.passing = false;
    while (this.order.length) {
      const id = this.order.shift()!;
      if (this.table.mayTalk(id)) return this.speak(id);
    }
  }

  /** "Next": whoever is talking has 10 seconds left; pressed again, none. In the vote: the voter's turn is over (what he
   *  tapped counts). */
  next() {
    if (this.voter) return this.cast(this.picked);
    const done = () => (this.defender ? this.endDefence() : this.advance());
    if (!this.speaker && !this.defender) return this.stage === "talk" ? this.advance() : undefined;
    if (this.passing) return done();
    this.passing = true;
    if (!this.endsAt || this.endsAt - Date.now() > ANIM.pass) this.run(ANIM.pass, done);
  }

  /** He's done talking: the next one (no set length: the animator says who), or the vote goes on after his defence. */
  pass(id: string) {
    if (this.defender === id) return this.endDefence();
    if (this.speaker !== id) return;
    if (this.seconds) return this.advance();
    this.timer?.clear();
    this.speaker = "";
    this.endsAt = 0;
    this.passing = false;
  }

  // ---- the vote ----

  /** The vote begins with [from] and goes round the table; the mayor comes last. Every mic closes. */
  startVote(from: string) {
    if (this.stage !== "talk") return;
    this.close();
    this.open.clear();
    this.table.clearVotes();
    this.defended.clear();
    this.stage = "vote";
    const voters = round(this.table.voters(), from, this.reverse), mayor = this.table.mayor();
    this.order = [...voters.filter((id) => id !== mayor), ...voters.filter((id) => id === mayor)];
    this.nextVoter();
  }

  private nextVoter() {
    this.timer?.clear();
    this.voter = this.picked = "";
    this.endsAt = 0;
    while (this.order.length) {
      const id = this.order.shift()!;
      if (!this.table.mayVote(id)) continue;
      this.voter = id;
      return this.runFor(this.voteSeconds, () => this.cast(this.picked));
    }
    this.stage = "talk";
    this.table.voteOver();
  }

  /** The voter's choice; what he confirms, or his time running out, makes his vote. */
  pick(id: string, target: string) {
    if (this.voter === id && this.table.mayBeVoted(target)) this.picked = target;
  }

  confirm(id: string, target: string) {
    if (this.voter === id && this.table.mayBeVoted(target)) this.cast(target);
  }

  private cast(target: string) {
    const voter = this.voter;
    this.timer?.clear();
    if (!target || !this.table.mayBeVoted(target)) return this.nextVoter(); // (an empty vote)
    this.table.vote(voter, target);
    // Three votes: he defends himself, once, as long as he likes.
    const defence = this.table.defends() && !this.defended.has(target) && this.table.tally(target) >= DEFENCE_VOTES;
    if (!defence || !this.table.mayTalk(target)) return this.nextVoter();
    this.defended.add(target);
    this.voter = this.picked = "";
    this.endsAt = 0;
    this.passing = false;
    this.stage = "defence";
    this.defender = target;
    this.runFor(this.defenceSeconds, () => this.endDefence());
  }

  /** Started by mistake: no vote; the debate goes on. */
  cancelVote() {
    if (this.stage === "talk") return;
    this.close();
    this.order = [];
    this.defended.clear();
    this.stage = "talk";
    this.table.clearVotes();
  }

  private endDefence() {
    this.defender = "";
    this.passing = false;
    this.stage = "vote";
    this.nextVoter();
  }

  /** [then] in [seconds] (none: whenever it comes). */
  private runFor(seconds: number, then: () => void) {
    this.timer?.clear();
    this.endsAt = 0;
    if (seconds > 0) this.run(seconds * 1000, then);
  }

  private run(ms: number, then: () => void) {
    this.timer?.clear();
    this.endsAt = Date.now() + ms;
    this.timer = this.table.after(ms, then);
  }
}

/** [ids] from [first] on, round the table ([reverse]: the other way). */
function round(list: string[], first: string, reverse = false) {
  const ids = reverse ? [...list].reverse() : list;
  const at = Math.max(0, ids.indexOf(first));
  return [...ids.slice(at), ...ids.slice(0, at)];
}
