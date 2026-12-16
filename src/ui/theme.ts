// Thème clair / sombre / système. Le choix est une simple préférence d'affichage (aucune donnée sensible).
/** Préférence d'affichage enregistrée. */
export type ThemePref = 'light' | 'dark' | 'system';

const KEY = 'kcovenants.theme';
const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;

export function getThemePref(): ThemePref {
  const v = localStorage.getItem(KEY);
  return v === 'dark' || v === 'system' ? v : 'light'; // mode clair prioritaire
}

function apply(pref: string): void {
  const dark = pref === 'dark' || (pref === 'system' && media?.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0f1413' : '#f6faf9');
}

/** `pref` vient d'un bouton radio du menu ; une valeur inconnue est lue ensuite comme « light ». */
export function setThemePref(pref: string): void {
  localStorage.setItem(KEY, pref);
  apply(pref);
}

export function initTheme(): void {
  apply(getThemePref());
  media?.addEventListener('change', () => { if (getThemePref() === 'system') apply('system'); });
}
