// Covenant ID (KIP-20) : lignée vérifiée par le consensus pour les UTXO d'un covenant.
//
// Un covenant ID est un hash de 32 octets porté par une UTXO. Il naît dans une transaction « genesis » :
//   id = covenant_id(outpoint de l'entrée qui autorise, sorties liées)            (KIP-20, calculé par le SDK)
// puis ne se transmet qu'à une sortie liée (`CovenantBinding { authorizing_input, covenant_id }`) dont l'entrée
// qui autorise porte déjà cet ID (continuation). Le consensus refuse toute autre sortie qui prétendrait le porter :
// personne ne peut fabriquer une UTXO « du même covenant » sans dépenser une UTXO de sa lignée.
//
// Le consensus vérifie seulement ce lien arrière. Le lien avant (« cette dépense n'a le droit de créer que telle
// continuation ») est vérifié par les contrats version 2 (*.cid.sil) avec OpInputCovenantId, OpOutputCovenantId,
// OpAuthOutputCount et OpAuthOutputIdx.
//
// Les liaisons exigent des transactions version 1 (docs.kaspa.org/programmability/transaction-v1) :
//   - chaque entrée porte `computeBudget` (u16) au lieu de `sigOpCount` (qui doit valoir 0) ;
//   - limite de l'entrée = computeBudget × 10 000 + 9 999 unités de script (SU), une signature coûte 100 000 SU ;
//   - masse de calcul : 100 g par unité de budget ; les frais sont calculés sur la masse de calcul exacte
//     (computeMass ci-dessous), comme le fait le nœud.

import { loadKaspa } from '../node/kaspa.ts';
import type {
  ITransactionInput, ITransactionOutput, ScriptPublicKey, Transaction, UtxoEntryReference,
} from '../../vendor/kaspa/kaspa.js';
import { arrayOf, prop } from '../util/json.ts';

/** Version de contrat qui vérifie la lignée Covenant ID (sources *.cid.sil). La version 1 n'en a pas. */
export const CID_VERSION = 2;
export const LATEST_VERSION = CID_VERSION;
/** Version d'un contrat : 2 (lignée Covenant ID) ou 1 (historique). */
export type ContractVersion = 1 | typeof CID_VERSION;
export const versionOf = (rec: unknown): ContractVersion => (prop(rec, 'version') === CID_VERSION ? CID_VERSION : 1);

/** Entrée P2PK Schnorr : une signature (100 000 SU) + quelques octets poussés → 10 (limite 109 999 SU). */
export const P2PK_BUDGET = 10;
export const GRAMS_PER_BUDGET = 100n; // GRAMS_PER_COMPUTE_BUDGET_UNIT
export const MAX_GENESIS_INPUTS = 60;
const MAX_BLOCK_STORAGE_MASS = 500_000n; // BlockMassLimits.storage (kaspa-consensus-core 2.1.0)

const ZERO = '0'.repeat(64);

/** UTXO dépensée, telle que la déclare le SDK (réponse de getUtxosByAddresses, ITransactionInput.utxo). */
export type UtxoEntry = UtxoEntryReference;

/** Liaison d'une sortie au Covenant ID de l'entrée qui l'autorise (KIP-20). */
export interface CovenantLink {
  authorizingInput: number;
  covenantId: string;
}

/** Entrée d'une dépense de covenant : UTXO dépensée et script de signature (ou son gabarit pour l'estimation). */
export interface CovenantInput {
  entry: UtxoEntry;
  sigScript: string;
  sequence?: bigint;
  /** computeBudget de l'entrée (transactions version 1 uniquement). */
  budget?: number;
}

/** Sortie d'une dépense de covenant : vers un script public donné, ou à défaut vers une adresse. */
export type CovenantOutput =
  | { value: bigint; spk: ScriptPublicKey; address?: string; covenant?: CovenantLink }
  | { value: bigint; spk?: undefined; address: string; covenant?: CovenantLink };

/** Covenant ID (hex) d'une UTXO renvoyée par le nœud, ou null si elle n'en porte pas. */
export function covenantIdOf(utxo: unknown): string | null {
  const c = prop(prop(utxo, 'entry'), 'covenantId') ?? prop(utxo, 'covenantId');
  if (c == null) return null;
  const h = String(c).toLowerCase();
  return /^[0-9a-f]{64}$/.test(h) && h !== ZERO ? h : null;
}

