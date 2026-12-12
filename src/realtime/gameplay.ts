import { IllegalMoveError, applyMove, applyTakeHand, getTakeHandTarget } from '../engine/index.js';
import type { Card, GameEvent, GameState } from '../engine/index.js';
import { decideMove, recordEvents, shouldTakeHand } from '../bots/index.js';
import { findSeatByPlayerId, findSeatBySocketId } from './room.js';
import type { Room, SeatBinding } from './room.js';
import type { TurnTimerManager } from './turnTimer.js';

export type RoomListener = (room: Room) => void;

/**
 * How long a bot "thinks" before its move lands and `notify` fires, so a
 * string of consecutive bot/disconnected/timed-out seats doesn't resolve
 * in one synchronous burst - a client watching the table should see each
 * seat visibly take its turn, not several room:state updates land with no
 * gap between them. 0 (used by most of this file's own tests, and by
 * `socketServer.test.ts`'s default test harness) restores the old
 * perfectly-synchronous behavior.
 */
export const DEFAULT_BOT_MOVE_DELAY_MS = 1800;

/**
 * How long the fully-played round - including whichever card just
 * resolved it, whether that ended in a clean discard or a thulla pickup -
 * stays visible before the table actually clears for the next round. The
 * engine resolves a round synchronously as part of applying its last
 * move (no intermediate "all N plays, not yet resolved" state exists in
 * `GameState` at all), so without this, that last card is never visible
 * to a client - the single room:state broadcast for that move already
 * reflects the next (empty) round. 0 (used by this file's own tests, and
 * by `socketServer.test.ts`'s default test harness) restores the old
 * immediate-resolution behavior.
 */
export const DEFAULT_ROUND_RESOLVE_DELAY_MS = 1500;

/** How long the player asked to give up their hand (section 3a) has to say yes; no answer is a no. */
export const DEFAULT_TAKE_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Extra time a bot waits before leading a round while a real player could
 * still ask to take a hand - the only window for it is before that first
 * card, and a bot's normal think time alone is too short to tap the button.
 */
export const TAKE_WINDOW_EXTRA_MS = 1500;

/** The 10-second "no answer means no" timer of each room's open take ask. */
const takeRequestTimers = new WeakMap<Room, ReturnType<typeof setTimeout>>();

/** The state bots last considered asking for a take in, so a "no" isn't asked again at once. */
const botTakeCheckedFor = new WeakMap<Room, GameState>();

function requireState(room: Room) {
  if (room.state === null || room.knowledge === null) {
    throw new Error(`Invariant violated: room ${room.roomId} has no game in progress`);
  }
  return { state: room.state, knowledge: room.knowledge };
}

function roundJustResolved(events: readonly GameEvent[]): boolean {
  return events.some((e) => e.type === 'round-discarded' || e.type === 'round-picked-up');
}

/**
 * A throwaway `Room`-shaped view of "this move has been made but the
 * round hasn't cleared yet" - built without touching the real room/state,
 * purely so `notify` can broadcast a `room:state` showing the full round
 * (including this move's card) for `roundResolveDelayMs` before the real,
 * already-resolved state (next round, cards discarded/picked up) is
 * committed and broadcast for real. The engine itself is never asked to
 * produce this - it's a display-only reconstruction of "one move before"
 * from data the caller already has (the pre-move round, plus this move).
 */
function previewRoomAfterMove(room: Room, seat: number, card: Card): Room {
  const state = room.state!;
  const round = state.round!;
  const players = state.players.map((p, i) =>
    i === seat ? { ...p, hand: p.hand.filter((c) => !(c.suit === card.suit && c.rank === card.rank)) } : p,
  );
  return {
    ...room,
    state: {
      ...state,
      players,
      round: {
        ...round,
        plays: [...round.plays, { seat, card }],
        // Nobody's turn during the preview - the round has already
        // resolved (just not committed/broadcast yet), so no viewer
        // should see yourTurn:true or any legalMoves for it.
        nextToActIndex: -1,
      },
    },
  };
}

/**
 * Applies `seat`'s move for real, immediately and synchronously (the
 * committed, authoritative state is correct the instant this returns -
 * nothing about move validation or game-state correctness is delayed).
 * If that move resolved the round, [onCommitted] is deferred by
 * `roundResolveDelayMs` and a preview broadcast goes out immediately
 * (see `previewRoomAfterMove`) so a client isn't left staring at an
 * incomplete-looking table while nothing visibly happens for that whole
 * delay; otherwise `onCommitted` (typically driving the next turn
 * forward via `advance`) runs right away, same as before this existed.
 */
