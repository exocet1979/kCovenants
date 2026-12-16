// Envoi de KAS / TKAS depuis toutes les adresses du wallet HD, avec le Generator officiel du SDK.
// Les UTXO de toutes les adresses suivies sont utilisables ; le rendu de monnaie va sur une adresse
// de rendu dédiée (m/44'/111111'/0'/1/i), jamais réutilisée après un envoi.
//
// Déroulé en deux temps :
//   1. prepareSend()  : vérifie la saisie, lit les UTXO, estime les frais. Aucun secret n'est utilisé.
//   2. executeSend()  : demande le mot de passe, reconstruit la transaction, vérifie qu'elle correspond
//                       EXACTEMENT au récapitulatif confirmé, signe, diffuse.
// Si quelque chose a changé entre les deux (solde, frais plus élevés), l'envoi est annulé et
// l'utilisateur doit revoir le récapitulatif.

import { loadKaspa } from '../node/kaspa.ts';
import { withKeys } from './wallet.ts';
import { SOMPI_PER_KAS } from './balance.ts';
import { buildGenesis } from '../covenants/kip20.ts';

export class SendError extends Error {
  constructor(message, code) { super(message); this.name = 'SendError'; this.code = code; }
}

export function addressPrefixFor(networkId) {
  if (networkId === 'mainnet') return 'kaspa';
  if (networkId.startsWith('testnet')) return 'kaspatest';
  if (networkId.startsWith('devnet')) return 'kaspadev';
  if (networkId.startsWith('simnet')) return 'kaspasim';
  throw new SendError(`Réseau inconnu : ${networkId}`);
}

/** « 1,5 » ou « 1.5 » → sompi (BigInt). Lève une SendError si le format est invalide. */
export function parseKasAmount(input) {
  const s = String(input ?? '').trim().replace(/[\s ]/g, '').replace(',', '.');
  if (!/^\d+(\.\d{0,8})?$/.test(s)) {
    throw new SendError('Montant invalide (8 décimales maximum).', 'amount');
  }
  const [whole, frac = ''] = s.split('.');
  const sompi = BigInt(whole) * SOMPI_PER_KAS + BigInt(frac.padEnd(8, '0') || '0');
  if (sompi <= 0n) throw new SendError('Le montant doit être supérieur à zéro.', 'amount');
  return sompi;
}

export async function validateRecipient(to, networkId) {
  const { Address } = await loadKaspa();
  const addr = String(to ?? '').trim();
  if (!Address.validate(addr)) throw new SendError('Adresse invalide.', 'to');
  const expected = addressPrefixFor(networkId);
  const prefix = new Address(addr).prefix;
  if (prefix !== expected) {
    throw new SendError(`Cette adresse est pour un autre réseau (${prefix}:), attendu ${expected}:.`, 'to');
  }
  return addr;
}

/**
 * Plafond du taux de frais accepté (sompi / gramme). Le taux vient du nœud, souvent public : un nœud
 * défaillant ou malveillant pourrait proposer un taux aberrant et vider une partie des fonds en frais.
 * À ce plafond, une transaction courante (≈ 2 000 g) coûte au plus ≈ 0,2 KAS.
 */
export const MAX_FEE_RATE = 10_000;

/** Taux de frais utilisable : nombre fini, strictement positif, au plus MAX_FEE_RATE. Sinon null. */
export function validFeeRate(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= MAX_FEE_RATE ? n : null;
}

/** Paliers de frais proposés par le nœud (sompi / gramme de masse). Les taux aberrants sont écartés. */
export async function getFeeTiers(rpc) {
  const { estimate } = await rpc.getFeeEstimate({});
  const pick = (b, id, label) => {
    const feeRate = validFeeRate(b?.feerate);
    return feeRate == null ? null : { id, label, feeRate, seconds: Number(b.estimatedSeconds) || 0 };
  };
  const tiers = [
    pick(estimate?.lowBuckets?.[0], 'low', 'Économique'),
    pick(estimate?.normalBuckets?.[0], 'normal', 'Normal'),
    pick(estimate?.priorityBucket, 'priority', 'Prioritaire'),
  ].filter(Boolean);
  if (!tiers.length) {
    throw new SendError(`Le nœud propose des frais invalides ou anormalement élevés (plus de ${MAX_FEE_RATE} sompi/g). Opération bloquée : changez de nœud.`, 'fee');
  }
  // Réseau peu chargé : plusieurs paliers ont le même taux. On ne garde qu'un choix par taux (« Normal » en priorité).
  const normal = tiers.find((t) => t.id === 'normal');
  return tiers.filter((t) => t.id === 'normal' || !normal || t.feeRate !== normal.feeRate)
    .filter((t, i, arr) => arr.findIndex((x) => x.feeRate === t.feeRate) === i);
}

