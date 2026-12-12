import { buildTurnOrder } from './seats.js';
import { IllegalMoveError } from './types.js';
import type { GameEvent, GameState, HandTake } from './types.js';

/** How many hands one player may take in a game (section 3a). */
export const MAX_HAND_TAKES_PER_GAME = 2;

/**
 * The seat after `seat` going clockwise that still holds cards, i.e. the
 * next player in turn order, or null if there is none.
 */
function nextActiveSeat(state: GameState, seat: number): number | null {
  for (let i = 1; i < state.playerCount; i++) {
    const next = (seat + i) % state.playerCount;
    if (!state.escaped[next]) return next;
  }
  return null;
}

/**
 * The "take the next hand" option (GAME_RULES.md section 3a): never while
 * a round is being played. Once a round is over (discarded or picked up
 * as a thulla) and before the next round's first card, any player still
 * holding cards may take the whole hand of the next player clockwise - at
 * most MAX_HAND_TAKES_PER_GAME times a game. Whether the hand actually
 * moves is up to that player (the realtime layer asks them); this only
 * says whether the take is allowed at all.
 *
 * Returns the seat whose hand can be taken, or null when the option isn't
 * open: a round is in progress (or it's the very first round), the seat
 * has escaped or used up its takes, or only two players are left (taking
 * would leave the taker alone holding cards - the Bhabhi).
 */
export function getTakeHandTarget(state: GameState, seat: number): number | null {
  if (state.gameOver || state.round === null) return null;
  const round = state.round;
  if (round.phase !== 'normal-round' || round.plays.length !== 0) return null;
  if (state.escaped[seat] !== false) return null;
  if ((state.takesUsed?.[seat] ?? 0) >= MAX_HAND_TAKES_PER_GAME) return null;
  if (state.escaped.filter((e) => !e).length <= 2) return null;

  const target = nextActiveSeat(state, seat);
  if (target === null || target === seat) return null;
  if ((state.players[target]?.hand.length ?? 0) === 0) return null;
  return target;
}

/**
 * Moves the next player's whole hand to `seat`. The player whose hand was
 * taken is left with no cards and escapes on the spot. The round about to
 * start keeps its leader, unless the leader was the one taken - then the
 * taker, now holding the leader's cards, leads it instead.
 */
export function applyTakeHand(state: GameState, seat: number): { state: GameState; events: GameEvent[] } {
  const target = getTakeHandTarget(state, seat);
  if (target === null) {
    if (state.gameOver || state.round === null) throw new IllegalMoveError('game-already-over');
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

  const takesUsed = Array.from({ length: state.playerCount }, (_, i) => state.takesUsed?.[i] ?? 0);
  takesUsed[seat] = takesUsed[seat]! + 1;

  const leader = round.turnOrder[0]!;
  const nextLeader = leader === target ? seat : leader;
  const handTake: HandTake = { seat, fromSeat: target, count: taken.length };
  const events: GameEvent[] = [
    { type: 'hand-taken', seat, fromSeat: target, count: taken.length },
    { type: 'player-escaped', seat: target, position: finishOrder.length },
  ];

  return {
    state: {
      ...state,
      players,
      escaped,
      finishOrder,
      takesUsed,
      round: {
        phase: 'normal-round',
        turnOrder: buildTurnOrder(state.playerCount, nextLeader, escaped),
        nextToActIndex: 0,
        plays: [],
        handTake,
      },
    },
    events,
  };
}
