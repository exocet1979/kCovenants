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
import { versionOf, LATEST_VERSION, CID_VERSION, covenantTx, estimateCovenantFee, continuationOf } from './kip20.js';
import { loadKaspa } from '../node/kaspa.js';
import { compileProgram, entrySigScript, placeholderSigScript, programAbi, checkImportedAbi, sourceVersion } from './program.js';
import { CONTRACT_SPECS } from './specs.ts';
import { withKeys } from '../wallet/wallet.js';
import { SendError, parseKasAmount } from '../wallet/send.js';
import { formatKas, unitFor } from '../wallet/balance.js';
import { ownerPubkeyHex, OWNER } from './timelock.js';
import { pubkeyFromAddress, rawSignature, delayToDaa, MAX_DELAY_DAA, COMPILER, DAA_PER_SECOND, daaToMs } from './vault.js';

// Fins de ligne normalisées : le source est identique quel que soit le poste de build (Git convertit CRLF/LF).
export const LIMIT_SOURCES = Object.freeze({ 1: source.replace(/\r\n/g, '\n'), 2: sourceCid.replace(/\r\n/g, '\n') });
export const LIMIT_SOURCE = LIMIT_SOURCES[LATEST_VERSION];
export const sourceOf = (v) => LIMIT_SOURCES[versionOf(v)];
export const SPEC = CONTRACT_SPECS.limit;
export const CONTRACT = SPEC.contract;
export const MIN_AMOUNT = 20_000_000n;   // 0,2 KAS : sortie minimale (au-dessous, la masse de stockage KIP-9 explose)
export const MAX_INPUTS = 40;

const hexToBytes = (h) => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sumOf = (l) => l.reduce((s, e) => s + BigInt(e.amount), 0n);

function checkParams(p) {
  if (!/^[0-9a-f]{64}$/.test(p.ownerPubkey) || !/^[0-9a-f]{64}$/.test(p.recoveryPubkey)) throw new Error('Clés publiques invalides.');
  if (p.ownerPubkey === p.recoveryPubkey) throw new SendError('La clé de récupération doit être différente de la clé du wallet.', 'recovery');
  if (!Number.isSafeInteger(p.periodDaa) || p.periodDaa < 1 || p.periodDaa > MAX_DELAY_DAA) throw new SendError('Période invalide.', 'period');
  const max = BigInt(p.maxPerPeriod);
  if (max < MIN_AMOUNT) throw new SendError('Le plafond doit être d’au moins 0,2 KAS par période.', 'max');
  if (max > BigInt(Number.MAX_SAFE_INTEGER)) throw new SendError('Plafond trop élevé.', 'max');
}

/**
 * Compile le contrat et calcule son adresse P2SH.
 * @param {{ ownerPubkey: string, recoveryPubkey: string, maxPerPeriod: string|bigint, periodDaa: number }} p
 */
export async function buildLimit(p, networkId, version = LATEST_VERSION) {
  checkParams(p);
  const args = [
    { kind: 'bytes', value: hexToBytes(p.ownerPubkey) },
    { kind: 'bytes', value: hexToBytes(p.recoveryPubkey) },
    { kind: 'int', value: Number(p.maxPerPeriod) },
    { kind: 'int', value: p.periodDaa },
  ];
  // Programme vérifié KCC-1, autorités vérifiées KCC-2, enveloppe P2SH contrôlée (program.js).
  return compileProgram(SPEC, LIMIT_SOURCES[version], args, networkId);
}

export async function newLimitParams(wallet, { recoveryAddress, maxKas, periodMs }, networkId) {
  const p = {
    ownerPubkey: await ownerPubkeyHex(wallet),
    recoveryPubkey: await pubkeyFromAddress(recoveryAddress, networkId),
    maxPerPeriod: String(parseKasAmount(maxKas)),
    periodDaa: delayToDaa(periodMs),
  };
  checkParams(p);
  return p;
}

export function limitRecord(p, built, extra = {}) {
  return {
    kind: 'limit',
    address: built.address,
    ownerPubkey: p.ownerPubkey,
    recoveryPubkey: p.recoveryPubkey,
    maxPerPeriod: String(p.maxPerPeriod),
    periodDaa: p.periodDaa,
    version: LATEST_VERSION,
    createdAt: Date.now(),
    ...extra,
  };
}

