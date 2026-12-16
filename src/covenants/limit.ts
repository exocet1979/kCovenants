// Limite de dépense : contrat Silverscript `limit.sil`, compilé dans le navigateur par le compilateur officiel
// (WASM), payé en P2SH. Voir limit.sil pour les règles exactes.
//
// Cycle de vie :
//   dépôt (envoi normal vers l'adresse du contrat)
//   → withdraw (clé owner) : au plus `maxPerPeriod` par période, depuis une UTXO d'au moins `periodDaa` d'âge ;
//                            le reste revient au contrat (nouvelle UTXO, nouvelle période)
//   ↘ recover  (clé recovery) : tout, à tout moment
//
// Chaque UTXO du contrat a son propre plafond : un dépôt supplémentaire est une « enveloppe » séparée.
//
// Version 2 (limit.cid.sil, nouveaux contrats) : chaque dépôt fait par l'app crée un Covenant ID (KIP-20) et le
// reste d'un retrait garde ce Covenant ID ; la version 1 (limit.sil) reste utilisée pour les contrats existants.

import source from './limit.sil?raw';
import sourceCid from './limit.cid.sil?raw';
import { versionOf, LATEST_VERSION, CID_VERSION, covenantTx, estimateCovenantFee, continuationOf } from './kip20.ts';
import { loadKaspa } from '../node/kaspa.ts';
import { compileProgram, entrySigScript, placeholderSigScript, programAbi, checkImportedAbi, sourceVersion } from './program.ts';
import { CONTRACT_SPECS } from './specs.ts';
import { withKeys } from '../wallet/wallet.ts';
import { SendError, parseKasAmount } from '../wallet/send.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import { ownerPubkeyHex, OWNER } from './timelock.ts';
import { pubkeyFromAddress, rawSignature, delayToDaa, MAX_DELAY_DAA, COMPILER, DAA_PER_SECOND, daaToMs } from './vault.ts';
import type { VaultRole } from './vault.ts';
import type { TimeLockWallet } from './timelock.ts';
import type { ContractVersion, CovenantOutput, UtxoEntry } from './kip20.ts';
import type { CompiledProgram, CtorArg } from './program.ts';
import { rpcOf } from '../wallet/send.ts';
import type { SendConnection } from '../wallet/send.ts';
import type { AddressBook } from '../wallet/addresses.ts';
import type { RpcClient, Transaction } from '../../vendor/kaspa/kaspa.js';
import { errorMessage, parseJson, prop } from '../util/json.ts';

// Fins de ligne normalisées : le source est identique quel que soit le poste de build (Git convertit CRLF/LF).
export const LIMIT_SOURCES = Object.freeze({ 1: source.replace(/\r\n/g, '\n'), 2: sourceCid.replace(/\r\n/g, '\n') });
export const LIMIT_SOURCE = LIMIT_SOURCES[LATEST_VERSION];
export const sourceOf = (v: unknown): string => LIMIT_SOURCES[versionOf(v)];
export const SPEC = CONTRACT_SPECS.limit;
export const CONTRACT = SPEC.contract;
export const MIN_AMOUNT = 20_000_000n;   // 0,2 KAS : sortie minimale (au-dessous, la masse de stockage KIP-9 explose)
/**
 * Plafond minimum à la création : 0,25 KAS. Le plafond inclut les frais du retrait, et le destinataire
 * doit recevoir au moins MIN_AMOUNT ; avec un plafond de 0,2 KAS, aucun retrait n'était possible.
 * La marge de 0,05 KAS couvre des frais bien au-dessus du taux habituel. Les limites déjà créées avec
 * un plafond plus bas restent lisibles (checkParams garde MIN_AMOUNT).
 */
export const MIN_MAX_PER_PERIOD = 25_000_000n;
export const MAX_INPUTS = 40;

/** Paramètres d'une limite de dépense (racines immuables du contrat). */
export interface LimitParams {
  readonly ownerPubkey: string;
  readonly recoveryPubkey: string;
  /** Plafond par période (sompi). */
  readonly maxPerPeriod: string | bigint;
  /** Période, en score DAA d'âge. */
  readonly periodDaa: number;
}

/** Limite enregistrée : paramètres, adresse, version du contrat. */
export interface LimitRef extends LimitParams {
  readonly address: string;
  readonly version?: number;
}

/** Entrée du contrat appelée par une dépense. */
export type LimitEntryName = 'withdraw' | 'recover';

