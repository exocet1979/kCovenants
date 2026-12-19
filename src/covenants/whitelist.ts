// Liste blanche : contrat Silverscript `whitelist.sil`, compilé dans le navigateur par le compilateur officiel
// (WASM), payé en P2SH. Voir whitelist.sil pour les règles exactes.
//
//   dépôt (envoi normal vers l'adresse du contrat)
//   → pay     (clé owner)    : uniquement vers 1 à 3 destinations fixées à la création, le rendu revient au contrat,
//                              frais plafonnés à maxFee par transaction
//   ↘ recover (clé recovery) : tout, vers n'importe quelle adresse, à tout moment
//
// Version 2 (whitelist.cid.sil, nouveaux contrats) : chaque dépôt fait par l'app crée un Covenant ID (KIP-20) ; le
// rendu d'un paiement garde le Covenant ID de la première entrée, qui ne peut jamais partir vers une destination.
// La version 1 reste celle des contrats existants.

import source from './whitelist.sil?raw';
import sourceCid from './whitelist.cid.sil?raw';
import { versionOf, LATEST_VERSION, CID_VERSION, covenantTx, estimateCovenantFee, continuationOf } from './kip20.ts';
import { loadKaspa } from '../node/kaspa.ts';
import { compileProgram, entrySigScript, placeholderSigScript, programAbi, checkImportedAbi, sourceVersion } from './program.ts';
import { CONTRACT_SPECS } from './specs.ts';
import { withKeys } from '../wallet/wallet.ts';
import { SendError, validateRecipient } from '../wallet/send.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import { ownerPubkeyHex, OWNER } from './timelock.ts';
import { pubkeyFromAddress, rawSignature, COMPILER } from './vault.ts';
import type { VaultRole } from './vault.ts';
import type { TimeLockWallet } from './timelock.ts';
import type { ContractVersion, CovenantOutput, UtxoEntry } from './kip20.ts';
import type { CompiledProgram, CtorArg } from './program.ts';
import { rpcOf } from '../wallet/send.ts';
import type { SendConnection } from '../wallet/send.ts';
import type { AddressBook } from '../wallet/addresses.ts';
import type { RpcClient, Transaction } from '../../vendor/kaspa/kaspa.js';
import { errorMessage, isArray, parseJson, prop } from '../util/json.ts';

// Fins de ligne normalisées : le source est identique quel que soit le poste de build (Git convertit CRLF/LF).
export const WHITELIST_SOURCES = Object.freeze({ 1: source.replace(/\r\n/g, '\n'), 2: sourceCid.replace(/\r\n/g, '\n') });
export const WHITELIST_SOURCE = WHITELIST_SOURCES[LATEST_VERSION];
export const sourceOf = (v: unknown): string => WHITELIST_SOURCES[versionOf(v)];
export const SPEC = CONTRACT_SPECS.whitelist;
export const CONTRACT = SPEC.contract;
export const MAX_DESTINATIONS = 3;
// Plafond de frais par transaction, inscrit dans le contrat. Le minimum est de 100 sompi/gramme sur tous les réseaux
// (rusty-kaspa v2.1.0, DEFAULT_MINIMUM_RELAY_TRANSACTION_FEE) et la masse de stockage KIP-9 d'une sortie de 0,2 KAS
// dépasse 50 000 grammes : avec un plafond de 0,05 KAS, de petits paiements seraient impossibles.
export const maxFeeFor = (_networkId: string): bigint => 50_000_000n;
export const MIN_AMOUNT = 20_000_000n;  // 0,2 KAS : sortie minimale (au-dessous, la masse de stockage KIP-9 explose)
export const PAY_MAX_INPUTS = 8;        // bornes du contrat (MAX_INPUTS / MAX_OUTPUTS)
export const RECOVER_MAX_INPUTS = 40;

/** Destination autorisée : adresse affichée, scriptPubKey compilé dans le contrat, libellé local. */
export interface AllowedDestination {
  readonly address: string;
  /** scriptPubKey complet (version u16 + script), hex. */
  readonly spk: string;
  readonly label: string;
}