function applyMoveAndSchedule(
  room: Room,
  seat: number,
  card: Card,
  notify: RoomListener,
  roundResolveDelayMs: number,
  onCommitted: () => void,
): void {
  const { state, knowledge } = requireState(room);
  const result = applyMove(state, seat, card);

  if (roundResolveDelayMs > 0 && roundJustResolved(result.events)) {
    // Set before building the preview, not after - buildPlayerView reads
    // this flag (as PlayerView.resolving) so a client can tell a preview
    // apart from the real, authoritative broadcast that follows it.
    room.resolvingRound = true;
    notify(previewRoomAfterMove(room, seat, card));
    setTimeout(() => {
      // state and knowledge commit together, atomically, once the delay
      // elapses - never state without knowledge or vice versa, or a bot
      // deciding mid-window (knowledge already reflects this move, state
      // doesn't yet) can pick a card its stale hand no longer has.
      room.state = result.state;
      room.knowledge = recordEvents(knowledge, result.events);
      room.resolvingRound = false;
      notify(room);
      onCommitted();
    }, roundResolveDelayMs);
    return;
  }

  room.state = result.state;
  room.knowledge = recordEvents(knowledge, result.events);
  notify(room);
  onCommitted();
}

function applyBotMove(
  room: Room,
  timers: TurnTimerManager,
  seat: number,
  notify: RoomListener,
  botMoveDelayMs: number,
  roundResolveDelayMs: number,
): void {
  const { state, knowledge } = requireState(room);
  const move = decideMove(state, seat, knowledge);
  applyMoveAndSchedule(room, seat, move, notify, roundResolveDelayMs, () =>
    advance(room, timers, notify, botMoveDelayMs, roundResolveDelayMs),
  );
}

function commitTakeHand(room: Room, seat: number, notify: RoomListener): void {
  const { state, knowledge } = requireState(room);
  const result = applyTakeHand(state, seat);
  room.state = result.state;
  room.knowledge = recordEvents(knowledge, result.events);
  notify(room);
}

/**
 * `seat` asks to take the next player's whole hand (section 3a). The game
 * waits - no card can be played - until that player answers. A bot always
 * says yes at once (giving its hand away means escaping); a real player has
 * `takeRequestTimeoutMs` to accept, and no answer counts as a no. Throws
 * IllegalMoveError when the take isn't open right now.
 */
export function requestTakeHand(
  room: Room,
  timers: TurnTimerManager,
  seat: number,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
  roundResolveDelayMs: number = DEFAULT_ROUND_RESOLVE_DELAY_MS,
  takeRequestTimeoutMs: number = DEFAULT_TAKE_REQUEST_TIMEOUT_MS,
): void {
  if (room.resolvingRound) throw new IllegalMoveError('round-resolving');
  if (room.takeRequest !== null) throw new IllegalMoveError('take-pending');
  const target = getTakeHandTarget(requireState(room).state, seat);
  if (target === null) throw new IllegalMoveError('cannot-take-hand');

  // The leader's turn waits too: its timer restarts once this is answered.
  timers.clear(room.roomId);
  room.takeRequest = { seat, fromSeat: target, expiresAt: Date.now() + takeRequestTimeoutMs };

  if (room.seats[target]!.isBot) {
    resolveTakeRequest(room, timers, true, notify, botMoveDelayMs, roundResolveDelayMs);
    return;
  }
  notify(room);
  takeRequestTimers.set(
    room,
    setTimeout(
      () => resolveTakeRequest(room, timers, false, notify, botMoveDelayMs, roundResolveDelayMs),
      takeRequestTimeoutMs,
    ),
  );
}

/** The asked player's yes or no (section 3a). Throws IllegalMoveError if nobody asked `seat` for their hand. */
export function respondToTakeRequest(
  room: Room,
  timers: TurnTimerManager,
  seat: number,
  accept: boolean,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
  roundResolveDelayMs: number = DEFAULT_ROUND_RESOLVE_DELAY_MS,
): void {
  if (room.takeRequest === null || room.takeRequest.fromSeat !== seat) {
    throw new IllegalMoveError('no-take-request');
  }
  resolveTakeRequest(room, timers, accept, notify, botMoveDelayMs, roundResolveDelayMs);
}

/**
 * Closes the open take ask: on a yes the hand moves (if the take is still
 * allowed), then the game carries on from where it waited.
 */
function resolveTakeRequest(
  room: Room,
  timers: TurnTimerManager,
  accept: boolean,
  notify: RoomListener,
  botMoveDelayMs: number,
  roundResolveDelayMs: number,
): void {
  const request = room.takeRequest;
  if (request === null) return;
  clearTimeout(takeRequestTimers.get(room));
  takeRequestTimers.delete(room);
  room.takeRequest = null;
  if (room.state === null || room.state.gameOver) return;

  if (accept && getTakeHandTarget(room.state, request.seat) === request.fromSeat) {
    commitTakeHand(room, request.seat, notify);
  } else {
    notify(room);
  }
  advance(room, timers, notify, botMoveDelayMs, roundResolveDelayMs);
}