const hexToBytes = (h: string): number[] => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b: ArrayLike<number>): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sumOf = (l: readonly UtxoEntry[]): bigint => l.reduce((s, e) => s + BigInt(e.amount), 0n);

function checkParams(p: LimitParams): void {
  if (!/^[0-9a-f]{64}$/.test(p.ownerPubkey) || !/^[0-9a-f]{64}$/.test(p.recoveryPubkey)) throw new Error('Clés publiques invalides.');
  if (p.ownerPubkey === p.recoveryPubkey) throw new SendError('La clé de récupération doit être différente de la clé du wallet.', 'recovery');
  if (!Number.isSafeInteger(p.periodDaa) || p.periodDaa < 1 || p.periodDaa > MAX_DELAY_DAA) throw new SendError('Période invalide.', 'period');
  const max = BigInt(p.maxPerPeriod);
  if (max < MIN_AMOUNT) throw new SendError('Le plafond doit être d’au moins 0,2 KAS par période.', 'max');
  if (max > BigInt(Number.MAX_SAFE_INTEGER)) throw new SendError('Plafond trop élevé.', 'max');
}

/**
 * Compile le contrat et calcule son adresse P2SH.
 */
export async function buildLimit(p: LimitParams, networkId: string, version: ContractVersion = LATEST_VERSION): Promise<CompiledProgram> {
  checkParams(p);
  const args: CtorArg[] = [
    { kind: 'bytes', value: hexToBytes(p.ownerPubkey) },
    { kind: 'bytes', value: hexToBytes(p.recoveryPubkey) },
    { kind: 'int', value: Number(p.maxPerPeriod) },
    { kind: 'int', value: p.periodDaa },
  ];
  // Programme vérifié KCC-1, autorités vérifiées KCC-2, enveloppe P2SH contrôlée (program.js).
  return compileProgram(SPEC, LIMIT_SOURCES[version], args, networkId);
}

export async function newLimitParams(wallet: TimeLockWallet, { recoveryAddress, maxKas, periodMs }: { recoveryAddress: unknown; maxKas: unknown; periodMs: number }, networkId: string): Promise<LimitParams> {
  const p = {
    ownerPubkey: await ownerPubkeyHex(wallet),
    recoveryPubkey: await pubkeyFromAddress(recoveryAddress, networkId),
    maxPerPeriod: String(parseKasAmount(maxKas)),
    periodDaa: delayToDaa(periodMs),
  };
  checkParams(p);
  if (BigInt(p.maxPerPeriod) < MIN_MAX_PER_PERIOD) {
    throw new SendError('Le plafond doit être d’au moins 0,25 KAS par période : un retrait doit laisser au moins 0,2 KAS au destinataire, frais compris.', 'max');
  }
  return p;
}

/** Fiche d'une limite enregistrée localement (données publiques uniquement). */
export interface LimitRecord extends LimitRef {
  readonly kind: string;
  readonly maxPerPeriod: string;
  readonly version: number;
  readonly createdAt: number;
}

/** Fiche enregistrée localement, complétée par `extra`. */
export function limitRecord(p: LimitParams, built: Pick<CompiledProgram, 'address'>): LimitRecord;
export function limitRecord<X extends object>(p: LimitParams, built: Pick<CompiledProgram, 'address'>, extra: X): LimitRecord & X;
export function limitRecord(p: LimitParams, built: Pick<CompiledProgram, 'address'>, extra?: object): LimitRecord {
  return {
    kind: 'limit',
    address: built.address,
    ownerPubkey: p.ownerPubkey,
    recoveryPubkey: p.recoveryPubkey,
    maxPerPeriod: String(p.maxPerPeriod),
    periodDaa: p.periodDaa,
    version: LATEST_VERSION,
    createdAt: Date.now(),
    ...(extra ?? {}),
  };
}

const paramsOf = (v: LimitParams): LimitParams => ({ ownerPubkey: v.ownerPubkey, recoveryPubkey: v.recoveryPubkey, maxPerPeriod: v.maxPerPeriod, periodDaa: v.periodDaa });

export async function verifiedBuild(v: LimitRef, networkId: string): Promise<CompiledProgram> {
  const built = await buildLimit(paramsOf(v), networkId, versionOf(v));
  if (built.address !== v.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  return built;
}

export async function roleOf(wallet: TimeLockWallet, v: LimitParams): Promise<VaultRole | null> {
  const me = await ownerPubkeyHex(wallet);
  return me === v.ownerPubkey ? 'owner' : me === v.recoveryPubkey ? 'recovery' : null;
}

const outpointKey = (e: UtxoEntry): string => `${e.outpoint.transactionId}:${String(e.outpoint.index).padStart(10, '0')}`;
/** Les plus grosses UTXO d'abord, puis par outpoint : ordre déterministe. */
const byValue = (a: UtxoEntry, b: UtxoEntry): number => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : outpointKey(a) < outpointKey(b) ? -1 : 1);

