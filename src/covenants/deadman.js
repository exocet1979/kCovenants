// Dead man switch : contrat Silverscript `deadman.sil`, compilé dans le navigateur par le compilateur officiel
// (WASM), payé en P2SH. Voir deadman.sil pour les règles exactes.
//
//   dépôt (envoi normal vers l'adresse du contrat)
//   → spend (clé owner) : à tout moment, vers n'importe quelle adresse
//       · signe de vie (check-in) : tout renvoyer vers le contrat, ce qui remet l'âge des fonds à zéro
//       · retrait : un montant vers une adresse, le rendu revient au contrat (nouvelle UTXO, âge zéro)
//   ↘ claim (clé heir)  : chaque UTXO d'au moins `inactivityDaa` d'âge, vers n'importe quelle adresse
//
// L'échéance est celle de l'UTXO la plus ancienne : le bénéficiaire peut la réclamer dès qu'elle atteint la période.
//
// Version 2 (deadman.cid.sil, nouveaux contrats) : chaque dépôt fait par l'app crée un Covenant ID (KIP-20) ; un signe
// de vie ou le rendu d'un retrait garde le Covenant ID de la première entrée. La version 1 reste celle des contrats
// existants.

import source from './deadman.sil?raw';
import sourceCid from './deadman.cid.sil?raw';
import { versionOf, LATEST_VERSION, CID_VERSION, covenantTx, estimateCovenantFee, continuationOf } from './kip20.js';
import { loadKaspa } from '../node/kaspa.ts';
import { compileProgram, entrySigScript, placeholderSigScript, programAbi, checkImportedAbi, sourceVersion } from './program.js';
import { CONTRACT_SPECS } from './specs.ts';
import { withKeys } from '../wallet/wallet.ts';
import { SendError } from '../wallet/send.js';
import { formatKas, unitFor } from '../wallet/balance.ts';
import { ownerPubkeyHex, OWNER } from './timelock.js';
import { pubkeyFromAddress, rawSignature, delayToDaa, MAX_DELAY_DAA, COMPILER, DAA_PER_SECOND, daaToMs } from './vault.js';

// Fins de ligne normalisées : le source est identique quel que soit le poste de build (Git convertit CRLF/LF).
export const DEADMAN_SOURCES = Object.freeze({ 1: source.replace(/\r\n/g, '\n'), 2: sourceCid.replace(/\r\n/g, '\n') });
export const DEADMAN_SOURCE = DEADMAN_SOURCES[LATEST_VERSION];
export const sourceOf = (v) => DEADMAN_SOURCES[versionOf(v)];
export const SPEC = CONTRACT_SPECS.deadman;
export const CONTRACT = SPEC.contract;
export const MIN_AMOUNT = 20_000_000n;   // 0,2 KAS : sortie minimale (au-dessous, la masse de stockage KIP-9 explose)
export const MAX_INPUTS = 40;            // ≈ 2 000 g par entrée P2SH : reste sous la masse maximale d'une transaction
export const WARN_RATIO = 0.2;           // alerte quand il reste moins de 20 % de la période avant l'échéance

const hexToBytes = (h) => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sumOf = (l) => l.reduce((s, e) => s + BigInt(e.amount), 0n);
const outpointKey = (e) => `${e.outpoint.transactionId}:${String(e.outpoint.index).padStart(10, '0')}`;
/** Les plus anciennes d'abord (les plus proches de l'échéance), puis par outpoint : ordre déterministe. */
const byAge = (a, b) => {
  const da = BigInt(a.blockDaaScore);
  const db = BigInt(b.blockDaaScore);
  return da < db ? -1 : da > db ? 1 : outpointKey(a) < outpointKey(b) ? -1 : 1;
};
const byValue = (a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : outpointKey(a) < outpointKey(b) ? -1 : 1);

