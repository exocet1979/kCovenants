// Vault avec clé de récupération : contrat Silverscript `vault.sil`, compilé dans le navigateur par le
// compilateur officiel (WASM), payé en P2SH. Voir vault.sil pour les règles exactes.
//
// Un vault = mêmes paramètres, deux adresses P2SH :
//   - vaultAddress      : état unvaulting = false (« au coffre ») ;
//   - unvaultingAddress : état unvaulting = true  (« retrait en cours », délai d'opposition).
//
// Cycle de vie :
//   dépôt (envoi normal vers vaultAddress)
//   → unvault  (clé owner)    : vaultAddress → unvaultingAddress, même montant moins les frais (≤ maxFee par entrée)
//   → complete (clé owner)    : après `delayDaa` de score DAA d'âge, vers la destination choisie
//   ↘ recover  (clé recovery) : depuis l'une ou l'autre adresse, à tout moment, vers la destination choisie
//
// Les deux clés sont des clés « adresse de réception n° 0 » : celle du wallet qui crée le vault (owner) et celle
// d'un autre wallet (recovery), désigné par son adresse de réception n° 0.
//
// Version 2 (vault.cid.sil, nouveaux vaults) : chaque dépôt fait par l'app crée un Covenant ID (KIP-20), que
// l'unvault transmet au retrait en cours (même index d'entrée et de sortie). La version 1 (vault.sil) reste celle
// des vaults existants : leur adresse dépend du source exact du contrat.

import source from './vault.sil?raw';
import sourceCid from './vault.cid.sil?raw';
import { versionOf, LATEST_VERSION, CID_VERSION, covenantTx, estimateCovenantFee, continuationOf } from './kip20.ts';
import { loadKaspa } from '../node/kaspa.ts';
import { compileProgram, entrySigScript, placeholderSigScript, programAbi, checkImportedAbi, sourceVersion, COMPILER } from './program.ts';
import { continuationProgram, bytesToHex as hex } from './kcc1.ts';
import { CONTRACT_SPECS } from './specs.ts';
import { withKeys } from '../wallet/wallet.ts';
import { SendError } from '../wallet/send.ts';
import { ownerPubkeyHex, OWNER } from './timelock.ts';

// Fins de ligne normalisées : le source est identique quel que soit le poste de build (Git convertit CRLF/LF).
export const VAULT_SOURCES = Object.freeze({ 1: source.replace(/\r\n/g, '\n'), 2: sourceCid.replace(/\r\n/g, '\n') });
export const VAULT_SOURCE = VAULT_SOURCES[LATEST_VERSION];
export const sourceOf = (v) => VAULT_SOURCES[versionOf(v)];
export const SPEC = CONTRACT_SPECS.vault;
export const CONTRACT = SPEC.contract;
export const DAA_PER_SECOND = 10;            // Kaspa : 10 blocs par seconde (mesuré sur testnet-10)
export const MAX_FEE_PER_INPUT = 1_000_000n; // sompi (0,01 KAS) : frais maximum par entrée lors de l'unvault.
// Sur testnet-10, le minimum est de 100 sompi/gramme et une entrée de vault pèse ≈ 1 970 g (≈ 0,002 KAS) : marge ×5.
export const MIN_UNVAULT_ENTRY = 10_000_000n; // 0,1 KAS : un dépôt plus petit n'est pas retiré (protège contre la poussière)
export const MAX_INPUTS = 40;                // ≈ 1 970 g par entrée : reste sous la masse maximale d'une transaction
export const MAX_DELAY_DAA = 2 ** 32 - 1;    // borne imposée par le compilateur pour this.ageDaa
export { COMPILER };

const hexToBytes = (h) => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export const delayToDaa = (ms) => Math.round((ms / 1000) * DAA_PER_SECOND);
export const daaToMs = (daa) => Math.round((daa / DAA_PER_SECOND) * 1000);

/**
 * Clé publique x-only (hex) d'une adresse Kaspa standard (P2PK Schnorr) du bon réseau.
 * C'est ainsi que l'utilisateur désigne la clé de récupération.
 */