/**
 * État lu sur le nœud. Le retrait se fait depuis la plus grosse UTXO mûre (âge ≥ période).
 */
export async function limitState(rpc: Pick<RpcClient, 'getUtxosByAddresses' | 'getBlockDagInfo'>, v: Pick<LimitRef, 'address' | 'periodDaa' | 'maxPerPeriod'>): Promise<LimitState> {
  const [{ entries }, dag] = await Promise.all([rpc.getUtxosByAddresses([v.address]), rpc.getBlockDagInfo()]);
  const virtualDaa = BigInt(dag.virtualDaaScore);
  const period = BigInt(v.periodDaa);
  const age = (e: UtxoEntry): bigint => virtualDaa - BigInt(e.blockDaaScore);
  const sorted = [...entries].sort(byValue);
  const mature = sorted.filter((e) => age(e) >= period);
  const ready = mature[0] ?? null;
  const max = BigInt(v.maxPerPeriod);
  const allowance = ready ? (BigInt(ready.amount) < max ? BigInt(ready.amount) : max) : 0n;
  const pending = sorted.filter((e) => age(e) < period);
  const nextInDaa = pending.length ? Number(pending.reduce((m, e) => { const r = period - age(e); return r < m ? r : m; }, period)) : 0;
  return { entries: sorted, total: sumOf(entries), ready, allowance, nextInDaa, virtualDaa };
}

/** État d'une limite lu sur le nœud. */
export interface LimitState {
  /** UTXO du contrat, les plus grosses d'abord. */
  entries: UtxoEntry[];
  total: bigint;
  /** UTXO mûre (âge ≥ période) la plus grosse, d'où se fait le retrait ; null s'il n'y en a pas. */
  ready: UtxoEntry | null;
  /** Montant retirable sur cette période. */
  allowance: bigint;
  /** Score DAA restant avant la prochaine UTXO mûre (0 si aucune en attente). */
  nextInDaa: number;
  virtualDaa: bigint;
}

