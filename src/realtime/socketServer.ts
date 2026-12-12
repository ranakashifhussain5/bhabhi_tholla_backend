import { randomUUID } from 'node:crypto';
import type { Server as HTTPServer } from 'node:http';
import { Server as SocketIOServer, type DefaultEventsMap, type Socket } from 'socket.io';
import { z } from 'zod';
import type { JwtSecrets } from '../auth/index.js';
import { verifyToken } from '../auth/index.js';
import {
  ChatError,
  createChatMessage,
  defaultProfanityFilter,
  fileReport,
  getMutedUserIds,
  muteUser,
  unmuteUser,
} from '../chat/index.js';
import type { ChatMessage, ProfanityFilter } from '../chat/index.js';
import { persistGameResult } from '../db/results.js';
import type { Card } from '../engine/index.js';
import { listFriends } from '../friends/index.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { displayNameOf } from '../profile/displayName.js';
import { notificationNameOf, sendPushToUser } from '../notifications/index.js';
import {
  DEFAULT_BOT_MOVE_DELAY_MS,
  DEFAULT_ROUND_RESOLVE_DELAY_MS,
  advance,
  applyHumanMove,
  disableAutoPlay,
  handleDisconnect,
  handleQuit,
  reclaimSeat,
  requestTakeHand,
  respondToTakeRequest,
} from './gameplay.js';
import { QuickPlayMatchmaker } from './matchmaking.js';
import type { SeatEntry } from './matchmaking.js';
import type { PresenceHub } from './presence.js';
import {
  buildJoinLink,
  createPrivateRoom,
  joinPrivateRoom,
  PrivateRoomError,
  startPrivateRoom,
} from './privateRoom.js';
import { buildPlayerView } from './projection.js';
import { DEFAULT_RATE_LIMITS, SocketRateLimiter } from './rateLimiter.js';
import type { RateLimitCategory, RateLimitConfig } from './rateLimiter.js';
import { createLobbyRoom, findSeatByPlayerId, startGame } from './room.js';
import type { Room } from './room.js';
import { InMemoryRoomRepository } from './roomRepository.js';
import type { RoomRepository } from './roomRepository.js';
import { TurnTimerManager } from './turnTimer.js';

interface SocketData {
  roomId?: string;
  playerId: string;
  mutedUserIds: Set<string>;
}

export interface RealtimeServer {
  io: SocketIOServer;
  repository: RoomRepository;
  /** Cancels every pending turn timer across every room, plus the stale-private-room sweep - both keep running even after io/httpServer are closed. */
  shutdown: () => void;
}

export interface RealtimeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const consoleLogger: RealtimeLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

export interface AttachSocketServerOptions {
  turnTimeoutMs?: number;
  prisma: PrismaClient;
  jwtSecrets: JwtSecrets;
  profanityFilter?: ProfanityFilter;
  logger?: RealtimeLogger;
  /** Overrides the default per-category flood-control limits - mainly for tests, so a flood doesn't need real wall-clock time to trigger. */
  rateLimits?: Readonly<Record<RateLimitCategory, RateLimitConfig>>;
  /** Overrides the default 60s chat:send mute duration - mainly for tests. */
  rateLimitMuteMs?: number;
  /** Overrides gameplay.ts's default per-bot-move "thinking" delay - mainly for tests, so a bot-filled game doesn't need real wall-clock time to finish. */
  botMoveDelayMs?: number;
  /** Overrides gameplay.ts's default "how long a just-resolved round stays visible" delay - mainly for tests. */
  roundResolveDelayMs?: number;
  /** Overrides how often the stale-private-room sweep runs - mainly for tests, so an abandoned room doesn't need real wall-clock time to get evicted. */
  staleRoomSweepIntervalMs?: number;
  /** Overrides how old an unstarted private room has to be before the sweep evicts it - mainly for tests. */
  staleRoomMaxAgeMs?: number;
  /** Overrides how long a dropped connection waits before friends are told it went offline - mainly for tests. */
  presenceOfflineGraceMs?: number;
  /** Wires this socket server's live connections into a shared presence hub, so REST friend routes can push realtime events - see presence.ts. */
  presence?: PresenceHub;
}

type AppSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

