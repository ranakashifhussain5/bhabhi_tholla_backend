import { describe, expect, it } from 'vitest';
import { PRESET_AVATAR_COUNT } from '../profile/avatarPresets.js';
import { createLobbyRoom, startGame } from '../realtime/room.js';
import { buildPlayerView } from '../realtime/projection.js';
import { pickBotPersonas } from './personas.js';

describe('pickBotPersonas', () => {
  it('gives each bot a distinct name and a valid avatar preset', () => {
    const personas = pickBotPersonas(5);
    expect(new Set(personas.map((p) => p.name)).size).toBe(5);
    expect(new Set(personas.map((p) => p.avatarPresetId)).size).toBe(5);
    for (const p of personas) {
      expect(p.name.length).toBeGreaterThan(0);
      expect(p.avatarPresetId).toBeGreaterThanOrEqual(1);
      expect(p.avatarPresetId).toBeLessThanOrEqual(PRESET_AVATAR_COUNT);
    }
  });

  it('shows bot-filled seats with a name and avatar, as connected', () => {
    const room = createLobbyRoom({ roomId: 'r', mode: 'quick-play', affectsRank: true });
    startGame(room, ['alice', null, null, null]);
    const seats = buildPlayerView(room, 0).seats;

    expect(seats[0]!.name).toBeNull();
    for (const seat of seats.slice(1)) {
      expect(seat.name).toEqual(expect.any(String));
      expect(seat.avatarPresetId).toEqual(expect.any(Number));
      expect(seat.connected).toBe(true);
    }
  });
});
