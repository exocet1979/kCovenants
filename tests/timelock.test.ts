// Non-régression du time-lock (src/covenants/timelock) : clé du propriétaire, compilation v1 / v2, préparation et
// signature du déblocage, transitions interdites (trop tôt, contrat modifié, montant changé, refus du nœud), sauvegarde.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as T from '../src/covenants/timelock.ts';
import { SendError } from '../src/wallet/send.ts';
import { WrongPasswordError } from '../src/wallet/vault-crypto.ts';
import { verifySigScript } from '../src/covenants/kcc1.ts';
import { NETWORK, GOLDEN, FOREIGN, TEST_PASSWORD, resetStorage } from './helpers/fixtures.ts';
import { setupWallet, utxo } from './helpers/wallet-env.ts';
import { sdkRpc, nullable } from './helpers/sdk-fakes.ts';
import { jsonObject } from './helpers/submitted.ts';

beforeEach(resetStorage);

const isSendError = (code?: string) => (e: unknown) => e instanceof SendError && (code === undefined || e.code === code);

const UNLOCK_AT = 1_900_000_000_000;
const OWNER = GOLDEN.receive0Spk.slice(2, 66);
// Valeurs relevées sur le code JavaScript d'origine.
const ADDRESS = {
  1: 'kaspatest:pz2r6mw6qhcvc2vdk38fy334xm2hx264zghvs2f6etnh04ze0x0gwgar3zvyh',
  2: 'kaspatest:ppxd52eklhjy48plvyfxscpukmu4egv40qmu706leezs0pa2pxh6xu2wsp8rk',
} as const;
const FOREIGN_SPK = '000020dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659ac';

interface Submitted { version: number; lockTime: bigint; inputs: { sequence: bigint; sigOpCount: number; computeBudget?: number; signatureScript: string }[]; outputs: { value: bigint; scriptPublicKey: string }[] }

async function env(version: 1 | 2, { now = UNLOCK_AT + 1, amounts = [500_000_000n, 20_000_000n] }: { now?: number; amounts?: bigint[] } = {}) {
  const { wallet, book } = await setupWallet();
  const address = ADDRESS[version];
  const lock = { address, unlockAt: UNLOCK_AT, ownerPubkey: OWNER, version };
  const submitted: Submitted[] = [];
  const fake = {
    utxos: await Promise.all(amounts.map((a, i) => utxo(i + 1, a, address))),
    refuse: nullable<string>(),
    getBlockDagInfo: async () => ({ pastMedianTime: BigInt(now) }),
    getUtxosByAddresses: async () => ({ entries: fake.utxos.map((e) => ({ ...e })) }),
    submitTransaction: async ({ transaction }: { transaction: { serializeToObject(): Submitted } }) => {
      if (fake.refuse) throw new Error(fake.refuse);
      submitted.push(transaction.serializeToObject());
      return { transactionId: 'cd'.repeat(32) };
    },
  };
  const rpc = sdkRpc(fake, ['getBlockDagInfo', 'getUtxosByAddresses', 'submitTransaction']);
  return { wallet, book, lock, rpc, connection: { isReady: true, rpc }, submitted };
}

test('clé du propriétaire : adresse de réception n° 0 (x-only)', async () => {
  const { wallet } = await setupWallet();
  assert.equal(await T.ownerPubkeyHex(wallet), OWNER);
  assert.deepEqual(T.OWNER, { branch: 'receive', index: 0 });
});