export async function pubkeyFromAddress(address, networkId) {
  const { Address, payToAddressScript } = await loadKaspa();
  const a = String(address || '').trim();
  const prefix = networkId.startsWith('testnet') ? 'kaspatest' : networkId.startsWith('devnet') ? 'kaspadev' : 'kaspa';
  if (!Address.validate(a)) throw new SendError('Adresse invalide.', 'recovery');
  if (!a.startsWith(`${prefix}:`)) throw new SendError(`L’adresse doit commencer par « ${prefix}: » sur ce réseau.`, 'recovery');
  const addr = new Address(a);
  try {
    if (addr.version !== 'PubKey') {
      throw new SendError('Il faut une adresse de wallet standard (clé Schnorr), pas une adresse de contrat ni ECDSA.', 'recovery');
    }
  } finally { addr.free?.(); }
  const spk = payToAddressScript(a);
  const script = String(spk.script ?? '').toLowerCase();
  // P2PK Schnorr : OP_DATA_32 <clé x-only> OP_CHECKSIG
  if (!/^20[0-9a-f]{64}ac$/.test(script)) throw new SendError('Adresse non prise en charge.', 'recovery');
  return script.slice(2, 66);
}

function constructorArgs(p, unvaulting) {
  return [
    { kind: 'bytes', value: hexToBytes(p.ownerPubkey) },
    { kind: 'bytes', value: hexToBytes(p.recoveryPubkey) },
    { kind: 'int', value: p.delayDaa },
    { kind: 'int', value: Number(p.maxFee) },
    { kind: 'bool', value: unvaulting },
  ];
}

function checkParams(p) {
  if (!/^[0-9a-f]{64}$/.test(p.ownerPubkey) || !/^[0-9a-f]{64}$/.test(p.recoveryPubkey)) throw new Error('Clés publiques invalides.');
  if (p.ownerPubkey === p.recoveryPubkey) throw new SendError('La clé de récupération doit être différente de la clé du wallet.', 'recovery');
  if (!Number.isSafeInteger(p.delayDaa) || p.delayDaa < 1 || p.delayDaa > MAX_DELAY_DAA) throw new SendError('Délai invalide.', 'delay');
  if (BigInt(p.maxFee) !== MAX_FEE_PER_INPUT) throw new Error('Plafond de frais inattendu.');
}

/**
 * Compile le contrat dans ses deux états et calcule les deux adresses P2SH.
 * Chaque programme est vérifié selon KCC-1 (program.js), puis la transition `unvault` l'est aussi :
 * l'adresse « retrait en cours » DOIT être la continuation KCC-1 §3.7.5 de l'adresse « au coffre »
 *   R_next = template.prefix || EncodeState({ unvaulting: true }) || template.suffix
 * c'est-à-dire le même template (même hash) avec le seul champ d'état `unvaulting` changé.
 * @param {{ ownerPubkey: string, recoveryPubkey: string, delayDaa: number, maxFee: string|bigint }} p
 */
export async function buildVault(p, networkId, version = LATEST_VERSION) {
  checkParams(p);
  const out = {};
  for (const [name, unvaulting] of [['vaulted', false], ['unvaulting', true]]) {
    out[name] = await compileProgram(SPEC, VAULT_SOURCES[version], constructorArgs(p, unvaulting), networkId);
  }
  const a = out.vaulted.program;
  const b = out.unvaulting.program;
  const next = continuationProgram(a.template.prefix, [{ type: 'bool', value: true }], a.template.suffix);
  if (a.state.values[0] !== false || b.state.values[0] !== true || a.template.hash !== b.template.hash || hex(next) !== b.programHex) {
    throw new Error('KCC-1 : la transition « unvault » ne produit pas la continuation attendue. Opération bloquée.');
  }
  return { ...out, vaultAddress: out.vaulted.address, unvaultingAddress: out.unvaulting.address };
}

