// Program ABI des contrats kCovenants : ce que KCC-1 (§3.4, §3.5, §3.7) et KCC-2 (§2.4) demandent de déclarer
// pour qu'un wallet, un indexeur ou un explorer tiers puisse construire et décoder les invocations sans notre code.
//
// Données statiques uniquement (aucun WASM) : ce fichier est aussi lu par tools/kcc-conformance.mjs, qui vérifie
// qu'il correspond exactement à ce que produit le compilateur.
//
// - entries      : entrées du programme (toutes prennent une seule `sig` de 65 octets) et rôle autorisé ;
// - state        : layout de l'état runtime (KCC-1 §3.7) — vide pour un programme sans état ;
// - immutables   : racines nommées immuables (KCC-1 §3.4.7) = paramètres du constructeur, avec leur type KCC-1
//                  et, si utile, une annotation sémantique (§3.4.8) qui ne change ni l'encodage ni les tags ;
// - authorities  : rôles d'autorité KCC-2 (§2.4) : valeur (racine nommée), schéma FIXE, règle d'approbation.
// - files        : source de chaque version du contrat. Version 1 : contrats d'origine (sans Covenant ID), gardés
//                  à l'identique pour les covenants existants. Version 2 : mêmes règles + lignée Covenant ID (KIP-20).
// - lineage      : (version 2) ce que chaque entrée fait de la lignée Covenant ID : 'continue' (la sortie de même
//                  index est la continuation liée), 'terminal' (aucune sortie liée), 'change' (seuls des rendus vers
//                  le contrat peuvent être liés).
// - budget       : (version 2) computeBudget de l'entrée (transaction v1), mesuré sur testnet-10 avec marge.

import { P2PK_SCHNORR } from './kcc2.ts';
import type { StateDecl } from './kcc1.ts';

/** Effet d'une entrée sur la lignée Covenant ID (version 2). */
export type Lineage = 'continue' | 'terminal' | 'change';
/** Rôle d'autorité KCC-2 : valeur (racine nommée), schéma fixe, entrées qu'il autorise. */
export interface AuthorityDecl {
  readonly role: string;
  readonly value: string;
  readonly scheme: number;
  readonly entries: readonly string[];
}
/** Racine nommée immuable (paramètre du constructeur) avec son type KCC-1. */
export interface ImmutableDecl {
  readonly name: string;
  readonly type: string;
  readonly annotation: string;
}
/** Déclaration statique d'un contrat (Program ABI KCC-1 / KCC-2). */
export interface ContractSpec {
  readonly file: string;
  /** Source de chaque version du contrat (1 : d'origine, 2 : Covenant ID KIP-20). */
  readonly files: Readonly<Record<number, string>>;
  readonly lineage: Readonly<Record<string, Lineage>>;
  readonly budget: Readonly<Record<string, number>>;
  readonly contract: string;
  /** Entrée → rôle autorisé. */
  readonly entries: Readonly<Record<string, string>>;
  readonly state: readonly StateDecl[];
  readonly immutables: readonly ImmutableDecl[];
  readonly authorities: readonly AuthorityDecl[];
}

const owner = (entries: readonly string[]): AuthorityDecl => ({ role: 'owner', value: 'owner', scheme: P2PK_SCHNORR, entries });
const recovery = (entries: readonly string[]): AuthorityDecl => ({ role: 'recovery', value: 'recovery', scheme: P2PK_SCHNORR, entries });

export const CONTRACT_SPECS = Object.freeze({
  timelock: {
    file: 'timelock.sil',
    files: { 1: 'timelock.sil', 2: 'timelock.cid.sil' },
    lineage: { unlock: 'terminal' },
    budget: { unlock: 10 },
    contract: 'TimeLock',
    entries: { unlock: 'owner' },
    state: [],
    immutables: [
      { name: 'owner', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'unlockAt', type: 'int', annotation: 'temporal : millisecondes Unix, comparé à tx.time' },
    ],
    authorities: [owner(['unlock'])],
  },
  vault: {
    file: 'vault.sil',
    files: { 1: 'vault.sil', 2: 'vault.cid.sil' },
    lineage: { unvault: 'continue', complete: 'terminal', recover: 'terminal' },
    budget: { unvault: 10, complete: 10, recover: 10 },
    contract: 'RecoveryVault',
    entries: { unvault: 'owner', complete: 'owner', recover: 'recovery' },
    state: [{ name: 'unvaulting', type: 'bool' }],
    immutables: [
      { name: 'owner', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'recovery', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'delayDaa', type: 'int', annotation: 'âge minimal en score DAA (CSV)' },
      { name: 'maxFee', type: 'int', annotation: 'sompi' },
    ],
    authorities: [owner(['unvault', 'complete']), recovery(['recover'])],
  },
  limit: {
    file: 'limit.sil',
    files: { 1: 'limit.sil', 2: 'limit.cid.sil' },
    lineage: { withdraw: 'continue', recover: 'terminal' },
    budget: { withdraw: 10, recover: 10 },
    contract: 'SpendingLimit',
    entries: { withdraw: 'owner', recover: 'recovery' },
    state: [],
    immutables: [
      { name: 'owner', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'recovery', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'maxPerPeriod', type: 'int', annotation: 'sompi' },
      { name: 'periodDaa', type: 'int', annotation: 'âge minimal en score DAA (CSV)' },
    ],
    authorities: [owner(['withdraw']), recovery(['recover'])],
  },
  whitelist: {
    file: 'whitelist.sil',
    files: { 1: 'whitelist.sil', 2: 'whitelist.cid.sil' },
    lineage: { pay: 'change', recover: 'terminal' },
    budget: { pay: 11, recover: 10 },
    contract: 'Whitelist',
    entries: { pay: 'owner', recover: 'recovery' },
    state: [],
    immutables: [
      { name: 'owner', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'recovery', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'allowedA', type: 'byte[]', annotation: 'script public : version (2 o) || script' },
      { name: 'allowedB', type: 'byte[]', annotation: 'script public : version (2 o) || script' },
      { name: 'allowedC', type: 'byte[]', annotation: 'script public : version (2 o) || script' },
      { name: 'maxFee', type: 'int', annotation: 'sompi' },
    ],
    authorities: [owner(['pay']), recovery(['recover'])],
  },
  deadman: {
    file: 'deadman.sil',
    files: { 1: 'deadman.sil', 2: 'deadman.cid.sil' },
    lineage: { spend: 'change', claim: 'terminal' },
    budget: { spend: 10, claim: 10 },
    contract: 'DeadManSwitch',
    entries: { spend: 'owner', claim: 'heir' },
    state: [],
    immutables: [
      { name: 'owner', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'heir', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1' },
      { name: 'inactivityDaa', type: 'int', annotation: 'âge minimal en score DAA (CSV)' },
    ],
    authorities: [owner(['spend']), { role: 'heir', value: 'heir', scheme: P2PK_SCHNORR, entries: ['claim'] }],
  },
} satisfies Record<string, ContractSpec>);