/** Paramètres d'une liste blanche (racines immuables du contrat, plus les libellés locaux). */
export interface WhitelistParams {
  readonly ownerPubkey: string;
  readonly recoveryPubkey: string;
  /** 1 à MAX_DESTINATIONS destinations. */
  readonly allowed: readonly AllowedDestination[];
  /** Plafond de frais par transaction (sompi). */
  readonly maxFee: string | bigint;
}

/** Liste blanche enregistrée : paramètres, adresse, version du contrat. */
export interface WhitelistRef extends WhitelistParams {
  readonly address: string;
  readonly version?: number;
}

/** Entrée du contrat appelée par une dépense. */
export type WhitelistEntryName = 'pay' | 'recover';

const hexToBytes = (h: string): number[] => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b: ArrayLike<number>): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sumOf = (l: readonly UtxoEntry[]): bigint => l.reduce((s, e) => s + BigInt(e.amount), 0n);
const outpointKey = (e: UtxoEntry): string => `${e.outpoint.transactionId}:${String(e.outpoint.index).padStart(10, '0')}`;
const byValue = (a: UtxoEntry, b: UtxoEntry): number => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : outpointKey(a) < outpointKey(b) ? -1 : 1);

/**
 * scriptPubKey complet d'une adresse, tel que le lit OpTxOutputSpk : 2 octets de version (0) + script.
 * Seules les adresses de version 0 (P2PK Schnorr, P2PK ECDSA, P2SH) sont acceptées.
 */
export async function spkHexOfAddress(address: unknown, networkId: string): Promise<string> {
  const addr = await validateRecipient(address, networkId);
  const { payToAddressScript } = await loadKaspa();
  const spk = payToAddressScript(addr);
  if (Number(spk.version) !== 0) throw new SendError('Type d’adresse non pris en charge.', 'dest');
  const script = typeof spk.script === 'string' ? spk.script : bytesToHex(spk.script);
  return `0000${script.toLowerCase()}`;
}

function checkParams(p: WhitelistParams, networkId: string): void {
  if (!/^[0-9a-f]{64}$/.test(p.ownerPubkey) || !/^[0-9a-f]{64}$/.test(p.recoveryPubkey)) throw new Error('Clés publiques invalides.');
  if (p.ownerPubkey === p.recoveryPubkey) throw new SendError('La clé de récupération doit être différente de la clé du wallet.', 'recovery');
  if (!isArray(p.allowed) || p.allowed.length < 1 || p.allowed.length > MAX_DESTINATIONS) {
    throw new SendError(`Indiquez de 1 à ${MAX_DESTINATIONS} destinations autorisées.`, 'dest');
  }
  for (const d of p.allowed) if (!/^0000[0-9a-f]{60,80}$/.test(d.spk)) throw new SendError('Destination invalide.', 'dest');
  if (new Set(p.allowed.map((d) => d.spk)).size !== p.allowed.length) throw new SendError('Une destination est en double.', 'dest');
  if (BigInt(p.maxFee) !== maxFeeFor(networkId)) throw new SendError('Plafond de frais inattendu pour ce réseau.');
}

const paramsOf = (v: WhitelistParams): WhitelistParams => ({ ownerPubkey: v.ownerPubkey, recoveryPubkey: v.recoveryPubkey, allowed: v.allowed, maxFee: v.maxFee });

/** Compile le contrat et calcule son adresse P2SH. Les emplacements inutilisés reprennent la première destination. */
export async function buildWhitelist(p: WhitelistParams, networkId: string, version: ContractVersion = LATEST_VERSION): Promise<CompiledProgram> {
  checkParams(p, networkId);
  const slot = (i: number): number[] => hexToBytes((p.allowed[i] ?? p.allowed[0]).spk);
  const args: CtorArg[] = [
    { kind: 'bytes', value: hexToBytes(p.ownerPubkey) },
    { kind: 'bytes', value: hexToBytes(p.recoveryPubkey) },
    { kind: 'bytes', value: slot(0) },
    { kind: 'bytes', value: slot(1) },
    { kind: 'bytes', value: slot(2) },
    { kind: 'int', value: Number(p.maxFee) },
  ];
  // Programme vérifié KCC-1, autorités vérifiées KCC-2, enveloppe P2SH contrôlée (program.js).
  return compileProgram(SPEC, WHITELIST_SOURCES[version], args, networkId);
}

