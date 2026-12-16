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

// Fins de ligne normalisées : le source est identique quel que soit le poste de build (Git convertit CRLF/LF).
export const WHITELIST_SOURCES = Object.freeze({ 1: source.replace(/\r\n/g, '\n'), 2: sourceCid.replace(/\r\n/g, '\n') });
export const WHITELIST_SOURCE = WHITELIST_SOURCES[LATEST_VERSION];
export const sourceOf = (v) => WHITELIST_SOURCES[versionOf(v)];
export const SPEC = CONTRACT_SPECS.whitelist;
export const CONTRACT = SPEC.contract;
export const MAX_DESTINATIONS = 3;
// Plafond de frais par transaction, inscrit dans le contrat. Sur testnet le minimum est 100 sompi/gramme
// (100 × mainnet) et la masse de stockage KIP-9 d'une sortie de 0,2 KAS dépasse 50 000 grammes.
export const maxFeeFor = (networkId) => (networkId === 'mainnet' ? 5_000_000n : 50_000_000n);
export const MIN_AMOUNT = 20_000_000n;  // 0,2 KAS : sortie minimale (au-dessous, la masse de stockage KIP-9 explose)
export const PAY_MAX_INPUTS = 8;        // bornes du contrat (MAX_INPUTS / MAX_OUTPUTS)
export const RECOVER_MAX_INPUTS = 40;

const hexToBytes = (h) => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sumOf = (l) => l.reduce((s, e) => s + BigInt(e.amount), 0n);
const outpointKey = (e) => `${e.outpoint.transactionId}:${String(e.outpoint.index).padStart(10, '0')}`;
const byValue = (a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : outpointKey(a) < outpointKey(b) ? -1 : 1);

/**
 * scriptPubKey complet d'une adresse, tel que le lit OpTxOutputSpk : 2 octets de version (0) + script.
 * Seules les adresses de version 0 (P2PK Schnorr, P2PK ECDSA, P2SH) sont acceptées.
 */
export async function spkHexOfAddress(address, networkId) {
  const addr = await validateRecipient(address, networkId);
  const { payToAddressScript } = await loadKaspa();
  const spk = payToAddressScript(addr);
  if (Number(spk.version) !== 0) throw new SendError('Type d’adresse non pris en charge.', 'dest');
  const script = typeof spk.script === 'string' ? spk.script : bytesToHex(spk.script);
  return `0000${script.toLowerCase()}`;
}

function checkParams(p, networkId) {
  if (!/^[0-9a-f]{64}$/.test(p.ownerPubkey) || !/^[0-9a-f]{64}$/.test(p.recoveryPubkey)) throw new Error('Clés publiques invalides.');
  if (p.ownerPubkey === p.recoveryPubkey) throw new SendError('La clé de récupération doit être différente de la clé du wallet.', 'recovery');
  if (!Array.isArray(p.allowed) || p.allowed.length < 1 || p.allowed.length > MAX_DESTINATIONS) {
    throw new SendError(`Indiquez de 1 à ${MAX_DESTINATIONS} destinations autorisées.`, 'dest');
  }
  for (const d of p.allowed) if (!/^0000[0-9a-f]{60,80}$/.test(d.spk)) throw new SendError('Destination invalide.', 'dest');
  if (new Set(p.allowed.map((d) => d.spk)).size !== p.allowed.length) throw new SendError('Une destination est en double.', 'dest');
  if (BigInt(p.maxFee) !== maxFeeFor(networkId)) throw new SendError('Plafond de frais inattendu pour ce réseau.');
}

const paramsOf = (v) => ({ ownerPubkey: v.ownerPubkey, recoveryPubkey: v.recoveryPubkey, allowed: v.allowed, maxFee: v.maxFee });

