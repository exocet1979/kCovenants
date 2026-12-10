// Envoi de KAS / TKAS depuis l'adresse de réception n° 0, avec le Generator officiel du SDK.
//
// Déroulé en deux temps :
//   1. prepareSend()  : vérifie la saisie, lit les UTXO, estime les frais. Aucun secret n'est utilisé.
//   2. executeSend()  : demande le mot de passe, reconstruit la transaction, vérifie qu'elle correspond
//                       EXACTEMENT au récapitulatif confirmé, signe, diffuse.
// Si quelque chose a changé entre les deux (solde, frais plus élevés), l'envoi est annulé et
// l'utilisateur doit revoir le récapitulatif.

import { loadKaspa } from '../node/kaspa.js';
import { withReceiveKey } from './wallet.js';
import { SOMPI_PER_KAS } from './balance.js';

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

/** Paliers de frais proposés par le nœud (sompi / gramme de masse). */
export async function getFeeTiers(rpc) {
  const { estimate } = await rpc.getFeeEstimate({});
  const pick = (b, id, label) => (b ? { id, label, feeRate: b.feerate, seconds: b.estimatedSeconds } : null);
  const tiers = [
    pick(estimate.lowBuckets?.[0], 'low', 'Économique'),
    pick(estimate.normalBuckets?.[0], 'normal', 'Normal'),
    pick(estimate.priorityBucket, 'priority', 'Prioritaire'),
  ].filter(Boolean);
  // Réseau peu chargé : plusieurs paliers ont le même taux. On ne garde qu'un choix par taux (« Normal » en priorité).
  const normal = tiers.find((t) => t.id === 'normal');
  return tiers.filter((t) => t.id === 'normal' || !normal || t.feeRate !== normal.feeRate)
    .filter((t, i, arr) => arr.findIndex((x) => x.feeRate === t.feeRate) === i);
}

async function fetchEntries(rpc, from) {
  const { entries } = await rpc.getUtxosByAddresses([from]);
  const total = entries.reduce((sum, e) => sum + BigInt(e.amount), 0n);
  return { entries, total };
}

async function generatorSettings({ entries, total }, plan) {
  const { FeeSource } = await loadKaspa();
  return {
    entries,
    outputs: [{ address: plan.to, amount: plan.max ? total : plan.amount }],
    changeAddress: plan.from,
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
    const changeSpk = spkHex(payToAddressScript(plan.from));
    let received = 0n;
    for (const tx of transactions) {
      for (const out of tx.serializeToObject().outputs) {
        const spk = spkHex(out.scriptPublicKey);
        if (spk === destSpk) received += BigInt(out.value);
        else if (spk !== changeSpk) {
          throw new SendError('Transaction inattendue : une sortie ne va ni au destinataire ni à votre adresse. Envoi bloqué.');
        }
      }
    }
    // Envoi à soi-même : destinataire = adresse de rendu, on ne peut pas distinguer les sorties.
    if (plan.to === plan.from) received = plan.max ? utxos.total - BigInt(summary.fees) : plan.amount;
    const fees = BigInt(summary.fees);
    summary.free?.();
    return { transactions, received, fees };
  } catch (err) {
    transactions.forEach((t) => t.free?.());
    summary.free?.();
    throw err;
  }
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
export async function prepareSend({ connection, from, to, amount, max, feeRate, networkId }) {
  if (!connection.isReady) throw new SendError('Aucun nœud connecté.');
  const recipient = await validateRecipient(to, networkId);
  const amountSompi = max ? null : parseKasAmount(amount);

  const utxos = await fetchEntries(connection.rpc, from);
  if (utxos.entries.length === 0) throw new SendError('Aucun fonds disponible sur cette adresse.', 'amount');
  if (!max && amountSompi > utxos.total) throw new SendError('Montant supérieur au solde disponible.', 'amount');

  const plan = { from, to: recipient, amount: amountSompi, max: !!max, feeRate, networkId };
  const { transactions, received, fees } = await buildAndAnalyze(utxos, plan);
  const txCount = transactions.length;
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
    remaining: utxos.total - debited,
    utxoCount: utxos.entries.length,
    txCount,
    toSelf: recipient === from,
  };
}

/**
 * Signe et diffuse le plan confirmé. Reconstruit les transactions à partir des UTXO actuels et
 * refuse de signer si le résultat diffère de ce que l'utilisateur a validé.
 * @returns {Promise<{ txids: string[], finalTxId: string }>}
 */
export async function executeSend({ connection, plan, password }) {
  if (!connection.isReady) throw new SendError('Le nœud n’est plus connecté. Rien n’a été envoyé.');
  const rpc = connection.rpc;

  const utxos = await fetchEntries(rpc, plan.from);
  if (plan.max && utxos.total !== plan.balance) {
    throw new SendError('Le solde a changé depuis le récapitulatif. Vérifiez à nouveau le montant.', 'changed');
  }

  const { transactions, received, fees } = await buildAndAnalyze(utxos, plan);
  try {
    if (fees > plan.fees || received !== plan.received) {
      throw new SendError('Les frais ou le montant ont changé depuis le récapitulatif. Vérifiez-le à nouveau.', 'changed');
    }

    return await withReceiveKey(password, { index: 0, networkId: plan.networkId, expectedAddress: plan.from }, async (key) => {
      const txids = [];
      for (const tx of transactions) {
        tx.sign([key]);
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
      return { txids, finalTxId: txids[txids.length - 1] };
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