function checkParams(p) {
  if (!/^[0-9a-f]{64}$/.test(p.ownerPubkey) || !/^[0-9a-f]{64}$/.test(p.heirPubkey)) throw new Error('Clés publiques invalides.');
  if (p.ownerPubkey === p.heirPubkey) throw new SendError('Le bénéficiaire doit être un autre wallet que celui-ci.', 'heir');
  if (!Number.isSafeInteger(p.inactivityDaa) || p.inactivityDaa < 1 || p.inactivityDaa > MAX_DELAY_DAA) {
    throw new SendError('Période d’inactivité invalide (13 ans au maximum).', 'period');
  }
}

/**
 * Compile le contrat et calcule son adresse P2SH.
 * @param {{ ownerPubkey: string, heirPubkey: string, inactivityDaa: number }} p
 */
export async function buildDeadman(p, networkId, version = LATEST_VERSION) {
  checkParams(p);
  const args = [
    { kind: 'bytes', value: hexToBytes(p.ownerPubkey) },
    { kind: 'bytes', value: hexToBytes(p.heirPubkey) },
    { kind: 'int', value: p.inactivityDaa },
  ];
  // Programme vérifié KCC-1, autorités vérifiées KCC-2, enveloppe P2SH contrôlée (program.js).
  return compileProgram(SPEC, DEADMAN_SOURCES[version], args, networkId);
}

export async function newDeadmanParams(wallet, { heirAddress, periodMs }, networkId) {
  const p = {
    ownerPubkey: await ownerPubkeyHex(wallet),
    heirPubkey: await pubkeyFromAddress(heirAddress, networkId).catch((err) => {
      throw err instanceof SendError ? new SendError(err.message, 'heir') : err;
    }),
    inactivityDaa: delayToDaa(periodMs),
  };
  checkParams(p);
  return p;
}

export function deadmanRecord(p, built, extra = {}) {
  return {
    kind: 'deadman',
    address: built.address,
    ownerPubkey: p.ownerPubkey,
    heirPubkey: p.heirPubkey,
    inactivityDaa: p.inactivityDaa,
    version: LATEST_VERSION,
    createdAt: Date.now(),
    ...extra,
  };
}

const paramsOf = (v) => ({ ownerPubkey: v.ownerPubkey, heirPubkey: v.heirPubkey, inactivityDaa: v.inactivityDaa });