const cleanLabel = (x: unknown): string => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);

/** `destinations` : [{ address, label }] — le libellé reste local (il n'entre pas dans le contrat). */
export async function newWhitelistParams(wallet: TimeLockWallet, { recoveryAddress, destinations }: { recoveryAddress: unknown; destinations: Iterable<unknown> }, networkId: string): Promise<WhitelistParams> {
  const allowed: AllowedDestination[] = [];
  for (const d of destinations) {
    const address = String(prop(d, 'address') ?? '').trim();
    if (!address) continue;
    allowed.push({ address: await validateRecipient(address, networkId), spk: await spkHexOfAddress(address, networkId), label: cleanLabel(prop(d, 'label')) });
  }
  const p = {
    ownerPubkey: await ownerPubkeyHex(wallet),
    recoveryPubkey: await pubkeyFromAddress(recoveryAddress, networkId),
    allowed,
    maxFee: String(maxFeeFor(networkId)),
  };
  checkParams(p, networkId);
  return p;
}

/** Fiche d'une liste blanche enregistrée localement (données publiques uniquement). */
export interface WhitelistRecord extends WhitelistRef {
  readonly kind: string;
  readonly maxFee: string;
  readonly version: number;
  readonly createdAt: number;
}

/** Fiche enregistrée localement, complétée par `extra`. */
export function whitelistRecord(p: WhitelistParams, built: Pick<CompiledProgram, 'address'>): WhitelistRecord;
export function whitelistRecord<X extends object>(p: WhitelistParams, built: Pick<CompiledProgram, 'address'>, extra: X): WhitelistRecord & X;
export function whitelistRecord(p: WhitelistParams, built: Pick<CompiledProgram, 'address'>, extra?: object): WhitelistRecord {
  return {
    kind: 'whitelist',
    address: built.address,
    ownerPubkey: p.ownerPubkey,
    recoveryPubkey: p.recoveryPubkey,
    allowed: p.allowed.map((d) => ({ address: d.address, spk: d.spk, label: cleanLabel(d.label) })),
    maxFee: String(p.maxFee),
    version: LATEST_VERSION,
    createdAt: Date.now(),
    ...(extra ?? {}),
  };
}

