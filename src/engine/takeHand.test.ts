import { describe, expect, it } from 'vitest';
import { applyMove } from './validate.js';
import { applyTakeHand, getTakeHandTarget, MAX_HAND_TAKES_PER_GAME } from './takeHand.js';
import { card, makeGame } from './testHelpers.js';
import { IllegalMoveError } from './types.js';
import type { GameState } from './types.js';

/** A round has just ended; seat 0 leads the next one and hasn't played yet. */
function betweenRounds(): GameState {
  return makeGame({
    hands: [
      [card('C', 2), card('C', 3)],
      [card('S', 5), card('D', 6)],
      [card('H', 4), card('D', 9)],
      [card('H', 12), card('C', 7), card('S', 8)],
    ],
    round: { phase: 'normal-round', turnOrder: [0, 1, 2, 3], nextToActIndex: 0, plays: [] },
  });
}

describe('getTakeHandTarget', () => {
  it('offers every player the next seat clockwise, whoever is to lead', () => {
    const state = betweenRounds();
    expect(getTakeHandTarget(state, 0)).toBe(1);
    expect(getTakeHandTarget(state, 1)).toBe(2);
    expect(getTakeHandTarget(state, 2)).toBe(3);
    expect(getTakeHandTarget(state, 3)).toBe(0);
  });

  it('skips escaped seats when finding the next player', () => {
    const state = makeGame({
      hands: [[card('C', 2)], [], [card('H', 4)], [card('C', 7)]],
      escaped: [false, true, false, false],
      round: { phase: 'normal-round', turnOrder: [0, 2, 3], nextToActIndex: 0, plays: [] },
    });
    expect(getTakeHandTarget(state, 0)).toBe(2);
    expect(getTakeHandTarget(state, 1)).toBeNull();
  });

  it('is closed once the round\'s first card is down', () => {
    const state = makeGame({
      hands: betweenRounds().players.map((p) => p.hand),
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1, 2, 3],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 9) }],
      },
    });
    for (const seat of [0, 1, 2, 3]) expect(getTakeHandTarget(state, seat)).toBeNull();
  });

  it('is closed before and during the first round', () => {
    const state = makeGame({
      hands: betweenRounds().players.map((p) => p.hand),
      round: { phase: 'first-round', turnOrder: [0, 1, 2, 3], nextToActIndex: 0, plays: [] },
    });
    expect(getTakeHandTarget(state, 1)).toBeNull();
  });

  it('is closed when only two players are left (taking would make the taker the Bhabhi)', () => {
    const state = makeGame({
      hands: [[card('C', 2)], [card('H', 3)], []],
      escaped: [false, false, true],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
    });
    expect(getTakeHandTarget(state, 0)).toBeNull();
  });

  it(`allows ${MAX_HAND_TAKES_PER_GAME} takes per player per game`, () => {
    const state: GameState = { ...betweenRounds(), takesUsed: [0, MAX_HAND_TAKES_PER_GAME, 1, 0] };
    expect(getTakeHandTarget(state, 1)).toBeNull();
    expect(getTakeHandTarget(state, 2)).toBe(3);
  });
});

describe('applyTakeHand', () => {
  it("moves the next seat's whole hand to the taker; that seat escapes", () => {
    const { state, events } = applyTakeHand(betweenRounds(), 1);

    expect(state.players[1]!.hand).toEqual([card('S', 5), card('D', 6), card('H', 4), card('D', 9)]);
    expect(state.players[2]!.hand).toEqual([]);
    expect(state.escaped[2]).toBe(true);
    expect(state.finishOrder).toEqual([{ seat: 2, position: 1 }]);
    expect(state.takesUsed).toEqual([0, 1, 0, 0]);
    expect(state.round).toEqual({
      phase: 'normal-round',
      turnOrder: [0, 1, 3],
      nextToActIndex: 0,
      plays: [],
      handTake: { seat: 1, fromSeat: 2, count: 2 },
    });
    expect(events).toEqual([
      { type: 'hand-taken', seat: 1, fromSeat: 2, count: 2 },
      { type: 'player-escaped', seat: 2, position: 1 },
    ]);
  });

  it('when the leader is taken, the taker leads the round instead', () => {
    const { state } = applyTakeHand(betweenRounds(), 3);
    expect(state.escaped[0]).toBe(true);
    expect(state.players[3]!.hand).toHaveLength(5);
    expect(state.round!.turnOrder).toEqual([3, 1, 2]);
    expect(applyMove(state, 3, card('C', 2)).state.round!.plays).toHaveLength(1);
  });

  it('a second take in the same gap is fine, up to the per-game limit', () => {
    const once = applyTakeHand(betweenRounds(), 0).state;
    // Seat 0 now holds seat 1's cards; next to seat 0 is seat 2. Only three
    // players remain, so one more take is possible before the two-left rule.
    const twice = applyTakeHand(once, 0).state;
    expect(twice.takesUsed![0]).toBe(2);
    expect(twice.escaped).toEqual([false, true, true, false]);
    expect(getTakeHandTarget(twice, 0)).toBeNull();
    expect(() => applyTakeHand(twice, 0)).toThrow(IllegalMoveError);
  });

  it('rejects a take while a round is in progress', () => {
    const state = applyMove(betweenRounds(), 0, card('C', 2)).state;
    expect(() => applyTakeHand(state, 1)).toThrow(/cannot-take-hand/);
  });
});
