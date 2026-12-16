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
