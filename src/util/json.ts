// Lecture typée de données non fiables (JSON, réponses de nœud, artefacts du compilateur, localStorage) :
// tout ce qui vient de l'extérieur est `unknown` et n'est utilisé qu'après vérification à l'exécution.
// Aucune assertion de type : chaque accès est vérifié, exactement comme le faisait le chaînage optionnel `?.`.

/** Objet (ou tableau) dont on peut lire les propriétés. */
export type UnknownRecord = { readonly [key: string]: unknown };

export const isRecord = (v: unknown): v is UnknownRecord => typeof v === 'object' && v !== null;

/** `v?.[key]` : propriété d'un objet, ou undefined si `v` n'est pas un objet. */
export const prop = (v: unknown, key: string): unknown => (isRecord(v) ? v[key] : undefined);

export const isArray = (v: unknown): v is readonly unknown[] => Array.isArray(v);

/** Type attendu d'un champ : celui de `typeof`, ou « amount » (montant en sompi : texte ou bigint). */
export type FieldKind = 'string' | 'number' | 'boolean' | 'amount';

const isKind = (x: unknown, kind: FieldKind): boolean => (kind === 'amount' ? typeof x === 'string' || typeof x === 'bigint' : typeof x === kind);

/**
 * Objet dont chaque champ de `required` a le type indiqué, chaque champ de `optional` est absent (undefined)
 * ou du type indiqué, et chaque champ de `nullable` est absent, null ou du type indiqué.
 */
export function hasFields(
  v: unknown,
  required: Readonly<Record<string, FieldKind>>,
  optional: Readonly<Record<string, FieldKind>> = {},
  nullable: Readonly<Record<string, FieldKind>> = {},
): boolean {
  if (!isRecord(v)) return false;
  for (const [k, kind] of Object.entries(required)) if (!isKind(v[k], kind)) return false;
  for (const [k, kind] of Object.entries(optional)) if (v[k] !== undefined && !isKind(v[k], kind)) return false;
  for (const [k, kind] of Object.entries(nullable)) if (v[k] != null && !isKind(v[k], kind)) return false;
  return true;
}

/** `JSON.parse`, dont le résultat (non typé) doit être vérifié avant usage. */
export const parseJson = (text: string): unknown => JSON.parse(text);

/** Tableau attendu : lève la même TypeError que `v.map(...)` sur une valeur qui n'est pas un tableau. */
export function arrayOf(v: unknown, what: string): readonly unknown[] {
  if (!isArray(v)) throw new TypeError(`${what} : tableau attendu.`);
  return v;
}

/** `Object.entries(v)` pour une valeur non typée (aucune entrée si ce n'est pas un objet). */
export const entriesOf = (v: unknown): [string, unknown][] => (isRecord(v) ? Object.entries(v) : []);

/**
 * `BigInt(v)` pour une valeur non typée (réponse de nœud) : identique pour les primitives ; un objet passe par sa
 * représentation textuelle ; null, undefined et symbol lèvent une TypeError, comme BigInt.
 */
export function toBigInt(v: unknown): bigint {
  if (typeof v === 'bigint' || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return BigInt(v);
  if (typeof v === 'object' && v !== null) return BigInt(String(v));
  throw new TypeError(`Cannot convert ${String(v)} to a BigInt`);
}

/** Message d'une erreur quelconque (Error, chaîne, objet `{ message }`). */
export function errorMessage(err: unknown): string {
  const m = prop(err, 'message');
  return m ? String(m) : String(err);
}

/** Détail d'un événement (CustomEvent), non typé : à vérifier avant usage. */
export const eventDetail = (e: Event): unknown => (e instanceof CustomEvent ? e.detail : undefined);

/**
 * Argument de `new Date(v)` pour une valeur non typée, avec la conversion que fait le constructeur : chaîne, nombre
 * et Date tels quels ; objet (tableau compris) par sa forme texte ; null, undefined et booléen par Number().
 */
export function dateArg(v: unknown): string | number | Date {
  if (typeof v === 'string' || typeof v === 'number' || v instanceof Date) return v;
  if (typeof v === 'object' && v !== null) return String(v);
  return Number(v);
}