async function fetchEntries(rpc, sources) {
  const { entries } = await rpc.getUtxosByAddresses(sources);
  // Ordre déterministe (le nœud renvoie les UTXO dans un ordre variable) : le plan confirmé et la
  // transaction signée sélectionnent alors les mêmes entrées. Les plus gros montants d'abord.
  entries.sort((a, b) => {
    const d = BigInt(b.amount) - BigInt(a.amount);
    if (d !== 0n) return d > 0n ? 1 : -1;
    const ta = String(a.outpoint.transactionId);
    const tb = String(b.outpoint.transactionId);
    return ta === tb ? a.outpoint.index - b.outpoint.index : (ta < tb ? -1 : 1);
  });
  const total = entries.reduce((sum, e) => sum + BigInt(e.amount), 0n);
  return { entries, total };
}

async function generatorSettings({ entries, total }, plan) {
  const { FeeSource } = await loadKaspa();
  return {
    entries,
    outputs: [{ address: plan.to, amount: plan.max ? total : plan.amount }],
    changeAddress: plan.change.address,
    // « Max » : les frais sont déduits du montant reçu, pour vider l'adresse sans reste.
    priorityFee: plan.max ? { amount: 0n, source: FeeSource.ReceiverPays } : 0n,
    feeRate: plan.feeRate,
    networkId: plan.networkId,
  };
}

/**
 * Construit les transactions (non signées) et les analyse à partir de leurs sorties réelles :
 * chaque sortie doit aller soit au destinataire, soit à notre adresse de rendu de monnaie.
 * L'appelant doit libérer `transactions` (free) après usage.
 */
async function buildAndAnalyze(utxos, plan) {
  if (plan.genesis) return buildGenesisPlan(utxos, plan);
  const { createTransactions, payToAddressScript } = await loadKaspa();
  let result;
  try {
    result = await createTransactions(await generatorSettings(utxos, plan));
  } catch (err) {
    throw new SendError(explainSdkError(err), 'amount');
  }
  const { transactions, summary } = result;
  try {
    const destSpk = spkHex(payToAddressScript(plan.to));
    const changeSpk = spkHex(payToAddressScript(plan.change.address));
    let received = 0n;
    let hasChange = false;
    for (const tx of transactions) {
      for (const out of tx.serializeToObject().outputs) {
        const spk = spkHex(out.scriptPublicKey);
        if (spk === destSpk) received += BigInt(out.value);
        else if (spk === changeSpk) hasChange = true;
        else {
          throw new SendError('Transaction inattendue : une sortie ne va ni au destinataire ni à votre adresse. Envoi bloqué.');
        }
      }
    }
    const fees = BigInt(summary.fees);
    summary.free?.();
    return { transactions, received, fees, hasChange };
  } catch (err) {
    transactions.forEach((t) => t.free?.());
    summary.free?.();
    throw err;
  }
}

/**
 * Dépôt « genesis » (KIP-20) : une seule transaction version 1, construite ici (le Generator du SDK ne sait pas
 * lier une sortie à un nouveau Covenant ID). Même interface que les PendingTransaction utilisées ci-dessus.
 */
async function buildGenesisPlan(utxos, plan) {
  const { signTransaction, payToAddressScript } = await loadKaspa();
  const g = await buildGenesis({
    entries: utxos.entries, to: plan.to, amount: plan.amount, max: plan.max,
    change: plan.change.address, feeRate: plan.feeRate, networkId: plan.networkId,
  });
  if (!g) {
    throw new SendError('Dépôt impossible en une seule transaction : le rendu de monnaie serait trop petit pour le réseau '
      + '(masse de stockage, KIP-9), ou les fonds sont répartis en trop de petites sommes. Déposez un peu moins, utilisez « Max », '
      + 'ou regroupez d’abord vos fonds en envoyant le « Max » vers votre propre adresse.', 'amount');
  }
  const { tx } = g;
  // Contrôle des sorties, comme pour un envoi normal : le covenant, puis au plus un rendu vers notre adresse.
  const outs = tx.serializeToObject().outputs;
  const destSpk = spkHex(payToAddressScript(plan.to));
  const changeSpk = spkHex(payToAddressScript(plan.change.address));
  if (spkHex(outs[0].scriptPublicKey) !== destSpk || BigInt(outs[0].value) !== g.received
    || outs.slice(1).some((o) => spkHex(o.scriptPublicKey) !== changeSpk || o.covenant)) {
    tx.free?.();
    throw new SendError('Transaction inattendue : une sortie ne va ni au contrat ni à votre adresse. Envoi bloqué.');
  }
  const pending = {
    covenantId: g.covenantId,
    serializeToObject: () => tx.serializeToObject(),
    sign: (keys) => { signTransaction(tx, keys, true); },
    submit: async (rpc) => String((await rpc.submitTransaction({ transaction: tx, allowOrphan: false })).transactionId),
    free: () => tx.free?.(),
  };
  return { transactions: [pending], received: g.received, fees: g.fee, hasChange: g.hasChange };
}

/** Script public au format « version (u16, hex) + script », quelle que soit sa représentation. */
function spkHex(spk) {
  if (typeof spk === 'string') return spk.toLowerCase();
  const o = typeof spk?.toJSON === 'function' ? spk.toJSON() : spk;
  return (Number(o.version).toString(16).padStart(4, '0') + String(o.script)).toLowerCase();
}