/**
 * Between rounds, lets the first bot that wants a take (see
 * shouldTakeHand) ask for it. Each state is checked once, so a refused ask
 * isn't repeated straight away. Returns true if an ask was made.
 */
function maybeBotRequestsTake(
  room: Room,
  timers: TurnTimerManager,
  notify: RoomListener,
  botMoveDelayMs: number,
  roundResolveDelayMs: number,
): boolean {
  const state = room.state!;
  if (botTakeCheckedFor.get(room) === state) return false;
  botTakeCheckedFor.set(room, state);
  const asker = room.seats.find((b) => b.isBot && shouldTakeHand(state, b.seat));
  if (!asker) return false;
  requestTakeHand(room, timers, asker.seat, notify, botMoveDelayMs, roundResolveDelayMs);
  return true;
}

/** Whether a real player could still ask for a take before this round's first card. */
function humanCanTake(room: Room): boolean {
  const state = room.state!;
  return room.seats.some((b) => !b.isBot && b.connected && getTakeHandTarget(state, b.seat) !== null);
}

/**
 * Drives the room forward through every consecutive bot turn (matchmaking
 * bots, disconnected seats, and timed-out seats all use the same decision
 * function) and stops as soon as a connected human needs to act or the game
 * ends. A human turn starts the turn timer (section 6); its callback plays
 * on their behalf via the same bot logic and keeps advancing.
 *
 * Each bot move is deferred by [botMoveDelayMs] (see its doc) rather than
 * resolved in a tight loop, so the call returns immediately and the room
 * keeps advancing asynchronously, one paced move at a time, via its own
 * recursive `setTimeout` chain. A move that resolves the round adds its
 * own further [roundResolveDelayMs] pause (see that constant's doc)
 * before the next turn is driven forward.
 */
export function advance(
  room: Room,
  timers: TurnTimerManager,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
  roundResolveDelayMs: number = DEFAULT_ROUND_RESOLVE_DELAY_MS,
): void {
  const { state } = requireState(room);
  if (state.gameOver) {
    timers.clear(room.roomId);
    return;
  }

  // An open take ask holds the game; answering it calls advance() again.
  if (room.takeRequest !== null) return;

  const round = state.round!;
  if (round.plays.length === 0 && maybeBotRequestsTake(room, timers, notify, botMoveDelayMs, roundResolveDelayMs)) {
    return;
  }
  const seat = round.turnOrder[round.nextToActIndex]!;
  const binding = room.seats[seat]!;

  if (!binding.isBot && !binding.autoPlay) {
    timers.start(room.roomId, () => {
      // Timed out (section 6): the bot plays this turn and keeps playing
      // the seat's turns until the player takes control back.
      binding.autoPlay = true;
      applyBotMove(room, timers, seat, notify, botMoveDelayMs, roundResolveDelayMs);
    });
    return;
  }

  const scheduledFor = room.state;
  const playBotTurn = (): void => {
    // Defensive: another path (e.g. a deliberate quit elsewhere) may have
    // ended or removed the game while this delay was pending.
    if (room.state === null || room.state.gameOver) return;
    // Someone already moved for this turn during the delay (the player
    // took over and played a card, or a disconnect played it at once) -
    // playing again would act on a turn that is no longer this seat's.
    if (room.state !== scheduledFor) return;
    // A take ask opened during the delay: its answer drives the game on.
    if (room.takeRequest !== null) return;
    // The player took control back during the delay: their turn now, timed.
    if (!binding.isBot && !binding.autoPlay) {
      advance(room, timers, notify, botMoveDelayMs, roundResolveDelayMs);
      return;
    }
    applyBotMove(room, timers, seat, notify, botMoveDelayMs, roundResolveDelayMs);
  };

  if (botMoveDelayMs > 0) {
    const leading = round.plays.length === 0 && humanCanTake(room);
    setTimeout(playBotTurn, leading ? botMoveDelayMs + TAKE_WINDOW_EXTRA_MS : botMoveDelayMs);
  } else {
    playBotTurn();
  }
}

/**
 * The entry point for a real player's move. Throws `IllegalMoveError` on
 * an invalid move, including `'round-resolving'` if the room is still in
 * the brief window between a round-ending move landing and its commit -
 * `room.state` hasn't advanced to the next round yet, so without this
 * check a second move could sneak in against that stale, pre-resolution
 * state. That validation happens synchronously, before any of this
 * schedules anything.
 */
