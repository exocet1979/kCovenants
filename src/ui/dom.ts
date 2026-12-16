// Accès typés au DOM des écrans. Les gabarits HTML sont écrits dans le même module que le code qui les lit : un
// élément cherché existe donc toujours, et un élément absent ou d'un autre type est une erreur de programmation.
// Elle lève une TypeError, comme le faisait l'accès direct à une propriété de null.

/** Classe d'élément DOM (HTMLInputElement, HTMLButtonElement…), vérifiée par instanceof. */
export type ElementClass<T extends Element> = abstract new (...args: never[]) => T;

/** `root.querySelector(selector)`, du type attendu. */
export function el<T extends Element>(root: ParentNode, selector: string, type: ElementClass<T>): T {
  const e = root.querySelector(selector);
  if (!(e instanceof type)) throw new TypeError(`Élément ${selector} introuvable ou inattendu.`);
  return e;
}

/** `form.<name>` : champ nommé d'un formulaire, du type attendu. */
export function control<T extends Element>(form: HTMLFormElement, name: string, type: ElementClass<T>): T {
  const e = form.elements.namedItem(name);
  if (!(e instanceof type)) throw new TypeError(`Champ ${name} introuvable ou inattendu.`);
  return e;
}

/** `[...root.querySelectorAll(selector)]`, limité aux éléments du type attendu (tous, pour les sélecteurs des écrans). */
export function all<T extends Element>(root: ParentNode, selector: string, type: ElementClass<T>): T[] {
  return [...root.querySelectorAll(selector)].filter((e): e is T => e instanceof type);
}

/** Valeur affectée à `textContent` : même conversion que le DOM (null et undefined donnent un texte vide). */
export const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** `target.closest(selector)` pour la cible d'un événement (null si ce n'est pas un élément HTML). */
export function closest(target: EventTarget | null, selector: string): HTMLElement | null {
  const e = target instanceof Element ? target.closest(selector) : null;
  return e instanceof HTMLElement ? e : null;
}