test('compilation : versions 1 et 2, date invalide refusée', async () => {
  const { wallet } = await setupWallet();
  const b1 = await T.buildTimeLock(wallet, NETWORK, UNLOCK_AT, 1);
  const b2 = await T.buildTimeLock(wallet, NETWORK, UNLOCK_AT);
  assert.equal(b1.address, ADDRESS[1]);
  assert.equal(b2.address, ADDRESS[2]);
  assert.deepEqual(Object.keys(b1), ['artifact', 'redeemHex', 'address', 'program', 'immutables', 'ownerPubkey', 'version']);
  assert.equal(b1.version, 1);
  assert.equal(b2.version, 2);
  assert.equal(b1.ownerPubkey, OWNER);
  assert.equal(b1.redeemHex.length, 146);
  assert.equal(b2.redeemHex.length, 156);
  assert.equal(T.TIMELOCK_SOURCE, T.TIMELOCK_SOURCES[2]);
  assert.equal(T.sourceOf({ version: 1 }), T.TIMELOCK_SOURCES[1]);
  assert.equal(T.sourceOf({}), T.TIMELOCK_SOURCES[1]);
  for (const bad of [T.LOCK_TIME_THRESHOLD - 1, 1.5e12 + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(T.buildTimeLock(wallet, NETWORK, bad), isSendError('date'));
  }
});

test('outils hex internes', () => {
  assert.deepEqual(T._internals.hexToBytes('00ff10'), [0, 255, 16]);
  assert.equal(T._internals.bytesToHex([0, 255, 16]), '00ff10');
});

for (const version of [1, 2] as const) {
  test(`déblocage v${version} : plan, transaction signée, diffusion`, async () => {
    const { wallet, book, lock, connection, submitted } = await env(version);
    const plan = await T.prepareUnlock({ connection, wallet, lock, destination: FOREIGN, feeRate: 1, networkId: NETWORK });
    const fee = version === 1 ? 3032n : 2916n;
    assert.deepEqual(plan, {
      lock, destination: FOREIGN, total: 520_000_000n, fee, received: 520_000_000n - fee, utxoCount: 2,
      networkTime: UNLOCK_AT + 1, networkId: NETWORK, ignoreTime: false,
    });

    const r = await T.executeUnlock({ connection, wallet, book, plan, password: TEST_PASSWORD });
    assert.deepEqual(r, { txid: 'cd'.repeat(32) });
    assert.equal(submitted.length, 1);
    const tx = submitted[0];
    assert.equal(tx.version, version === 1 ? 0 : 1);
    assert.equal(tx.lockTime, BigInt(UNLOCK_AT));
    assert.deepEqual(tx.outputs.map((o) => [o.value, o.scriptPublicKey]), [[520_000_000n - fee, FOREIGN_SPK]]);
    const built = await T.buildTimeLock(wallet, NETWORK, UNLOCK_AT, version);
    for (const i of tx.inputs) {
      assert.equal(i.sequence, 0n);
      assert.equal(i.sigOpCount, version === 1 ? 1 : 0);
      assert.equal(i.computeBudget, version === 1 ? 0 : 10);
      assert.equal(i.signatureScript.length, version === 1 ? 290 : 302);
      // Script de signature KCC-1 : signature 65 octets (SIGHASH_ALL), tag de unlock(sig), programme.
      assert.equal(verifySigScript(i.signatureScript, built.program, T.ENTRY, 1), true);
      assert.equal(i.signatureScript.slice(2, 132).slice(-2), '01');
    }
  });
}

test('déblocage : transitions interdites', async () => {
  const early = await env(2, { now: UNLOCK_AT });
  await assert.rejects(T.prepareUnlock({ ...early, destination: FOREIGN, feeRate: 1, networkId: NETWORK }), isSendError('locked'));
  // ignoreTime (tests réseau uniquement) : la préparation passe, le nœud reste juge.
  const p = await T.prepareUnlock({ ...early, destination: FOREIGN, feeRate: 1, networkId: NETWORK, ignoreTime: true });
  assert.equal(p.ignoreTime, true);

  const e = await env(2);
  await assert.rejects(T.prepareUnlock({ ...e, connection: { isReady: false, rpc: e.rpc }, destination: FOREIGN, feeRate: 1, networkId: NETWORK }), /Aucun nœud connecté/);
  await assert.rejects(T.prepareUnlock({ ...e, lock: { ...e.lock, address: ADDRESS[1] }, destination: FOREIGN, feeRate: 1, networkId: NETWORK }), /ne correspond pas à l’adresse enregistrée/);
  await assert.rejects(T.prepareUnlock({ ...e, lock: { ...e.lock, unlockAt: UNLOCK_AT + 1 }, destination: FOREIGN, feeRate: 1, networkId: NETWORK }), /ne correspond pas/);

  // Destination saisie ou scannée : adresse valide du réseau, sinon refus sur le champ 'to'.
  for (const destination of ['', 'kaspatest:qqq', FOREIGN.replace('kaspatest:', 'kaspa:')]) {
    await assert.rejects(T.prepareUnlock({ ...e, destination, feeRate: 1, networkId: NETWORK }), isSendError('to'));
  }
  const padded = await T.prepareUnlock({ ...e, destination: `  ${FOREIGN}\n`, feeRate: 1, networkId: NETWORK });
  assert.equal(padded.destination, FOREIGN);
  const own = await T.prepareUnlock({ ...e, destination: GOLDEN.receive[1], feeRate: 1, networkId: NETWORK });
  assert.equal(own.destination, GOLDEN.receive[1]);

  const empty = await env(2, { amounts: [] });
  await assert.rejects(T.prepareUnlock({ ...empty, destination: FOREIGN, feeRate: 1, networkId: NETWORK }), isSendError('empty'));
  const dust = await env(2, { amounts: [1000n] });
  await assert.rejects(T.prepareUnlock({ ...dust, destination: FOREIGN, feeRate: 1, networkId: NETWORK }), /insuffisant pour couvrir les frais/);

  const plan = await T.prepareUnlock({ ...e, destination: FOREIGN, feeRate: 1, networkId: NETWORK });
  await assert.rejects(T.executeUnlock({ ...e, plan, password: 'mauvais' }), WrongPasswordError);
  await assert.rejects(T.executeUnlock({ ...e, connection: { isReady: false, rpc: e.rpc }, plan, password: TEST_PASSWORD }), /plus connecté/);
  e.rpc.refuse = 'transaction is not finalized';
  await assert.rejects(T.executeUnlock({ ...e, plan, password: TEST_PASSWORD }), (err: unknown) => isSendError('submit')(err) && err instanceof Error && /pas encore échu/.test(err.message));
  e.rpc.refuse = 'orphan';
  await assert.rejects(T.executeUnlock({ ...e, plan, password: TEST_PASSWORD }), (err: unknown) => isSendError('submit')(err) && err instanceof Error && /Le nœud a refusé la transaction : orphan/.test(err.message));
  e.rpc.refuse = null;
  e.rpc.utxos = e.rpc.utxos.slice(1);
  await assert.rejects(T.executeUnlock({ ...e, plan, password: TEST_PASSWORD }), isSendError('changed'));
  assert.equal(e.submitted.length, 0);
});

test('sauvegarde : contenu et ABI recalculés', async () => {
  for (const version of [1, 2] as const) {
    const lock = { address: ADDRESS[version], unlockAt: UNLOCK_AT, ownerPubkey: OWNER, version };
    const json = await T.backupJson(lock, NETWORK);
    assert.equal(createHash('sha256').update(json).digest('hex'), version === 1
      ? '41bf773672f1fade8dc9c50c3fe3aa4f1fa1c72901034100a15fa2df18d52f69'
      : '37363c2e77b6e4e65384d8d71b01323a6ba48d12beb8972caaf23a71168a7ad3');
    const j = jsonObject(json);
    assert.equal(j.kind, 'kcovenants.timelock.v1');
    assert.equal(j.contractVersion, version);
    assert.equal(j.unlockAtIso, new Date(UNLOCK_AT).toISOString());
    await assert.rejects(T.backupJson({ ...lock, ownerPubkey: '00'.repeat(32) }, NETWORK), isSendError());
  }
});
