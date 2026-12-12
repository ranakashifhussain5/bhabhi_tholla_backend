import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { card } from '../engine/testHelpers.js';
import { IllegalMoveError } from '../engine/index.js';
import {
  DEFAULT_BOT_MOVE_DELAY_MS,
  DEFAULT_ROUND_RESOLVE_DELAY_MS,
  DEFAULT_TAKE_REQUEST_TIMEOUT_MS,
  advance,
  applyHumanMove,
  disableAutoPlay,
  handleDisconnect,
  handleQuit,
  reclaimSeat,
  requestTakeHand,
  respondToTakeRequest,
} from './gameplay.js';
import { buildPlayerView } from './projection.js';
import { makeTestRoom } from './testHelpers.js';
import { DEFAULT_TURN_TIMEOUT_MS, TurnTimerManager } from './turnTimer.js';
import type { Room } from './room.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('applyHumanMove', () => {
  it('applies the move, notifies, and starts a timer for the next human seat', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4), card('H', 9)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 0, card('H', 4), notify);

    expect(room.state!.players[0]!.hand).toEqual([card('H', 9)]);
    expect(notify).toHaveBeenCalledWith(room);
    expect(timers.isRunning('test-room')).toBe(true);
  });

  it('throws IllegalMoveError and leaves the room untouched for an invalid move', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4), card('H', 9)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    expect(() => applyHumanMove(room, timers, 0, card('D', 7), notify)).toThrow(IllegalMoveError);
    expect(notify).not.toHaveBeenCalled();
    expect(room.state!.players[0]!.hand).toHaveLength(2);
  });

  it('cascades through a bot seat automatically before starting the next human timer', () => {
    const room = makeTestRoom({
      hands: [
        [card('H', 4), card('H', 9)],
        [card('H', 2)],
        [card('H', 5), card('D', 3)],
      ],
      round: { phase: 'normal-round', turnOrder: [0, 1, 2], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', null, 'carol'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 0, card('H', 4), notify);
    // Seat 1 (bot) is next up - its move is deferred by the default
    // "thinking" delay rather than resolved in the same synchronous call.
    vi.advanceTimersByTime(DEFAULT_BOT_MOVE_DELAY_MS);

    // Seat 1 (bot) is forced to follow with its only card.
    expect(room.state!.players[1]!.hand).toEqual([]);
    expect(room.state!.round!.plays).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(timers.isRunning('test-room')).toBe(true);
  });
});

describe('turn timeout', () => {
  it('plays on the human seat\'s behalf when their timer expires, and can end the game', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4), card('H', 9)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 0, card('H', 4), notify);
    expect(timers.isRunning('test-room')).toBe(true);

    vi.advanceTimersByTime(DEFAULT_TURN_TIMEOUT_MS);
    // Seat 1's forced move ends the round - its commit (and the game-over
    // it produces) is deferred by the round-resolve delay, same as a real
    // client needs time to see that last card before the table clears.
    vi.advanceTimersByTime(DEFAULT_ROUND_RESOLVE_DELAY_MS);

    // Seat 1's only card (H2) was forced; the round discards (no thulla),
    // seat 1 escapes, and seat 0 - the only one left - is auto-finished as Bhabhi.
    expect(room.state!.gameOver).toBe(true);
    expect(room.state!.finishOrder).toHaveLength(2);
    expect(timers.isRunning('test-room')).toBe(false);
  });

  /**
   * Alice leads H4 by hand; Bob times out and the bot follows with a
   * higher heart, so the round discards and Bob leads the next round -
   * on auto-play by then.
   */
  function timeOutBob(): { room: Room; timers: TurnTimerManager; notify: ReturnType<typeof vi.fn<(room: Room) => void>> } {
    const room = makeTestRoom({
      hands: [
        [card('H', 4), card('D', 2), card('D', 3)],
        [card('H', 9), card('H', 10), card('D', 5), card('D', 6)],
      ],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn<(room: Room) => void>();
    applyHumanMove(room, timers, 0, card('H', 4), notify);
    vi.advanceTimersByTime(DEFAULT_TURN_TIMEOUT_MS);
    vi.advanceTimersByTime(DEFAULT_ROUND_RESOLVE_DELAY_MS);
    return { room, timers, notify };
  }

  function currentSeat(room: Room): number {
    const round = room.state!.round!;
    return round.turnOrder[round.nextToActIndex]!;
  }

  it('turns auto-play on after a timeout and keeps playing that seat without a timer', () => {
    const { room, timers } = timeOutBob();

    expect(room.seats[1]!.autoPlay).toBe(true);
    expect(buildPlayerView(room, 1).autoPlay).toBe(true);
    expect(buildPlayerView(room, 0).autoPlay).toBe(false);
    expect(currentSeat(room)).toBe(1);
    // No 30s wait on an auto-played turn: the bot just moves.
    expect(timers.isRunning('test-room')).toBe(false);

    vi.advanceTimersByTime(DEFAULT_BOT_MOVE_DELAY_MS);

    expect(room.state!.players[1]!.hand).toHaveLength(2);
    expect(currentSeat(room)).toBe(0);
    expect(timers.isRunning('test-room')).toBe(true);
  });

  it('hands the turn back with a fresh timer when auto-play is turned off before the bot moves', () => {
    const { room, timers, notify } = timeOutBob();
    notify.mockClear();

    expect(disableAutoPlay(room, 1, notify)).toBe(true);
    expect(notify).toHaveBeenCalledWith(room);
    expect(buildPlayerView(room, 1).autoPlay).toBe(false);

    vi.advanceTimersByTime(DEFAULT_BOT_MOVE_DELAY_MS);

    // The pending bot move stood down; Bob is on a normal timed turn.
    expect(room.state!.players[1]!.hand).toHaveLength(3);
    expect(currentSeat(room)).toBe(1);
    expect(timers.isRunning('test-room')).toBe(true);
    expect(disableAutoPlay(room, 1, notify)).toBe(false);
  });

  it('turns auto-play off when the player plays a card by hand, without a double move', () => {
    const { room, timers, notify } = timeOutBob();

    applyHumanMove(room, timers, 1, card('D', 5), notify);
    expect(room.seats[1]!.autoPlay).toBe(false);

    // The bot's pending move for that same turn must not fire as well.
    vi.advanceTimersByTime(DEFAULT_BOT_MOVE_DELAY_MS);
    expect(room.state!.players[1]!.hand).toHaveLength(2);
    expect(currentSeat(room)).toBe(0);
  });

  it('a rejected move does not cancel the current turn timer', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4), card('H', 9)], [card('H', 2), card('D', 3)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();
    applyHumanMove(room, timers, 0, card('H', 4), notify);

    // Alice taps again out of turn.
    expect(() => applyHumanMove(room, timers, 0, card('H', 9), notify)).toThrow(IllegalMoveError);
    expect(timers.isRunning('test-room')).toBe(true);
  });
});

