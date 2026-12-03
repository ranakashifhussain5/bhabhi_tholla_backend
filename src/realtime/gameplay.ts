import { applyMove } from '../engine/index.js';
import type { Card } from '../engine/index.js';
import { decideMove, recordEvents } from '../bots/index.js';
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

function requireState(room: Room) {
  if (room.state === null || room.knowledge === null) {
    throw new Error(`Invariant violated: room ${room.roomId} has no game in progress`);
  }
  return { state: room.state, knowledge: room.knowledge };
}

function applyBotMove(room: Room, seat: number, notify: RoomListener): void {
  const { state, knowledge } = requireState(room);
  const move = decideMove(state, seat, knowledge);
  const result = applyMove(state, seat, move);
  room.state = result.state;
  room.knowledge = recordEvents(knowledge, result.events);
  notify(room);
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
 * recursive `setTimeout` chain.
 */
export function advance(
  room: Room,
  timers: TurnTimerManager,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
): void {
  const { state } = requireState(room);
  if (state.gameOver) {
    timers.clear(room.roomId);
    return;
  }

  const round = state.round!;
  const seat = round.turnOrder[round.nextToActIndex]!;
  const binding = room.seats[seat]!;

  if (!binding.isBot) {
    timers.start(room.roomId, () => {
      applyBotMove(room, seat, notify);
      advance(room, timers, notify, botMoveDelayMs);
    });
    return;
  }

  const playBotTurn = (): void => {
    // Defensive: another path (e.g. a deliberate quit elsewhere) may have
    // ended or removed the game while this delay was pending.
    if (room.state === null || room.state.gameOver) return;
    applyBotMove(room, seat, notify);
    advance(room, timers, notify, botMoveDelayMs);
  };

  if (botMoveDelayMs > 0) {
    setTimeout(playBotTurn, botMoveDelayMs);
  } else {
    playBotTurn();
  }
}

/** The entry point for a real player's move. Throws IllegalMoveError on an invalid move. */
export function applyHumanMove(
  room: Room,
  timers: TurnTimerManager,
  seat: number,
  card: Card,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
): void {
  const { state, knowledge } = requireState(room);
  timers.clear(room.roomId);
  const result = applyMove(state, seat, card);
  room.state = result.state;
  room.knowledge = recordEvents(knowledge, result.events);
  notify(room);
  advance(room, timers, notify, botMoveDelayMs);
}

/** A network drop: the seat is taken over by the bot immediately, but can be reclaimed later (section 7). */
export function handleDisconnect(
  room: Room,
  timers: TurnTimerManager,
  socketId: string,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
): SeatBinding | null {
  const binding = findSeatBySocketId(room, socketId);
  if (!binding) return null;

  binding.isBot = true;
  binding.connected = false;
  binding.socketId = null;

  takeOverIfCurrentTurn(room, timers, binding.seat, notify, botMoveDelayMs);
  return binding;
}

/** A deliberate exit/quit during a ranked game: like a disconnect, but permanent - cannot be reclaimed. */
export function handleQuit(
  room: Room,
  timers: TurnTimerManager,
  socketId: string,
  notify: RoomListener,
  botMoveDelayMs: number = DEFAULT_BOT_MOVE_DELAY_MS,
): SeatBinding | null {
  const binding = findSeatBySocketId(room, socketId);
  if (!binding) return null;

  binding.isBot = true;
  binding.connected = false;
  binding.socketId = null;
  binding.quitVoluntarily = true;

  takeOverIfCurrentTurn(room, timers, binding.seat, notify, botMoveDelayMs);
  return binding;
}

function takeOverIfCurrentTurn(
  room: Room,
  timers: TurnTimerManager,
  seat: number,
  notify: RoomListener,
  botMoveDelayMs: number,
): void {
  if (room.state === null || room.state.gameOver) return;
  const round = room.state.round!;
  if (round.turnOrder[round.nextToActIndex] !== seat) return;

  timers.clear(room.roomId);
  applyBotMove(room, seat, notify);
  advance(room, timers, notify, botMoveDelayMs);
}

/** Lets a returning player take control back from the bot playing their seat. Returns null if there is nothing to reclaim. */
export function reclaimSeat(room: Room, playerId: string, socketId: string): SeatBinding | null {
  const binding = findSeatByPlayerId(room, playerId);
  if (!binding) return null;
  if (binding.quitVoluntarily) return null;
  if (room.state === null || room.state.gameOver) return null;

  binding.isBot = false;
  binding.connected = true;
  binding.socketId = socketId;
  return binding;
}
