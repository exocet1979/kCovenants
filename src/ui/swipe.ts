// Changement d'onglet en glissant le doigt à l'horizontale. L'onglet affiché et son voisin défilent
// côte à côte sous le doigt ; au lâcher, le mouvement continue à la vitesse du doigt puis ralentit.
// Le défilement vertical reste prioritaire.

/** Bande laissée de chaque côté au geste « page précédente / suivante » de Safari. */
export const EDGE_PX = 24;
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

/** Résistance au-delà du premier ou du dernier onglet : de plus en plus ferme, sans butée nette. */
export const rubberBand = (dx: number, width: number): number =>
  Math.sign(dx) * width * 0.5 * (1 - 1 / (Math.abs(dx) * 0.55 / width + 1));

/**
 * Fin du mouvement : `distance` restante (px) et vitesse du doigt vers l'arrivée (px/ms). La courbe part
 * à la vitesse du doigt, pour que le lâcher ne se voie pas, puis décélère longuement.
 */
export function settleTiming(distance: number, speed: number): { duration: number; easing: string } {
  const d = Math.max(1, Math.abs(distance));
  const v = Math.max(0, speed);
  const X1 = 0.22;
  const duration = Math.round(Math.min(460, Math.max(260, v > 0 ? 4 * d / v : 460)));
  // Pente initiale d'une courbe de Bézier : y1 / x1. Plancher : départ franc même sans élan.
  const y1 = Math.min(1, Math.max(0.5, X1 * v * duration / d));
  return { duration, easing: `cubic-bezier(${X1}, ${y1.toFixed(3)}, 0.24, 1)` };
}

export interface SwipeOptions {
  /** Onglet affiché. */
  view: () => HTMLElement;
  /** Onglet voisin dans cette direction, ou null au bout. */
  neighbour: (step: -1 | 1) => HTMLElement | null;
  /** Rend l'onglet voisin courant. */
  onStep: (step: -1 | 1) => void;
}

export interface Swipe {
  /** Termine immédiatement tout mouvement en cours (changement d'onglet par un autre moyen). */
  stop(): void;
}

/** Superpose `el` à l'onglet affiché (attribut data-peek, voir styles.css), décalé verticalement de `top` px. */
function peekAt(el: HTMLElement, top: number): void {
  el.dataset.peek = '';
  el.style.setProperty('--peek-top', `${top}px`);
}
function clear(el: HTMLElement | null): void {
  if (!el) return;
  delete el.dataset.peek;
  el.style.removeProperty('--peek-top');
  el.style.translate = '';
}
const translateOf = (el: HTMLElement): number => parseFloat(getComputedStyle(el).translate) || 0;

