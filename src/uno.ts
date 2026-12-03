/**
 * UNO's cards and rules, apart from the room. A card is "<color>-<kind>": color r | y | g | b, or w for the wild
 * ones; kind 0–9, skip, rev, draw2, or for a wild: wild, draw4 ("r-7", "g-skip", "w-draw4"). The All Wilds mode adds
 * wild ones of every kind: draw2, rev, skip, skip2 (the next two lose their turn), target2 (a player named draws 2),
 * swap (hands swapped with a player named).
 */
export type Color = "r" | "y" | "g" | "b";
export const COLORS: Color[] = ["r", "y", "g", "b"];
export type BotLevel = "easy" | "normal" | "hard";

export const colorOf = (card: string) => card[0] as Color | "w";
export const kindOf = (card: string) => card.slice(2);
export const isWild = (card: string) => card[0] === "w";
export const isDraw = (card: string) => kindOf(card) === "draw2" || kindOf(card) === "draw4";

/** The wild kinds All Wilds adds to the deck, four of each. */
export const ALL_WILDS = ["draw2", "rev", "skip", "skip2", "target2", "swap"];

/**
 * The 108 cards: each color's 0 once, 1–9, skip, reverse and +2 twice; four wilds and four wild +4s. [allWilds]: four of
 * each of [ALL_WILDS] too (132).
 */
export function newDeck(allWilds = false): string[] {
  const cards: string[] = [];
  for (const c of COLORS) {
    cards.push(`${c}-0`);
    for (const k of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "skip", "rev", "draw2"]) cards.push(`${c}-${k}`, `${c}-${k}`);
  }
  for (let i = 0; i < 4; i++) cards.push("w-wild", "w-draw4", ...(allWilds ? ALL_WILDS.map((k) => `w-${k}`) : []));
  return cards;
}

export function shuffle<T>(cards: T[], rnd = Math.random): T[] {
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

/** A card left in a hand at the end: a number its face, an action 20, a wild 50 ([allWilds]: a plain wild 20). */
export function points(card: string, allWilds = false) {
  if (isWild(card)) return allWilds && kindOf(card) === "wild" ? 20 : 50;
  const n = Number(kindOf(card));
  return Number.isInteger(n) ? n : 20;
}

/**
 * May [card] go on [top], the color asked being [color]? A wild on top goes by the color named only (a skip doesn't
 * go on a wild skip). While a +2 or +4 waits to be drawn ([pending] > 0), only a draw card stacks on it (the room's
 * stacking rule): a +2 on a +2 (a wild +2 too), a +4 on either; never a +2 on a +4.
 */
export function canPlay(card: string, top: string, color: Color, pending = 0) {
  if (pending > 0) return kindOf(card) === "draw4" || (kindOf(card) === "draw2" && kindOf(top) === "draw2");
  return isWild(card) || colorOf(card) === color || (!isWild(top) && kindOf(card) === kindOf(top));
}

/** The color a hand holds most of (a wild's choice), [rnd]'s pick among none. */
export function bestColor(hand: string[], rnd = Math.random): Color {
  const count = new Map<Color, number>();
  for (const c of hand) if (!isWild(c)) count.set(colorOf(c) as Color, (count.get(colorOf(c) as Color) ?? 0) + 1);
  if (count.size === 0) return COLORS[Math.floor(rnd() * 4)];
  return [...count].sort((a, b) => b[1] - a[1])[0][0];
}

/** Does a bot challenge a +4 whose player holds [cards] (unseen)? The more he holds, the likelier a bluff: easy
 *  never, the others up to one time in two. */
export function botChallenges(level: BotLevel, cards: number, rnd = Math.random) {
  return level !== "easy" && rnd() < Math.min(0.5, Math.max(0, (cards - 2) / 12));
}

/**
 * A bot's card, or null (it draws). Easy: any card that goes. Normal: its own colors first, the heavy cards first,
 * the wilds kept for last. Hard: as normal, but when the next player is close to winning, it hits him first (+2, +4,
 * skip, reverse). A hand swap: as the last card (it wins), when another holds no more cards than it would give
 * ([fewestOther]), or to be rid of one of two (they'd never go otherwise; but a lone swap is never handed to an
 * opponent: it always goes). 2 vs 2 ([partner]: his partner's hand): the card and color his partner can follow with
 * too, the hand nearest to its end first; his partner about to go out, the opponent in between skipped if it may.
 * [only]: the card just drawn, or nothing.
 */
export function botMove(
  o: {
    level: BotLevel; hand: string[]; top: string; color: Color; pending: number; nextCards: number; fewestOther?: number;
    partner?: string[]; stacking?: boolean; only?: string;
  },
  rnd = Math.random,
) {
  const without = (card: string) => {
    const rest = [...o.hand];
    rest.splice(rest.indexOf(card), 1);
    return rest;
  };
  const isSwap = (c: string) => kindOf(c) === "swap";
  const n = o.hand.length;
  const worthSwapping =
    n === 1 || (o.fewestOther ?? Infinity) < n || (o.hand.filter(isSwap).length > 1 && (n > 2 || !!o.partner));
  // Alone, a hand of nothing but swaps is a dead end: a swap goes first, then.
  const deadEnd = (c: string) => !o.partner && n > 2 && without(c).every(isSwap);
  const ok = (o.only ? [o.only] : o.hand).filter(
    (c) => canPlay(c, o.top, o.color, o.pending) && (isSwap(c) ? worthSwapping : !deadEnd(c)),
  );
  if (ok.length === 0) return null;
  if (o.level === "easy") {
    const card = ok[Math.floor(rnd() * ok.length)];
    return { card, color: isWild(card) ? bestColor(without(card), rnd) : undefined };
  }
  const attack = (c: string) => ["draw2", "draw4", "skip", "skip2", "target2", "rev"].includes(kindOf(c));
  const score = (c: string, color: Color) => {
    const base = (o.level === "hard" && o.nextCards <= 2 && attack(c) ? 1000 : 0) + (isWild(c) ? -100 : 0) + points(c);
    const mate = o.partner;
    if (!mate) return base;
    const k = kindOf(c);
    const share = (hand: string[]) => hand.filter((x) => canPlay(x, c, color)).length / Math.max(1, hand.length);
    const out = mate.length === 1 && share(mate) === 1;
    if (k === "skip2") return base - (out ? 2000 : 20); // (his partner's turn is skipped too)
    const opponentSkipped = k === "skip" || k === "draw4" || (k === "draw2" && !o.stacking);
    return base + (out ? (opponentSkipped ? 2000 : 300) : 0) + (60 * share(mate)) / mate.length + (60 * share(without(c))) / n;
  };
  const moves = ok.flatMap((card) => {
    if (!isWild(card)) return [{ card, color: undefined as Color | undefined, score: score(card, colorOf(card) as Color) }];
    const mine = bestColor(without(card), rnd);
    const colors = o.partner ? [mine, ...COLORS.filter((c) => c !== mine)] : [mine];
    return colors.map((color) => ({ card, color: color as Color | undefined, score: score(card, color) }));
  });
  const { card, color } = moves.sort((a, b) => b.score - a.score)[0];
  return { card, color };
}
