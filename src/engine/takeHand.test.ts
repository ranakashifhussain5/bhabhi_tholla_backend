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
  it('offers the next seat in turn order', () => {
    expect(getTakeHandTarget(midRound(), 1)).toBe(2);
  });

  it('is open even when the player can follow suit', () => {
    const state = makeGame({
      hands: [
        [card('C', 2)],
        [card('H', 5), card('D', 6)],
        [card('H', 4), card('D', 9)],
        [card('C', 7)],
      ],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1, 2, 3],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 9) }],
      },
    });
    expect(getTakeHandTarget(state, 1)).toBe(2);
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

  it('offers the last player in the round the leader\'s hand (the next seat around)', () => {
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
    expect(getTakeHandTarget(state, 2)).toBe(0);
  });

  it('is closed when only two players are left (taking would make the taker the Bhabhi)', () => {
    const state = makeGame({
      hands: [[card('C', 2)], [card('H', 3)], []],
      escaped: [false, false, true],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 9) }],
      },
    });
    expect(getTakeHandTarget(state, 1)).toBeNull();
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

describe('the last player takes the leader\'s hand', () => {
  /** Seat 0 led H9, seats 1 and 2 followed; seat 3 (last) to act. */
  function lastToAct(seat3Hand = [card('S', 5), card('D', 6)]) {
    return makeGame({
      hands: [
        [card('C', 2), card('C', 3)],
        [card('D', 4)],
        [card('C', 9)],
        seat3Hand,
      ],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1, 2, 3],
        nextToActIndex: 3,
        plays: [
          { seat: 0, card: card('H', 9) },
          { seat: 1, card: card('H', 4) },
          { seat: 2, card: card('H', 7) },
        ],
      },
    });
  }

  it('the leader escapes; the turn order keeps it, since its card is in this round', () => {
    const { state } = applyTakeHand(lastToAct(), 3);
    expect(state.escaped[0]).toBe(true);
    expect(state.players[3]!.hand).toHaveLength(4);
    expect(state.round!.turnOrder).toEqual([0, 1, 2, 3]);
    expect(state.round!.turnOrder[state.round!.nextToActIndex]).toBe(3);
  });

  it('on a thulla the pile goes to the highest heart still in the game, not the escaped leader', () => {
    const taken = applyTakeHand(lastToAct(), 3).state;
    const { state: after } = applyMove(taken, 3, card('S', 5));
    // H9 (seat 0) is highest but escaped; H7 (seat 2) picks up 4 cards.
    expect(after.players[2]!.hand).toHaveLength(5);
    expect(after.players[0]!.hand).toEqual([]);
    expect(after.finishOrder).toEqual([{ seat: 0, position: 1 }]);
    expect(after.round!.turnOrder[0]).toBe(2);
  });

  it('a clean round led by the escaped leader passes the lead to the next seat', () => {
    const taken = applyTakeHand(lastToAct([card('H', 2), card('D', 6)]), 3).state;
    const { state: after } = applyMove(taken, 3, card('H', 2));
    // H9 was highest, but seat 0 is out: the next seat on starts.
    expect(after.round!.turnOrder[0]).toBe(1);
    expect(after.escaped[0]).toBe(true);
  });
});