const paramsOf = (v) => ({ ownerPubkey: v.ownerPubkey, recoveryPubkey: v.recoveryPubkey, maxPerPeriod: v.maxPerPeriod, periodDaa: v.periodDaa });

export async function verifiedBuild(v, networkId) {
  const built = await buildLimit(paramsOf(v), networkId, versionOf(v));
  if (built.address !== v.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  return built;
}

export async function roleOf(wallet, v) {
  const me = await ownerPubkeyHex(wallet);
  return me === v.ownerPubkey ? 'owner' : me === v.recoveryPubkey ? 'recovery' : null;
}

const outpointKey = (e) => `${e.outpoint.transactionId}:${String(e.outpoint.index).padStart(10, '0')}`;
/** Les plus grosses UTXO d'abord, puis par outpoint : ordre déterministe. */
const byValue = (a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : outpointKey(a) < outpointKey(b) ? -1 : 1);

/**
 * État lu sur le nœud. Le retrait se fait depuis la plus grosse UTXO mûre (âge ≥ période).
 * @returns {{ entries, total, ready: entry|null, allowance: bigint, nextInDaa: number }}
 */
export async function limitState(rpc, v) {
  const [{ entries }, dag] = await Promise.all([rpc.getUtxosByAddresses([v.address]), rpc.getBlockDagInfo()]);
  const virtualDaa = BigInt(dag.virtualDaaScore);
  const period = BigInt(v.periodDaa);
  const age = (e) => virtualDaa - BigInt(e.blockDaaScore);
  const sorted = [...entries].sort(byValue);
  const mature = sorted.filter((e) => age(e) >= period);
  const ready = mature[0] ?? null;
  const max = BigInt(v.maxPerPeriod);
  const allowance = ready ? (BigInt(ready.amount) < max ? BigInt(ready.amount) : max) : 0n;
  const pending = sorted.filter((e) => age(e) < period);
  const nextInDaa = pending.length ? Number(pending.reduce((m, e) => { const r = period - age(e); return r < m ? r : m; }, period)) : 0;
  return { entries: sorted, total: sumOf(entries), ready, allowance, nextInDaa, virtualDaa };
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

/**
 * Sorties d'un retrait : reste au contrat (même index que l'entrée, ici 0) puis destination.
 * Version 2 : le reste est la continuation de l'entrée 0 et garde son Covenant ID.
 */
function withdrawOutputs(entry, amount, fee, v, destination) {
  const value = BigInt(entry.amount);
  const outs = [];
  if (value - amount > 0n) outs.push({ value: value - amount, address: v.address, covenant: continuationOf(entry, 0) });
  outs.push({ value: amount - fee, address: destination });
  return outs;
}

/**
 * Plan d'un retrait de `amount` sompi (frais compris dans ce montant) vers `destination`.
 */
export async function planWithdraw({ connection, limit, networkId, feeRate, amount, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(limit, networkId);
  const st = await limitState(connection.rpc, limit);
  if (!st.entries.length) throw new SendError('Aucun fonds sur cette limite.', 'empty');
  if (!st.ready) throw new SendError('Le plafond de cette période est déjà utilisé. Réessayez à la prochaine période.', 'locked');
  const amt = BigInt(amount);
  const value = BigInt(st.ready.amount);
  if (amt <= 0n) throw new SendError('Montant invalide.', 'amount');
  if (amt > st.allowance) throw new SendError(`Au plus ${formatKas(st.allowance)} ${unitFor(networkId)} sur cette période (plafond du contrat).`, 'amount');
  const rest = value - amt;
  if (rest > 0n && rest < MIN_AMOUNT) throw new SendError('Le reste sur la limite serait trop petit (0,2 KAS minimum) : retirez un peu moins.', 'amount');
  const ins = [{ entry: st.ready, artifact: built.artifact, entryName: 'withdraw', sequence: BigInt(limit.periodDaa) }];
  const fee = await estimate(networkId, ins, (f) => withdrawOutputs(st.ready, amt, f, limit, destination), feeRate, versionOf(limit) === CID_VERSION);
  if (amt - fee < MIN_AMOUNT) throw new SendError('Montant trop petit une fois les frais déduits (0,2 KAS minimum reçus).', 'amount');
  return { op: 'withdraw', limit, networkId, entry: st.ready, amount: amt, fee, received: amt - fee, rest, destination, total: value };
}

export async function planRecover({ connection, limit, networkId, feeRate, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(limit, networkId);
  const st = await limitState(connection.rpc, limit);
  const entries = st.entries.slice(0, MAX_INPUTS);
  if (!entries.length) throw new SendError('Aucun fonds sur cette limite.', 'empty');
  const total = sumOf(entries);
  const ins = entries.map((entry) => ({ entry, artifact: built.artifact, entryName: 'recover' }));
  const fee = await estimate(networkId, ins, (f) => [{ value: total - f, address: destination }], feeRate, versionOf(limit) === CID_VERSION);
  if (total - fee < MIN_AMOUNT) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return { op: 'recover', limit, networkId, entries, total, fee, received: total - fee, destination, skipped: st.entries.length - entries.length };
}

/** Reconstruit la transaction à partir des UTXO ACTUELS, signe avec `signer`, diffuse. */
export async function executePlan({ connection, plan, signer }) {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const { limit, networkId } = plan;
  const built = await verifiedBuild(limit, networkId);
  const st = await limitState(connection.rpc, limit);
  let ins;
  let outs;
  if (plan.op === 'withdraw') {
    const e = st.ready;
    if (!e || outpointKey(e) !== outpointKey(plan.entry) || BigInt(e.amount) !== plan.total) throw new SendError('Les fonds de la limite ont changé depuis le récapitulatif.', 'changed');
    ins = [{ entry: e, artifact: built.artifact, entryName: 'withdraw', sequence: BigInt(limit.periodDaa) }];
    outs = withdrawOutputs(e, plan.amount, plan.fee, limit, plan.destination);
  } else if (plan.op === 'recover') {
    const entries = st.entries.slice(0, MAX_INPUTS);
    if (sumOf(entries) !== plan.total || entries.length !== plan.entries.length) throw new SendError('Les fonds de la limite ont changé depuis le récapitulatif.', 'changed');
    ins = entries.map((entry) => ({ entry, artifact: built.artifact, entryName: 'recover' }));
    outs = [{ value: plan.total - plan.fee, address: plan.destination }];
  } else throw new Error('Opération inconnue.');

  const v2 = versionOf(limit) === CID_VERSION;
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
    if (plan.op === 'withdraw' && /sequence|lock time/i.test(msg)) throw new SendError(`Le réseau refuse : la période n’est pas écoulée (${msg}).`, 'submit');
    throw new SendError(`Le nœud a refusé la transaction : ${msg}`, 'submit');
  } finally {
    unsigned.free?.();
    signed?.free?.();
  }
}

export async function executeWithWallet({ connection, plan, wallet, book, password, role }) {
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

export async function backupJson(v, networkId) {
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

export async function importBackup(text, networkId) {
  let j;
  try { j = JSON.parse(text); } catch { throw new SendError('Fichier illisible (JSON attendu).'); }
  if (j?.kind !== 'kcovenants.limit.v1') throw new SendError('Ce fichier n’est pas une sauvegarde de limite de dépense kCovenants.');
  if (j.network !== networkId) throw new SendError(`Sauvegarde pour le réseau « ${j.network} », alors que l’app est sur « ${networkId} ».`);
  const version = sourceVersion(LIMIT_SOURCES, j);
  const p = {
    ownerPubkey: String(j.owner?.pubkey ?? '').toLowerCase(),
    recoveryPubkey: String(j.recovery?.pubkey ?? '').toLowerCase(),
    maxPerPeriod: String(j.maxPerPeriod),
    periodDaa: Number(j.periodDaa),
  };
  const built = await buildLimit(p, networkId, version);
  if (built.address !== j.address) throw new SendError('L’adresse de la sauvegarde ne correspond pas au contrat recompilé. Import refusé.');
  try { checkImportedAbi(j.abi, programAbi(SPEC, [built], version)); } catch (err) { throw new SendError(err.message); }
  return limitRecord(p, built, { imported: true, version });
}

// Exposé uniquement pour les tests de transitions interdites.
export const _internals = { buildTx, sigScriptFor, placeholder, hexToBytes, bytesToHex };