// A client only ever sends "play card X" (section 12) - everything it sends
// is validated here at the boundary before any handler touches it. Game
// legality is still the engine's job; this just rejects structurally bad
// input cleanly instead of letting it crash something deeper.
const cardSchema = z.object({
  suit: z.enum(['S', 'H', 'D', 'C']),
  rank: z.number().int().min(2).max(14),
});
const roomCodeSchema = z.object({ roomCode: z.string().min(1).max(20) });
const roomIdSchema = z.object({ roomId: z.string().min(1) });
const playCardSchema = z.object({ card: cardSchema });
const chatSendSchema = z.object({ text: z.string() });
const mutePayloadSchema = z.object({ mutedPlayerId: z.string().min(1) });
const reportPayloadSchema = z.object({ reportedPlayerId: z.string().min(1), message: z.string() });
const friendInvitePayloadSchema = z.object({ friendId: z.string().min(1) });
const friendInviteDeclinePayloadSchema = z.object({ fromUserId: z.string().min(1), roomId: z.string().min(1) });

function parsePayload<T>(schema: z.ZodType<T>, payload: unknown): T | null {
  const result = schema.safeParse(payload);
  return result.success ? result.data : null;
}

/**
 * Wires the room/gameplay/matchmaking primitives (already unit-tested on
 * their own) to real Socket.IO events. Every connection must present a valid
 * access token (section 12's "server is authoritative" extends to identity
 * too) - there is no more trust-the-client-string gap from Phase 3.
 */