export async function verifiedBuild(v, networkId) {
  const built = await buildDeadman(paramsOf(v), networkId, versionOf(v));
  if (built.address !== v.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  return built;
}

export async function roleOf(wallet, v) {
  const me = await ownerPubkeyHex(wallet);
  return me === v.ownerPubkey ? 'owner' : me === v.heirPubkey ? 'heir' : null;
}

/**
 * État lu sur le nœud.
 * @returns {{ entries, total, claimable: entry[], claimableTotal: bigint, remainingDaa: number, warn: boolean, virtualDaa: bigint }}
 *   remainingDaa : score DAA restant avant que la plus ancienne UTXO devienne réclamable (0 = déjà réclamable).
 */
export async function deadmanState(rpc, v) {
  const [{ entries }, dag] = await Promise.all([rpc.getUtxosByAddresses([v.address]), rpc.getBlockDagInfo()]);
  const virtualDaa = BigInt(dag.virtualDaaScore);
  const period = BigInt(v.inactivityDaa);
  const age = (e) => virtualDaa - BigInt(e.blockDaaScore);
  const sorted = [...entries].sort(byAge);
  const claimable = sorted.filter((e) => age(e) >= period);
  const oldest = sorted[0];
  const remainingDaa = oldest ? Math.max(0, Number(period - age(oldest))) : v.inactivityDaa;
  const warn = sorted.length > 0 && remainingDaa < v.inactivityDaa * WARN_RATIO;
  return { entries: sorted, total: sumOf(sorted), claimable, claimableTotal: sumOf(claimable), remainingDaa, warn, virtualDaa };
}

// --- Transactions --------------------------------------------------------------------

/**
 * Version 1 du contrat : transaction version 0 historique. Version 2 : transaction version 1, budget de calcul par
 * entrée et continuations liées au Covenant ID de leur entrée (kip20.js) ; les liaisons sont retirées en version 1.
 */
async function buildTx(ins, outs, v2) {
  return covenantTx({
    v2,
    inputs: ins.map((x) => ({ ...x, budget: SPEC.budget[x.entryName] })),
    outputs: v2 ? outs : outs.map(({ covenant, ...o }) => o),
  });
}

const sigScriptFor = (artifact, entryName, sigBytes) => entrySigScript(SPEC, artifact, entryName, sigBytes);
const placeholder = (artifact, entryName) => placeholderSigScript(SPEC, artifact, entryName);

async function estimate(networkId, ins, outputsFor, feeRate, v2) {
  const withPh = [];
  for (const x of ins) withPh.push({ ...x, sigScript: await placeholder(x.artifact, x.entryName), budget: SPEC.budget[x.entryName] });
  return estimateCovenantFee({ networkId, inputs: withPh, v2, feeRate, build: (f) => buildTx(withPh, outputsFor(f), v2) });
}

const inputsFor = (entries, built, op, v) => entries.map((entry) => (op === 'claim'
  ? { entry, artifact: built.artifact, entryName: 'claim', sequence: BigInt(v.inactivityDaa) }
  : { entry, artifact: built.artifact, entryName: 'spend' }));

/**
 * Sorties d'un plan : un seul destinataire, plus le rendu au contrat pour un retrait partiel.
 * Version 2 : ce qui revient au contrat (signe de vie, rendu) garde le Covenant ID de la première entrée.
 */
function outputsOf(plan, entries) {
  const keep = continuationOf(entries[0], 0);
  const outs = [{ value: plan.amount, address: plan.destination, covenant: plan.destination === plan.dm.address ? keep : undefined }];
  if (plan.change > 0n) outs.push({ value: plan.change, address: plan.dm.address, covenant: keep });
  return outs;
}

/** Signe de vie : toutes les UTXO (40 au plus, les plus anciennes d'abord) reviennent au contrat en une seule. */
export async function planCheckin({ connection, dm, networkId, feeRate }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(dm, networkId);
  const v2 = versionOf(dm) === CID_VERSION;
  const st = await deadmanState(connection.rpc, dm);
  const entries = st.entries.slice(0, MAX_INPUTS);
  if (!entries.length) throw new SendError('Aucun fonds sur ce dead man switch.', 'empty');
  const total = sumOf(entries);
  const fee = await estimate(networkId, inputsFor(entries, built, 'spend'), (f) => [{ value: total - f, address: dm.address, covenant: continuationOf(entries[0], 0) }], feeRate, v2);
  if (total - fee < MIN_AMOUNT) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return { op: 'checkin', dm, networkId, entries, total, amount: total - fee, fee, change: 0n, destination: dm.address, skipped: st.entries.length - entries.length };
}

/**
 * Retrait du propriétaire : `amount` reçu par la destination (frais en plus), ou `max: true` pour tout envoyer.
 * Le rendu revient au contrat : c'est une nouvelle UTXO, donc aussi un signe de vie pour ce montant.
 */
export async function planWithdraw({ connection, dm, networkId, feeRate, amount, max = false, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  if (destination === dm.address) throw new SendError('Pour renvoyer les fonds au contrat, utilisez « Je suis toujours là ».', 'dest');
  const built = await verifiedBuild(dm, networkId);
  const v2 = versionOf(dm) === CID_VERSION;
  const st = await deadmanState(connection.rpc, dm);
  if (!st.entries.length) throw new SendError('Aucun fonds sur ce dead man switch.', 'empty');
  const pool = [...st.entries].sort(byValue).slice(0, MAX_INPUTS);
  const unit = unitFor(networkId);

  if (max) {
    const total = sumOf(pool);
    const fee = await estimate(networkId, inputsFor(pool, built, 'spend'), (f) => [{ value: total - f, address: destination }], feeRate, v2);
    if (total - fee < MIN_AMOUNT) throw new SendError('Montant trop petit une fois les frais déduits (0,2 KAS minimum).', 'amount');
    return { op: 'withdraw', dm, networkId, entries: pool, total, amount: total - fee, fee, change: 0n, destination, skipped: st.entries.length - pool.length };
  }

  const amt = BigInt(amount);
  if (amt < MIN_AMOUNT) throw new SendError('Montant minimum : 0,2 KAS.', 'amount');
  for (let n = 1; n <= pool.length; n++) {
    const sel = pool.slice(0, n);
    const total = sumOf(sel);
    if (total < amt) continue;
    const ins = inputsFor(sel, built, 'spend');
    const fee = await estimate(networkId, ins, (f) => [{ value: amt, address: destination }, { value: total - amt - f, address: dm.address, covenant: continuationOf(sel[0], 0) }], feeRate, v2);
    if (total < amt + fee) continue;
    let change = total - amt - fee;
    let fee2 = fee;
    if (change > 0n && change < MIN_AMOUNT) {
      // Rendu trop petit pour être une sortie : il part en frais (au plus 0,2 KAS), sinon on ajoute une entrée.
      if (n < pool.length) continue;
      fee2 = total - amt;
      change = 0n;
    }
    return { op: 'withdraw', dm, networkId, entries: sel, total, amount: amt, fee: fee2, change, destination, skipped: 0 };
  }
  throw new SendError(`Fonds insuffisants : au plus ${formatKas(sumOf(pool))} ${unit}, frais en plus.`, 'amount');
}

/** Réclamation du bénéficiaire : toutes les UTXO arrivées à échéance (40 au plus). */
export async function planClaim({ connection, dm, networkId, feeRate, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(dm, networkId);
  const v2 = versionOf(dm) === CID_VERSION;
  const st = await deadmanState(connection.rpc, dm);
  if (!st.entries.length) throw new SendError('Aucun fonds sur ce dead man switch.', 'empty');
  if (!st.claimable.length) throw new SendError('Rien n’est encore réclamable : le propriétaire a donné signe de vie récemment.', 'locked');
  const entries = st.claimable.slice(0, MAX_INPUTS);
  const total = sumOf(entries);
  const fee = await estimate(networkId, inputsFor(entries, built, 'claim', dm), (f) => [{ value: total - f, address: destination }], feeRate, v2);
  if (total - fee < MIN_AMOUNT) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return {
    op: 'claim', dm, networkId, entries, total, amount: total - fee, fee, change: 0n, destination,
    skipped: st.claimable.length - entries.length, notYet: st.total - st.claimableTotal,
  };
}

/** Reconstruit la transaction à partir des UTXO ACTUELS (mêmes outpoints exigés), signe avec `signer`, diffuse. */
export async function executePlan({ connection, plan, signer }) {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const { dm, networkId } = plan;
  const built = await verifiedBuild(dm, networkId);
  const v2 = versionOf(dm) === CID_VERSION;
  const st = await deadmanState(connection.rpc, dm);
  const live = new Map((plan.op === 'claim' ? st.claimable : st.entries).map((e) => [outpointKey(e), e]));
  const entries = plan.entries.map((e) => live.get(outpointKey(e)));
  if (entries.some((e) => !e) || sumOf(entries) !== plan.total) throw new SendError('Les fonds du dead man switch ont changé depuis le récapitulatif.', 'changed');
  if (plan.amount + plan.fee + plan.change !== plan.total) throw new Error('Plan incohérent.');
  const ins = inputsFor(entries, built, plan.op === 'claim' ? 'claim' : 'spend', dm);
  const outs = outputsOf(plan, entries);

  for (const x of ins) x.sigScript = await placeholder(x.artifact, x.entryName);
  const unsigned = await buildTx(ins, outs, v2);
  let signed;
  try {
    for (let i = 0; i < ins.length; i++) {
      const sig = await signer(unsigned, i);
      if (sig.length !== 65) throw new Error(`Signature de taille inattendue (${sig.length} octets).`);
      ins[i].sigScript = await sigScriptFor(ins[i].artifact, ins[i].entryName, sig);
    }
    signed = await buildTx(ins, outs, v2);
    const { transactionId } = await connection.rpc.submitTransaction({ transaction: signed, allowOrphan: false });
    return { txid: String(transactionId) };
  } catch (err) {
    const msg = err?.message || String(err);
    if (plan.op === 'claim' && /sequence|lock time/i.test(msg)) throw new SendError(`Le réseau refuse : la période d’inactivité n’est pas écoulée (${msg}).`, 'submit');
    throw new SendError(`Le nœud a refusé la transaction : ${msg}`, 'submit');
  } finally {
    unsigned.free?.();
    signed?.free?.();
  }
}

export async function executeWithWallet({ connection, plan, wallet, book, password, role }) {
  const expected = role === 'heir' ? plan.dm.heirPubkey : plan.dm.ownerPubkey;
  if ((await ownerPubkeyHex(wallet)) !== expected) throw new SendError('Ce wallet ne détient pas la clé requise pour cette opération.');
  if (plan.op === 'claim' ? role !== 'heir' : role !== 'owner') throw new SendError('Opération non autorisée pour ce rôle.');
  const { createInputSignature } = await loadKaspa();
  const ownerEntry = { ...OWNER, address: book.cache.receive[OWNER.index] };
  return withKeys(password, { networkId: plan.networkId, entries: [ownerEntry] }, ([key]) => executePlan({
    connection, plan, signer: (tx, i) => rawSignature(createInputSignature(tx, i, key)),
  }));
}

// --- Sauvegarde / import -----------------------------------------------------------------

export async function backupJson(v, networkId) {
  const built = await verifiedBuild(v, networkId);
  return JSON.stringify({
    kind: 'kcovenants.deadman.v1',
    network: networkId,
    contract: CONTRACT,
    address: v.address,
    owner: { path: "m/44'/111111'/0'/0/0", pubkey: v.ownerPubkey },
    heir: { path: "m/44'/111111'/0'/0/0 (wallet du bénéficiaire)", pubkey: v.heirPubkey },
    inactivityDaa: v.inactivityDaa,
    inactivityApprox: `≈ ${Math.round(daaToMs(v.inactivityDaa) / 86_400_000 * 10) / 10} jours à ${DAA_PER_SECOND} DAA/s`,
    contractVersion: versionOf(v),
    source: sourceOf(v),
    compiler: COMPILER,
    abi: programAbi(SPEC, [built], versionOf(v)),
  }, null, 2);
}

export async function importBackup(text, networkId) {
  let j;
  try { j = JSON.parse(text); } catch { throw new SendError('Fichier illisible (JSON attendu).'); }
  if (j?.kind !== 'kcovenants.deadman.v1') throw new SendError('Ce fichier n’est pas une sauvegarde de dead man switch kCovenants.');
  if (j.network !== networkId) throw new SendError(`Sauvegarde pour le réseau « ${j.network} », alors que l’app est sur « ${networkId} ».`);
  const version = sourceVersion(DEADMAN_SOURCES, j);
  const p = {
    ownerPubkey: String(j.owner?.pubkey ?? '').toLowerCase(),
    heirPubkey: String(j.heir?.pubkey ?? '').toLowerCase(),
    inactivityDaa: Number(j.inactivityDaa),
  };
  const built = await buildDeadman(p, networkId, version);
  if (built.address !== j.address) throw new SendError('L’adresse de la sauvegarde ne correspond pas au contrat recompilé. Import refusé.');
  try { checkImportedAbi(j.abi, programAbi(SPEC, [built], version)); } catch (err) { throw new SendError(err.message); }
  return deadmanRecord(p, built, { imported: true, version });
}

// Exposé uniquement pour les tests de transitions interdites.
export const _internals = { buildTx, sigScriptFor, placeholder, hexToBytes, bytesToHex, inputsFor };
