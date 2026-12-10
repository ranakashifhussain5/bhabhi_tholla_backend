import { describe, expect, it } from 'vitest';
import { card } from '../engine/testHelpers.js';
import { buildPlayerView } from './projection.js';
import { makeTestRoom } from './testHelpers.js';

describe('buildPlayerView', () => {
  it('shows the viewer their own hand but only card counts for everyone else', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4), card('H', 9)], [card('H', 2), card('D', 3)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });

    const aliceView = buildPlayerView(room, 0);
    expect(aliceView.hand).toEqual([card('H', 4), card('H', 9)]);
    expect(aliceView.seats).toEqual([
      { seat: 0, cardCount: 2, isBot: false, connected: true, escaped: false, name: null, avatarPresetId: null, avatarUrl: null, username: null },
      { seat: 1, cardCount: 2, isBot: false, connected: true, escaped: false, name: null, avatarPresetId: null, avatarUrl: null, username: null },
    ]);

    const bobView = buildPlayerView(room, 1);
    expect(bobView.hand).toEqual([card('H', 2), card('D', 3)]);
    // Bob's view never includes Alice's actual cards anywhere.
    const serialized = JSON.stringify(bobView);
    expect(serialized).not.toContain('"rank":4');
    expect(serialized).not.toContain('"rank":9');
  });

  it('reports whose turn it is', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 1, plays: [{ seat: 0, card: card('H', 4) }] },
      playerIds: ['alice', 'bob'],
    });

    expect(buildPlayerView(room, 0).yourTurn).toBe(false);
    expect(buildPlayerView(room, 0).legalMoves).toEqual([]);
    expect(buildPlayerView(room, 1).yourTurn).toBe(true);
    expect(buildPlayerView(room, 1).legalMoves).toEqual([card('H', 2)]);
  });

  it('reports resolving straight off the room, for a client to tell a preview apart from the real state', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });

    expect(buildPlayerView(room, 0).resolving).toBe(false);

    room.resolvingRound = true;
    expect(buildPlayerView(room, 0).resolving).toBe(true);
  });

  it('throws if the game has not started', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    room.state = null;

    expect(() => buildPlayerView(room, 0)).toThrow(/no game in progress/);
  });

  it("reports a human seat's username (for friend requests from the table) but never a bot's", () => {
    const room = makeTestRoom({
      hands: [[card('H', 4)], [card('H', 2)], [card('D', 3)]],
      round: { phase: 'normal-round', turnOrder: [0, 1, 2], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob', null],
    });
    room.seats[0]!.username = 'alice_99';
    room.seats[0]!.name = 'Alice Display';
    // A human who quit mid-game is taken over by a bot: the seat keeps its
    // identity but is no longer someone you can add from here.
    room.seats[1]!.username = 'bob_k';
    room.seats[1]!.isBot = true;

    const seats = buildPlayerView(room, 0).seats;
    expect(seats.map((s) => s.username)).toEqual(['alice_99', null, null]);
    expect(seats[0]!.name).toBe('Alice Display');
  });
});
