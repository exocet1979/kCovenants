// Changement de wallet en glissant la carte du solde vers le haut (suivant) ou vers le bas (précédent).
// Limité à la carte : ailleurs, un geste vertical fait défiler la page. Même toucher que le glissement
// entre onglets (swipe.ts) : les cartes se suivent sous le doigt, puis ralentissent en douceur.
// Un changement de wallet n'affiche que des données publiques ; rien n'est déchiffré.
import { EDGE_PX, settleTiming, swipeAxis, swipeStep } from './swipe.ts';

/** Espace entre deux cartes. */
const GAP = 12;
/** Au-delà, la vraie carte est montrée même si le solde n'est pas encore lu. */
const MAX_COVER_MS = 1500;

/** Indice du wallet voisin ; la liste boucle. */
export const cycle = (index: number, step: -1 | 1, count: number): number => (index + step + count) % count;

export interface WalletSwipeOptions {
  /** Plusieurs wallets : le geste est actif. */
  enabled: () => boolean;
  /** Carte du wallet voisin, insérée dans `stack` et superposée à la vraie. */
  preview: (step: -1 | 1) => HTMLElement;
  /** Copie de la carte affichée, qui sort de l'écran pendant que la vraie change de wallet. */
  ghost: () => HTMLElement;
  onStep: (step: -1 | 1) => void;
}

export interface WalletSwipe {
  /** Le solde du nouveau wallet est affiché par la vraie carte : la copie qui la couvre peut partir. */
  ready(): void;
  /** Une copie couvre encore la vraie carte. */
  covering(): boolean;
}

const translateOf = (el: HTMLElement): number => parseFloat(getComputedStyle(el).translate.split(' ')[1] ?? '') || 0;
const place = (el: HTMLElement, y: number): void => { el.style.translate = y ? `0 ${y}px` : ''; };

export function bindWalletSwipe(stack: HTMLElement, card: HTMLElement, { enabled, preview, ghost, onStep }: WalletSwipeOptions): WalletSwipe {
  let tracking = false;
  /** Copies de cartes présentes dans la pile. */
  let copies: HTMLElement[] = [];
  let animations: Animation[] = [];
  let cover: HTMLElement | null = null;
  let settled = false;
  let loaded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const drop = (el: HTMLElement | null) => { el?.remove(); copies = copies.filter((c) => c !== el); };
  /** Termine tout mouvement : seule la vraie carte reste, à sa place. */
  function reset(): void {
    clearTimeout(timer);
    animations.forEach((a) => a.cancel());
    animations = [];
    copies.forEach((c) => c.remove());
    copies = [];
    cover = null;
    place(card, 0);
    stack.style.minHeight = '';
  }
  /** Fondu de la copie vers la vraie carte, quand le mouvement est fini et le solde connu. */
  function uncover(): void {
    if (!cover || !settled || !loaded) return;
    clearTimeout(timer);
    const fade = cover.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'linear', fill: 'forwards' });
    animations = [fade];
    fade.onfinish = reset;
  }
  function slide(el: HTMLElement, from: number, to: number, timing: KeyframeAnimationOptions): Animation {
    place(el, to); // position finale posée d'avance : pas d'image parasite à la fin
    const a = el.animate([{ translate: `0 ${from}px` }, { translate: `0 ${to}px` }], timing);
    animations.push(a);
    return a;
  }

  stack.addEventListener('touchstart', (e) => {
    const touch = e.touches[0];
    const target = e.target;
    if (tracking || e.touches.length !== 1 || !enabled() || !(target instanceof Element)) return;
    if (touch.clientX < EDGE_PX || touch.clientX > window.innerWidth - EDGE_PX) return;
    if ((window.visualViewport?.scale ?? 1) > 1.01) return; // page agrandie : le doigt la déplace

    tracking = true;
    const span = stack.offsetHeight + GAP;
    const x0 = touch.clientX;
    const y0 = touch.clientY;
    let active = false;
    let startY = y0;
    let base = 0;
    let offset = 0;
    let side: -1 | 1 = 1;
    let next: HTMLElement | null = null;
    let samples = [{ y: y0, t: e.timeStamp }];

    const show = (s: -1 | 1) => {
      if (next && s === side) return next;
      drop(next);
      side = s;
      next = preview(s);
      copies.push(next);
      return next;
    };
    const release = () => {
      tracking = false;
      target.removeEventListener('touchmove', move);
      target.removeEventListener('touchend', end);
      target.removeEventListener('touchcancel', cancel);
    };
    const finish = (step: -1 | 0 | 1, velocity: number) => {
      release();
      if (!active) return;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const timing = (distance: number, speed: number) => (reduced ? { duration: 1, easing: 'linear' } : settleTiming(distance, speed));
      animations = [];
      if (!step) {
        const t = timing(offset, offset < 0 ? velocity : -velocity);
        if (next) slide(next, offset + side * span, side * span, t);
        slide(card, offset, 0, t).onfinish = reset;
        return;
      }
      const incoming = show(step);
      const old = ghost();
      copies.push(old);
      const from = offset + step * span;
      const t = timing(from, -velocity * step);
      settled = false;
      loaded = false;
      cover = incoming;
      stack.style.minHeight = `${stack.offsetHeight}px`; // rien ne bouge dessous pendant la lecture du solde
      slide(old, offset, -step * span, t);
      // La vraie carte accompagne la copie qui la couvre : le geste suivant part du bon endroit.
      slide(card, from, 0, t);
      slide(incoming, from, 0, t).onfinish = () => { drop(old); settled = true; uncover(); };
      timer = setTimeout(() => { loaded = true; uncover(); }, MAX_COVER_MS);
      onStep(step);
    };
    const cancel = () => finish(0, 0);
    const move = (ev: Event) => {
      if (!(ev instanceof TouchEvent)) return;
      if (ev.touches.length !== 1) { cancel(); return; } // pincement
      const t = ev.touches[0];
      if (!active) {
        const axis = swipeAxis(t.clientX - x0, t.clientY - y0);
        if (axis === 'x') { release(); return; } // changement d'onglet (swipe.ts)
        if (!axis) return;
        active = true;
        base = translateOf(card);
        reset();
        startY = t.clientY;
      }
      if (ev.cancelable) ev.preventDefault();
      samples = [...samples.filter((s) => ev.timeStamp - s.t < 100), { y: t.clientY, t: ev.timeStamp }];
      offset = base + t.clientY - startY;
      place(card, offset);
      if (offset) { const s = offset < 0 ? 1 : -1; place(show(s), offset + s * span); }
    };
    const end = (ev: Event) => {
      const first = samples.find((s) => ev.timeStamp - s.t < 100);
      const last = samples[samples.length - 1];
      const velocity = first ? (last.y - first.y) / Math.max(1, ev.timeStamp - first.t) : 0;
      finish(active ? swipeStep(last.y - y0, velocity, span) : 0, velocity);
    };
    // Sur la cible elle-même : elle peut quitter le document pendant le geste (voir swipe.ts).
    target.addEventListener('touchmove', move, { passive: false });
    target.addEventListener('touchend', end);
    target.addEventListener('touchcancel', cancel);
  }, { passive: true });

  return {
    ready() { loaded = true; uncover(); },
    covering: () => cover !== null,
  };
}
