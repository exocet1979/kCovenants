// Non-régression de l'envoi depuis les UTXO du wallet (src/wallet/send) : saisie, frais, sélection des UTXO,
// contrôle des sorties, reconstruction avant signature, dépôt « genesis » KIP-20.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  SendError, addressPrefixFor, parseKasAmount, validateRecipient, validFeeRate, getFeeTiers, MAX_FEE_RATE,
  prepareSend, executeSend,
} from '../src/wallet/send.ts';
import { NETWORK, GOLDEN, FOREIGN, FOREIGN_MAINNET, TEST_PASSWORD, resetStorage } from './helpers/fixtures.ts';
import { setupWallet, utxo } from './helpers/wallet-env.ts';
import { sdkRpc } from './helpers/sdk-fakes.ts';

beforeEach(resetStorage);

const isSendError = (code?: string) => (e: unknown) => e instanceof SendError && e.name === 'SendError' && (code === undefined || e.code === code);

test('préfixe d’adresse par réseau', () => {
  assert.equal(addressPrefixFor('mainnet'), 'kaspa');
  assert.equal(addressPrefixFor('testnet-10'), 'kaspatest');
  assert.equal(addressPrefixFor('devnet'), 'kaspadev');
  assert.equal(addressPrefixFor('simnet'), 'kaspasim');
  assert.throws(() => addressPrefixFor('autre'), isSendError());
});

test('montants en KAS → sompi', () => {
  assert.equal(parseKasAmount('1'), 100_000_000n);
  assert.equal(parseKasAmount('1,5'), 150_000_000n);
  assert.equal(parseKasAmount(' 1.5 '), 150_000_000n);
  assert.equal(parseKasAmount('1 000'), 100_000_000_000n);
  assert.equal(parseKasAmount('1 000,00000001'), 100_000_000_001n);
  assert.equal(parseKasAmount('0.00000001'), 1n);
  assert.equal(parseKasAmount('12.'), 1_200_000_000n);
  for (const bad of ['', 'abc', '1.123456789', '-1', '1,2,3', '.5', null, undefined]) assert.throws(() => parseKasAmount(bad), isSendError('amount'), String(bad));
  assert.throws(() => parseKasAmount('0'), /supérieur à zéro/);
  assert.throws(() => parseKasAmount('0,00000000'), /supérieur à zéro/);
});

test('taux de frais', () => {
  assert.equal(MAX_FEE_RATE, 10_000);
  assert.equal(validFeeRate(1), 1);
  assert.equal(validFeeRate('2.5'), 2.5);
  assert.equal(validFeeRate(10_000), 10_000);
  for (const bad of [0, -1, 10_001, NaN, Infinity, 'x', undefined]) assert.equal(validFeeRate(bad), null);
});

test('paliers de frais du nœud : aberrations écartées, doublons fusionnés', async () => {
  const rpc = (estimate: unknown) => ({ getFeeEstimate: async () => ({ estimate }) });
  const b = (feerate: unknown, estimatedSeconds: unknown) => ({ feerate, estimatedSeconds });
  assert.deepEqual(await getFeeTiers(rpc({ lowBuckets: [b(1, 60)], normalBuckets: [b(2, 10)], priorityBucket: b(3, 1) })), [
    { id: 'low', label: 'Économique', feeRate: 1, seconds: 60 },
    { id: 'normal', label: 'Normal', feeRate: 2, seconds: 10 },
    { id: 'priority', label: 'Prioritaire', feeRate: 3, seconds: 1 },
  ]);
  assert.deepEqual(await getFeeTiers(rpc({ lowBuckets: [b(1, 'x')], normalBuckets: [b(1, 5)], priorityBucket: b(1, 1) })), [
    { id: 'normal', label: 'Normal', feeRate: 1, seconds: 5 },
  ]);
  assert.deepEqual(await getFeeTiers(rpc({ lowBuckets: [b(1, 9)], normalBuckets: [b(99_999, 5)], priorityBucket: b(1, 1) })), [
    { id: 'low', label: 'Économique', feeRate: 1, seconds: 9 },
  ]);
  await assert.rejects(getFeeTiers(rpc({ priorityBucket: b(1e9, 1) })), isSendError('fee'));
  await assert.rejects(getFeeTiers(rpc(undefined)), isSendError('fee'));
});

test('destinataire : format et réseau', async () => {
  assert.equal(await validateRecipient(`  ${FOREIGN} `, NETWORK), FOREIGN);
  await assert.rejects(validateRecipient('kaspatest:invalide', NETWORK), isSendError('to'));
  await assert.rejects(validateRecipient(undefined, NETWORK), isSendError('to'));
  await assert.rejects(validateRecipient(FOREIGN_MAINNET, NETWORK), (e: unknown) => isSendError('to')(e) && e instanceof Error && /autre réseau \(kaspa:\), attendu kaspatest:/.test(e.message));
});

async function env(amounts: bigint[] = [300_000_000n, 50_000_000n]) {
  const { book } = await setupWallet();
  const list = await Promise.all(amounts.map((a, i) => utxo(i + 1, a, GOLDEN.receive[0])));
  const calls: string[] = [];
  const fake = {
    utxos: list,
    getUtxosByAddresses: async (addresses: string[]) => { calls.push(addresses.join(',')); return { entries: fake.utxos.map((u) => ({ ...u })) }; },
    submitTransaction: async (_request?: unknown) => ({ transactionId: 'ab'.repeat(32) }),
  };
  const rpc = sdkRpc(fake, ['getUtxosByAddresses', 'submitTransaction']);
  return { book, rpc, connection: { isReady: true, rpc }, calls };
}