/** Paramètres d'un nouveau vault : owner = adresse de réception n° 0 de ce wallet. */
export async function newVaultParams(wallet, recoveryAddress, delayMs, networkId) {
  const ownerPubkey = await ownerPubkeyHex(wallet);
  const recoveryPubkey = await pubkeyFromAddress(recoveryAddress, networkId);
  const delayDaa = delayToDaa(delayMs);
  const p = { ownerPubkey, recoveryPubkey, delayDaa, maxFee: String(MAX_FEE_PER_INPUT) };
  checkParams(p);
  return p;
}

/** Fiche enregistrée localement (données publiques uniquement). */
export function vaultRecord(p, built, extra = {}) {
  return {
    kind: 'vault',
    address: built.vaultAddress,           // identifiant
    unvaultingAddress: built.unvaultingAddress,
    ownerPubkey: p.ownerPubkey,
    recoveryPubkey: p.recoveryPubkey,
    delayDaa: p.delayDaa,
    maxFee: String(p.maxFee),
    version: LATEST_VERSION,
    createdAt: Date.now(),
    ...extra,
  };
}

const paramsOf = (v) => ({ ownerPubkey: v.ownerPubkey, recoveryPubkey: v.recoveryPubkey, delayDaa: v.delayDaa, maxFee: v.maxFee });

/** Recompile et vérifie qu'on retrouve exactement les adresses enregistrées. */
export async function verifiedBuild(v, networkId) {
  const built = await buildVault(paramsOf(v), networkId, versionOf(v));
  if (built.vaultAddress !== v.address || built.unvaultingAddress !== v.unvaultingAddress) {
    throw new SendError('Le contrat recompilé ne correspond pas aux adresses enregistrées. Opération bloquée.');
  }
  return built;
}

/** Rôle du wallet chargé vis-à-vis du vault : 'owner', 'recovery' ou null. */
export async function roleOf(wallet, v) {
  const me = await ownerPubkeyHex(wallet);
  return me === v.ownerPubkey ? 'owner' : me === v.recoveryPubkey ? 'recovery' : null;
}

/**
 * État du vault lu sur le nœud.
 * @returns {{ vaulted: {entries, total}, unvaulting: {entries, total, matured, remainingDaa}, virtualDaa: bigint }}
 */
export async function vaultState(rpc, v) {
  const [{ entries }, dag] = await Promise.all([
    rpc.getUtxosByAddresses([v.address, v.unvaultingAddress]),
    rpc.getBlockDagInfo(),
  ]);
  const virtualDaa = BigInt(dag.virtualDaaScore);
  const addrOf = (e) => e.address?.toString?.() ?? String(e.address);
  const vaulted = entries.filter((e) => addrOf(e) === v.address);
  const unv = entries.filter((e) => addrOf(e) === v.unvaultingAddress);
  const sum = (l) => l.reduce((s, e) => s + BigInt(e.amount), 0n);
  const delay = BigInt(v.delayDaa);
  const age = (e) => virtualDaa - BigInt(e.blockDaaScore);
  const matured = unv.filter((e) => age(e) >= delay);
  const remainingDaa = unv.length ? Number(unv.reduce((m, e) => { const r = delay - age(e); return r > m ? r : m; }, 0n)) : 0;
  return {
    vaulted: { entries: vaulted, total: sum(vaulted) },
    unvaulting: { entries: unv, total: sum(unv), matured, maturedTotal: sum(matured), remainingDaa: Math.max(0, remainingDaa) },
    virtualDaa,
  };
}

// --- Construction des transactions --------------------------------------------------

/**
 * @param {Array<{ entry, sigScript, sequence }>} ins
 * @param {Array<{ value: bigint, address: string }>} outs
 */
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

/**
 * Description d'une dépense : pour chaque entrée, l'artefact (état) et l'entrée du contrat appelée.
 * `outputsFor(fee)` renvoie les sorties pour un montant de frais donné.
 */
async function estimate(networkId, ins, outputsFor, feeRate, v2) {
  const withPh = [];
  for (const x of ins) withPh.push({ ...x, sigScript: await placeholder(x.artifact, x.entryName), budget: SPEC.budget[x.entryName] });
  return estimateCovenantFee({ networkId, inputs: withPh, v2, feeRate, build: (f) => buildTx(withPh, outputsFor(f), v2) });
}