export function applyHumanMove(
  room: Room,
  timers: TurnTimerManager,
  seat: number,
  card: Card,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
  roundResolveDelayMs: number = DEFAULT_ROUND_RESOLVE_DELAY_MS,
): void {
  if (room.resolvingRound) {
    throw new IllegalMoveError('round-resolving');
  }
  if (room.takeRequest !== null) {
    throw new IllegalMoveError('take-pending');
  }
  // Validate before touching anything (applyMove is pure and throws
  // IllegalMoveError): a rejected move - another seat tapping out of
  // turn, an illegal card - must not cancel the current turn's timer.
  applyMove(requireState(room).state, seat, card);
  timers.clear(room.roomId);
  // Playing a card by hand is taking control back from auto-play - set
  // before the move so its own broadcast already shows auto-play off.
  const binding = room.seats[seat];
  if (binding) binding.autoPlay = false;
  applyMoveAndSchedule(room, seat, card, notify, roundResolveDelayMs, () =>
    advance(room, timers, notify, botMoveDelayMs, roundResolveDelayMs),
  );
}

/**
 * The player turns auto-play off ("play myself"). If the bot's move for
 * their current turn is still pending, that pending move hands the turn
 * back instead (see `advance`), starting a fresh turn timer. Returns false
 * if auto-play wasn't on.
 */
export function disableAutoPlay(room: Room, seat: number, notify: RoomListener): boolean {
  const binding = room.seats[seat];
  if (!binding || !binding.autoPlay) return false;
  binding.autoPlay = false;
  // Mid-resolution, room.state is still the pre-move state (the table
  // shows a preview); the commit's own broadcast will carry the change.
  if (room.state !== null && !room.resolvingRound) notify(room);
  return true;
}

/** A network drop: the seat is taken over by the bot immediately, but can be reclaimed later (section 7). */
export function handleDisconnect(
  room: Room,
  timers: TurnTimerManager,
  socketId: string,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
  roundResolveDelayMs: number = DEFAULT_ROUND_RESOLVE_DELAY_MS,
): SeatBinding | null {
  const binding = findSeatBySocketId(room, socketId);
  if (!binding) return null;

  binding.isBot = true;
  binding.connected = false;
  binding.socketId = null;

  takeOverIfCurrentTurn(room, timers, binding.seat, notify, botMoveDelayMs, roundResolveDelayMs);
  return binding;
}

/** A deliberate exit/quit during a ranked game: like a disconnect, but permanent - cannot be reclaimed. */
export function handleQuit(
  room: Room,
  timers: TurnTimerManager,
  socketId: string,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
  roundResolveDelayMs: number = DEFAULT_ROUND_RESOLVE_DELAY_MS,
): SeatBinding | null {
  const binding = findSeatBySocketId(room, socketId);
  if (!binding) return null;

  binding.isBot = true;
  binding.connected = false;
  binding.socketId = null;
  binding.quitVoluntarily = true;

  takeOverIfCurrentTurn(room, timers, binding.seat, notify, botMoveDelayMs, roundResolveDelayMs);
  return binding;
}

function takeOverIfCurrentTurn(
  room: Room,
  timers: TurnTimerManager,
  seat: number,
  notify: RoomListener,
  botMoveDelayMs: number,
  roundResolveDelayMs: number,
): void {
  if (room.state === null || room.state.gameOver) return;
  // A pending round-resolution commit hasn't advanced turnOrder/
  // nextToActIndex yet, so it would still (wrongly) look like this seat's
  // turn right after they're the one who just ended the round. No action
  // needed here either way: binding.isBot is already set by the caller,
  // so the commit's own advance() call will correctly bot-play this seat
  // the moment it's genuinely their turn again.
  if (room.resolvingRound) return;
  // A player asked for this seat's hand: as a bot now, it says yes.
  if (room.takeRequest?.fromSeat === seat) {
    resolveTakeRequest(room, timers, true, notify, botMoveDelayMs, roundResolveDelayMs);
    return;
  }
  // Any other open ask holds the game; its answer resumes it.
  if (room.takeRequest !== null) return;
  const round = room.state.round!;
  if (round.turnOrder[round.nextToActIndex] !== seat) return;

  timers.clear(room.roomId);
  applyBotMove(room, timers, seat, notify, botMoveDelayMs, roundResolveDelayMs);
}

/** Lets a returning player take control back from the bot playing their seat. Returns null if there is nothing to reclaim. */
export function reclaimSeat(room: Room, playerId: string, socketId: string): SeatBinding | null {
  const binding = findSeatByPlayerId(room, playerId);
  if (!binding) return null;
  if (binding.quitVoluntarily) return null;
  if (room.state === null || room.state.gameOver) return null;

  binding.isBot = false;
  binding.autoPlay = false;
  binding.connected = true;
  binding.socketId = socketId;
  return binding;
}
