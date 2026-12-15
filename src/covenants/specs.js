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

import { P2PK_SCHNORR } from './kcc2.js';

const owner = (entries) => ({ role: 'owner', value: 'owner', scheme: P2PK_SCHNORR, entries });
const recovery = (entries) => ({ role: 'recovery', value: 'recovery', scheme: P2PK_SCHNORR, entries });

export const CONTRACT_SPECS = Object.freeze({
  timelock: {
    file: 'timelock.sil',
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
});
