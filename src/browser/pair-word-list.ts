/**
 * The 256 words of pairing phrases and key-bound words (pairing.ts), off the first screen: pairing.ts loads them when a
 * phrase is shown. desktop/src-tauri/src/pair.rs reads pair-words.json itself.
 */
import WORDS from './pair-words.json';

export const PAIR_WORDS: readonly string[] = WORDS;
