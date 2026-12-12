export type Suit = 'S' | 'H' | 'D' | 'C';

export type Rank = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14;

export const ACE: Rank = 14;

export interface Card {
  suit: Suit;
  rank: Rank;
}

export function cardEquals(a: Card, b: Card): boolean {
  return a.suit === b.suit && a.rank === b.rank;
}

export interface PlayerState {
  seat: number;
  hand: Card[];
}

export interface PlayedCard {
  seat: number;
  card: Card;
}

/**
 * The latest "take the next hand" (section 3a): `seat` took `count` cards
 * from `fromSeat` between two rounds, before this round's first card.
 */
export interface HandTake {
  seat: number;
  fromSeat: number;
  count: number;
}

export interface FirstRoundState {
  phase: 'first-round';
  turnOrder: number[];
  nextToActIndex: number;
  plays: PlayedCard[];
  handTake?: HandTake;
}

export interface NormalRoundState {
  phase: 'normal-round';
  turnOrder: number[];
  nextToActIndex: number;
  plays: PlayedCard[];
  handTake?: HandTake;
}

export type RoundState = FirstRoundState | NormalRoundState;

export interface FinishResult {
  seat: number;
  position: number;
}

export interface GameState {
  playerCount: number;
  players: PlayerState[];
  escaped: boolean[];
  finishOrder: FinishResult[];
  gameOver: boolean;
  round: RoundState | null;
  /** How many hands each seat has taken so far this game (section 3a, at most MAX_HAND_TAKES_PER_GAME). Missing means none yet. */
  takesUsed?: number[];
}

export type GameEvent =
  | { type: 'card-played'; seat: number; card: Card; ledSuit: Suit | null; thulla: boolean }
  | { type: 'round-discarded'; cards: Card[]; nextStarter: number }
  | { type: 'round-picked-up'; seat: number; cards: Card[]; nextStarter: number }
  | { type: 'hand-taken'; seat: number; fromSeat: number; count: number }
  | { type: 'player-escaped'; seat: number; position: number }
  | { type: 'game-over'; finishOrder: FinishResult[] };

export class IllegalMoveError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'IllegalMoveError';
  }
}