describe('advance', () => {
  it('paces the leading bot turn by the default delay, then starts a timer for the first human seat', () => {
    const room = makeTestRoom({
      hands: [[card('S', 14)], [card('H', 5), card('D', 6)]],
      round: { phase: 'first-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: [null, 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    advance(room, timers, notify);

    // Nothing has happened yet - the bot's move is deferred, not applied
    // synchronously (this is the behavior change from before: a string of
    // consecutive bot turns must visibly pace, not resolve in one burst).
    expect(notify).not.toHaveBeenCalled();
    expect(room.state!.players[0]!.hand).toHaveLength(1);

    vi.advanceTimersByTime(DEFAULT_BOT_MOVE_DELAY_MS);

    expect(room.state!.players[0]!.hand).toEqual([]);
    expect(room.state!.round!.plays).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(timers.isRunning('test-room')).toBe(true);
  });

  it('paces each of several consecutive bot seats separately, not all at once', () => {
    const room = makeTestRoom({
      hands: [[card('S', 14)], [card('H', 2)], [card('H', 5), card('D', 6), card('D', 7)]],
      round: { phase: 'first-round', turnOrder: [0, 1, 2], nextToActIndex: 0, plays: [] },
      playerIds: [null, null, 'carol'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    advance(room, timers, notify);
    expect(notify).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DEFAULT_BOT_MOVE_DELAY_MS);
    // Only the first bot (seat 0) has moved so far - the second bot's turn
    // is its own separate deferred move, not bundled into the same tick.
    expect(notify).toHaveBeenCalledTimes(1);
    expect(room.state!.players[1]!.hand).toHaveLength(1);

    vi.advanceTimersByTime(DEFAULT_BOT_MOVE_DELAY_MS);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(room.state!.players[1]!.hand).toEqual([]);
    expect(timers.isRunning('test-room')).toBe(true);
  });

  it('botMoveDelayMs: 0 restores the old perfectly-synchronous resolution', () => {
    const room = makeTestRoom({
      hands: [[card('S', 14)], [card('H', 5), card('D', 6)]],
      round: { phase: 'first-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: [null, 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    advance(room, timers, notify, 0);

    expect(room.state!.players[0]!.hand).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(timers.isRunning('test-room')).toBe(true);
  });
});

describe('round resolve delay', () => {
  it('previews the full round (incl. the last card) before committing the resolved state', () => {
    const room = makeTestRoom({
      hands: [[card('H', 9)], [card('H', 2)]],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 4) }],
      },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 1, card('H', 2), notify);

    // Not committed yet - the real room.state still shows the round as
    // unresolved (1 play), even though the move was validated and (per
    // the preview broadcast) already looks played on the table.
    expect(room.state!.round!.plays).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    const preview = notify.mock.calls[0]![0] as Room;
    expect(preview.state!.round!.plays).toHaveLength(2);
    expect(preview.state!.round!.nextToActIndex).toBe(-1); // nobody's turn during the preview
    // The actual wire-facing flag a client uses to tell this apart from
    // the real broadcast that follows (see projection.ts's `resolving`).
    expect(buildPlayerView(preview, 0).resolving).toBe(true);

    vi.advanceTimersByTime(DEFAULT_ROUND_RESOLVE_DELAY_MS);

    expect(notify).toHaveBeenCalledTimes(2);
    // Seat 1's H2 was their last card (escapes); seat 0 - the only one
    // left - is auto-finished as Bhabhi.
    expect(room.state!.gameOver).toBe(true);
    expect(room.state!.finishOrder).toHaveLength(2);
  });

  it('roundResolveDelayMs: 0 restores the old immediate-resolution behavior', () => {
    const room = makeTestRoom({
      hands: [[card('H', 9)], [card('H', 2)]],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 4) }],
      },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 1, card('H', 2), notify, DEFAULT_BOT_MOVE_DELAY_MS, 0);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(room.state!.gameOver).toBe(true);
  });

  it('rejects another move attempt while a round-resolution commit is still pending', () => {
    const room = makeTestRoom({
      hands: [[card('H', 9)], [card('H', 2), card('D', 5)]],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 4) }],
      },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 1, card('H', 2), notify);

    expect(() => applyHumanMove(room, timers, 1, card('D', 5), notify)).toThrow(IllegalMoveError);
  });

  it('a disconnect for the resolving seat during the pending window does not trigger a duplicate move', () => {
    const room = makeTestRoom({
      hands: [[card('H', 9)], [card('H', 2)]],
      round: {
        phase: 'normal-round',
        turnOrder: [0, 1],
        nextToActIndex: 1,
        plays: [{ seat: 0, card: card('H', 4) }],
      },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 1, card('H', 2), notify);
    // bob (seat 1) just made the round-ending move, then disconnects
    // while its commit is still pending - this used to crash a bot's
    // decision logic (state and knowledge went out of sync) and could
    // have double-applied the move; neither should happen now.
    expect(() => handleDisconnect(room, timers, 'bob', notify)).not.toThrow();
    expect(room.seats[1]).toMatchObject({ isBot: true, connected: false });

    vi.advanceTimersByTime(DEFAULT_ROUND_RESOLVE_DELAY_MS);

    expect(room.state!.gameOver).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2); // preview + the real commit only
  });
});