test('préparation d’un envoi : plan, frais, sélection déterministe', async () => {
  const { book, connection, calls } = await env();
  const plan = await prepareSend({ connection, book, to: GOLDEN.receive[2], amount: '1,5', max: false, feeRate: 1, networkId: NETWORK });
  assert.deepEqual(calls, [`${GOLDEN.receive[0]},${GOLDEN.change[0]}`]);
  assert.deepEqual(plan, {
    sources: [GOLDEN.receive[0], GOLDEN.change[0]],
    change: { branch: 'change', index: 0, address: GOLDEN.change[0] },
    to: GOLDEN.receive[2], amount: 150_000_000n, max: false, feeRate: 1, networkId: NETWORK, genesis: false,
    fees: 315_400n, received: 150_000_000n, debited: 150_315_400n, balance: 350_000_000n,
    remaining: 199_684_600n, utxoCount: 2, txCount: 1, inputAddressCount: 1, toSelf: false, covenantId: null,
  });
});

test('préparation « Max » vers une adresse externe', async () => {
  const { book, connection } = await env();
  const plan = await prepareSend({ connection, book, to: FOREIGN, max: true, feeRate: 2, networkId: NETWORK });
  assert.equal(plan.amount, null);
  assert.equal(plan.max, true);
  assert.equal(plan.received + plan.fees, 350_000_000n);
  assert.equal(plan.remaining, 0n);
  assert.equal(plan.toSelf, false);
  assert.ok(plan.fees > 0n);
});

test('préparation : refus', async () => {
  const { book, connection, rpc } = await env();
  const base = { connection, book, to: FOREIGN, amount: '1', max: false, feeRate: 1, networkId: NETWORK };
  await assert.rejects(prepareSend({ ...base, connection: { isReady: false, rpc } }), /Aucun nœud connecté/);
  await assert.rejects(prepareSend({ ...base, to: GOLDEN.change[0] }), (e: unknown) => isSendError('to')(e) && e instanceof Error && /rendu de monnaie/.test(e.message));
  await assert.rejects(prepareSend({ ...base, amount: '4' }), /supérieur au solde/);
  await assert.rejects(prepareSend({ ...base, amount: '3.5' }), isSendError('amount'));
  rpc.utxos = [];
  await assert.rejects(prepareSend(base), /Aucun fonds disponible/);
});

test('exécution : reconstruction vérifiée avant signature', async () => {
  const { book, connection, rpc } = await env();
  const plan = await prepareSend({ connection, book, to: FOREIGN, amount: '1', max: false, feeRate: 1, networkId: NETWORK });
  // Mauvais mot de passe : rien n'est signé.
  await assert.rejects(executeSend({ connection, book, plan, password: 'faux' }), /Mot de passe incorrect/);
  // Nœud déconnecté.
  await assert.rejects(executeSend({ connection: { isReady: false, rpc }, book, plan, password: TEST_PASSWORD }), /plus connecté/);
  // Frais plus élevés qu'au récapitulatif.
  await assert.rejects(executeSend({ connection, book, plan: { ...plan, fees: plan.fees - 1n }, password: TEST_PASSWORD }), isSendError('changed'));
  // Solde changé pour un envoi « Max ».
  const max = await prepareSend({ connection, book, to: FOREIGN, max: true, feeRate: 1, networkId: NETWORK });
  rpc.utxos = rpc.utxos.slice(0, 1);
  await assert.rejects(executeSend({ connection, book, plan: max, password: TEST_PASSWORD }), isSendError('changed'));
  // UTXO sur une adresse qui n'est pas au wallet.
  rpc.utxos = [await utxo(9, 400_000_000n, FOREIGN)];
  await assert.rejects(executeSend({ connection, book, plan: { ...plan, fees: 10n ** 9n }, password: TEST_PASSWORD }), /adresse inconnue/);
});

test('exécution : signature puis diffusion (le SDK exige un vrai RpcClient pour la diffusion)', async () => {
  const { book, connection } = await env();
  const plan = await prepareSend({ connection, book, to: FOREIGN, amount: '1', max: false, feeRate: 1, networkId: NETWORK });
  await assert.rejects(executeSend({ connection, book, plan, password: TEST_PASSWORD }), (e: unknown) =>
    isSendError('submit')(e) && e instanceof Error && /Le nœud a refusé la transaction/.test(e.message) && 'txids' in e && Array.isArray(e.txids) && e.txids.length === 0);
});

test('dépôt genesis KIP-20 : plan, signature, diffusion', async () => {
  const { book, connection } = await env();
  const plan = await prepareSend({ connection, book, to: GOLDEN.receive[1], amount: '1', max: false, feeRate: 1, networkId: NETWORK, genesis: true });
  assert.equal(plan.genesis, true);
  assert.equal(plan.fees, 2072n);
  assert.equal(plan.received, 100_000_000n);
  assert.equal(plan.covenantId, '3986dd70546c2d19edcfd744465d184542c1058b8189ac5c76a0593afe8b3bbc');
  assert.equal(plan.toSelf, false); // adresse n° 1 pas encore suivie par le carnet
  assert.equal(plan.remaining, 350_000_000n - 100_002_072n);
  const submitted: unknown[] = [];
  connection.rpc.submitTransaction = async (r: unknown) => { submitted.push(r); return { transactionId: 'cd'.repeat(32) }; };
  const res = await executeSend({ connection, book, plan, password: TEST_PASSWORD });
  assert.deepEqual(res, { txids: ['cd'.repeat(32)], finalTxId: 'cd'.repeat(32), usedChange: true, covenantId: plan.covenantId });
  assert.equal(submitted.length, 1);
  const sent = submitted[0];
  assert.ok(typeof sent === 'object' && sent !== null && 'allowOrphan' in sent && sent.allowOrphan === false);
});