/** Compile le contrat et calcule son adresse P2SH. Les emplacements inutilisés reprennent la première destination. */
export async function buildWhitelist(p, networkId, version = LATEST_VERSION) {
  checkParams(p, networkId);
  const slot = (i) => hexToBytes((p.allowed[i] ?? p.allowed[0]).spk);
  const args = [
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

const cleanLabel = (x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);

/** `destinations` : [{ address, label }] — le libellé reste local (il n'entre pas dans le contrat). */
export async function newWhitelistParams(wallet, { recoveryAddress, destinations }, networkId) {
  const allowed = [];
  for (const d of destinations) {
    const address = String(d?.address ?? '').trim();
    if (!address) continue;
    allowed.push({ address: await validateRecipient(address, networkId), spk: await spkHexOfAddress(address, networkId), label: cleanLabel(d.label) });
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

export function whitelistRecord(p, built, extra = {}) {
  return {
    kind: 'whitelist',
    address: built.address,
    ownerPubkey: p.ownerPubkey,
    recoveryPubkey: p.recoveryPubkey,
    allowed: p.allowed.map((d) => ({ address: d.address, spk: d.spk, label: cleanLabel(d.label) })),
    maxFee: String(p.maxFee),
    version: LATEST_VERSION,
    createdAt: Date.now(),
    ...extra,
  };
}

export async function verifiedBuild(v, networkId) {
  const built = await buildWhitelist(paramsOf(v), networkId, versionOf(v));
  if (built.address !== v.address) throw new SendError('Le contrat recompilé ne correspond pas à l’adresse enregistrée. Opération bloquée.');
  // Les adresses affichées doivent correspondre aux scriptPubKey compilés.
  for (const d of v.allowed) {
    if ((await spkHexOfAddress(d.address, networkId)) !== d.spk) throw new SendError('Destination enregistrée incohérente. Opération bloquée.');
  }
  return built;
}

export async function roleOf(wallet, v) {
  const me = await ownerPubkeyHex(wallet);
  return me === v.ownerPubkey ? 'owner' : me === v.recoveryPubkey ? 'recovery' : null;
}

export async function whitelistState(rpc, v) {
  const { entries } = await rpc.getUtxosByAddresses([v.address]);
  const sorted = [...entries].sort(byValue);
  const payable = sorted.slice(0, PAY_MAX_INPUTS);
  return { entries: sorted, total: sumOf(sorted), payable: sumOf(payable) };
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
 * Sorties d'un paiement : destination autorisée, puis rendu vers le contrat s'il y en a.
 * Version 2 : le rendu garde le Covenant ID de la première entrée (`first`).
 */
function payOutputs(total, amount, fee, v, destination, foldChange, first) {
  const outs = [{ value: amount, address: destination }];
  const change = total - amount - fee;
  if (change > 0n && !foldChange) outs.push({ value: change, address: v.address, covenant: continuationOf(first, 0) });
  return outs;
}

/**
 * Plan d'un paiement vers une destination autorisée. `amount` = montant reçu par la destination
 * (frais en plus), ou `max: true` pour tout envoyer (frais déduits).
 */
export async function planPay({ connection, wl, networkId, feeRate, amount, max = false, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const dest = wl.allowed.find((d) => d.address === destination);
  if (!dest) throw new SendError('Cette destination n’est pas dans la liste blanche.', 'dest');
  const built = await verifiedBuild(wl, networkId);
  const v2 = versionOf(wl) === CID_VERSION;
  const st = await whitelistState(connection.rpc, wl);
  if (!st.entries.length) throw new SendError('Aucun fonds sur cette liste blanche.', 'empty');
  const pool = st.entries.slice(0, PAY_MAX_INPUTS);
  const unit = unitFor(networkId);
  const maxFee = BigInt(wl.maxFee);

  if (max) {
    const ins = pool.map((entry) => ({ entry, artifact: built.artifact, entryName: 'pay' }));
    const total = sumOf(pool);
    const fee = await estimate(networkId, ins, (f) => [{ value: total - f, address: destination }], feeRate, v2);
    if (fee > maxFee) throw new SendError(`Frais estimés (${formatKas(fee)} ${unit}) au-delà du plafond du contrat (${formatKas(maxFee)} ${unit}).`);
    if (total - fee < MIN_AMOUNT) throw new SendError('Montant trop petit une fois les frais déduits (0,2 KAS minimum).', 'amount');
    return { op: 'pay', wl, networkId, entries: pool, total, amount: total - fee, fee, change: 0n, destination, skipped: st.entries.length - pool.length };
  }

  const amt = BigInt(amount);
  if (amt < MIN_AMOUNT) throw new SendError('Montant minimum : 0,2 KAS.', 'amount');
  let smallChange = false;
  for (let n = 1; n <= pool.length; n++) {
    const sel = pool.slice(0, n);
    const total = sumOf(sel);
    if (total < amt) continue;
    const ins = sel.map((entry) => ({ entry, artifact: built.artifact, entryName: 'pay' }));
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

export async function planRecover({ connection, wl, networkId, feeRate, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(wl, networkId);
  const v2 = versionOf(wl) === CID_VERSION;
  const st = await whitelistState(connection.rpc, wl);
  const entries = st.entries.slice(0, RECOVER_MAX_INPUTS);
  if (!entries.length) throw new SendError('Aucun fonds sur cette liste blanche.', 'empty');
  const total = sumOf(entries);
  const ins = entries.map((entry) => ({ entry, artifact: built.artifact, entryName: 'recover' }));
  const fee = await estimate(networkId, ins, (f) => [{ value: total - f, address: destination }], feeRate, v2);
  if (total - fee < MIN_AMOUNT) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return { op: 'recover', wl, networkId, entries, total, amount: total - fee, fee, destination, skipped: st.entries.length - entries.length };
}

/** Reconstruit la transaction à partir des UTXO ACTUELS (mêmes outpoints exigés), signe avec `signer`, diffuse. */
export async function executePlan({ connection, plan, signer }) {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const { wl, networkId } = plan;
  const built = await verifiedBuild(wl, networkId);
  const v2 = versionOf(wl) === CID_VERSION;
  const st = await whitelistState(connection.rpc, wl);
  const live = new Map(st.entries.map((e) => [outpointKey(e), e]));
  const entries = plan.entries.map((e) => live.get(outpointKey(e)));
  if (entries.some((e) => !e) || sumOf(entries) !== plan.total) throw new SendError('Les fonds de la liste blanche ont changé depuis le récapitulatif.', 'changed');
  const entryName = plan.op === 'pay' ? 'pay' : 'recover';
  if (plan.op === 'pay' && !wl.allowed.some((d) => d.address === plan.destination)) throw new SendError('Destination non autorisée.');
  const ins = entries.map((entry) => ({ entry, artifact: built.artifact, entryName }));
  const outs = plan.op === 'pay'
    ? payOutputs(plan.total, plan.amount, plan.fee, wl, plan.destination, plan.fold || plan.change === 0n, entries[0])
    : [{ value: plan.amount, address: plan.destination }];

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
    throw new SendError(`Le nœud a refusé la transaction : ${err?.message || String(err)}`, 'submit');
  } finally {
    unsigned.free?.();
    signed?.free?.();
  }
}

export async function executeWithWallet({ connection, plan, wallet, book, password, role }) {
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

export async function backupJson(v, networkId) {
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

export async function importBackup(text, networkId) {
  let j;
  try { j = JSON.parse(text); } catch { throw new SendError('Fichier illisible (JSON attendu).'); }
  if (j?.kind !== 'kcovenants.whitelist.v1') throw new SendError('Ce fichier n’est pas une sauvegarde de liste blanche kCovenants.');
  if (j.network !== networkId) throw new SendError(`Sauvegarde pour le réseau « ${j.network} », alors que l’app est sur « ${networkId} ».`);
  const version = sourceVersion(WHITELIST_SOURCES, j);
  const allowed = [];
  for (const d of Array.isArray(j.allowed) ? j.allowed : []) {
    const spk = await spkHexOfAddress(d?.address, networkId);
    if (spk !== String(d?.spk ?? '').toLowerCase()) throw new SendError('Une destination de la sauvegarde est incohérente. Import refusé.');
    allowed.push({ address: String(d.address).trim(), spk, label: cleanLabel(d.label) });
  }
  const p = {
    ownerPubkey: String(j.owner?.pubkey ?? '').toLowerCase(),
    recoveryPubkey: String(j.recovery?.pubkey ?? '').toLowerCase(),
    allowed,
    maxFee: String(j.maxFee),
  };
  const built = await buildWhitelist(p, networkId, version);
  if (built.address !== j.address) throw new SendError('L’adresse de la sauvegarde ne correspond pas au contrat recompilé. Import refusé.');
  try { checkImportedAbi(j.abi, programAbi(SPEC, [built], version)); } catch (err) { throw new SendError(err.message); }
  return whitelistRecord(p, built, { imported: true, version });
}

// Exposé uniquement pour les tests de transitions interdites.
export const _internals = { buildTx, sigScriptFor, placeholder, hexToBytes, bytesToHex };