/**
 * Prépare et estime un envoi. Aucun secret n'est utilisé.
 * @returns {Promise<object>} le « plan » à présenter à l'utilisateur pour confirmation.
 */
export async function prepareSend({ connection, book, to, amount, max, feeRate, networkId, genesis = false }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const recipient = await validateRecipient(to, networkId);
  const amountSompi = max ? null : parseKasAmount(amount);

  const change = book.changeAddress;
  if (recipient === change.address) throw new SendError('Cette adresse est réservée au rendu de monnaie du wallet.', 'to');
  const sources = book.trackedAddresses();
  const utxos = await fetchEntries(connection.rpc, sources);
  if (utxos.entries.length === 0) throw new SendError('Aucun fonds disponible dans le wallet.', 'amount');
  if (!max && amountSompi > utxos.total) throw new SendError('Montant supérieur au solde disponible.', 'amount');

  // genesis : dépôt sur un covenant version 2, qui crée son Covenant ID (KIP-20) — voir covenants/kip20.js.
  const plan = { sources, change, to: recipient, amount: amountSompi, max: !!max, feeRate, networkId, genesis: !!genesis };
  const { transactions, received, fees } = await buildAndAnalyze(utxos, plan);
  const txCount = transactions.length;
  const covenantId = transactions[0]?.covenantId ?? null;
  transactions.forEach((t) => t.free?.());

  if (received <= 0n) throw new SendError('Solde insuffisant pour couvrir les frais.', 'amount');
  if (!max && received !== amountSompi) throw new SendError('Montant construit différent du montant saisi. Envoi bloqué.');
  const debited = received + fees;
  if (debited > utxos.total) throw new SendError('Solde insuffisant pour couvrir le montant et les frais.', 'amount');
  return {
    ...plan,
    fees,
    received,
    debited,
    balance: utxos.total,
    // Envoi vers une adresse du wallet : le montant reste dans le wallet, seuls les frais sont perdus.
    remaining: book.lookup(recipient) ? utxos.total - fees : utxos.total - debited,
    utxoCount: utxos.entries.length,
    txCount,
    inputAddressCount: new Set(utxos.entries.map((e) => addrOf(e))).size,
    toSelf: !!book.lookup(recipient),
    covenantId,
  };
}

/**
 * Signe et diffuse le plan confirmé. Reconstruit les transactions à partir des UTXO actuels et
 * refuse de signer si le résultat diffère de ce que l'utilisateur a validé.
 * @returns {Promise<{ txids: string[], finalTxId: string }>}
 */
export async function executeSend({ connection, book, plan, password }) {
  const resolve = (a) => {
    const e = book.lookup(a);
    if (!e) throw new SendError('UTXO inattendu sur une adresse inconnue. Envoi bloqué.');
    return e;
  };
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const rpc = connection.rpc;

  const utxos = await fetchEntries(rpc, plan.sources);
  if (plan.max && utxos.total !== plan.balance) {
    throw new SendError('Le solde a changé depuis le récapitulatif. Vérifiez à nouveau le montant.', 'changed');
  }

  const { transactions, received, fees, hasChange } = await buildAndAnalyze(utxos, plan);
  try {
    if (fees > plan.fees || received !== plan.received) {
      throw new SendError('Les frais ou le montant ont changé depuis le récapitulatif. Vérifiez-le à nouveau.', 'changed');
    }

    // Clés nécessaires : celles des adresses dont les UTXO sont dépensés (y compris le rendu,
    // pour les transactions intermédiaires d'un envoi en plusieurs étapes).
    const needed = new Map();
    for (const e of utxos.entries) needed.set(addrOf(e), null);
    needed.set(plan.change.address, null);
    const entries = [...needed.keys()].map((a) => (a === plan.change.address ? plan.change : resolve(a)));

    return await withKeys(password, { networkId: plan.networkId, entries }, async (keys) => {
      const txids = [];
      for (const tx of transactions) {
        tx.sign(keys, false);
        try {
          txids.push(await tx.submit(rpc));
        } catch (err) {
          const e = new SendError(
            txids.length
              ? `Diffusion interrompue après ${txids.length} transaction(s) sur ${transactions.length} : ${explainSdkError(err)}`
              : `Le nœud a refusé la transaction : ${explainSdkError(err)}`,
            'submit',
          );
          e.txids = txids;
          throw e;
        }
      }
      return { txids, finalTxId: txids[txids.length - 1], usedChange: hasChange || transactions.length > 1, covenantId: transactions[0]?.covenantId ?? null };
    });
  } finally {
    transactions.forEach((t) => t.free?.());
  }
}

function explainSdkError(err) {
  const msg = err?.message || String(err);
  if (/insufficient/i.test(msg)) return 'Solde insuffisant pour couvrir le montant et les frais.';
  if (/storage mass/i.test(msg)) return 'Montant trop petit : il dépasse la limite de « storage mass » du réseau (KIP-9). Envoyez un montant plus élevé.';
  return msg;
}

function addrOf(entry) {
  const a = entry.address ?? entry.entry?.address;
  return a?.toString?.() ?? String(a);
}
