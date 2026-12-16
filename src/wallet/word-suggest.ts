// Suggestions de mots BIP-39 pendant la saisie d'une phrase de récupération.
// Fonctions pures, sans état ni stockage : rien de ce qui est tapé n'est conservé ni journalisé.
import { BIP39_ENGLISH } from './bip39-english.ts';

const WORDS = new Set(BIP39_ENGLISH);

/** Forme comparable d'une saisie : minuscules, sans espaces autour. */
function clean(text: string): string {
  return text.trim().toLowerCase();
}

/** Le mot appartient-il à la liste BIP-39 anglaise ? */
export function isBip39Word(text: string): boolean {
  return WORDS.has(clean(text));
}

/**
 * Mots de la liste qui commencent par `prefix`, dans l'ordre alphabétique, `limit` au plus.
 * Rien pour une saisie vide, ou déjà égale à un mot qui n'en prolonge aucun autre.
 */
export function suggestWords(prefix: string, limit = 4): string[] {
  const p = clean(prefix);
  if (!p || !/^[a-z]+$/.test(p)) return [];
  const out: string[] = [];
  for (const w of BIP39_ENGLISH) {
    if (w.startsWith(p)) {
      out.push(w);
      if (out.length >= limit) break;
    }
  }
  return out.length === 1 && out[0] === p ? [] : out;
}

/**
 * Complétion sans ambiguïté : le mot lui-même s'il est dans la liste, sinon le seul mot qui
 * commence par `prefix` (en BIP-39, les 4 premières lettres suffisent toujours). Sinon null.
 */
export function completeWord(prefix: string): string | null {
  const p = clean(prefix);
  if (!p) return null;
  if (WORDS.has(p)) return p;
  const found = suggestWords(p, 2);
  return found.length === 1 ? found[0] : null;
}
