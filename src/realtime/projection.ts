import { getLegalMoves } from '../engine/index.js';
import type { Card, FinishResult, PlayedCard } from '../engine/index.js';
import type { Room } from './room.js';

export interface SeatView {
  seat: number;
  cardCount: number;
  isBot: boolean;
  connected: boolean;
  escaped: boolean;
}

export interface RoundView {
  phase: 'first-round' | 'normal-round';
  turnOrder: number[];
  nextToActIndex: number;
  plays: PlayedCard[];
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
    seats: state.players.map((player, seat) => ({
      seat,
      cardCount: player.hand.length,
      isBot: room.seats[seat]!.isBot,
      connected: room.seats[seat]!.connected,
      escaped: state.escaped[seat]!,
    })),
    round: state.round
      ? {
          phase: state.round.phase,
          turnOrder: [...state.round.turnOrder],
          nextToActIndex: state.round.nextToActIndex,
          plays: [...state.round.plays],
        }
      : null,
    finishOrder: state.finishOrder,
    gameOver: state.gameOver,
    yourTurn,
    legalMoves: yourTurn ? getLegalMoves(state, viewerSeat) : [],
    resolving: room.resolvingRound,
  };
}
