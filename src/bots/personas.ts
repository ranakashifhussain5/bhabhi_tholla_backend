import { PRESET_AVATAR_COUNT } from '../profile/avatarPresets.js';

/**
 * Display identity for a bot-filled seat: a human-looking name and one of
 * the built-in avatar presets, so a quick-play table bot-filled for want of
 * players reads like any other table instead of a row of "Seat 3"s.
 */
export interface BotPersona {
  name: string;
  avatarPresetId: number;
}

/** Mixed styles on purpose - real players' display names aren't uniform either. */
const BOT_NAMES: readonly string[] = [
  'Ali Raza',
  'Hamza',
  'Usman Khan',
  'Bilal Ahmed',
  'Fahad',
  'Zain Malik',
  'Saad',
  'Hassan Shah',
  'Danish',
  'Umair',
  'Talha',
  'Arslan',
  'Waqas Butt',
  'Faizan',
  'Junaid',
  'Shahzaib',
  'Kamran',
  'Asad',
  'Imran Ali',
  'Noman',
  'Adeel',
  'Rizwan',
  'Sohail',
  'Ahsan',
  'Haris',
  'Sana',
  'Ayesha',
  'Hira Khan',
  'Mahnoor',
  'Fatima',
  'Iqra',
  'Zara',
  'Areeba',
  'Maryam',
  'Kiran',
  'Sadia',
  'Nimra',
  'Rabia',
  'Anum',
  'Laiba',
  'Ali_007',
  'Hamza King',
  'Shani',
  'Mani',
  'Sunny',
  'Bilu',
  'Raja Sahab',
  'Chaudhry',
  'Pindi Boy',
  'Lahori',
];

/** Picks `count` personas with distinct names (and distinct avatars while there are enough presets). */
export function pickBotPersonas(count: number, random: () => number = Math.random): BotPersona[] {
  const names = shuffled(BOT_NAMES, random);
  const presets = shuffled(
    Array.from({ length: PRESET_AVATAR_COUNT }, (_, i) => i + 1),
    random,
  );
  return Array.from({ length: count }, (_, i) => ({
    name: names[i % names.length]!,
    avatarPresetId: presets[i % presets.length]!,
  }));
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
