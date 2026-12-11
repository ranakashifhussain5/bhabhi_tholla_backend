import { describe, expect, it } from 'vitest';
import { applyMove } from './validate.js';
import { applyTakeHand, getTakeHandTarget } from './takeHand.js';
import { card, makeGame } from './testHelpers.js';
import { IllegalMoveError } from './types.js';

/** Seat 0 led H9; seat 1 (to act) has no hearts; seats 2 and 3 still to play. */
function midRound() {
  return makeGame({
    hands: [
      [card('C', 2), card('C', 3)],
      [card('S', 5), card('D', 6)],
      [card('H', 4), card('D', 9)],
      [card('H', 12), card('C', 7), card('S', 8)],
    ],
    round: {
      phase: 'normal-round',
      turnOrder: [0, 1, 2, 3],
      nextToActIndex: 1,
      plays: [{ seat: 0, card: card('H', 9) }],
    },
  });
}

describe('getTakeHandTarget', () => {
  it('offers the next seat in turn order when the player cannot follow suit', () => {
    expect(getTakeHandTarget(midRound(), 1)).toBe(2);
  });

  it('is closed when the player can follow suit', () => {
    const state = midRound();
    expect(getTakeHandTarget(state, 1)).toBe(2);
    const followed = applyMove(applyTakeHand(state, 1).state, 1, card('H', 4)).state;
    // Seat 3 now holds a heart, so no take for it.
    expect(getTakeHandTarget(followed, 3)).toBeNull();
  });

  it('is closed when nothing has been led yet', () => {
    const state = makeGame({
      hands: [[card('C', 2)], [card('S', 5)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
    });
    expect(getTakeHandTarget(state, 0)).toBeNull();
  });

  it('is closed for a seat whose turn it is not', () => {
    expect(getTakeHandTarget(midRound(), 2)).toBeNull();
  });

  it('is closed for the last player in the round (the next seat is the leader, who already played)', () => {
    const state = makeGame({
      hands: [[card('C', 2)], [card('H', 3)], [card('S', 5), card('D', 6)]],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1, 2],
        nextToActIndex: 2,
        plays: [
          { seat: 0, card: card('H', 9) },
          { seat: 1, card: card('H', 2) },
        ],
      },
    });
    expect(getTakeHandTarget(state, 2)).toBeNull();
  });

  it('works in the first round too, for a player with no spades', () => {
    const state = makeGame({
      hands: [[card('C', 2)], [card('H', 5), card('D', 6)], [card('S', 4), card('D', 9)]],
      round: {
        phase: 'first-round',
        turnOrder: [0, 1, 2],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('S', 14) }],
      },
    });
    expect(getTakeHandTarget(state, 1)).toBe(2);
  });
});

describe('applyTakeHand', () => {
  it("moves the next seat's whole hand to the taker, who stays on turn; that seat escapes", () => {
    const { state, events } = applyTakeHand(midRound(), 1);

    expect(state.players[1]!.hand).toEqual([card('S', 5), card('D', 6), card('H', 4), card('D', 9)]);
    expect(state.players[2]!.hand).toEqual([]);
    expect(state.escaped[2]).toBe(true);
    expect(state.finishOrder).toEqual([{ seat: 2, position: 1 }]);
    expect(state.round!.turnOrder).toEqual([0, 1, 3]);
    expect(state.round!.nextToActIndex).toBe(1);
    expect(state.round!.plays).toHaveLength(1);
    expect(events).toEqual([
      { type: 'hand-taken', seat: 1, fromSeat: 2, count: 2, ledSuit: 'H' },
      { type: 'player-escaped', seat: 2, position: 1 },
    ]);
  });

  it('allows only one take per turn', () => {
    const { state } = applyTakeHand(midRound(), 1);
    expect(getTakeHandTarget(state, 1)).toBeNull();
    expect(() => applyTakeHand(state, 1)).toThrow(IllegalMoveError);
  });

  it('then the taker must follow suit with a card from the taken hand', () => {
    const { state } = applyTakeHand(midRound(), 1);
    expect(() => applyMove(state, 1, card('S', 5))).toThrow(/card-does-not-follow-rules/);

    const after = applyMove(state, 1, card('H', 4)).state;
    // The round skips the escaped seat 2 and moves on to seat 3.
    const round = after.round!;
    expect(round.turnOrder[round.nextToActIndex]).toBe(3);
  });

  it('a thulla after the take still resolves normally, and the escaped seat gets no second position', () => {
    const state = makeGame({
      hands: [
        [card('C', 2), card('C', 3)],
        [card('S', 5)],
        [card('D', 9)],
        [card('H', 12), card('C', 7)],
      ],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1, 2, 3],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 9) }],
      },
    });
    const taken = applyTakeHand(state, 1).state;
    const { state: after } = applyMove(taken, 1, card('D', 9));

    // Thulla: seat 0 (H9, the only heart) picks up.
    expect(after.players[0]!.hand).toHaveLength(4);
    expect(after.finishOrder).toEqual([{ seat: 2, position: 1 }]);
    expect(after.escaped).toEqual([false, false, true, false]);
  });
});
