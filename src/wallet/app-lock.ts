// Verrouillage de l'app à l'ouverture : réglage de l'appareil, et règle de reverrouillage.
// C'est un écran de confidentialité : il cache l'app, mais ne chiffre ni adresses ni soldes (données publiques).
// La phrase, elle, reste toujours chiffrée, et chaque signature demande toujours la biométrie ou le mot de passe.

const KEY = 'kc.applock.v1';

/** Durée passée hors de l'app au-delà de laquelle elle se reverrouille. */
export const RELOCK_AFTER_MS = 60_000;

export const appLockEnabled = (): boolean => localStorage.getItem(KEY) === '1';

export function setAppLock(enabled: boolean): void {
  if (enabled) localStorage.setItem(KEY, '1');
  else localStorage.removeItem(KEY);
}

/** Au retour dans l'app : faut-il verrouiller ? (horloge reculée : oui, par prudence) */
export function shouldRelock(hiddenAt: number, now: number): boolean {
  const away = now - hiddenAt;
  return away < 0 || away >= RELOCK_AFTER_MS;
}