/**
 * Sélection déterministe des UTXO dépensés : les plus gros d'abord (puis par outpoint), au plus MAX_INPUTS.
 * Le plan et la transaction signée sélectionnent donc les mêmes entrées.
 */
function pick(list, min = 0n) {
  const key = (e) => `${e.outpoint.transactionId}:${String(e.outpoint.index).padStart(10, '0')}`;
  return list
    .filter((e) => BigInt(e.amount) >= min)
    .sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : key(a) < key(b) ? -1 : 1))
    .slice(0, MAX_INPUTS);
}
const sumOf = (l) => l.reduce((s, e) => s + BigInt(e.amount), 0n);

/** Répartit des frais totaux sur n entrées (arrondi vers le haut). */
const perInput = (fee, n) => (fee + BigInt(n) - 1n) / BigInt(n);

/** Récupération : en priorité les fonds en retrait (menacés), puis ceux au coffre ; MAX_INPUTS au total. */
function recoverSelection(st) {
  const unvaulting = pick(st.unvaulting.entries);
  const vaulted = pick(st.vaulted.entries).slice(0, MAX_INPUTS - unvaulting.length);
  return { vaulted, unvaulting };
}

/** Plans (non signés) des trois opérations. */
export async function planUnvault({ connection, vault, networkId, feeRate }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(vault, networkId);
  const st = await vaultState(connection.rpc, vault);
  if (!st.vaulted.entries.length) throw new SendError('Aucun fonds au coffre.', 'empty');
  const entries = pick(st.vaulted.entries, MIN_UNVAULT_ENTRY);
  if (!entries.length) throw new SendError('Les sommes au coffre sont trop petites pour être retirées (0,1 KAS minimum par dépôt).', 'empty');
  const spends = entries.map((entry) => ({ entry, artifact: built.vaulted.artifact, entryName: 'unvault' }));
  const outputsFor = (fee) => {
    const f = perInput(fee, entries.length);
    return entries.map((e, i) => ({ value: BigInt(e.amount) - f, address: built.unvaultingAddress, covenant: continuationOf(e, i) }));
  };
  const fee = await estimate(networkId, spends, outputsFor, feeRate, versionOf(vault) === CID_VERSION);
  const feeEach = perInput(fee, entries.length);
  if (feeEach > BigInt(vault.maxFee)) throw new SendError('Frais réseau trop élevés pour le plafond du contrat. Réessayez plus tard.');
  if (entries.some((e) => BigInt(e.amount) <= feeEach)) throw new SendError('Une des sommes au coffre est trop petite pour couvrir les frais.');
  const total = sumOf(entries);
  return { op: 'unvault', skipped: st.vaulted.entries.length - entries.length, vault, networkId, entries, total, fee: feeEach * BigInt(entries.length), received: total - feeEach * BigInt(entries.length), destination: built.unvaultingAddress, feeEach };
}

