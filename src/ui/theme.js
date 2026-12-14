// Thème clair / sombre / système. Le choix est une simple préférence d'affichage (aucune donnée sensible).
const KEY = 'kcovenants.theme';
const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;

export function getThemePref() {
  const v = localStorage.getItem(KEY);
  return v === 'dark' || v === 'system' ? v : 'light'; // mode clair prioritaire
}

function apply(pref) {
  const dark = pref === 'dark' || (pref === 'system' && media?.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0f1413' : '#f6faf9');
}

export function setThemePref(pref) {
  localStorage.setItem(KEY, pref);
  apply(pref);
}

export function initTheme() {
  apply(getThemePref());
  media?.addEventListener('change', () => { if (getThemePref() === 'system') apply('system'); });
}