export function bindSwipe(host: HTMLElement, { view, neighbour, onStep }: SwipeOptions): Swipe {
  let tracking = false;
  /** Interrompt le geste ou l'animation en cours et remet les onglets à leur place. */
  let stopCurrent: (() => void) | null = null;
  const stop = () => { const f = stopCurrent; stopCurrent = null; f?.(); };

  /** Amène `el` de `from` à sa place, `other` l'accompagnant à `side` px de lui, puis range `other`. */
  function settle(el: HTMLElement, other: HTMLElement | null, from: number, side: number, speed: number): void {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timing = reduced ? { duration: 1, easing: 'linear' } : settleTiming(from, speed);
    const slide = (e: HTMLElement, offset: number) => {
      // Position finale posée d'avance : aucune image parasite entre la fin de l'animation et le rangement.
      e.style.translate = offset ? `${offset}px` : '';
      return e.animate([{ translate: `${offset + from}px` }, { translate: `${offset}px` }], timing);
    };
    const main = slide(el, 0);
    const second = other ? slide(other, side) : null;
    stopCurrent = () => { main.cancel(); second?.cancel(); clear(el); clear(other); };
    main.onfinish = stop;
  }

  host.addEventListener('touchstart', (e) => {
    const touch = e.touches[0];
    const target = e.target;
    if (tracking || e.touches.length !== 1 || !(target instanceof Element)) return;
    if (touch.clientX < EDGE_PX || touch.clientX > window.innerWidth - EDGE_PX) return;
    if (target.closest('input, textarea, select')) return; // curseur et sélection de texte
    if ((window.visualViewport?.scale ?? 1) > 1.01) return; // page agrandie : le doigt la déplace
    if (window.getSelection()?.isCollapsed === false) return;

    tracking = true;
    const el = view();
    const width = host.offsetWidth;
    const x0 = touch.clientX;
    const y0 = touch.clientY;
    let axis: 'x' | 'y' | null = null;
    let startX = x0;   // doigt au moment où le geste est reconnu : le contenu part de là, sans saut
    let base = 0;      // décalage restant si le geste rattrape une animation en cours
    let offset = 0;    // décalage affiché
    let peek: HTMLElement | null = null;
    let samples = [{ x: x0, t: e.timeStamp }];

    const setPeek = (next: HTMLElement | null) => {
      if (next === peek) return;
      clear(peek);
      peek = next;
      // Le voisin se présente par son début, même si l'onglet affiché est défilé.
      if (peek) peekAt(peek, Math.max(0, window.scrollY));
    };
    const render = (raw: number) => {
      const side = raw < 0 ? 1 : -1;
      setPeek(raw ? neighbour(side) : null);
      offset = raw && !peek ? rubberBand(raw, width) : raw;
      el.style.translate = `${offset}px`;
      if (peek) peek.style.translate = `${offset + side * width}px`;
    };
    const release = () => {
      tracking = false;
      target.removeEventListener('touchmove', move);
      target.removeEventListener('touchend', end);
      target.removeEventListener('touchcancel', cancel);
    };
    const finish = (step: -1 | 0 | 1, velocity: number) => {
      release();
      if (axis !== 'x') return;
      stopCurrent = null;
      const next = step ? neighbour(step) : null;
      if (!step || !next) {
        settle(el, peek, offset, (offset < 0 ? 1 : -1) * width, offset < 0 ? velocity : -velocity);
        return;
      }
      setPeek(next);
      // L'ancien onglet garde sa position à l'écran pendant que la page revient en haut.
      peekAt(el, -Math.max(0, window.scrollY));
      onStep(step);
      clear(next);
      settle(next, el, offset + step * width, -step * width, -velocity * step);
    };
    const cancel = () => finish(0, 0);
    const move = (ev: Event) => {
      if (!(ev instanceof TouchEvent)) return;
      if (ev.touches.length !== 1) { cancel(); return; } // pincement
      const t = ev.touches[0];
      if (!axis) {
        axis = swipeAxis(t.clientX - x0, t.clientY - y0);
        if (axis === 'y') { cancel(); return; }
        if (!axis) return;
        base = translateOf(el);
        stop();
        startX = t.clientX;
        stopCurrent = () => { release(); clear(peek); clear(el); };
      }
      if (ev.cancelable) ev.preventDefault();
      samples = [...samples.filter((s) => ev.timeStamp - s.t < 100), { x: t.clientX, t: ev.timeStamp }];
      render(base + t.clientX - startX);
    };
    const end = (ev: Event) => {
      const first = samples.find((s) => ev.timeStamp - s.t < 100);
      const last = samples[samples.length - 1];
      const velocity = first ? (last.x - first.x) / Math.max(1, ev.timeStamp - first.t) : 0;
      finish(axis === 'x' ? swipeStep(last.x - x0, velocity, width) : 0, velocity);
    };
    // Sur la cible elle-même : si une liste se redessine pendant le geste, la cible quitte le document
    // et ses événements ne remontent plus jusqu'à `host`.
    target.addEventListener('touchmove', move, { passive: false });
    target.addEventListener('touchend', end);
    target.addEventListener('touchcancel', cancel);
  }, { passive: true });

  return { stop };
}