/** Covenant IDs distincts d'une liste d'UTXO (ordre stable), et nombre d'UTXO sans Covenant ID. */
export interface Lineages {
  ids: string[];
  external: number;
}

/** Covenant IDs distincts d'une liste d'UTXO (ordre stable). */
export function lineagesOf(entries: Iterable<unknown>): Lineages {
  const ids: string[] = [];
  let external = 0;
  for (const e of entries) {
    const id = covenantIdOf(e);
    if (!id) external += 1;
    else if (!ids.includes(id)) ids.push(id);
  }
  return { ids, external };
}

/**
 * Transaction de dépense d'un covenant.
 * - v2 = false : transaction version 0 historique (contrats version 1), sigOpCount = 1 par entrée.
 * - v2 = true  : transaction version 1, computeBudget par entrée, sorties éventuellement liées (KIP-20).
 */
export async function covenantTx({ v2, inputs, outputs, lockTime = 0n }: {
  v2: boolean;
  inputs: readonly CovenantInput[];
  outputs: readonly CovenantOutput[];
  lockTime?: bigint;
}): Promise<Transaction> {
  const k = await loadKaspa();
  const spkOf = (o: CovenantOutput): ScriptPublicKey => (o.spk !== undefined ? o.spk : k.payToAddressScript(o.address));
  if (!v2 && outputs.some((o) => o.covenant)) throw new Error('Une transaction version 0 ne peut pas porter de Covenant ID.');
  return new k.Transaction({
    version: v2 ? 1 : 0,
    inputs: inputs.map((x): ITransactionInput => ({
      previousOutpoint: x.entry.outpoint,
      signatureScript: x.sigScript,
      sequence: x.sequence ?? 0n,
      sigOpCount: v2 ? 0 : 1,
      ...(v2 ? { computeBudget: budgetOf(x) } : {}),
      utxo: x.entry,
    })),
    outputs: outputs.map((o): ITransactionOutput => (v2
      ? new k.TransactionOutput(o.value, spkOf(o), o.covenant ? new k.CovenantBinding(o.covenant.authorizingInput, new k.Hash(o.covenant.covenantId)) : undefined)
      : { value: o.value, scriptPublicKey: spkOf(o) })),
    lockTime,
    subnetworkId: '0000000000000000000000000000000000000000',
    gas: 0n,
    payload: '',
  });
}

function budgetOf(x: CovenantInput): number {
  const b = x.budget;
  if (b === undefined || !Number.isInteger(b) || b < 0 || b > 0xffff) throw new Error('Budget de calcul invalide.');
  return b;
}

/** Transaction du SDK ou objet qui expose sa forme sérialisée (`serializeToObject`). */
const isSerializable = (tx: unknown): tx is { serializeToObject(): unknown } => typeof prop(tx, 'serializeToObject') === 'function';

/**
 * Masse servant aux frais minimaux du nœud : maximum normalisé des masses « non contextuelles », formule exacte de
 * rusty-kaspa (kaspa-consensus-core 2.1.0, mass/mod.rs : calc_non_contextual_masses, NonContextualMasses::normalized_max) :
 *   calcul     = taille sérialisée estimée × 1 + octets des scripts publics de sortie (version comprise) × 10
 *                + 100 g par unité de compute_budget (v1) | 1 000 g par sig op (v0) ;
 *   transitoire = taille × 4, normalisée par limite de calcul / limite transitoire d'un bloc (500 000 / 1 000 000).
 * Le nœud refuse en dessous (« required amount … for compute mass » / « … for normalized transient mass »). On ne
 * prend pas `calculateTransactionMass` du SDK en v1 : il renvoie le maximum avec la masse de stockage (KIP-9), qui
 * compte 4 × plus pour une petite UTXO liée à un Covenant ID (pluralité 2 : 63 + 35 + 32 octets > 100).
 *
 * `tx` : transaction du SDK, ou objet au format sérialisé (ISerializableTransaction, sorties éventuellement `covenant`).
 */