export async function planComplete({ connection, vault, networkId, feeRate, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(vault, networkId);
  const st = await vaultState(connection.rpc, vault);
  const entries = pick(st.unvaulting.matured);
  if (!st.unvaulting.entries.length) throw new SendError('Aucun retrait en cours.', 'empty');
  if (!entries.length) throw new SendError('Le délai d’opposition n’est pas encore écoulé.', 'locked');
  const total = sumOf(entries);
  const spends = entries.map((entry) => ({ entry, artifact: built.unvaulting.artifact, entryName: 'complete', sequence: BigInt(vault.delayDaa) }));
  const fee = await estimate(networkId, spends, (f) => [{ value: total - f, address: destination }], feeRate, versionOf(vault) === CID_VERSION);
  if (fee >= total) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return { op: 'complete', vault, networkId, entries, total, fee, received: total - fee, destination };
}

export async function planRecover({ connection, vault, networkId, feeRate, destination }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const built = await verifiedBuild(vault, networkId);
  const st = await vaultState(connection.rpc, vault);
  const spendsOf = (list, artifact) => list.map((entry) => ({ entry, artifact, entryName: 'recover' }));
  const sel = recoverSelection(st);
  const spends = [...spendsOf(sel.vaulted, built.vaulted.artifact), ...spendsOf(sel.unvaulting, built.unvaulting.artifact)];
  if (!spends.length) throw new SendError('Le vault est vide.', 'empty');
  const total = sumOf(sel.vaulted) + sumOf(sel.unvaulting);
  const fee = await estimate(networkId, spends, (f) => [{ value: total - f, address: destination }], feeRate, versionOf(vault) === CID_VERSION);
  if (fee >= total) throw new SendError('Montant insuffisant pour couvrir les frais.');
  return { op: 'recover', skipped: st.vaulted.entries.length + st.unvaulting.entries.length - spends.length, vault, networkId, entries: spends.map((s) => s.entry), total, fee, received: total - fee, destination };
}

/**
 * Reconstruit la transaction d'un plan à partir des UTXO ACTUELS, la signe avec `signer` et la diffuse.
 * `signer(tx, inputIndex)` renvoie la signature Schnorr brute (65 octets, sighash inclus).
 * Si les fonds ont changé depuis le récapitulatif, rien n'est signé.
 */
export async function executePlan({ connection, plan, signer }) {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const { vault, networkId } = plan;
  const built = await verifiedBuild(vault, networkId);
  const st = await vaultState(connection.rpc, vault);
  let spends;
  let outs;
  if (plan.op === 'unvault') {
    const sel = pick(st.vaulted.entries, MIN_UNVAULT_ENTRY);
    if (sumOf(sel) !== plan.total || sel.length !== plan.entries.length) throw new SendError('Les fonds au coffre ont changé depuis le récapitulatif.', 'changed');
    spends = sel.map((entry) => ({ entry, artifact: built.vaulted.artifact, entryName: 'unvault' }));
    outs = sel.map((e, i) => ({ value: BigInt(e.amount) - plan.feeEach, address: built.unvaultingAddress, covenant: continuationOf(e, i) }));
  } else if (plan.op === 'complete') {
    const m = pick(st.unvaulting.matured);
    if (sumOf(m) !== plan.total || m.length !== plan.entries.length) throw new SendError('Les fonds en retrait ont changé depuis le récapitulatif.', 'changed');
    spends = m.map((entry) => ({ entry, artifact: built.unvaulting.artifact, entryName: 'complete', sequence: BigInt(vault.delayDaa) }));
    outs = [{ value: plan.total - plan.fee, address: plan.destination }];
  } else if (plan.op === 'recover') {
    const sel = recoverSelection(st);
    if (sumOf(sel.vaulted) + sumOf(sel.unvaulting) !== plan.total || sel.vaulted.length + sel.unvaulting.length !== plan.entries.length) {
      throw new SendError('Les fonds du vault ont changé depuis le récapitulatif.', 'changed');
    }
    spends = [
      ...sel.vaulted.map((entry) => ({ entry, artifact: built.vaulted.artifact, entryName: 'recover' })),
      ...sel.unvaulting.map((entry) => ({ entry, artifact: built.unvaulting.artifact, entryName: 'recover' })),
    ];
    outs = [{ value: plan.total - plan.fee, address: plan.destination }];
  } else {
    throw new Error('Opération inconnue.');
  }

  const v2 = versionOf(vault) === CID_VERSION;
  const ins = [];
  for (const s of spends) ins.push({ ...s, sigScript: await placeholder(s.artifact, s.entryName) });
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
    if (/sequence|not finalized|lock/i.test(msg) && plan.op === 'complete') {
      throw new SendError(`Le réseau refuse : le délai d’opposition n’est pas écoulé (${msg}).`, 'submit');
    }
    throw new SendError(`Le nœud a refusé la transaction : ${msg}`, 'submit');
  } finally {
    unsigned.free?.();
    signed?.free?.();
  }
}

