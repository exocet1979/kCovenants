// Time-lock (coffre à déverrouillage différé) : contrat Silverscript `timelock.sil`, compilé dans le
// navigateur par le compilateur officiel (WASM), payé en P2SH.
//
// Règle de dépense : tx.time >= unlockAt ET signature de la clé `owner`.
// - owner    : clé publique Schnorr (x-only, 32 octets) de l'adresse de réception n° 0 du wallet.
// - unlockAt : date de déblocage, en millisecondes Unix.
//
// Dépense (déblocage) : script de signature KCC-1 = PushMinimal(signature) || OP_DATA_4 tag de dispatch de
// `unlock(sig)` || PushMinimal(redeem script), produit par le codec officiel puis vérifié (program.js). La transaction porte lockTime = unlockAt et sequence = 0 sur ses
// entrées, comme l'exige OP_CHECKLOCKTIMEVERIFY ; le nœud ne l'accepte que lorsque le temps médian
// passé du réseau dépasse unlockAt.
//
// Version 2 (timelock.cid.sil, nouveaux time-locks) : chaque dépôt fait par l'app crée un Covenant ID (KIP-20), et
// le déblocage termine la lignée (aucune sortie liée). La version 1 reste celle des time-locks existants.

import source from './timelock.sil?raw';
import sourceCid from './timelock.cid.sil?raw';
import { versionOf, LATEST_VERSION, CID_VERSION, covenantTx, estimateCovenantFee } from './kip20.ts';
import type { ContractVersion, UtxoEntry } from './kip20.ts';
import { loadKaspa } from '../node/kaspa.ts';
import { compileProgram, entrySigScript, placeholderSigScript as placeholderFor, programAbi, COMPILER } from './program.ts';
import type { CompiledProgram, CtorArg } from './program.ts';
import { CONTRACT_SPECS } from './specs.ts';
import { withKeys } from '../wallet/wallet.ts';
import { SendError, rpcOf, validateRecipient } from '../wallet/send.ts';
import type { SendConnection } from '../wallet/send.ts';
import type { AddressBook } from '../wallet/addresses.ts';
import type { PublicKey, RpcClient, Transaction, XOnlyPublicKey } from '../../vendor/kaspa/kaspa.js';
import { errorMessage } from '../util/json.ts';

export const TIMELOCK_SOURCES = Object.freeze({ 1: source, 2: sourceCid });
export const TIMELOCK_SOURCE = TIMELOCK_SOURCES[LATEST_VERSION];
export const sourceOf = (lock: unknown): string => TIMELOCK_SOURCES[versionOf(lock)];
export const CONTRACT = 'TimeLock';
export const ENTRY = 'unlock';
export const LOCK_TIME_THRESHOLD = 500_000_000_000; // ms, défini par le consensus Kaspa
export const OWNER = Object.freeze({ branch: 'receive', index: 0 });
export const SPEC = CONTRACT_SPECS.timelock;

/** Wallet dont la clé de réception n° 0 possède le time-lock. */
export interface TimeLockWallet { readonly accountXpub: string }

/** Time-lock enregistré : ce qu'il faut pour le recompiler et retrouver ses fonds. */
export interface TimeLockRef {
  readonly address: string;
  /** Date de déblocage, en millisecondes Unix. */
  readonly unlockAt: number;
  readonly ownerPubkey: string;
  /** Version du contrat (absente : version 1). */
  readonly version?: number;
}

/** Contrat compilé pour (owner, unlockAt), avec sa version. */
export type BuiltTimeLock = CompiledProgram & { ownerPubkey: string; version: ContractVersion };

/** Clé publique x-only (hex, 32 octets) du propriétaire : adresse de réception n° 0. */
export async function ownerPubkeyHex(wallet: TimeLockWallet): Promise<string> {
  const { PublicKeyGenerator } = await loadKaspa();
  const gen = PublicKeyGenerator.fromXPub(wallet.accountXpub);
  let pk: PublicKey | undefined;
  let xo: XOnlyPublicKey | undefined;
  try {
    pk = gen.receivePubkey(OWNER.index);
    xo = pk.toXOnlyPublicKey();
    const hex = xo.toString();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('Clé publique inattendue.');
    return hex.toLowerCase();
  } finally {
    xo?.free?.();
    pk?.free?.();
    gen.free();
  }
}

const hexToBytes = (h: string): number[] => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b: ArrayLike<number>): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Compile le contrat pour (owner, unlockAt) et calcule son adresse P2SH. */
export async function buildTimeLock(wallet: TimeLockWallet, networkId: string, unlockAt: number, version: ContractVersion = LATEST_VERSION): Promise<BuiltTimeLock> {
  return buildFor(await ownerPubkeyHex(wallet), networkId, unlockAt, version);
}

