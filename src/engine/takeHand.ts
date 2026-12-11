import { IllegalMoveError } from './types.js';
import type { GameEvent, GameState, HandTake, RoundState } from './types.js';

/**
 * The "take the next hand" option (GAME_RULES.md section 3a): a player who
 * can't follow the led suit may, instead of playing a thulla, take the
 * whole hand of the next player in turn order. That player is left with no
 * cards and escapes on the spot; the taker then plays a card from the
 * combined hand as usual.
 *
 * Returns the seat whose hand can be taken, or null when the option isn't
 * open: not this seat's turn, nothing led yet, the seat can follow suit,
 * it already took a hand this turn, or the next seat has already played
 * this round (the taker acts last - the next seat is the round's leader).
 */
export function getTakeHandTarget(state: GameState, seat: number): number | null {
  if (state.gameOver || state.round === null) return null;
  const round = state.round;
  if (round.turnOrder[round.nextToActIndex] !== seat) return null;
  if (round.plays.length === 0) return null;
  if (round.handTake?.atPlay === round.plays.length) return null;

  const ledSuit = round.plays[0]!.card.suit;
  const hand = state.players[seat]?.hand ?? [];
  if (hand.some((c) => c.suit === ledSuit)) return null;

  const target = round.turnOrder[round.nextToActIndex + 1];
  if (target === undefined) return null;
  if ((state.players[target]?.hand.length ?? 0) === 0) return null;
  return target;
}

export function applyTakeHand(state: GameState, seat: number): { state: GameState; events: GameEvent[] } {
  const target = getTakeHandTarget(state, seat);
  if (target === null) {
    if (state.gameOver || state.round === null) throw new IllegalMoveError('game-already-over');
    const round = state.round;
    if (round.turnOrder[round.nextToActIndex] !== seat) throw new IllegalMoveError('not-your-turn');
    throw new IllegalMoveError('cannot-take-hand');
  }
  const round = state.round!;

  const players = state.players.map((p) => ({ ...p, hand: [...p.hand] }));
  const taken = players[target]!.hand;
  players[seat]!.hand.push(...taken);
  players[target]!.hand = [];

  const escaped = [...state.escaped];
  const finishOrder = [...state.finishOrder];
  escaped[target] = true;
  finishOrder.push({ seat: target, position: finishOrder.length + 1 });

  const handTake: HandTake = { seat, fromSeat: target, count: taken.length, atPlay: round.plays.length };
  const events: GameEvent[] = [
    { type: 'hand-taken', seat, fromSeat: target, count: taken.length, ledSuit: round.plays[0]!.card.suit },
    { type: 'player-escaped', seat: target, position: finishOrder.length },
  ];

  // Defensive only: a take needs the leader, the taker and a target still
  // to act, so at least two players always keep cards. Were the taker ever
  // the last one holding cards, they'd be the Bhabhi (section 4).
  if (escaped.filter((e) => !e).length === 1) {
    escaped[seat] = true;
    finishOrder.push({ seat, position: finishOrder.length + 1 });
    events.push({ type: 'player-escaped', seat, position: finishOrder.length });
    events.push({ type: 'game-over', finishOrder });
    return {
      state: { ...state, players, escaped, finishOrder, gameOver: true, round: null },
      events,
    };
  }

  // The target hadn't played yet this round (getTakeHandTarget guarantees
  // it), so dropping it from the turn order leaves nextToActIndex - still
  // the taker - pointing at the same seat.
  const nextRound: RoundState = {
    ...round,
    turnOrder: round.turnOrder.filter((s) => s !== target),
    handTake,
  };
  return {
    state: { ...state, players, escaped, finishOrder, round: nextRound },
    events,
  };
}
