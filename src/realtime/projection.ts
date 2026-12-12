import { getLegalMoves, getTakeHandTarget } from '../engine/index.js';
import type { Card, FinishResult, PlayedCard } from '../engine/index.js';
import type { Room } from './room.js';

export interface SeatView {
  seat: number;
  cardCount: number;
  isBot: boolean;
  connected: boolean;
  escaped: boolean;
  name: string | null;
  avatarPresetId: number | null;
  avatarUrl: string | null;
  /** 10-digit public player number for a human seat (see SeatBinding.publicId); null for bots. */
  publicId: string | null;
}

export interface RoundView {
  phase: 'first-round' | 'normal-round';
  turnOrder: number[];
  nextToActIndex: number;
  plays: PlayedCard[];
  /** The take that came just before this round (section 3a): `seat` took `count` cards from `fromSeat`. Never the cards themselves. */
  handTake: { seat: number; fromSeat: number; count: number } | null;
}

export interface PlayerView {
  viewerSeat: number;
  hand: Card[];
  seats: SeatView[];
  round: RoundView | null;
  finishOrder: FinishResult[];
  gameOver: boolean;
  yourTurn: boolean;
  /** Which of the viewer's own cards are legal to play right now; empty when it isn't their turn. */
  legalMoves: Card[];
  /**
   * True only for the brief preview broadcast sent right after a
   * round-ending move lands, before its commit (see gameplay.ts's
   * `DEFAULT_ROUND_RESOLVE_DELAY_MS`) - `seats`/`round` here already
   * reflect that move (so the client can show it), but `finishOrder`/
   * `gameOver` do not yet, since the round hasn't actually resolved. The
   * real, authoritative broadcast that follows moments later has this
   * false again. A client that diffs two consecutive views to detect an
   * escape/thulla (there's no event for that otherwise) needs to skip a
   * `resolving: true` view as a diff point, or it'll see seat card
   * counts drop a step early and miss the transition entirely.
   */
  resolving: boolean;
  /** True while the bot is playing the viewer's own turns after a timeout (see SeatBinding.autoPlay); the client offers a "play myself" control. */
  autoPlay: boolean;
  /** Set between rounds when the viewer may ask for this seat's whole hand (section 3a, `take-hand`); null otherwise. */
  takeHandFrom: number | null;
  /**
   * The open take ask, if any (section 3a): `seat` asked for `fromSeat`'s
   * hand. The viewer is asked to answer (`take-hand:respond`) when they are
   * `fromSeat`; `remainingMs` is how long is left before no answer counts as a no.
   */
  takeRequest: { seat: number; fromSeat: number; remainingMs: number } | null;
}

/**
 * Builds the client-safe view for one seat: their own hand in full, and only
 * card counts (never hand contents) for everyone else - GAME_RULES.md
 * section 12.
 */
export function buildPlayerView(room: Room, viewerSeat: number): PlayerView {
  if (room.state === null) {
    throw new Error(`Invariant violated: room ${room.roomId} has no game in progress`);
  }
  const state = room.state;
  const viewer = state.players[viewerSeat];
  if (!viewer) {
    throw new Error(`Invariant violated: seat ${viewerSeat} does not exist in room ${room.roomId}`);
  }
  const yourTurn = state.round !== null && state.round.turnOrder[state.round.nextToActIndex] === viewerSeat;

  return {
    viewerSeat,
    hand: [...viewer.hand],
    seats: state.players.map((player, seat) => {
      const binding = room.seats[seat]!;
      return {
        seat,
        cardCount: player.hand.length,
        isBot: binding.isBot,
        // A bot-filled seat (no player behind it) is always "present" -
        // reporting it as disconnected would grey it out on the table.
        connected: binding.playerId === null ? true : binding.connected,
        escaped: state.escaped[seat]!,
        name: binding.name,
        avatarPresetId: binding.avatarPresetId,
        avatarUrl: binding.avatarUrl,
        publicId: binding.isBot ? null : binding.publicId,
      };
    }),
    round: state.round
      ? {
          phase: state.round.phase,
          turnOrder: [...state.round.turnOrder],
          nextToActIndex: state.round.nextToActIndex,
          plays: [...state.round.plays],
          handTake: state.round.handTake
            ? {
                seat: state.round.handTake.seat,
                fromSeat: state.round.handTake.fromSeat,
                count: state.round.handTake.count,
              }
            : null,
        }
      : null,
    finishOrder: state.finishOrder,
    gameOver: state.gameOver,
    yourTurn,
    legalMoves: yourTurn ? getLegalMoves(state, viewerSeat) : [],
    resolving: room.resolvingRound,
    autoPlay: room.seats[viewerSeat]!.autoPlay,
    takeHandFrom:
      !room.resolvingRound && room.takeRequest === null ? getTakeHandTarget(state, viewerSeat) : null,
    takeRequest: room.takeRequest
      ? {
          seat: room.takeRequest.seat,
          fromSeat: room.takeRequest.fromSeat,
          remainingMs: Math.max(0, room.takeRequest.expiresAt - Date.now()),
        }
      : null,
  };
}
