// Changement d'onglet en glissant le doigt à l'horizontale. Le contenu suit le doigt, puis l'onglet
// voisin s'affiche si le geste est assez long ou assez vif. Le défilement vertical reste prioritaire.

/** Bande laissée de chaque côté au geste « page précédente / suivante » de Safari. */
const EDGE_PX = 24;
/** Déplacement à partir duquel le sens du geste est décidé. */
const SLOP_PX = 10;

/** Sens d'un geste qui démarre : horizontal seulement s'il l'est nettement ; null tant qu'il est trop court. */
export function swipeAxis(dx: number, dy: number): 'x' | 'y' | null {
  if (Math.hypot(dx, dy) < SLOP_PX) return null;
  return Math.abs(dx) > Math.abs(dy) * 1.3 ? 'x' : 'y';
}

/**
 * Résultat du geste au lâcher : 1 = onglet suivant (doigt vers la gauche), -1 = précédent, 0 = annulé.
 * `velocity` est la vitesse finale en px/ms : un retour vif en sens inverse annule le geste.
 */
export function swipeStep(dx: number, velocity: number, width: number): -1 | 0 | 1 {
  const dir = dx < 0 ? 1 : -1;
  const speed = velocity * -dir; // positive si le doigt va encore dans le sens du geste
  if (speed < -0.3) return 0;
  const far = Math.abs(dx) >= Math.min(width * 0.25, 110);
  const flick = Math.abs(dx) >= 30 && speed > 0.4;
  return far || flick ? dir : 0;
}

export interface SwipeOptions {
  /** Élément affiché, qui suit le doigt. */
  view: () => HTMLElement;
  /** Un onglet existe-t-il dans cette direction ? Sinon le contenu résiste et revient. */
  canStep: (step: -1 | 1) => boolean;
  onStep: (step: -1 | 1) => void;
}

export function bindSwipe(host: HTMLElement, { view, canStep, onStep }: SwipeOptions): void {
  let active = false;
  host.addEventListener('touchstart', (e) => {
    const touch = e.touches[0];
    const target = e.target;
    if (active || e.touches.length !== 1 || !(target instanceof Element)) return;
    if (touch.clientX < EDGE_PX || touch.clientX > window.innerWidth - EDGE_PX) return;
    if (target.closest('input, textarea, select')) return; // curseur et sélection de texte
    if ((window.visualViewport?.scale ?? 1) > 1.01) return; // page agrandie : le doigt la déplace
    if (window.getSelection()?.isCollapsed === false) return;

    active = true;
    const el = view();
    const x0 = touch.clientX;
    const y0 = touch.clientY;
    let axis: 'x' | 'y' | null = null;
    let dx = 0;
    let samples = [{ x: x0, t: e.timeStamp }];

    const finish = (step: -1 | 0 | 1) => {
      active = false;
      target.removeEventListener('touchmove', move);
      target.removeEventListener('touchend', end);
      target.removeEventListener('touchcancel', cancel);
      if (axis !== 'x') return;
      const go = step !== 0 && canStep(step);
      el.style.transition = go ? '' : 'translate 220ms ease-out';
      el.style.translate = '';
      if (go) onStep(step);
    };
    const cancel = () => finish(0);
    const move = (ev: Event) => {
      if (!(ev instanceof TouchEvent)) return;
      if (ev.touches.length !== 1) { cancel(); return; } // pincement
      const t = ev.touches[0];
      dx = t.clientX - x0;
      axis ??= swipeAxis(dx, t.clientY - y0);
      if (axis === 'y') { cancel(); return; }
      if (!axis) return;
      if (ev.cancelable) ev.preventDefault();
      samples = [...samples.filter((s) => ev.timeStamp - s.t < 100), { x: t.clientX, t: ev.timeStamp }];
      el.style.transition = 'none';
      el.style.translate = `${canStep(dx < 0 ? 1 : -1) ? dx : dx * 0.2}px`;
    };
    const end = (ev: Event) => {
      const first = samples.find((s) => ev.timeStamp - s.t < 100);
      const last = samples[samples.length - 1];
      const velocity = first ? (last.x - first.x) / Math.max(1, ev.timeStamp - first.t) : 0;
      finish(axis === 'x' ? swipeStep(dx, velocity, window.innerWidth) : 0);
    };
    // Sur la cible elle-même : si une liste se redessine pendant le geste, la cible quitte le document
    // et ses événements ne remontent plus jusqu'à `host`.
    target.addEventListener('touchmove', move, { passive: false });
    target.addEventListener('touchend', end);
    target.addEventListener('touchcancel', cancel);
  }, { passive: true });
}