async function buildFor(ownerPubkey: string, networkId: string, unlockAt: number, version: ContractVersion = LATEST_VERSION): Promise<BuiltTimeLock> {
  if (!Number.isSafeInteger(unlockAt) || unlockAt < LOCK_TIME_THRESHOLD) throw new SendError('Date de déblocage invalide.', 'date');
  const args: CtorArg[] = [{ kind: 'bytes', value: hexToBytes(ownerPubkey) }, { kind: 'int', value: unlockAt }];
  const built = await compileProgram(SPEC, TIMELOCK_SOURCES[version], args, networkId);
  return { ...built, ownerPubkey, version };
}

/** UTXO d'une adresse de contrat et leur total. */
export interface LockFunds {
  entries: UtxoEntry[];
  total: bigint;
}

/** Fonds actuellement verrouillés à l'adresse d'un time-lock. */
export async function lockFunds(rpc: Pick<RpcClient, 'getUtxosByAddresses'>, address: string): Promise<LockFunds> {
  const { entries } = await rpc.getUtxosByAddresses([address]);
  return { entries, total: entries.reduce((s, e) => s + BigInt(e.amount), 0n) };
}

/** Temps médian passé du réseau (ms) : c'est lui qui est comparé à unlockAt. */
export async function networkTime(rpc: Pick<RpcClient, 'getBlockDagInfo'>): Promise<number> {
  const info = await rpc.getBlockDagInfo();
  return Number(info.pastMedianTime);
}

/**
 * Construit la transaction de déblocage (non signée) avec un script de signature donné pour chaque entrée.
 * Entrées non finales (sequence = 0) : obligatoire pour que le lockTime s'applique. Version 2 du contrat :
 * transaction version 1 avec budget de calcul (kip20.js), aucune sortie liée (fin de la lignée).
 */
async function buildUnlockTx({ entries, total, unlockAt, destination, fee, sigScripts, v2 = false }: {
  entries: readonly UtxoEntry[];
  total: bigint;
  unlockAt: number;
  destination: string;
  fee: bigint;
  sigScripts: readonly string[];
  v2?: boolean;
}): Promise<Transaction> {
  return covenantTx({
    v2,
    inputs: entries.map((e, i) => ({ entry: e, sigScript: sigScripts[i], sequence: 0n, budget: SPEC.budget[ENTRY] })),
    outputs: [{ value: total - fee, address: destination }],
    lockTime: BigInt(unlockAt),
  });
}

const placeholderSigScript = (artifact: string): Promise<string> => placeholderFor(SPEC, artifact, ENTRY);

async function estimateFee({ networkId, entries, total, unlockAt, destination, artifact, feeRate, v2 }: {
  networkId: string;
  entries: readonly UtxoEntry[];
  total: bigint;
  unlockAt: number;
  destination: string;
  artifact: string;
  feeRate: number;
  v2: boolean;
}): Promise<bigint> {
  const ph = await placeholderSigScript(artifact);
  const sigScripts = entries.map(() => ph);
  return estimateCovenantFee({
    networkId, v2, feeRate,
    inputs: entries.map(() => ({ budget: SPEC.budget[ENTRY] })),
    build: (fee) => buildUnlockTx({ entries, total, unlockAt, destination, fee, sigScripts, v2 }),
  });
}

/** Déblocage préparé, présenté pour confirmation puis transmis à executeUnlock. */
export interface UnlockPlan<L extends TimeLockRef = TimeLockRef> {
  lock: L;
  destination: string;
  total: bigint;
  fee: bigint;
  received: bigint;
  utxoCount: number;
  networkTime: number;
  networkId: string;
  ignoreTime: boolean;
}

/**
 * Prépare le déblocage d'un time-lock. Aucun secret n'est utilisé.
 * `ignoreTime` sert uniquement aux tests : il permet de construire une dépense prématurée pour vérifier
 * que le réseau la refuse.
 */
