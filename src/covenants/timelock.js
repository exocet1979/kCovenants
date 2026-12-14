// Time-lock (coffre à déverrouillage différé) : contrat Silverscript `timelock.sil`, compilé dans le
// navigateur par le compilateur officiel (WASM), payé en P2SH.
//
// Règle de dépense : tx.time >= unlockAt ET signature de la clé `owner`.
// - owner    : clé publique Schnorr (x-only, 32 octets) de l'adresse de réception n° 0 du wallet.
// - unlockAt : date de déblocage, en millisecondes Unix.
//
// Dépense (déblocage) : script de signature = signature + tag de dispatch de l'entrée `unlock`
// + redeem script (codec officiel). La transaction porte lockTime = unlockAt et sequence = 0 sur ses
// entrées, comme l'exige OP_CHECKLOCKTIMEVERIFY ; le nœud ne l'accepte que lorsque le temps médian
// passé du réseau dépasse unlockAt.

import source from './timelock.sil?raw';
import { loadKaspa } from '../node/kaspa.js';
import { loadSilver } from './silver.js';
import { withKeys } from '../wallet/wallet.js';
import { SendError } from '../wallet/send.js';

export const TIMELOCK_SOURCE = source;
export const CONTRACT = 'TimeLock';
export const ENTRY = 'unlock';
export const LOCK_TIME_THRESHOLD = 500_000_000_000; // ms, défini par le consensus Kaspa
export const OWNER = Object.freeze({ branch: 'receive', index: 0 });