/** Signe avec la clé de l'adresse de réception n° 0 du wallet (mot de passe requis), puis exécute. */
export async function executeWithWallet({ connection, plan, wallet, book, password, role }) {
  const expected = role === 'recovery' ? plan.vault.recoveryPubkey : plan.vault.ownerPubkey;
  if ((await ownerPubkeyHex(wallet)) !== expected) throw new SendError('Ce wallet ne détient pas la clé requise pour cette opération.');
  if (plan.op === 'recover' ? role !== 'recovery' : role !== 'owner') throw new SendError('Opération non autorisée pour ce rôle.');
  const { createInputSignature } = await loadKaspa();
  const ownerEntry = { ...OWNER, address: book.cache.receive[OWNER.index] };
  return withKeys(password, { networkId: plan.networkId, entries: [ownerEntry] }, ([key]) => executePlan({
    connection,
    plan,
    signer: (tx, i) => rawSignature(createInputSignature(tx, i, key)),
  }));
}

/** createInputSignature renvoie la signature précédée de son opcode de push (0x41) : on garde les 65 octets. */
export function rawSignature(hex) {
  let sig = hexToBytes(hex);
  if (sig.length === 66 && sig[0] === 0x41) sig = sig.slice(1);
  // 64 octets Schnorr + 1 octet de type de hachage. Seul SIGHASH_ALL (0x01) est accepté : une signature
  // qui n'engagerait pas toutes les entrées et sorties pourrait être réutilisée dans une autre transaction.
  if (sig.length !== 65 || sig[64] !== 0x01) throw new Error('Signature inattendue : seul SIGHASH_ALL est accepté. Opération annulée.');
  return sig;
}

// --- Sauvegarde / import ----------------------------------------------------------------

export async function backupJson(v, networkId) {
  const built = await verifiedBuild(v, networkId);
  return JSON.stringify({
    kind: 'kcovenants.vault.v1',
    network: networkId,
    contract: CONTRACT,
    vaultAddress: v.address,
    unvaultingAddress: v.unvaultingAddress,
    owner: { path: "m/44'/111111'/0'/0/0", pubkey: v.ownerPubkey },
    recovery: { path: "m/44'/111111'/0'/0/0 (wallet de récupération)", pubkey: v.recoveryPubkey },
    delayDaa: v.delayDaa,
    delayApprox: `≈ ${Math.round(daaToMs(v.delayDaa) / 60_000)} min à ${DAA_PER_SECOND} DAA/s`,
    maxFeePerInput: String(v.maxFee),
    contractVersion: versionOf(v),
    source: sourceOf(v),
    compiler: COMPILER,
    abi: programAbi(SPEC, [built.vaulted, built.unvaulting], versionOf(v)),
  }, null, 2);
}

/** Lit une sauvegarde, recompile le contrat et vérifie les deux adresses avant d'accepter. */
export async function importBackup(text, networkId) {
  let j;
  try { j = JSON.parse(text); } catch { throw new SendError('Fichier illisible (JSON attendu).'); }
  if (j?.kind !== 'kcovenants.vault.v1') throw new SendError('Ce fichier n’est pas une sauvegarde de vault kCovenants.');
  if (j.network !== networkId) throw new SendError(`Sauvegarde pour le réseau « ${j.network} », alors que l’app est sur « ${networkId} ».`);
  const version = sourceVersion(VAULT_SOURCES, j);
  const p = {
    ownerPubkey: String(j.owner?.pubkey ?? '').toLowerCase(),
    recoveryPubkey: String(j.recovery?.pubkey ?? '').toLowerCase(),
    delayDaa: Number(j.delayDaa),
    maxFee: String(j.maxFeePerInput),
  };
  const built = await buildVault(p, networkId, version);
  if (built.vaultAddress !== j.vaultAddress || built.unvaultingAddress !== j.unvaultingAddress) {
    throw new SendError('Les adresses de la sauvegarde ne correspondent pas au contrat recompilé. Import refusé.');
  }
  try { checkImportedAbi(j.abi, programAbi(SPEC, [built.vaulted, built.unvaulting], version)); } catch (err) { throw new SendError(err.message); }
  return vaultRecord(p, built, { imported: true, version });
}

// Exposé uniquement pour les tests de transitions interdites.
export const _internals = { buildTx, sigScriptFor, placeholder, hexToBytes, bytesToHex };