export async function prepareUnlock<L extends TimeLockRef>({ connection, wallet, lock, destination, feeRate, networkId, ignoreTime = false }: {
  connection: SendConnection;
  wallet: TimeLockWallet;
  lock: L;
  destination: string;
  feeRate: number;
  networkId: string;
  ignoreTime?: boolean;
}): Promise<UnlockPlan<L>> {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  // Destination libre (le contrat ne contraint pas les sorties) : adresse valide du bon réseau, sinon refus (code 'to').
  const to = await validateRecipient(destination, networkId);
  const rpc = rpcOf(connection);
  const built = await buildTimeLock(wallet, networkId, lock.unlockAt, versionOf(lock));
  if (built.address !== lock.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  const now = await networkTime(rpc);
  if (!ignoreTime && now <= lock.unlockAt) {
    throw new SendError(`Encore verrouillé : le réseau doit dépasser le ${new Date(lock.unlockAt).toLocaleString('fr-FR')}.`, 'locked');
  }
  const { entries, total } = await lockFunds(rpc, lock.address);
  if (!entries.length) throw new SendError('Aucun fonds sur ce time-lock.', 'empty');
  const fee = await estimateFee({ networkId, entries, total, unlockAt: lock.unlockAt, destination: to, artifact: built.artifact, feeRate, v2: versionOf(lock) === CID_VERSION });
  if (fee >= total) throw new SendError('Montant verrouillé insuffisant pour couvrir les frais.');
  return { lock, destination: to, total, fee, received: total - fee, utxoCount: entries.length, networkTime: now, networkId, ignoreTime };
}

/** Signe (clé de l'adresse de réception n° 0) et diffuse le déblocage confirmé. */
export async function executeUnlock({ connection, wallet, book, plan, password }: {
  connection: SendConnection;
  wallet: TimeLockWallet;
  book: Pick<AddressBook, 'cache'>;
  plan: UnlockPlan;
  password: string;
}): Promise<{ txid: string }> {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const rpc = rpcOf(connection);
  const built = await buildTimeLock(wallet, plan.networkId, plan.lock.unlockAt, versionOf(plan.lock));
  if (built.address !== plan.lock.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  const { entries, total } = await lockFunds(rpc, plan.lock.address);
  if (total !== plan.total) throw new SendError('Le montant verrouillé a changé depuis le récapitulatif.', 'changed');

  const { createInputSignature } = await loadKaspa();
  const ph = await placeholderSigScript(built.artifact);
  const base = { entries, total, unlockAt: plan.lock.unlockAt, destination: plan.destination, fee: plan.fee, v2: versionOf(plan.lock) === CID_VERSION };
  const unsigned = await buildUnlockTx({ ...base, sigScripts: entries.map(() => ph) });

  const ownerEntry = { ...OWNER, address: book.cache.receive[OWNER.index] };
  return withKeys(password, { networkId: plan.networkId, entries: [ownerEntry] }, async ([key]) => {
    let signed: Transaction | undefined;
    try {
      const sigScripts = await Promise.all(entries.map((_, i) => {
        // createInputSignature renvoie la signature Schnorr + octet de sighash (65 octets), précédée
        // de son opcode de push (0x41) : le contrat attend les 65 octets bruts.
        let sig = hexToBytes(createInputSignature(unsigned, i, key));
        if (sig.length === 66 && sig[0] === 0x41) sig = sig.slice(1);
        if (sig.length !== 65) throw new Error(`Signature de taille inattendue (${sig.length} octets).`);
        if (sig[64] !== 0x01) throw new Error('Signature inattendue : seul SIGHASH_ALL est accepté. Opération annulée.');
        return entrySigScript(SPEC, built.artifact, ENTRY, sig);
      }));
      signed = await buildUnlockTx({ ...base, sigScripts });
      const { transactionId } = await rpc.submitTransaction({ transaction: signed, allowOrphan: false });
      return { txid: String(transactionId) };
    } catch (err) {
      const msg = errorMessage(err);
      throw new SendError(/lock ?time|not finalized|finalized/i.test(msg)
        ? `Le réseau refuse : le time-lock n’est pas encore échu (${msg}).`
        : `Le nœud a refusé la transaction : ${msg}`, 'submit');
    } finally {
      unsigned.free?.();
      signed?.free?.();
    }
  });
}

/**
 * Sauvegarde publique d'un time-lock : suffisante, avec la phrase de récupération, pour le retrouver.
 * Contient aussi le Program ABI KCC-1 / KCC-2, recalculé à partir d'une recompilation vérifiée.
 */
export async function backupJson(lock: TimeLockRef, networkId: string): Promise<string> {
  const built = await buildFor(lock.ownerPubkey, networkId, lock.unlockAt, versionOf(lock));
  if (built.address !== lock.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée.');
  return JSON.stringify({
    kind: 'kcovenants.timelock.v1',
    network: networkId,
    contract: CONTRACT,
    address: lock.address,
    owner: { path: "m/44'/111111'/0'/0/0", pubkey: lock.ownerPubkey },
    unlockAt: lock.unlockAt,
    unlockAtIso: new Date(lock.unlockAt).toISOString(),
    contractVersion: versionOf(lock),
    source: sourceOf(lock),
    compiler: COMPILER,
    abi: programAbi(SPEC, [built], versionOf(lock)),
  }, null, 2);
}

// Exposé uniquement pour les tests de transitions interdites (signature d'une autre clé).
export const _internals = { buildUnlockTx, placeholderSigScript, hexToBytes, bytesToHex };