/** Dépense d'une UTXO du contrat : artefact et entrée du contrat appelée. */
interface Spend {
  entry: UtxoEntry;
  artifact: string;
  entryName: LimitEntryName;
  sequence?: bigint;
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

const sigScriptFor = (artifact: string, entryName: LimitEntryName, sigBytes: ArrayLike<number>): Promise<string> => entrySigScript(SPEC, artifact, entryName, sigBytes);
const placeholder = (artifact: string, entryName: LimitEntryName): Promise<string> => placeholderSigScript(SPEC, artifact, entryName);

async function estimate(networkId: string, ins: readonly Spend[], outputsFor: (fee: bigint) => CovenantOutput[], feeRate: number, v2: boolean): Promise<bigint> {
  const withPh: SignedSpend[] = [];
  for (const x of ins) withPh.push({ ...x, sigScript: await placeholder(x.artifact, x.entryName), budget: SPEC.budget[x.entryName] });
  return estimateCovenantFee({ networkId, inputs: withPh, v2, feeRate, build: (f) => buildTx(withPh, outputsFor(f), v2) });
}

/**
 * Sorties d'un retrait : reste au contrat (même index que l'entrée, ici 0) puis destination.
 * Version 2 : le reste est la continuation de l'entrée 0 et garde son Covenant ID.
 */
function withdrawOutputs(entry: UtxoEntry, amount: bigint, fee: bigint, v: Pick<LimitRef, 'address'>, destination: string): CovenantOutput[] {
  const value = BigInt(entry.amount);
  const outs: CovenantOutput[] = [];
  if (value - amount > 0n) outs.push({ value: value - amount, address: v.address, covenant: continuationOf(entry, 0) });
  outs.push({ value: amount - fee, address: destination });
  return outs;
}

/** Retrait préparé (non signé). */
export interface WithdrawPlan<L extends LimitRef = LimitRef> {
  op: 'withdraw';
  limit: L;
  networkId: string;
  /** UTXO dépensée (la plus grosse UTXO mûre). */
  entry: UtxoEntry;
  amount: bigint;
  fee: bigint;
  received: bigint;
  /** Reste renvoyé au contrat. */
  rest: bigint;
  destination: string;
  /** Montant de l'UTXO dépensée. */
  total: bigint;
}

/** Récupération préparée (non signée). */
export interface RecoverPlan<L extends LimitRef = LimitRef> {
  op: 'recover';
  limit: L;
  networkId: string;
  entries: UtxoEntry[];
  total: bigint;
  fee: bigint;
  received: bigint;
  destination: string;
  skipped: number;
}

export type LimitPlan<L extends LimitRef = LimitRef> = WithdrawPlan<L> | RecoverPlan<L>;

/**
 * Plan d'un retrait de `amount` sompi (frais compris dans ce montant) vers `destination`.
 */
export async function planWithdraw<L extends LimitRef>({ connection, limit, networkId, feeRate, amount, destination }: {
  connection: SendConnection;
  limit: L;
  networkId: string;
  feeRate: number;
  amount: bigint;
  destination: string;
}): Promise<WithdrawPlan<L>> {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(limit, networkId);
  const st = await limitState(rpcOf(connection), limit);
  if (!st.entries.length) throw new SendError('Aucun fonds sur cette limite.', 'empty');
  const ready = st.ready;
  if (!ready) throw new SendError('Le plafond de cette période est déjà utilisé. Réessayez à la prochaine période.', 'locked');
  const amt = BigInt(amount);
  const value = BigInt(ready.amount);
  if (amt <= 0n) throw new SendError('Montant invalide.', 'amount');
  if (amt > st.allowance) throw new SendError(`Au plus ${formatKas(st.allowance)} ${unitFor(networkId)} sur cette période (plafond du contrat).`, 'amount');
  const rest = value - amt;
  if (rest > 0n && rest < MIN_AMOUNT) throw new SendError('Le reste sur la limite serait trop petit (0,2 KAS minimum) : retirez un peu moins.', 'amount');
  const ins: Spend[] = [{ entry: ready, artifact: built.artifact, entryName: 'withdraw', sequence: BigInt(limit.periodDaa) }];
  const fee = await estimate(networkId, ins, (f) => withdrawOutputs(ready, amt, f, limit, destination), feeRate, versionOf(limit) === CID_VERSION);
  if (amt - fee < MIN_AMOUNT) throw new SendError('Montant trop petit une fois les frais déduits (0,2 KAS minimum reçus).', 'amount');
  return { op: 'withdraw', limit, networkId, entry: ready, amount: amt, fee, received: amt - fee, rest, destination, total: value };
}

export async function planRecover<L extends LimitRef>({ connection, limit, networkId, feeRate, destination }: {
  connection: SendConnection;
  limit: L;
  networkId: string;
  feeRate: number;
  destination: string;
}): Promise<RecoverPlan<L>> {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(limit, networkId);
  const st = await limitState(rpcOf(connection), limit);
  const entries = st.entries.slice(0, MAX_INPUTS);
  if (!entries.length) throw new SendError('Aucun fonds sur cette limite.', 'empty');
  const total = sumOf(entries);
  const ins = entries.map((entry): Spend => ({ entry, artifact: built.artifact, entryName: 'recover' }));
  const fee = await estimate(networkId, ins, (f) => [{ value: total - f, address: destination }], feeRate, versionOf(limit) === CID_VERSION);
  if (total - fee < MIN_AMOUNT) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return { op: 'recover', limit, networkId, entries, total, fee, received: total - fee, destination, skipped: st.entries.length - entries.length };
}

/** Reconstruit la transaction à partir des UTXO ACTUELS, signe avec `signer`, diffuse. */
export async function executePlan({ connection, plan, signer }: {
  connection: SendConnection;
  plan: LimitPlan;
  signer: (tx: Transaction, inputIndex: number) => ArrayLike<number> | Promise<ArrayLike<number>>;
}): Promise<{ txid: string }> {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const { limit, networkId } = plan;
  const built = await verifiedBuild(limit, networkId);
  const st = await limitState(rpcOf(connection), limit);
  let spends: Spend[];
  let outs: CovenantOutput[];
  if (plan.op === 'withdraw') {
    const e = st.ready;
    if (!e || outpointKey(e) !== outpointKey(plan.entry) || BigInt(e.amount) !== plan.total) throw new SendError('Les fonds de la limite ont changé depuis le récapitulatif.', 'changed');
    spends = [{ entry: e, artifact: built.artifact, entryName: 'withdraw', sequence: BigInt(limit.periodDaa) }];
    outs = withdrawOutputs(e, plan.amount, plan.fee, limit, plan.destination);
  } else if (plan.op === 'recover') {
    const entries = st.entries.slice(0, MAX_INPUTS);
    if (sumOf(entries) !== plan.total || entries.length !== plan.entries.length) throw new SendError('Les fonds de la limite ont changé depuis le récapitulatif.', 'changed');
    spends = entries.map((entry): Spend => ({ entry, artifact: built.artifact, entryName: 'recover' }));
    outs = [{ value: plan.total - plan.fee, address: plan.destination }];
  } else throw new Error('Opération inconnue.');

  const v2 = versionOf(limit) === CID_VERSION;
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
    const msg = errorMessage(err);
    if (plan.op === 'withdraw' && /sequence|lock time/i.test(msg)) throw new SendError(`Le réseau refuse : la période n’est pas écoulée (${msg}).`, 'submit');
    throw new SendError(`Le nœud a refusé la transaction : ${msg}`, 'submit');
  } finally {
    unsigned.free?.();
    signed?.free?.();
  }
}