/** Clé publique x-only (hex, 32 octets) du propriétaire : adresse de réception n° 0. */
export async function ownerPubkeyHex(wallet) {
  const { PublicKeyGenerator } = await loadKaspa();
  const gen = PublicKeyGenerator.fromXPub(wallet.accountXpub);
  let pk;
  let xo;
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

const hexToBytes = (h) => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * Compile le contrat pour (owner, unlockAt) et calcule son adresse P2SH.
 * @returns {Promise<{ artifact: string, redeemHex: string, address: string, ownerPubkey: string }>}
 */
export async function buildTimeLock(wallet, networkId, unlockAt) {
  if (!Number.isSafeInteger(unlockAt) || unlockAt < LOCK_TIME_THRESHOLD) throw new SendError('Date de déblocage invalide.', 'date');
  const ownerPubkey = await ownerPubkeyHex(wallet);
  const silver = await loadSilver();
  const args = [{ kind: 'bytes', value: hexToBytes(ownerPubkey) }, { kind: 'int', value: unlockAt }];
  const artifact = silver.compileContract(TIMELOCK_SOURCE, JSON.stringify(args));
  const redeem = silver.contractBytecode(artifact, CONTRACT);
  const { payToScriptHashScript, addressFromScriptPublicKey } = await loadKaspa();
  const spk = payToScriptHashScript(redeem);
  const address = addressFromScriptPublicKey(spk, networkId)?.toString();
  if (!address) throw new Error('Adresse du contrat impossible à calculer.');
  return { artifact, redeemHex: bytesToHex(redeem), address, ownerPubkey };
}

/** Fonds actuellement verrouillés à l'adresse d'un time-lock. */
export async function lockFunds(rpc, address) {
  const { entries } = await rpc.getUtxosByAddresses([address]);
  return { entries, total: entries.reduce((s, e) => s + BigInt(e.amount), 0n) };
}

/** Temps médian passé du réseau (ms) : c'est lui qui est comparé à unlockAt. */
export async function networkTime(rpc) {
  const info = await rpc.getBlockDagInfo();
  return Number(info.pastMedianTime);
}

/** Construit la transaction de déblocage (non signée) avec un script de signature donné pour chaque entrée. */
async function buildUnlockTx({ entries, total, unlockAt, destination, fee, sigScripts }) {
  const { Transaction, payToAddressScript } = await loadKaspa();
  return new Transaction({
    version: 0,
    inputs: entries.map((e, i) => ({
      previousOutpoint: e.outpoint,
      signatureScript: sigScripts[i],
      sequence: 0n,        // entrée non finale : obligatoire pour que le lockTime s'applique
      sigOpCount: 1,       // un seul OP_CHECKSIG dans le contrat
      utxo: e,
    })),
    outputs: [{ value: total - fee, scriptPublicKey: payToAddressScript(destination) }],
    lockTime: BigInt(unlockAt),
    subnetworkId: '0000000000000000000000000000000000000000',
    gas: 0n,
    payload: '',
  });
}

async function placeholderSigScript(artifact) {
  const silver = await loadSilver();
  const args = JSON.stringify([{ kind: 'bytes', value: new Array(65).fill(0) }]);
  return bytesToHex(silver.p2shEntrySigScript(artifact, CONTRACT, ENTRY, args));
}

async function estimateFee({ networkId, entries, total, unlockAt, destination, artifact, feeRate }) {
  const { calculateTransactionMass } = await loadKaspa();
  const ph = await placeholderSigScript(artifact);
  const sigScripts = entries.map(() => ph);
  let fee = 0n;
  for (let i = 0; i < 3; i++) {
    const tx = await buildUnlockTx({ entries, total, unlockAt, destination, fee, sigScripts });
    const mass = calculateTransactionMass(networkId, tx);
    tx.free?.();
    const next = BigInt(Math.ceil(Number(mass) * feeRate));
    if (next <= fee) break;
    fee = next;
  }
  return fee;
}

/**
 * Prépare le déblocage d'un time-lock. Aucun secret n'est utilisé.
 * `ignoreTime` sert uniquement aux tests : il permet de construire une dépense prématurée pour vérifier
 * que le réseau la refuse.
 */
export async function prepareUnlock({ connection, wallet, lock, destination, feeRate, networkId, ignoreTime = false }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const rpc = connection.rpc;
  const built = await buildTimeLock(wallet, networkId, lock.unlockAt);
  if (built.address !== lock.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  const now = await networkTime(rpc);
  if (!ignoreTime && now <= lock.unlockAt) {
    throw new SendError(`Encore verrouillé : le réseau doit dépasser le ${new Date(lock.unlockAt).toLocaleString('fr-FR')}.`, 'locked');
  }
  const { entries, total } = await lockFunds(rpc, lock.address);
  if (!entries.length) throw new SendError('Aucun fonds sur ce time-lock.', 'empty');
  const fee = await estimateFee({ networkId, entries, total, unlockAt: lock.unlockAt, destination, artifact: built.artifact, feeRate });
  if (fee >= total) throw new SendError('Montant verrouillé insuffisant pour couvrir les frais.');
  return { lock, destination, total, fee, received: total - fee, utxoCount: entries.length, networkTime: now, networkId, ignoreTime };
}

/** Signe (clé de l'adresse de réception n° 0) et diffuse le déblocage confirmé. */
export async function executeUnlock({ connection, wallet, book, plan, password }) {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const rpc = connection.rpc;
  const built = await buildTimeLock(wallet, plan.networkId, plan.lock.unlockAt);
  if (built.address !== plan.lock.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  const { entries, total } = await lockFunds(rpc, plan.lock.address);
  if (total !== plan.total) throw new SendError('Le montant verrouillé a changé depuis le récapitulatif.', 'changed');

  const { createInputSignature } = await loadKaspa();
  const silver = await loadSilver();
  const ph = await placeholderSigScript(built.artifact);
  const base = { entries, total, unlockAt: plan.lock.unlockAt, destination: plan.destination, fee: plan.fee };
  const unsigned = await buildUnlockTx({ ...base, sigScripts: entries.map(() => ph) });

  const ownerEntry = { ...OWNER, address: book.cache.receive[OWNER.index] };
  return withKeys(password, { networkId: plan.networkId, entries: [ownerEntry] }, async ([key]) => {
    let signed;
    try {
      const sigScripts = entries.map((_, i) => {
        // createInputSignature renvoie la signature Schnorr + octet de sighash (65 octets), précédée
        // de son opcode de push (0x41) : le contrat attend les 65 octets bruts.
        let sig = hexToBytes(createInputSignature(unsigned, i, key));
        if (sig.length === 66 && sig[0] === 0x41) sig = sig.slice(1);
        if (sig.length !== 65) throw new Error(`Signature de taille inattendue (${sig.length} octets).`);
        if (sig[64] !== 0x01) throw new Error('Signature inattendue : seul SIGHASH_ALL est accepté. Opération annulée.');
        const args = JSON.stringify([{ kind: 'bytes', value: sig }]);
        return bytesToHex(silver.p2shEntrySigScript(built.artifact, CONTRACT, ENTRY, args));
      });
      signed = await buildUnlockTx({ ...base, sigScripts });
      const { transactionId } = await rpc.submitTransaction({ transaction: signed, allowOrphan: false });
      return { txid: String(transactionId) };
    } catch (err) {
      const msg = err?.message || String(err);
      throw new SendError(/lock ?time|not finalized|finalized/i.test(msg)
        ? `Le réseau refuse : le time-lock n’est pas encore échu (${msg}).`
        : `Le nœud a refusé la transaction : ${msg}`, 'submit');
    } finally {
      unsigned.free?.();
      signed?.free?.();
    }
  });
}

/** Sauvegarde publique d'un time-lock : suffisante, avec la phrase de récupération, pour le retrouver. */
export function backupJson(lock, networkId) {
  return JSON.stringify({
    kind: 'kcovenants.timelock.v1',
    network: networkId,
    contract: CONTRACT,
    address: lock.address,
    owner: { path: "m/44'/111111'/0'/0/0", pubkey: lock.ownerPubkey },
    unlockAt: lock.unlockAt,
    unlockAtIso: new Date(lock.unlockAt).toISOString(),
    source: TIMELOCK_SOURCE,
    compiler: 'kaspanet/silverscript@7eb04634bfbae5350c1808efc7e34c4efa7f93af',
  }, null, 2);
}

// Exposé uniquement pour les tests de transitions interdites (signature d'une autre clé).
export const _internals = { buildUnlockTx, placeholderSigScript, hexToBytes, bytesToHex };