export async function verifiedBuild(v: WhitelistRef, networkId: string): Promise<CompiledProgram> {
  const built = await buildWhitelist(paramsOf(v), networkId, versionOf(v));
  if (built.address !== v.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  // Les adresses affichées doivent correspondre aux scriptPubKey compilés.
  for (const d of v.allowed) {
    if ((await spkHexOfAddress(d.address, networkId)) !== d.spk) throw new SendError('Destination enregistrée incohérente. Opération bloquée.');
  }
  return built;
}

export async function roleOf(wallet: TimeLockWallet, v: WhitelistParams): Promise<VaultRole | null> {
  const me = await ownerPubkeyHex(wallet);
  return me === v.ownerPubkey ? 'owner' : me === v.recoveryPubkey ? 'recovery' : null;
}

/** État d'une liste blanche lu sur le nœud : UTXO (les plus grosses d'abord), total, montant payable en une fois. */
export interface WhitelistState {
  entries: UtxoEntry[];
  total: bigint;
  /** Total des PAY_MAX_INPUTS plus grosses UTXO. */
  payable: bigint;
}

export async function whitelistState(rpc: Pick<RpcClient, 'getUtxosByAddresses'>, v: Pick<WhitelistRef, 'address'>): Promise<WhitelistState> {
  const { entries } = await rpc.getUtxosByAddresses([v.address]);
  const sorted = [...entries].sort(byValue);
  const payable = sorted.slice(0, PAY_MAX_INPUTS);
  return { entries: sorted, total: sumOf(sorted), payable: sumOf(payable) };
}

/** Dépense d'une UTXO du contrat : artefact et entrée du contrat appelée. */
interface Spend {
  entry: UtxoEntry;
  artifact: string;
  entryName: WhitelistEntryName;
}

/** Dépense avec son script de signature (réel, ou gabarit pour l'estimation). */
interface SignedSpend extends Spend {
  sigScript: string;
  /** Budget de calcul (posé à l'estimation ; buildTx le recalcule depuis entryName). */
  budget?: number;
}

// --- Transactions --------------------------------------------------------------------

/**
 * Version 1 du contrat : transaction version 0 historique. Version 2 : transaction version 1, budget de calcul par
 * entrée et continuations liées au Covenant ID de leur entrée (kip20.js) ; les liaisons sont retirées en version 1.
 */
async function buildTx(ins: readonly SignedSpend[], outs: readonly CovenantOutput[], v2: boolean): Promise<Transaction> {
  return covenantTx({
    v2,
    inputs: ins.map((x) => ({ ...x, budget: SPEC.budget[x.entryName] })),
    outputs: v2 ? outs : outs.map(({ covenant, ...o }) => o),
  });
}

const sigScriptFor = (artifact: string, entryName: WhitelistEntryName, sigBytes: ArrayLike<number>): Promise<string> => entrySigScript(SPEC, artifact, entryName, sigBytes);
const placeholder = (artifact: string, entryName: WhitelistEntryName): Promise<string> => placeholderSigScript(SPEC, artifact, entryName);

async function estimate(networkId: string, ins: readonly Spend[], outputsFor: (fee: bigint) => CovenantOutput[], feeRate: number, v2: boolean): Promise<bigint> {
  const withPh: SignedSpend[] = [];
  for (const x of ins) withPh.push({ ...x, sigScript: await placeholder(x.artifact, x.entryName), budget: SPEC.budget[x.entryName] });
  return estimateCovenantFee({ networkId, inputs: withPh, v2, feeRate, build: (f) => buildTx(withPh, outputsFor(f), v2) });
}

/**
 * Sorties d'un paiement : destination autorisée, puis rendu vers le contrat s'il y en a.
 * Version 2 : le rendu garde le Covenant ID de la première entrée (`first`).
 */
function payOutputs(total: bigint, amount: bigint, fee: bigint, v: Pick<WhitelistRef, 'address'>, destination: string, foldChange: boolean, first: UtxoEntry): CovenantOutput[] {
  const outs: CovenantOutput[] = [{ value: amount, address: destination }];
  const change = total - amount - fee;
  if (change > 0n && !foldChange) outs.push({ value: change, address: v.address, covenant: continuationOf(first, 0) });
  return outs;
}

/** Paiement préparé (non signé). */
export interface PayPlan<V extends WhitelistRef = WhitelistRef> {
  op: 'pay';
  wl: V;
  networkId: string;
  entries: UtxoEntry[];
  total: bigint;
  /** Montant reçu par la destination. */
  amount: bigint;
  fee: bigint;
  /** Rendu renvoyé au contrat. */
  change: bigint;
  /** Rendu trop petit replié dans les frais (paiement d'un montant exact). */
  fold?: boolean;
  destination: string;
  skipped: number;
}

/** Récupération préparée (non signée). */
export interface RecoverPlan<V extends WhitelistRef = WhitelistRef> {
  op: 'recover';
  wl: V;
  networkId: string;
  entries: UtxoEntry[];
  total: bigint;
  amount: bigint;
  fee: bigint;
  destination: string;
  skipped: number;
}

export type WhitelistPlan<V extends WhitelistRef = WhitelistRef> = PayPlan<V> | RecoverPlan<V>;

/** Paiement : montant exact reçu par la destination, ou `max: true` (tout envoyer, montant ignoré). */
type PayArgs<V extends WhitelistRef> = {
  connection: SendConnection;
  wl: V;
  networkId: string;
  feeRate: number;
  destination: string;
} & ({ max: true; amount?: bigint | null } | { max?: boolean; amount: bigint });

/**
 * Plan d'un paiement vers une destination autorisée. `amount` = montant reçu par la destination
 * (frais en plus), ou `max: true` pour tout envoyer (frais déduits).
 */
export async function planPay<V extends WhitelistRef>(args: PayArgs<V>): Promise<PayPlan<V>> {
  const { connection, wl, networkId, feeRate, destination } = args;
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const dest = wl.allowed.find((d) => d.address === destination);
  if (!dest) throw new SendError('Cette destination n’est pas dans la liste blanche.', 'dest');
  const built = await verifiedBuild(wl, networkId);
  const v2 = versionOf(wl) === CID_VERSION;
  const st = await whitelistState(rpcOf(connection), wl);
  if (!st.entries.length) throw new SendError('Aucun fonds sur cette liste blanche.', 'empty');
  const pool = st.entries.slice(0, PAY_MAX_INPUTS);
  const unit = unitFor(networkId);
  const maxFee = BigInt(wl.maxFee);

  if (args.max) {
    const ins = pool.map((entry): Spend => ({ entry, artifact: built.artifact, entryName: 'pay' }));
    const total = sumOf(pool);
    const fee = await estimate(networkId, ins, (f) => [{ value: total - f, address: destination }], feeRate, v2);
    if (fee > maxFee) throw new SendError(`Frais estimés (${formatKas(fee)} ${unit}) au-delà du plafond du contrat (${formatKas(maxFee)} ${unit}).`);
    if (total - fee < MIN_AMOUNT) throw new SendError('Montant trop petit une fois les frais déduits (0,2 KAS minimum).', 'amount');
    return { op: 'pay', wl, networkId, entries: pool, total, amount: total - fee, fee, change: 0n, destination, skipped: st.entries.length - pool.length };
  }

  const amt = BigInt(args.amount);
  if (amt < MIN_AMOUNT) throw new SendError('Montant minimum : 0,2 KAS.', 'amount');
  let smallChange = false;
  for (let n = 1; n <= pool.length; n++) {
    const sel = pool.slice(0, n);
    const total = sumOf(sel);
    if (total < amt) continue;
    const ins = sel.map((entry): Spend => ({ entry, artifact: built.artifact, entryName: 'pay' }));
    let fee = await estimate(networkId, ins, (f) => payOutputs(total, amt, f, wl, destination, false, sel[0]), feeRate, v2);
    if (total < amt + fee) continue;
    let change = total - amt - fee;
    let fold = false;
    if (change > 0n && change < MIN_AMOUNT) {
      // Rendu trop petit pour être une sortie : il part en frais si le plafond le permet, sinon on ajoute une entrée.
      const feeNoChange = await estimate(networkId, ins, (f) => payOutputs(total, amt, f, wl, destination, true, sel[0]), feeRate, v2);
      if (total - amt <= maxFee && total - amt >= feeNoChange) { fold = true; fee = total - amt; change = 0n; } else { smallChange = true; continue; }
    }
    if (fee > maxFee) throw new SendError(`Frais estimés (${formatKas(fee)} ${unit}) au-delà du plafond du contrat (${formatKas(maxFee)} ${unit}).`);
    return { op: 'pay', wl, networkId, entries: sel, total, amount: amt, fee, change, fold, destination, skipped: 0 };
  }
  const max8 = sumOf(pool);
  if (smallChange) {
    throw new SendError(`Le rendu qui reviendrait au contrat serait trop petit (moins de 0,2 ${unit} après frais). `
      + 'Envoyez un peu moins, ou utilisez « Tout envoyer ».', 'amount');
  }
  throw new SendError(`Fonds insuffisants : au plus ${formatKas(max8)} ${unit} par paiement (8 dépôts au maximum), frais en plus.`, 'amount');
}

export async function planRecover<V extends WhitelistRef>({ connection, wl, networkId, feeRate, destination }: {
  connection: SendConnection;
  wl: V;
  networkId: string;
  feeRate: number;
  destination: string;
}): Promise<RecoverPlan<V>> {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(wl, networkId);
  const v2 = versionOf(wl) === CID_VERSION;
  const st = await whitelistState(rpcOf(connection), wl);
  const entries = st.entries.slice(0, RECOVER_MAX_INPUTS);
  if (!entries.length) throw new SendError('Aucun fonds sur cette liste blanche.', 'empty');
  const total = sumOf(entries);
  const ins = entries.map((entry): Spend => ({ entry, artifact: built.artifact, entryName: 'recover' }));
  const fee = await estimate(networkId, ins, (f) => [{ value: total - f, address: destination }], feeRate, v2);
  if (total - fee < MIN_AMOUNT) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return { op: 'recover', wl, networkId, entries, total, amount: total - fee, fee, destination, skipped: st.entries.length - entries.length };
}

/** Reconstruit la transaction à partir des UTXO ACTUELS (mêmes outpoints exigés), signe avec `signer`, diffuse. */
export async function executePlan({ connection, plan, signer }: {
  connection: SendConnection;
  plan: WhitelistPlan;
  signer: (tx: Transaction, inputIndex: number) => ArrayLike<number> | Promise<ArrayLike<number>>;
}): Promise<{ txid: string }> {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const { wl, networkId } = plan;
  const built = await verifiedBuild(wl, networkId);
  const v2 = versionOf(wl) === CID_VERSION;
  const st = await whitelistState(rpcOf(connection), wl);
  const live = new Map(st.entries.map((e) => [outpointKey(e), e]));
  const found = plan.entries.map((e) => live.get(outpointKey(e)));
  const entries = found.filter((e): e is UtxoEntry => e !== undefined);
  if (entries.length !== found.length || sumOf(entries) !== plan.total) throw new SendError('Les fonds de la liste blanche ont changé depuis le récapitulatif.', 'changed');
  const entryName: WhitelistEntryName = plan.op === 'pay' ? 'pay' : 'recover';
  if (plan.op === 'pay' && !wl.allowed.some((d) => d.address === plan.destination)) throw new SendError('Destination non autorisée.');
  const spends = entries.map((entry): Spend => ({ entry, artifact: built.artifact, entryName }));
  const outs: CovenantOutput[] = plan.op === 'pay'
    ? payOutputs(plan.total, plan.amount, plan.fee, wl, plan.destination, plan.fold || plan.change === 0n, entries[0])
    : [{ value: plan.amount, address: plan.destination }];

  const ins: SignedSpend[] = [];
  for (const x of spends) ins.push({ ...x, sigScript: await placeholder(x.artifact, x.entryName) });
  const unsigned = await buildTx(ins, outs, v2);
  let signed: Transaction | undefined;
  try {
    for (let i = 0; i < ins.length; i++) {
      const sig = await signer(unsigned, i);
      if (sig.length !== 65) throw new Error(`Signature de taille inattendue (${sig.length} octets).`);
      ins[i].sigScript = await sigScriptFor(ins[i].artifact, ins[i].entryName, sig);
    }
    signed = await buildTx(ins, outs, v2);
    const { transactionId } = await rpcOf(connection).submitTransaction({ transaction: signed, allowOrphan: false });
    return { txid: String(transactionId) };
  } catch (err) {
    throw new SendError(`Le nœud a refusé la transaction : ${errorMessage(err)}`, 'submit');
  } finally {
    unsigned.free?.();
    signed?.free?.();
  }
}

export async function executeWithWallet({ connection, plan, wallet, book, password, role }: {
  connection: SendConnection;
  plan: WhitelistPlan;
  wallet: TimeLockWallet;
  book: Pick<AddressBook, 'cache'>;
  password: string;
  role: VaultRole | null;
}): Promise<{ txid: string }> {
  const expected = role === 'recovery' ? plan.wl.recoveryPubkey : plan.wl.ownerPubkey;
  if ((await ownerPubkeyHex(wallet)) !== expected) throw new SendError('Ce wallet ne détient pas la clé requise pour cette opération.');
  if (plan.op === 'recover' ? role !== 'recovery' : role !== 'owner') throw new SendError('Opération non autorisée pour ce rôle.');
  const { createInputSignature } = await loadKaspa();
  const ownerEntry = { ...OWNER, address: book.cache.receive[OWNER.index] };
  return withKeys(password, { networkId: plan.networkId, entries: [ownerEntry] }, ([key]) => executePlan({
    connection, plan, signer: (tx, i) => rawSignature(createInputSignature(tx, i, key)),
  }));
}

// --- Sauvegarde / import -----------------------------------------------------------------

export async function backupJson(v: WhitelistRef, networkId: string): Promise<string> {
  const built = await verifiedBuild(v, networkId);
  return JSON.stringify({
    kind: 'kcovenants.whitelist.v1',
    network: networkId,
    contract: CONTRACT,
    address: v.address,
    owner: { path: "m/44'/111111'/0'/0/0", pubkey: v.ownerPubkey },
    recovery: { path: "m/44'/111111'/0'/0/0 (wallet de récupération)", pubkey: v.recoveryPubkey },
    allowed: v.allowed.map((d) => ({ address: d.address, spk: d.spk, label: cleanLabel(d.label) })),
    maxFee: String(v.maxFee),
    contractVersion: versionOf(v),
    source: sourceOf(v),
    compiler: COMPILER,
    abi: programAbi(SPEC, [built], versionOf(v)),
  }, null, 2);
}

export async function importBackup(text: string, networkId: string) {
  // Fichier fourni par l'utilisateur : donnée non fiable, chaque champ est vérifié ou recalculé.
  let j: unknown;
  try { j = parseJson(text); } catch { throw new SendError('Fichier illisible (JSON attendu).'); }
  if (prop(j, 'kind') !== 'kcovenants.whitelist.v1') throw new SendError('Ce fichier n’est pas une sauvegarde de liste blanche kCovenants.');
  if (prop(j, 'network') !== networkId) throw new SendError(`Sauvegarde pour le réseau « ${String(prop(j, 'network'))} », alors que l’app est sur « ${networkId} ».`);
  const version = sourceVersion(WHITELIST_SOURCES, j);
  const allowed: AllowedDestination[] = [];
  const declared = prop(j, 'allowed');
  for (const d of isArray(declared) ? declared : []) {
    const spk = await spkHexOfAddress(prop(d, 'address'), networkId);
    if (spk !== String(prop(d, 'spk') ?? '').toLowerCase()) throw new SendError('Une destination de la sauvegarde est incohérente. Import refusé.');
    allowed.push({ address: String(prop(d, 'address')).trim(), spk, label: cleanLabel(prop(d, 'label')) });
  }
  const p = {
    ownerPubkey: String(prop(prop(j, 'owner'), 'pubkey') ?? '').toLowerCase(),
    recoveryPubkey: String(prop(prop(j, 'recovery'), 'pubkey') ?? '').toLowerCase(),
    allowed,
    maxFee: String(prop(j, 'maxFee')),
  };
  const built = await buildWhitelist(p, networkId, version);
  if (built.address !== prop(j, 'address')) throw new SendError('L’adresse de la sauvegarde ne correspond pas au contrat recompilé. Import refusé.');
  try { checkImportedAbi(prop(j, 'abi'), programAbi(SPEC, [built], version)); } catch (err) { throw new SendError(String(prop(err, 'message'))); }
  return whitelistRecord(p, built, { imported: true, version });
}

// Exposé uniquement pour les tests de transitions interdites.
export const _internals = { buildTx, sigScriptFor, placeholder, hexToBytes, bytesToHex };