export function attachSocketServer(
  httpServer: HTTPServer,
  options: AttachSocketServerOptions,
): RealtimeServer {
  const io = new SocketIOServer<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>(httpServer, {
    cors: { origin: '*' },
    // Defaults are 25s + 20s, so a phone that lost signal or was killed
    // stayed "online" to its friends for up to 45s. 10s + 10s notices a dead
    // socket in about 20s, and the client also reconnects sooner.
    pingInterval: 10_000,
    pingTimeout: 10_000,
  });
  const repository: RoomRepository = new InMemoryRoomRepository();
  const timers = new TurnTimerManager(
    options.turnTimeoutMs === undefined ? {} : { timeoutMs: options.turnTimeoutMs },
  );
  /** One active connection per account at a time - a new one kicks the previous socket off (section: single-session enforcement). Doubles as the friends-system presence map (who's online, and where to push a realtime event). */
  const activeConnections = new Map<string, string>();
  /** Connected users whose app said it went to the background (`app:state`). Their socket stays up but the app shows nothing, so they get a push too. */
  const backgroundUsers = new Set<string>();
  /**
   * Users whose socket just dropped, waiting out the offline grace period
   * before friends hear `friend:offline`. A mobile network blip or a
   * resume-from-background reconnect replaces the socket within a few
   * seconds - without this, friends saw such a player flicker offline and
   * back online in the middle of a game.
   */
  const pendingOffline = new Map<string, NodeJS.Timeout>();
  const presenceOfflineGraceMs = options.presenceOfflineGraceMs ?? 8_000;
  /** Online as far as friends can tell: connected, or dropped but still inside the grace period. */
  const appearsOnline = (userId: string): boolean => activeConnections.has(userId) || pendingOffline.has(userId);
  options.presence?.attach({
    notifyUser(userId, event, payload, notification) {
      const socketId = activeConnections.get(userId);
      if (socketId) {
        io.to(socketId).emit(event, payload);
        if (notification && backgroundUsers.has(userId)) {
          void sendPushToUser(options.prisma, userId, event, payload, notification);
        }
        return;
      }
      // Not connected right now - fall back to a push notification if the
      // user has a registered device token (no-op if they don't, or if
      // push isn't configured at all - see notifications/push.ts).
      void sendPushToUser(options.prisma, userId, event, payload, notification);
    },
  });
  const rateLimiter = new SocketRateLimiter(options.rateLimits ?? DEFAULT_RATE_LIMITS, options.rateLimitMuteMs);
  const { prisma, jwtSecrets } = options;
  const botMoveDelayMs = options.botMoveDelayMs ?? DEFAULT_BOT_MOVE_DELAY_MS;
  const roundResolveDelayMs = options.roundResolveDelayMs ?? DEFAULT_ROUND_RESOLVE_DELAY_MS;
  const profanityFilter = options.profanityFilter ?? defaultProfanityFilter;
  const logger = options.logger ?? consoleLogger;

  // A private room that's created but never started (host shares the code
  // then never comes back, or just backs out of the screen) has no other
  // way to ever leave `repository` - `notify()` only ever deletes a room on
  // `gameOver`, which an unstarted room never reaches. Left unswept, these
  // pile up for the lifetime of the process and `createPrivateRoom`'s
  // collision-avoidance loop over `generateRoomCode`'s 9,000 codes
  // (1000-9999) gets slower as the pile grows, eventually stalling the
  // single event loop long enough to blow through clients' ack timeouts for
  // *every* player currently connected, not just whoever's room create/join
  // happens to land in that window - this is what actually produces the
  // "network error, please try again" reports on Create/Join Room once a
  // deployment has been up for a while.
  const staleRoomMaxAgeMs = options.staleRoomMaxAgeMs ?? 30 * 60 * 1000;
  const staleRoomSweepTimer = setInterval(() => {
    const cutoff = Date.now() - staleRoomMaxAgeMs;
    for (const room of repository.list()) {
      if (room.state !== null) continue; // started (or finished-and-already-deleted) rooms are never this sweep's business
      if (room.createdAt.getTime() > cutoff) continue;
      repository.delete(room.roomId);
    }
  }, options.staleRoomSweepIntervalMs ?? 5 * 60 * 1000);

  /**
   * Flood control for the abuse-prone events (chat, reports, joining). A
   * first crossing of a category's limit is just a warning (the action is
   * still rejected); flooding again after that escalates - chat gets a
   * temporary mute, everything else gets disconnected.
   */
  function enforceRateLimit(
    socket: AppSocket,
    category: RateLimitCategory,
    ack?: (res: { ok: boolean; error?: string }) => void,
  ): boolean {
    const outcome = rateLimiter.check(socket.id, category);
    if (outcome.allowed) return true;

    if (outcome.action === 'warn') {
      socket.emit('rate-limit', { event: category, action: 'warning' });
      ack?.({ ok: false, error: 'rate-limited' });
      return false;
    }
    if (outcome.action === 'mute') {
      socket.emit('rate-limit', { event: category, action: 'muted', durationMs: outcome.muteMs });
      ack?.({ ok: false, error: 'rate-limited-muted' });
      return false;
    }
    socket.emit('rate-limit', { event: category, action: 'disconnected' });
    ack?.({ ok: false, error: 'rate-limited-disconnected' });
    socket.disconnect(true);
    return false;
  }

  io.use((socket, next) => {
    void (async () => {
      try {
        const token = socket.handshake.auth.token as unknown;
        if (typeof token !== 'string') throw new Error('missing-token');
        const playerId = await verifyToken(token, jwtSecrets.accessSecret, 'access');
        socket.data.playerId = playerId;
        socket.data.mutedUserIds = await getMutedUserIds(prisma, playerId);
        next();
      } catch {
        next(new Error('unauthorized'));
      }
    })();
  });

  /** In-flight result writes, keyed by roomId - see notify(). */
  const pendingResultWrites = new Map<string, Promise<void>>();

  function emitRoomState(room: Room): void {
    for (const seat of room.seats) {
      if (seat.isBot || seat.socketId === null) continue;
      io.to(seat.socketId).emit('room:state', buildPlayerView(room, seat.seat));
    }
  }

  /**
   * Fills each human seat's name/avatar from their profile, then re-sends
   * room:state so the table shows them. Bot-filled seats already carry a
   * persona from startGame. Best-effort: on a DB error the seats just keep
   * the client's "Seat N" fallback.
   */
  function loadSeatProfiles(room: Room): void {
    const ids = room.seats.flatMap((s) => (s.playerId ? [s.playerId] : []));
    if (ids.length === 0) return;
    void (async () => {
      try {
        const users = await prisma.user.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true, publicId: true, avatarPresetId: true, avatarUrl: true },
        });
        const byId = new Map(users.map((u) => [u.id, u]));
        for (const seat of room.seats) {
          const user = seat.playerId ? byId.get(seat.playerId) : undefined;
          if (!user) continue;
          seat.name = displayNameOf(user);
          seat.publicId = user.publicId;
          seat.avatarPresetId = user.avatarPresetId;
          seat.avatarUrl = user.avatarUrl;
        }
        if (room.state && repository.get(room.roomId)) emitRoomState(room);
      } catch (err) {
        logger.error(`Failed to load seat profiles for room ${room.roomId}: ${String(err)}`);
      }
    })();
  }

  function notify(room: Room): void {
    if (!room.state?.gameOver) {
      emitRoomState(room);
      return;
    }

    // The gameOver broadcast is held back until the result (and every
    // player's new rankPoints) is committed. Clients read GET /me as soon as
    // they see gameOver to show the rank delta - broadcasting first meant
    // they raced the write and saw stale points (a "+0" delta). A failed
    // write still broadcasts (after its retries), so a DB outage can delay
    // the end screen but never hide it. A repeat notify() while the write is
    // still in flight waits on the same promise instead of overtaking it.
    let pending = pendingResultWrites.get(room.roomId);
    if (!pending) {
      logger.info(`Game ended for room ${room.roomId} (mode=${room.mode})`);
      pending = persistGameResult(prisma, room)
        .catch((err: unknown) => {
          logger.error(`Failed to persist game result for room ${room.roomId}: ${String(err)}`);
        })
        .finally(() => {
          pendingResultWrites.delete(room.roomId);
          // Nobody can act on this room through the socket layer anymore
          // (every handler already copes with a missing room) - without
          // this, every finished game's Room stays in the in-memory
          // repository forever.
          repository.delete(room.roomId);
        });
      pendingResultWrites.set(room.roomId, pending);
    }
    void pending.then(() => emitRoomState(room));
  }

  function bindSocketToSeat(room: Room, playerId: string, socketId: string): void {
    const binding = findSeatByPlayerId(room, playerId);
    if (!binding) return;
    binding.socketId = socketId;
    const socket = io.sockets.sockets.get(socketId);
    if (socket) {
      socket.data.roomId = room.roomId;
      socket.data.playerId = playerId;
      void socket.join(room.roomId);
    } else {
      // The socket vanished between queueing/lobby and game start.
      binding.isBot = true;
      binding.connected = false;
      binding.socketId = null;
    }
  }

  function startQuickPlayRoom(entries: readonly SeatEntry[]): void {
    const room = createLobbyRoom({ roomId: randomUUID(), mode: 'quick-play', affectsRank: true });
    repository.create(room);
    startGame(room, entries.map((e) => e?.playerId ?? null));
    const botCount = entries.filter((e) => e === null).length;
    logger.info(`Quick-play game started for room ${room.roomId} (${botCount} bot-filled seat(s))`);

    for (const entry of entries) {
      if (entry) bindSocketToSeat(room, entry.playerId, entry.socketId);
    }
    for (const seat of room.seats) {
      if (!seat.isBot && seat.socketId) {
        io.to(seat.socketId).emit('room:joined', { roomId: room.roomId, seat: seat.seat });
      }
    }

    advance(room, timers, notify, botMoveDelayMs, roundResolveDelayMs);
    notify(room);
    loadSeatProfiles(room);
  }

  const matchmaker = new QuickPlayMatchmaker(startQuickPlayRoom);

  /** A muted player's messages are excluded only from the muter's own stream (GAME_RULES.md section 11). */
  function broadcastChatMessage(room: Room, senderPlayerId: string, message: ChatMessage): void {
    for (const seat of room.seats) {
      if (seat.isBot || seat.socketId === null) continue;
      const recipient = io.sockets.sockets.get(seat.socketId) as AppSocket | undefined;
      if (recipient?.data.mutedUserIds.has(senderPlayerId)) continue;
      io.to(seat.socketId).emit('chat:message', message);
    }
  }

  function currentRoom(socket: AppSocket): Room | null {
    const roomId = socket.data.roomId;
    if (!roomId) return null;
    return repository.get(roomId) ?? null;
  }

  /** Tells every currently-online accepted friend of `playerId` that they just came online/offline. */
  async function broadcastPresence(playerId: string, event: 'friend:online' | 'friend:offline'): Promise<void> {
    let friends: Awaited<ReturnType<typeof listFriends>>;
    try {
      friends = await listFriends(prisma, playerId);
    } catch {
      return;
    }
    // The friends query is async, so an online and an offline broadcast for
    // the same player can finish out of order. Send only what is still true
    // now, so a stale event can't overwrite a newer one on the client.
    if (appearsOnline(playerId) !== (event === 'friend:online')) return;
    for (const friend of friends) {
      const friendSocketId = activeConnections.get(friend.userId);
      if (friendSocketId) io.to(friendSocketId).emit(event, { userId: playerId });
    }
  }

  io.on('connection', (socket: AppSocket) => {
    const playerId = socket.data.playerId;
    const previousSocketId = activeConnections.get(playerId);
    if (previousSocketId && previousSocketId !== socket.id) {
      const previousSocket = io.sockets.sockets.get(previousSocketId);
      previousSocket?.emit('session:kicked', { reason: 'signed-in-elsewhere' });
      previousSocket?.disconnect(true);
    }
    activeConnections.set(playerId, socket.id);
    // A new connection is a foreground app until it says otherwise.
    backgroundUsers.delete(playerId);
    const graceTimer = pendingOffline.get(playerId);
    if (graceTimer) {
      // Back within the grace period: friends never saw them go offline,
      // so there's nothing to announce.
      clearTimeout(graceTimer);
      pendingOffline.delete(playerId);
    } else {
      void broadcastPresence(playerId, 'friend:online');
    }

    // A reconnect (the app came back from the background, e.g. after sharing
    // an invite, or the network dropped) is a brand-new socket: in no
    // socket.io room and with no `roomId`. If this player is still waiting in
    // a private room's lobby, put the new socket back in it - otherwise they
    // never get another `privateroom:lobby` (the host sees nobody join), the
    // host's `privateroom:start` fails with not-in-a-room, and at start
    // `findSocketIdForPlayer` misses them so their seat goes to a bot.
    const waitingRoom = repository
      .list()
      .find((r) => r.mode === 'private' && r.state === null && r.pendingPlayerIds.includes(playerId));
    if (waitingRoom) {
      socket.data.roomId = waitingRoom.roomId;
      void socket.join(waitingRoom.roomId);
      socket.emit('privateroom:lobby', { pendingPlayerIds: waitingRoom.pendingPlayerIds });
    }

    socket.on('app:state', (payload: unknown) => {
      if (activeConnections.get(playerId) !== socket.id) return;
      const background = (payload as { background?: unknown } | null)?.background;
      if (background === true) backgroundUsers.add(playerId);
      else if (background === false) backgroundUsers.delete(playerId);
    });

    socket.on('quickplay:join', () => {
      if (!enforceRateLimit(socket, 'quickplay:join')) return;
      matchmaker.join(socket.data.playerId, socket.id);
    });

    socket.on('quickplay:leave', (_payload: unknown, ack?: (res: { ok: true; left: boolean }) => void) => {
      ack?.({ ok: true, left: matchmaker.leave(socket.data.playerId) });
    });

    socket.on(
      'privateroom:create',
      (_payload: unknown, ack?: (res: { roomId: string; roomCode: string; joinLink: string }) => void) => {
        const room = createPrivateRoom(repository, socket.data.playerId);
        socket.data.roomId = room.roomId;
        void socket.join(room.roomId);
        ack?.({
          roomId: room.roomId,
          roomCode: room.roomCode!,
          joinLink: buildJoinLink('https://bhabhi-tholla.invalid', room.roomCode!),
        });
        // The host is the room's first pending player - show them their own
        // seat now rather than an empty table until someone joins.
        socket.emit('privateroom:lobby', { pendingPlayerIds: room.pendingPlayerIds });
      },
    );

    socket.on(
      'privateroom:join',
      (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
        if (!enforceRateLimit(socket, 'privateroom:join', ack)) return;
        const parsed = parsePayload(roomCodeSchema, payload);
        if (!parsed) {
          ack?.({ ok: false, error: 'invalid-payload' });
          return;
        }
        const room = repository.findByRoomCode(parsed.roomCode);
        if (!room) {
          ack?.({ ok: false, error: 'room-not-found' });
          return;
        }
        try {
          joinPrivateRoom(room, socket.data.playerId);
          socket.data.roomId = room.roomId;
          void socket.join(room.roomId);
          ack?.({ ok: true });
          io.to(room.roomId).emit('privateroom:lobby', { pendingPlayerIds: room.pendingPlayerIds });
        } catch (err) {
          ack?.({ ok: false, error: err instanceof PrivateRoomError ? err.reason : 'unknown' });
        }
      },
    );

    socket.on('privateroom:start', (_payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      const room = currentRoom(socket);
      const playerId = socket.data.playerId;
      if (!room) {
        ack?.({ ok: false, error: 'not-in-a-room' });
        return;
      }
      try {
        startPrivateRoom(room, playerId);
        logger.info(`Private game started for room ${room.roomId} (${room.pendingPlayerIds.length} players)`);
        for (const pendingId of room.pendingPlayerIds) {
          bindSocketToSeat(room, pendingId, findSocketIdForPlayer(io, room.roomId, pendingId) ?? '');
        }
        ack?.({ ok: true });
        advance(room, timers, notify, botMoveDelayMs, roundResolveDelayMs);
        notify(room);
        loadSeatProfiles(room);
      } catch (err) {
        ack?.({ ok: false, error: err instanceof PrivateRoomError ? err.reason : 'unknown' });
      }
    });

    socket.on('play-card', (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      const parsed = parsePayload(playCardSchema, payload);
      if (!parsed) {
        ack?.({ ok: false, error: 'invalid-payload' });
        return;
      }
      const room = currentRoom(socket);
      const binding = room?.seats.find((s) => s.socketId === socket.id);
      if (!room || !binding) {
        ack?.({ ok: false, error: 'not-in-a-game' });
        return;
      }
      try {
        applyHumanMove(room, timers, binding.seat, parsed.card as Card, notify, botMoveDelayMs, roundResolveDelayMs);
        ack?.({ ok: true });
      } catch (err) {
        ack?.({ ok: false, error: err instanceof Error ? err.message : 'unknown' });
      }
    });

    socket.on('take-hand', (_payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      const room = currentRoom(socket);
      const binding = room?.seats.find((s) => s.socketId === socket.id);
      if (!room || !binding) {
        ack?.({ ok: false, error: 'not-in-a-game' });
        return;
      }
      try {
        requestTakeHand(room, timers, binding.seat, notify, botMoveDelayMs, roundResolveDelayMs);
        ack?.({ ok: true });
      } catch (err) {
        ack?.({ ok: false, error: err instanceof Error ? err.message : 'unknown' });
      }
    });

    socket.on('take-hand:respond', (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      const room = currentRoom(socket);
      const binding = room?.seats.find((s) => s.socketId === socket.id);
      if (!room || !binding) {
        ack?.({ ok: false, error: 'not-in-a-game' });
        return;
      }
      const accept =
        typeof payload === 'object' && payload !== null && (payload as { accept?: unknown }).accept === true;
      try {
        respondToTakeRequest(room, timers, binding.seat, accept, notify, botMoveDelayMs, roundResolveDelayMs);
        ack?.({ ok: true });
      } catch (err) {
        ack?.({ ok: false, error: err instanceof Error ? err.message : 'unknown' });
      }
    });

    socket.on('quit', () => {
      const room = currentRoom(socket);
      if (room) handleQuit(room, timers, socket.id, notify, botMoveDelayMs, roundResolveDelayMs);
    });

    socket.on('autoplay:off', (_payload: unknown, ack?: (res: { ok: boolean }) => void) => {
      const room = currentRoom(socket);
      const binding = room?.seats.find((s) => s.socketId === socket.id);
      // Computed outside the ack call: `ack?.(...)` skips evaluating its
      // arguments when there's no ack, and the app sends this without one.
      const ok = room !== null && binding !== undefined && disableAutoPlay(room, binding.seat, notify);
      ack?.({ ok });
    });

    socket.on('reclaim', (payload: unknown, ack?: (res: { ok: boolean }) => void) => {
      const parsed = parsePayload(roomIdSchema, payload);
      if (!parsed) {
        ack?.({ ok: false });
        return;
      }
      const room = repository.get(parsed.roomId);
      if (!room) {
        ack?.({ ok: false });
        return;
      }
      const binding = reclaimSeat(room, socket.data.playerId, socket.id);
      if (binding) {
        socket.data.roomId = room.roomId;
        void socket.join(room.roomId);
      }
      ack?.({ ok: binding !== null });
      if (binding) notify(room);
    });

    socket.on('disconnect', () => {
      // Only clear the map if this socket is still the registered one for
      // the player - a kicked (stale) socket's own disconnect must not
      // clobber the newer connection that just replaced it.
      if (activeConnections.get(playerId) === socket.id) {
        activeConnections.delete(playerId);
        backgroundUsers.delete(playerId);
        clearTimeout(pendingOffline.get(playerId));
        pendingOffline.set(
          playerId,
          setTimeout(() => {
            pendingOffline.delete(playerId);
            if (!activeConnections.has(playerId)) void broadcastPresence(playerId, 'friend:offline');
          }, presenceOfflineGraceMs),
        );
      }
      rateLimiter.clear(socket.id);

      const room = currentRoom(socket);
      if (!room) return;
      const binding = handleDisconnect(room, timers, socket.id, notify, botMoveDelayMs, roundResolveDelayMs);
      if (binding) {
        logger.warn(`Player ${binding.playerId} disconnected from room ${room.roomId} (seat ${binding.seat})`);
      }
    });

    socket.on('chat:send', (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      if (!enforceRateLimit(socket, 'chat:send', ack)) return;
      const parsed = parsePayload(chatSendSchema, payload);
      if (!parsed) {
        ack?.({ ok: false, error: 'invalid-payload' });
        return;
      }
      const room = currentRoom(socket);
      const binding = room?.seats.find((s) => s.socketId === socket.id);
      if (!room || !binding) {
        ack?.({ ok: false, error: 'not-in-a-game' });
        return;
      }
      try {
        const message = createChatMessage(binding.seat, parsed.text, profanityFilter);
        broadcastChatMessage(room, socket.data.playerId, message);
        ack?.({ ok: true });
      } catch (err) {
        ack?.({ ok: false, error: err instanceof ChatError ? err.reason : 'unknown' });
      }
    });

    socket.on('chat:mute', (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      const parsed = parsePayload(mutePayloadSchema, payload);
      if (!parsed) {
        ack?.({ ok: false, error: 'invalid-payload' });
        return;
      }
      void (async () => {
        try {
          await muteUser(prisma, socket.data.playerId, parsed.mutedPlayerId);
          socket.data.mutedUserIds = await getMutedUserIds(prisma, socket.data.playerId);
          ack?.({ ok: true });
        } catch (err) {
          ack?.({ ok: false, error: err instanceof ChatError ? err.reason : 'unknown' });
        }
      })();
    });

    socket.on('chat:unmute', (payload: unknown, ack?: (res: { ok: boolean }) => void) => {
      const parsed = parsePayload(mutePayloadSchema, payload);
      if (!parsed) {
        ack?.({ ok: false });
        return;
      }
      void (async () => {
        try {
          await unmuteUser(prisma, socket.data.playerId, parsed.mutedPlayerId);
          socket.data.mutedUserIds = await getMutedUserIds(prisma, socket.data.playerId);
          ack?.({ ok: true });
        } catch {
          ack?.({ ok: false });
        }
      })();
    });

    socket.on('chat:report', (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      if (!enforceRateLimit(socket, 'chat:report', ack)) return;
      const parsed = parsePayload(reportPayloadSchema, payload);
      if (!parsed) {
        ack?.({ ok: false, error: 'invalid-payload' });
        return;
      }
      void (async () => {
        const room = currentRoom(socket);
        if (!room) {
          ack?.({ ok: false, error: 'not-in-a-room' });
          return;
        }
        try {
          await fileReport(prisma, {
            reporterId: socket.data.playerId,
            reportedId: parsed.reportedPlayerId,
            roomId: room.roomId,
            message: parsed.message,
          });
          ack?.({ ok: true });
        } catch (err) {
          ack?.({ ok: false, error: err instanceof ChatError ? err.reason : 'unknown' });
        }
      })();
    });

    socket.on('friend:invite', (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      if (!enforceRateLimit(socket, 'friend:invite', ack)) return;
      const parsed = parsePayload(friendInvitePayloadSchema, payload);
      if (!parsed) {
        ack?.({ ok: false, error: 'invalid-payload' });
        return;
      }
      void (async () => {
        const friends = await listFriends(prisma, socket.data.playerId);
        if (!friends.some((f) => f.userId === parsed.friendId)) {
          ack?.({ ok: false, error: 'not-friends' });
          return;
        }

        // Only a room still in its lobby (not yet started) can be invited into.
        const room = repository
          .list()
          .find((r) => r.mode === 'private' && r.state === null && r.pendingPlayerIds.includes(socket.data.playerId));
        if (!room) {
          ack?.({ ok: false, error: 'no-room' });
          return;
        }

        const friendSocketId = activeConnections.get(parsed.friendId);
        if (!friendSocketId) {
          ack?.({ ok: false, error: 'friend-offline' });
          return;
        }

        const invite = {
          fromUserId: socket.data.playerId,
          roomId: room.roomId,
          roomCode: room.roomCode,
        };
        io.to(friendSocketId).emit('friend:invite', invite);
        ack?.({ ok: true });
        // Their app is open but backgrounded: the socket event alone shows
        // nothing, so a system notification carries the invite too.
        if (backgroundUsers.has(parsed.friendId)) {
          const name = await notificationNameOf(prisma, socket.data.playerId);
          void sendPushToUser(prisma, parsed.friendId, 'friend:invite', invite, {
            title: 'Room invite',
            body: `${name} invited you to room ${room.roomCode}`,
          });
        }
      })();
    });

    // Live presence only arrives as friend:online/offline *changes*, so a
    // client that connects after its friends did would never learn they're
    // already online. This is the snapshot it asks for instead - a pull with
    // an ack rather than a push on connect, so it can't race the client's
    // listeners being attached.
    socket.on(
      'friend:presence',
      (_payload: unknown, ack?: (res: { ok: boolean; onlineUserIds?: string[]; error?: string }) => void) => {
        if (!enforceRateLimit(socket, 'friend:presence', ack)) return;
        void (async () => {
          try {
            const friends = await listFriends(prisma, socket.data.playerId);
            ack?.({ ok: true, onlineUserIds: friends.map((f) => f.userId).filter(appearsOnline) });
          } catch {
            ack?.({ ok: false, error: 'unknown' });
          }
        })();
      },
    );

    // The invitee turned a friend:invite down - tells the inviter, if they're
    // still online. Accepting needs no counterpart: it's an ordinary
    // privateroom:join, which the inviter already sees via privateroom:lobby.
    socket.on('friend:invite:decline', (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      if (!enforceRateLimit(socket, 'friend:invite:decline', ack)) return;
      const parsed = parsePayload(friendInviteDeclinePayloadSchema, payload);
      if (!parsed) {
        ack?.({ ok: false, error: 'invalid-payload' });
        return;
      }
      void (async () => {
        const friends = await listFriends(prisma, socket.data.playerId);
        if (!friends.some((f) => f.userId === parsed.fromUserId)) {
          ack?.({ ok: false, error: 'not-friends' });
          return;
        }
        const inviterSocketId = activeConnections.get(parsed.fromUserId);
        if (inviterSocketId) {
          io.to(inviterSocketId).emit('friend:invite:declined', {
            byUserId: socket.data.playerId,
            roomId: parsed.roomId,
          });
        }
        ack?.({ ok: true });
      })();
    });
  });

  return {
    io,
    repository,
    shutdown: () => {
      timers.clearAll();
      clearInterval(staleRoomSweepTimer);
      for (const timer of pendingOffline.values()) clearTimeout(timer);
      pendingOffline.clear();
    },
  };
}

function findSocketIdForPlayer(
  io: SocketIOServer,
  roomId: string,
  playerId: string,
): string | undefined {
  for (const socket of io.sockets.sockets.values()) {
    const data = socket.data as SocketData;
    if (data.roomId === roomId && data.playerId === playerId) return socket.id;
  }
  return undefined;
}
