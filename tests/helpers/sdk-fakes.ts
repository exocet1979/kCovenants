// Pont entre les faux objets des tests et les types déclarés du SDK WASM (vendor/kaspa/kaspa.d.ts).
//
// Les tests remplacent le nœud par de simples objets : UTXO au format IUtxoEntry, client RPC réduit aux méthodes
// qu'appelle le chemin testé, transaction fictive pour l'estimation des frais. Le SDK les accepte à l'exécution,
// mais ses déclarations exigent des classes que les tests ne peuvent pas construire (UtxoEntryReference a un
// constructeur privé, RpcClient compte plus de 70 méthodes).
//
// C'est le SEUL endroit des tests qui « fait confiance » : chaque fonction vérifie à l'exécution les champs ou
// méthodes que le code lit réellement, puis rend l'objet tel quel (même identité, rien n'est copié ni ajouté).
// Une méthode RPC non fournie par un test échoue à l'exécution (TypeError), jamais silencieusement.
import type { RpcClient, ScriptPublicKey, Transaction, UtxoEntryReference } from '../../vendor/kaspa/kaspa.js';
import { isRecord, prop } from '../../src/util/json.ts';

/** Champs d'une UTXO lus par le code (send, kip20, covenants) et par le SDK pour construire une transaction. */
function isUtxoShape(v: unknown): v is UtxoEntryReference {
  const outpoint = prop(v, 'outpoint');
  return typeof prop(v, 'amount') === 'bigint'
    && typeof prop(v, 'blockDaaScore') === 'bigint'
    && typeof prop(v, 'isCoinbase') === 'boolean'
    && isRecord(prop(v, 'scriptPublicKey'))
    && typeof prop(outpoint, 'transactionId') === 'string'
    && typeof prop(outpoint, 'index') === 'number';
}

/** UTXO fictive (format IUtxoEntry) vue comme l'UtxoEntryReference du SDK, après vérification de ses champs. */
export function sdkUtxo<T extends object>(v: T): T & UtxoEntryReference {
  if (!isUtxoShape(v)) throw new TypeError('UTXO fictive incomplète : amount, outpoint, scriptPublicKey, blockDaaScore et isCoinbase sont requis.');
  return v;
}

type RpcMethod = { [K in keyof RpcClient]: RpcClient[K] extends (...args: never[]) => unknown ? K : never }[keyof RpcClient];

function hasMethods(v: unknown, methods: readonly RpcMethod[]): v is RpcClient {
  return isRecord(v) && methods.length > 0 && methods.every((m) => typeof v[m] === 'function');
}

/**
 * Faux client RPC vu comme le RpcClient du SDK, après vérification que les méthodes annoncées sont des fonctions.
 * `methods` liste les méthodes que le test fournit ; les autres n'existent pas.
 */
export function sdkRpc<T extends object>(impl: T, methods: readonly RpcMethod[]): T & RpcClient {
  if (!hasMethods(impl, methods)) throw new TypeError(`Faux client RPC incomplet : ${methods.join(', ')} attendues.`);
  return impl;
}

/** Transaction fictive (estimation des frais) vue comme la Transaction du SDK : serializeToObject et free requis. */
export function sdkTransaction<T extends object>(v: T): T & Transaction {
  if (!isTransactionShape(v)) throw new TypeError('Transaction fictive incomplète : serializeToObject et free sont requis.');
  return v;
}

function isTransactionShape(v: unknown): v is Transaction {
  return typeof prop(v, 'serializeToObject') === 'function' && typeof prop(v, 'free') === 'function';
}

/** Valeur initialement nulle d'un champ modifiable par le test (ex. refus simulé du nœud), typée sans assertion. */
export const nullable = <T>(v: T | null = null): T | null => v;

/** UTXO fictive telle que la stockent les faux nœuds des tests (modifiable champ par champ par copie). */
export interface FakeUtxo {
  readonly address: string;
  readonly outpoint: { readonly transactionId: string; readonly index: number };
  readonly amount: bigint;
  readonly scriptPublicKey: ScriptPublicKey;
  readonly blockDaaScore: bigint;
  readonly isCoinbase: boolean;
  /** Lignée KIP-20 de l'UTXO (dépôts version 2). */
  readonly covenantId?: string;
}