export function computeMass(tx: unknown): bigint {
  const o = isSerializable(tx) ? tx.serializeToObject() : tx;
  const v1 = Number(prop(o, 'version')) >= 1;
  const hexLen = (h: unknown): number => String(h ?? '').length / 2;
  const spkLen = (spk: unknown): number => hexLen(typeof spk === 'string' ? spk.slice(4) : prop(spk, 'script'));
  let size = 2 + 8 + 8 + 8 + 20 + 8 + 32 + 8 + hexLen(prop(o, 'payload'));
  let spkMass = 0;
  let scriptMass = 0;
  for (const i of arrayOf(prop(o, 'inputs'), 'entrées de la transaction')) {
    size += 32 + 4 + 8 + hexLen(prop(i, 'signatureScript')) + 8 + (v1 ? 2 : 0);
    scriptMass += v1 ? Number(prop(i, 'computeBudget')) * Number(GRAMS_PER_BUDGET) : Number(prop(i, 'sigOpCount')) * 1000;
  }
  for (const out of arrayOf(prop(o, 'outputs'), 'sorties de la transaction')) {
    const len = spkLen(prop(out, 'scriptPublicKey'));
    size += 8 + 2 + 8 + len + (prop(out, 'covenant') ? 2 + 32 : 0);
    spkMass += (2 + len) * 10;
  }
  const compute = size + spkMass + scriptMass;
  const transient = Math.ceil(size * TRANSIENT_BYTE_TO_MASS_FACTOR * TRANSIENT_COFACTOR);
  return BigInt(Math.max(compute, transient));
}
const TRANSIENT_BYTE_TO_MASS_FACTOR = 4;
const TRANSIENT_COFACTOR = 500_000 / 1_000_000; // BlockMassLimits : compute / transient

/**
 * Masse servant au calcul des frais. Version 0 : `calculateTransactionMass` du SDK, comme toujours pour les contrats
 * version 1. Version 1 (Covenant ID) : masse de calcul exacte, budget compris (voir computeMass).
 * `inputs` n'est pas utilisé (conservé pour les appelants).
 */
export async function txMass(networkId: string, tx: Transaction, inputs: unknown, v2: boolean): Promise<bigint> {
  if (v2) return computeMass(tx);
  const { calculateTransactionMass } = await loadKaspa();
  return calculateTransactionMass(networkId, tx);
}

/**
 * Frais d'une dépense de covenant : point fixe masse → frais (les sorties dépendent des frais).
 * `build` construit la transaction pour des frais donnés.
 */
export async function estimateCovenantFee({ networkId, inputs, v2, feeRate, build }: {
  networkId: string;
  inputs: unknown;
  v2: boolean;
  feeRate: number;
  build: (fee: bigint) => Promise<Transaction>;
}): Promise<bigint> {
  let fee = 0n;
  for (let k = 0; k < 5; k++) {
    const tx = await build(fee);
    const mass = await txMass(networkId, tx, inputs, v2);
    tx.free?.();
    const next = BigInt(Math.ceil(Number(mass) * feeRate));
    if (next <= fee) break;
    fee = next;
  }
  return fee;
}

/**
 * Liaison d'une continuation : la sortie hérite du Covenant ID de l'entrée qui l'autorise.
 * Une UTXO sans Covenant ID (dépôt externe) donne une continuation sans liaison : le contrat l'exige.
 */
export function continuationOf(entry: unknown, inputIndex: number): CovenantLink | undefined {
  const id = covenantIdOf(entry);
  return id ? { authorizingInput: inputIndex, covenantId: id } : undefined;
}

/** Paramètres de la genèse : montant exact, ou tout le solde des UTXO (max, montant ignoré). */
export type GenesisParams = {
  entries: readonly UtxoEntry[];
  to: string;
  change: string;
  feeRate: number;
  networkId: string;
} & ({ max: true; amount?: bigint | null } | { max: false; amount: bigint });

/** Transaction genesis construite (non signée) et son Covenant ID. */
export interface Genesis {
  tx: Transaction;
  inputs: UtxoEntry[];
  fee: bigint;
  received: bigint;
  hasChange: boolean;
  covenantId: string;
}

/**
 * Transaction « genesis » : finance un covenant depuis les UTXO P2PK du wallet et crée son Covenant ID.
 * Sortie 0 = le covenant, liée à l'entrée 0 ; sortie 1 = rendu de monnaie éventuel (sans liaison).
 * Renvoie null si aucune sélection d'UTXO ne convient.
 */
