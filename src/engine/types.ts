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
 * The latest "take the next hand" this round (section 3a): `seat` took
 * `count` cards from `fromSeat`, while `atPlay` cards were on the table.
 * `atPlay` stops a second take in the same turn - once the taker plays,
 * plays.length moves past it.
 */
export interface HandTake {
  seat: number;
  fromSeat: number;
  count: number;
  atPlay: number;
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
}

export type GameEvent =
  | { type: 'card-played'; seat: number; card: Card; ledSuit: Suit | null; thulla: boolean }
  | { type: 'round-discarded'; cards: Card[]; nextStarter: number }
  | { type: 'round-picked-up'; seat: number; cards: Card[]; nextStarter: number }
  | { type: 'hand-taken'; seat: number; fromSeat: number; count: number; ledSuit: Suit }
  | { type: 'player-escaped'; seat: number; position: number }
  | { type: 'game-over'; finishOrder: FinishResult[] };

export class IllegalMoveError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'IllegalMoveError';
  }
}
