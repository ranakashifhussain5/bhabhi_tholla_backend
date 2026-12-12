import { createGame } from '../engine/index.js';
import type { GameState } from '../engine/index.js';
import { createKnowledge, pickBotPersonas } from '../bots/index.js';
import type { BotKnowledge } from '../bots/index.js';

export type RoomMode = 'quick-play' | 'private';

export interface SeatBinding {
  seat: number;
  playerId: string | null;
  isBot: boolean;
  connected: boolean;
  socketId: string | null;
  /** Set by a deliberate quit (section 7), never by a network disconnect. Blocks reclaiming the seat and is Phase 4's signal to apply the quit penalty instead of normal position scoring. */
  quitVoluntarily: boolean;
  /**
   * The player is still connected, but the bot plays their turns for them:
   * set when their turn timer runs out (section 6), cleared when they take
   * control back (`autoplay:off`, playing a card themselves, or `reclaim`).
   * Unlike `isBot`, the seat keeps receiving room:state - they're watching.
   */
  autoPlay: boolean;
  /** Name shown at the table: the player's profile name (filled in by `loadSeatProfiles` once the DB answers), or a bot persona's. Kept when a bot takes over a human's seat, so the seat doesn't change identity mid-game. */
  name: string | null;
  /** Built-in avatar preset id (mutually exclusive with avatarUrl, like the User row). */
  avatarPresetId: number | null;
  avatarUrl: string | null;
  /** The player's 10-digit public player number (filled in by `loadSeatProfiles`), so a client can send a friend request from the table. Null for bots. Not to be confused with `playerId`, the internal user id. */
  publicId: string | null;
}

/**
 * A pending "take the next hand" ask (section 3a): `seat` wants
 * `fromSeat`'s cards, and `fromSeat` has until `expiresAt` (epoch ms) to
 * say yes. The game waits while it's open.
 */
export interface TakeRequest {
  seat: number;
  fromSeat: number;
  expiresAt: number;
}

export interface Room {
  roomId: string;
  mode: RoomMode;
  affectsRank: boolean;
  roomCode: string | null;
  hostPlayerId: string | null;
  pendingPlayerIds: string[];
  seats: SeatBinding[];
  state: GameState | null;
  knowledge: BotKnowledge | null;
  /** When this room was created - the sweep in socketServer.ts uses this to evict a private room whose host never started it and never came back (see createPrivateRoom's doc comment there). Unrelated to startedAt, which stays null until a game actually begins. */
  createdAt: Date;
  startedAt: Date | null;
  /** Set once by db/results.ts after persisting - guards against double-writing a result if notify() fires again post-game-over. */
  resultPersisted: boolean;
  /**
   * True from the moment a round-ending move is applied until its
   * deferred commit actually lands (see gameplay.ts's `applyMoveAndSchedule`
   * and `DEFAULT_ROUND_RESOLVE_DELAY_MS`) - `state`/`knowledge` are real
   * and validated during that window, just not yet advanced to the next
   * round, so anything reading them (another seat's disconnect, a stray
   * extra play-card) has to check this first.
   */
  resolvingRound: boolean;
  /** The open take-hand ask, if any (see TakeRequest). Null when none. */
  takeRequest: TakeRequest | null;
}

export function createLobbyRoom(options: {
  roomId: string;
  mode: RoomMode;
  affectsRank: boolean;
  roomCode?: string | null;
  hostPlayerId?: string | null;
}): Room {
  return {
    roomId: options.roomId,
    mode: options.mode,
    affectsRank: options.affectsRank,
    roomCode: options.roomCode ?? null,
    hostPlayerId: options.hostPlayerId ?? null,
    pendingPlayerIds: options.hostPlayerId ? [options.hostPlayerId] : [],
    seats: [],
    state: null,
    knowledge: null,
    createdAt: new Date(),
    startedAt: null,
    resultPersisted: false,
    resolvingRound: false,
    takeRequest: null,
  };
}

/** Deals a fresh game and binds a seat to each entry (null entries are bot seats). */
export function startGame(room: Room, playerIds: ReadonlyArray<string | null>): void {
  if (room.state !== null) {
    throw new Error(`Invariant violated: room ${room.roomId} already has a game in progress`);
  }

  const playerCount = playerIds.length;
  room.state = createGame(playerCount);
  room.knowledge = createKnowledge(playerCount);
  room.startedAt = new Date();
  const personas = pickBotPersonas(playerIds.filter((id) => id === null).length);
  let nextPersona = 0;
  room.seats = playerIds.map((playerId, seat) => {
    const persona = playerId === null ? personas[nextPersona++]! : null;
    return {
      seat,
      playerId,
      isBot: playerId === null,
      connected: playerId !== null,
      socketId: null,
      quitVoluntarily: false,
      autoPlay: false,
      name: persona?.name ?? null,
      avatarPresetId: persona?.avatarPresetId ?? null,
      avatarUrl: null,
      publicId: null,
    };
  });
}

export function findSeatByPlayerId(room: Room, playerId: string): SeatBinding | undefined {
  return room.seats.find((s) => s.playerId === playerId);
}

export function findSeatBySocketId(room: Room, socketId: string): SeatBinding | undefined {
  return room.seats.find((s) => s.socketId === socketId);
}