describe('handleDisconnect', () => {
  it('takes over immediately if it was the disconnecting seat\'s turn', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4), card('H', 9)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 0, card('H', 4), notify);
    handleDisconnect(room, timers, 'bob', notify);
    // The bot's forced takeover ends the round - its commit is deferred
    // by the round-resolve delay, same as any other round-ending move.
    vi.advanceTimersByTime(DEFAULT_ROUND_RESOLVE_DELAY_MS);

    expect(room.seats[1]).toMatchObject({ isBot: true, connected: false, socketId: null });
    expect(room.state!.gameOver).toBe(true);
  });

  it('only flips the seat flag if it is not currently their turn', () => {
    const room = makeTestRoom({
      hands: [
        [card('H', 4), card('H', 9)],
        [card('H', 2)],
        [card('H', 5), card('D', 3)],
      ],
      round: { phase: 'normal-round', turnOrder: [0, 1, 2], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob', 'carol'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    handleDisconnect(room, timers, 'bob', notify);

    expect(room.seats[1]).toMatchObject({ isBot: true, connected: false });
    expect(notify).not.toHaveBeenCalled();
    expect(timers.isRunning('test-room')).toBe(false);
  });
});

describe('reclaimSeat', () => {
  it('restores a disconnected seat to human control', () => {
    const room = makeTestRoom({
      hands: [
        [card('H', 4), card('H', 9)],
        [card('H', 2)],
        [card('H', 5), card('D', 3)],
      ],
      round: { phase: 'normal-round', turnOrder: [0, 1, 2], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob', 'carol'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    handleDisconnect(room, timers, 'bob', notify);
    const reclaimed = reclaimSeat(room, 'bob', 'bob-new-socket');

    expect(reclaimed).toMatchObject({ seat: 1, isBot: false, connected: true, socketId: 'bob-new-socket' });
  });

  it('refuses to reclaim after a deliberate quit', () => {
    const room = makeTestRoom({
      hands: [
        [card('H', 4), card('H', 9)],
        [card('H', 2)],
        [card('H', 5), card('D', 3)],
      ],
      round: { phase: 'normal-round', turnOrder: [0, 1, 2], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob', 'carol'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    handleQuit(room, timers, 'bob', notify);

    expect(reclaimSeat(room, 'bob', 'bob-new-socket')).toBeNull();
    expect(room.seats[1]!.quitVoluntarily).toBe(true);
  });

  it('returns null once the game is over', () => {
    const room = makeTestRoom({
      hands: [[card('H', 4), card('H', 9)], [card('H', 2)]],
      round: { phase: 'normal-round', turnOrder: [0, 1], nextToActIndex: 0, plays: [] },
      playerIds: ['alice', 'bob'],
    });
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    applyHumanMove(room, timers, 0, card('H', 4), notify);
    handleDisconnect(room, timers, 'bob', notify);
    vi.advanceTimersByTime(DEFAULT_ROUND_RESOLVE_DELAY_MS);
    expect(room.state!.gameOver).toBe(true);

    expect(reclaimSeat(room, 'bob', 'bob-new-socket')).toBeNull();
  });
});

describe('take the next hand (section 3a)', () => {
  /** A round just ended; Alice leads the next one and hasn't played. */
  function room4(playerIds: ReadonlyArray<string | null>, carolHand = [card('H', 4), card('D', 9), card('D', 10)]): Room {
    return makeTestRoom({
      hands: [
        [card('C', 2), card('C', 3)],
        [card('S', 5), card('D', 6), card('S', 9)],
        carolHand,
        [card('H', 12), card('C', 7), card('S', 8)],
      ],
      round: { phase: 'normal-round', turnOrder: [0, 1, 2, 3], nextToActIndex: 0, plays: [] },
      playerIds,
    });
  }

  it('anyone may ask between rounds; the game waits for the answer and a yes moves the hand', () => {
    const room = room4(['alice', 'bob', 'carol', 'dave']);
    const timers = new TurnTimerManager();
    const notify = vi.fn();
    advance(room, timers, notify);
    expect(buildPlayerView(room, 1).takeHandFrom).toBe(2);
    expect(buildPlayerView(room, 3).takeHandFrom).toBe(0);

    requestTakeHand(room, timers, 1, notify);

    // Alice's lead waits: no timer, and she can't play.
    expect(timers.isRunning('test-room')).toBe(false);
    expect(() => applyHumanMove(room, timers, 0, card('C', 2), notify)).toThrow(/take-pending/);
    const carolView = buildPlayerView(room, 2);
    expect(carolView.takeRequest).toEqual({ seat: 1, fromSeat: 2, remainingMs: DEFAULT_TAKE_REQUEST_TIMEOUT_MS });
    expect(carolView.takeHandFrom).toBeNull();
    // Only Carol can answer.
    expect(() => respondToTakeRequest(room, timers, 3, true, notify)).toThrow(/no-take-request/);

    respondToTakeRequest(room, timers, 2, true, notify);

    expect(room.takeRequest).toBeNull();
    expect(room.state!.players[1]!.hand).toHaveLength(6);
    expect(room.state!.escaped[2]).toBe(true);
    // Everyone sees that it happened and how many cards - never which.
    expect(buildPlayerView(room, 3).round!.handTake).toEqual({ seat: 1, fromSeat: 2, count: 3 });
    // Alice's turn carries on, with a fresh timer.
    expect(timers.isRunning('test-room')).toBe(true);
    expect(buildPlayerView(room, 0).yourTurn).toBe(true);
  });

  it('a no leaves the cards where they are, and the game goes on', () => {
    const room = room4(['alice', 'bob', 'carol', 'dave']);
    const timers = new TurnTimerManager();
    const notify = vi.fn();
    requestTakeHand(room, timers, 1, notify);

    respondToTakeRequest(room, timers, 2, false, notify);

    expect(room.takeRequest).toBeNull();
    expect(room.state!.players[2]!.hand).toHaveLength(3);
    expect(room.state!.escaped[2]).toBe(false);
    expect(timers.isRunning('test-room')).toBe(true);
    applyHumanMove(room, timers, 0, card('C', 2), notify);
    expect(room.state!.round!.plays).toHaveLength(1);
  });

  it('no answer in time counts as a no', () => {
    const room = room4(['alice', 'bob', 'carol', 'dave']);
    const timers = new TurnTimerManager();
    const notify = vi.fn();
    requestTakeHand(room, timers, 1, notify);

    vi.advanceTimersByTime(DEFAULT_TAKE_REQUEST_TIMEOUT_MS);

    expect(room.takeRequest).toBeNull();
    expect(room.state!.escaped[2]).toBe(false);
    expect(timers.isRunning('test-room')).toBe(true);
  });

  it('a bot asked for its hand always gives it', () => {
    const room = room4(['alice', 'bob', null, 'dave']);
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    requestTakeHand(room, timers, 1, notify);

    expect(room.takeRequest).toBeNull();
    expect(room.state!.escaped[2]).toBe(true);
    expect(room.state!.players[1]!.hand).toHaveLength(6);
  });

  it('a player who disconnects while asked gives the hand (their bot says yes)', () => {
    const room = room4(['alice', 'bob', 'carol', 'dave']);
    const timers = new TurnTimerManager();
    const notify = vi.fn();
    requestTakeHand(room, timers, 1, notify);

    handleDisconnect(room, timers, 'carol', notify);

    expect(room.takeRequest).toBeNull();
    expect(room.state!.escaped[2]).toBe(true);
  });

  it('is closed once the round has started, and a second ask waits for the first', () => {
    const room = room4(['alice', 'bob', 'carol', 'dave']);
    const timers = new TurnTimerManager();
    const notify = vi.fn();
    requestTakeHand(room, timers, 1, notify);
    expect(() => requestTakeHand(room, timers, 3, notify)).toThrow(/take-pending/);
    respondToTakeRequest(room, timers, 2, false, notify);

    applyHumanMove(room, timers, 0, card('C', 2), notify);
    expect(() => requestTakeHand(room, timers, 3, notify)).toThrow(/cannot-take-hand/);
    expect(buildPlayerView(room, 3).takeHandFrom).toBeNull();
  });

  it('a bot asks for a small hand between rounds, and asks a real player only once per gap', () => {
    const room = room4(['alice', null, 'carol', 'dave'], [card('H', 4), card('D', 9)]);
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    advance(room, timers, notify);
    expect(room.takeRequest).toEqual(expect.objectContaining({ seat: 1, fromSeat: 2 }));

    respondToTakeRequest(room, timers, 2, false, notify);
    // Not asked again: Alice's lead is on, timed.
    expect(room.takeRequest).toBeNull();
    expect(timers.isRunning('test-room')).toBe(true);
  });

  it('a bot leaves a bigger hand alone', () => {
    const room = room4(['alice', null, 'carol', 'dave']);
    const timers = new TurnTimerManager();
    const notify = vi.fn();

    advance(room, timers, notify);

    expect(room.takeRequest).toBeNull();
    expect(room.state!.escaped[2]).toBe(false);
  });
});
