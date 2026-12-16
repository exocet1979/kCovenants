// Relecture typée, dans les tests, des transactions diffusées (sérialisées en JSON, bigint écrits « 123n ») et des
// fichiers de sauvegarde : tout est lu comme donnée non fiable (unknown), champ par champ.
import { isArray, isRecord, parseJson, prop } from '../../src/util/json.ts';
import type { UnknownRecord } from '../../src/util/json.ts';

/** Objet JSON : la valeur doit être un objet (sinon le test échoue ici, comme l'aurait fait l'accès direct). */
export function record(v: unknown): UnknownRecord {
  if (!isRecord(v)) throw new TypeError('Objet JSON attendu.');
  return v;
}

function list(v: unknown, what: string): readonly unknown[] {
  if (!isArray(v)) throw new TypeError(`Liste « ${what} » attendue.`);
  return v;
}

/** Objet JSON lu depuis un texte (sauvegarde, transaction sérialisée). */
export const jsonObject = (json: string): UnknownRecord => record(parseJson(json));

/** Entrées de la transaction sérialisée. */
export const inputsOf = (json: string): readonly unknown[] => list(prop(parseJson(json), 'inputs'), 'inputs');

/** Sorties de la transaction sérialisée. */
export const outputsOf = (json: string): readonly unknown[] => list(prop(parseJson(json), 'outputs'), 'outputs');

/** Liaison KIP-20 de chaque sortie (null si la sortie n'en porte pas). */
export const covenantsOf = (json: string): unknown[] => outputsOf(json).map((o) => prop(o, 'covenant') ?? null);