export async function buildGenesis(p: GenesisParams): Promise<Genesis | null> {
  const { entries, to, change, feeRate, networkId } = p;
  const k = await loadKaspa();
  const maxMass = k.maximumStandardTransactionMass ? BigInt(k.maximumStandardTransactionMass()) : 100_000n;
  // P2PK Schnorr : script de signature = OP_DATA_65 || signature (64 o) || sighash (1 o). Pour estimer la masse, on
  // utilise un script de même taille ; la vraie signature est posée par signTransaction.
  const PLACEHOLDER = `41${'00'.repeat(65)}`;
  const mk = (sel: readonly UtxoEntry[], fee: bigint, estimate = false): { tx: Transaction; value: bigint; rest: bigint } => {
    const total = sel.reduce((s, e) => s + BigInt(e.amount), 0n);
    const value = p.max ? total - fee : p.amount;
    const rest = total - value - fee;
    const outputs = [new k.TransactionOutput(value, k.payToAddressScript(to))];
    if (rest > 0n) outputs.push(new k.TransactionOutput(rest, k.payToAddressScript(change)));
    const tx = new k.Transaction({
      version: 1,
      inputs: sel.map((e): ITransactionInput => ({ previousOutpoint: e.outpoint, signatureScript: estimate ? PLACEHOLDER : '', sequence: 0n, sigOpCount: 0, computeBudget: P2PK_BUDGET, utxo: e })),
      outputs,
      lockTime: 0n,
      subnetworkId: '0000000000000000000000000000000000000000',
      gas: 0n,
      payload: '',
    });
    tx.populateGenesisCovenants([{ authorizingInput: 0, outputs: [0] }]);
    return { tx, value, rest };
  };

  // Frais d'une sélection (point fixe masse → frais), ou null si elle ne convient pas.
  const feeOf = async (sel: readonly UtxoEntry[]): Promise<bigint | null> => {
    const total = sel.reduce((s, e) => s + BigInt(e.amount), 0n);
    if (!p.max && total < p.amount) return null;
    let fee = 0n;
    for (let i = 0; i < 6; i++) {
      if (p.max ? total <= fee : total < p.amount + fee) return null;
      const { tx } = mk(sel, fee, true);
      let mass: bigint;
      let full: bigint;
      try { mass = computeMass(tx); full = k.calculateTransactionMass(networkId, tx); } finally { tx.free?.(); }
      // Masse de calcul sous la limite standard ; masse de stockage (KIP-9, incluse dans `full`) sous la limite
      // d'un bloc : un rendu minuscule la ferait exploser.
      if (mass > maxMass || full > MAX_BLOCK_STORAGE_MASS) return null;
      const next = BigInt(Math.ceil(Number(mass) * feeRate));
      if (next <= fee) return fee;
      fee = next;
    }
    return null;
  };

  // Plus grosses UTXO d'abord : on part de la plus petite sélection qui couvre le montant, puis on essaie quelques
  // entrées de plus (un rendu plus gros réduit la masse de stockage) et on garde les frais les plus bas.
  const limit = Math.min(entries.length, MAX_GENESIS_INPUTS);
  let best: { sel: UtxoEntry[]; fee: bigint } | null = null;
  let firstOk: number | null = null;
  for (let n = p.max ? limit : 1; n <= limit; n++) {
    if (firstOk !== null && n > firstOk + 4) break;
    const sel = entries.slice(0, n);
    const fee = await feeOf(sel);
    if (fee === null) continue;
    if (firstOk === null) firstOk = n;
    if (!best || fee < best.fee) best = { sel, fee };
  }
  if (!best) return null;

  const { tx, value, rest } = mk(best.sel, best.fee);
  const first = best.sel[0];
  const out0 = tx.outputs[0];
  const covenantId = String(out0.covenant?.covenantId ?? '').toLowerCase();
  const expected = String(k.covenantId(first.outpoint, [{ index: 0, output: out0 }])).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(covenantId) || covenantId !== expected) {
    tx.free?.();
    throw new Error('KIP-20 : Covenant ID de la genèse incohérent. Opération bloquée.');
  }
  return { tx, inputs: best.sel, fee: best.fee, received: value, hasChange: rest > 0n, covenantId };
}