export async function executeWithWallet({ connection, plan, wallet, book, password, role }: {
  connection: SendConnection;
  plan: LimitPlan;
  wallet: TimeLockWallet;
  book: Pick<AddressBook, 'cache'>;
  password: string;
  role: VaultRole | null;
}): Promise<{ txid: string }> {
  const expected = role === 'recovery' ? plan.limit.recoveryPubkey : plan.limit.ownerPubkey;
  if ((await ownerPubkeyHex(wallet)) !== expected) throw new SendError('Ce wallet ne détient pas la clé requise pour cette opération.');
  if (plan.op === 'recover' ? role !== 'recovery' : role !== 'owner') throw new SendError('Opération non autorisée pour ce rôle.');
  const { createInputSignature } = await loadKaspa();
  const ownerEntry = { ...OWNER, address: book.cache.receive[OWNER.index] };
  return withKeys(password, { networkId: plan.networkId, entries: [ownerEntry] }, ([key]) => executePlan({
    connection, plan, signer: (tx, i) => rawSignature(createInputSignature(tx, i, key)),
  }));
}

// --- Sauvegarde / import -----------------------------------------------------------------

export async function backupJson(v: LimitRef, networkId: string): Promise<string> {
  const built = await verifiedBuild(v, networkId);
  return JSON.stringify({
    kind: 'kcovenants.limit.v1',
    network: networkId,
    contract: CONTRACT,
    address: v.address,
    owner: { path: "m/44'/111111'/0'/0/0", pubkey: v.ownerPubkey },
    recovery: { path: "m/44'/111111'/0'/0/0 (wallet de récupération)", pubkey: v.recoveryPubkey },
    maxPerPeriod: String(v.maxPerPeriod),
    periodDaa: v.periodDaa,
    periodApprox: `≈ ${Math.round(daaToMs(v.periodDaa) / 60_000)} min à ${DAA_PER_SECOND} DAA/s`,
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
  if (prop(j, 'kind') !== 'kcovenants.limit.v1') throw new SendError('Ce fichier n’est pas une sauvegarde de limite de dépense kCovenants.');
  if (prop(j, 'network') !== networkId) throw new SendError(`Sauvegarde pour le réseau « ${String(prop(j, 'network'))} », alors que l’app est sur « ${networkId} ».`);
  const version = sourceVersion(LIMIT_SOURCES, j);
  const p = {
    ownerPubkey: String(prop(prop(j, 'owner'), 'pubkey') ?? '').toLowerCase(),
    recoveryPubkey: String(prop(prop(j, 'recovery'), 'pubkey') ?? '').toLowerCase(),
    maxPerPeriod: String(prop(j, 'maxPerPeriod')),
    periodDaa: Number(prop(j, 'periodDaa')),
  };
  const built = await buildLimit(p, networkId, version);
  if (built.address !== prop(j, 'address')) throw new SendError('L’adresse de la sauvegarde ne correspond pas au contrat recompilé. Import refusé.');
  try { checkImportedAbi(prop(j, 'abi'), programAbi(SPEC, [built], version)); } catch (err) { throw new SendError(String(prop(err, 'message'))); }
  return limitRecord(p, built, { imported: true, version });
}

// Exposé uniquement pour les tests de transitions interdites.
export const _internals = { buildTx, sigScriptFor, placeholder, hexToBytes, bytesToHex };
