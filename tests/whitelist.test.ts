// Non-régression de la liste blanche (src/covenants/whitelist) : destinations, compilation v1 / v2, plans pay (exact,
// « Tout envoyer », rendu replié dans les frais, plusieurs entrées) et recover, transactions construites (signataire
// déterministe), transitions interdites, sauvegarde et import.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as W from '../src/covenants/whitelist.ts';
import { SendError } from '../src/wallet/send.ts';
import { WrongPasswordError } from '../src/wallet/vault-crypto.ts';
import { NETWORK, GOLDEN, FOREIGN, TEST_PASSWORD, resetStorage } from './helpers/fixtures.ts';
import { setupWallet, utxo } from './helpers/wallet-env.ts';
import { sdkRpc, nullable } from './helpers/sdk-fakes.ts';
import { covenantsOf, jsonObject, record } from './helpers/submitted.ts';
import type { FakeUtxo } from './helpers/sdk-fakes.ts';

beforeEach(resetStorage);

const isSendError = (code?: string) => (e: unknown) => e instanceof SendError && (code === undefined || e.code === code);
const msgIs = (re: RegExp, code?: string) => (e: unknown) => isSendError(code)(e) && e instanceof Error && re.test(e.message);
const ser = (o: unknown) => JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const OWNER = GOLDEN.receive0Spk.slice(2, 66);
const RECOVERY = 'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659';
const CID = 'ab'.repeat(32);
const DEST = GOLDEN.receive[2];
const ALLOWED = [
  { address: DEST, spk: '000020e5f6bdf5b57bda6eb0eb2536f20da6a56f44a1fd1a579352a9b8e5348490066dac', label: 'Épargne perso' },
  { address: FOREIGN, spk: '000020dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659ac', label: 'x'.repeat(40) },
];
const PARAMS = { ownerPubkey: OWNER, recoveryPubkey: RECOVERY, allowed: ALLOWED, maxFee: '50000000' };
// Valeurs relevées sur le code JavaScript d'origine.
const G = {
  1: {
    address: 'kaspatest:pr3y2mxm268m6aj2dmd6ccd6ctvkeugmv5uf7an5gagagjpjtk48zhss3gs59',
    exact: { fee: 11667n, tx: '5e83c850fde411cc6655fc0506a05a596dba8a6c02790d8dfc74f0fbe4932ef8' },
    max: { fee: 7064n, tx: '995542249bdf6fb8f1fa2f3a984cd864eae32e94d5a2e15276285c36e6ebed53' },
    fold: { tx: 'c95d28975d346e9100bf0995f8ff98cead304c5154d7938a45949db5c75b0f26' },
    two: { tx: '2c1d227edee69a0b90f72922d6905d8b24ee1b6ca3b616452f21a7778f419486' },
    recover: { fee: 7064n, tx: '0dc3eb2e37ece90e68ae2676c9a8d5a6495e38a8cce32bfc038c9df62b72a66f' },
    backup: '06f7f7245d9012d0b845a053994c7e8416bc7ce48dfa7a6700bc5fb59eaff2d7',
  },
  2: {
    address: 'kaspatest:ppxzj3lynzcvzmdfuzeqkccxhrszfwgd7xvgg8r70f03l47f0xes6e26vellz',
    exact: { fee: 3296n, tx: '3b77df141270c4cc90cfb982b533f6c6bfea961d38cf50f6b533f4c82cc7ed12' },
    max: { fee: 7690n, tx: 'd30e153ae2aaee6c66da4b9d821dc0582b88ec51895dc1c4a488b66fe950a66c' },
    fold: { tx: '23776a2f15950c5c2b0ff3250cba70dc942e4933714379bebb12f5d321a88853' },
    two: { tx: 'b39fd7338596538e938385fb7c32e4d7ddf10c4aa91840d35c4f81eaee54f006' },
    recover: { fee: 7690n, tx: '7ad8726e9f2c7bb33828b2f3de2ee72ac1fb40a39001e46522011222c94beaa3' },
    backup: '2fd8b21d00207c4ef52f15ca2255c6b5e7db4f55c74271cb2d24c9f4716438e2',
  },
} as const;

const fixedSigner = async () => [...new Array<number>(64).fill(7), 1];

async function env(version: 1 | 2) {
  const { wallet, book } = await setupWallet();
  const address = G[version].address;
  const wl = { kind: 'whitelist', address, ...PARAMS, version, createdAt: 1 };
  const list: FakeUtxo[] = [
    { ...(await utxo(1, 300_000_000n, address)), covenantId: CID },
    await utxo(2, 50_000_000n, address),
    await utxo(3, 120_000_000n, address),
  ];
  const submitted: string[] = [];
  const fake = {
    list,
    refuse: nullable<string>(),
    getUtxosByAddresses: async () => ({ entries: fake.list.map((e) => ({ ...e })) }),
    submitTransaction: async ({ transaction }: { transaction: { serializeToObject(): unknown } }) => {
      if (fake.refuse) throw new Error(fake.refuse);
      submitted.push(ser(transaction.serializeToObject()));
      return { transactionId: 'ee'.repeat(32) };
    },
  };
  const rpc = sdkRpc(fake, ['getUtxosByAddresses', 'submitTransaction']);
  return { wallet, book, wl, rpc, connection: { isReady: true, rpc }, submitted };
}

test('destinations : scriptPubKey, libellés, paramètres', async () => {
  assert.equal(await W.spkHexOfAddress(FOREIGN, NETWORK), ALLOWED[1].spk);
  await assert.rejects(W.spkHexOfAddress('x', NETWORK), isSendError('to'));
  assert.equal(W.maxFeeFor('mainnet'), 50_000_000n, 'même minimum de 100 sompi/g que testnet');
  assert.equal(W.maxFeeFor(NETWORK), 50_000_000n);
  const { wallet } = await setupWallet();
  const dests = [{ address: ` ${DEST} `, label: '  Épargne   perso ' }, { address: '' }, { address: FOREIGN, label: 'x'.repeat(50) }];
  assert.deepEqual(await W.newWhitelistParams(wallet, { recoveryAddress: FOREIGN, destinations: dests }, NETWORK), PARAMS);
  await assert.rejects(W.newWhitelistParams(wallet, { recoveryAddress: FOREIGN, destinations: [] }, NETWORK), msgIs(/de 1 à 3 destinations/, 'dest'));
  await assert.rejects(W.newWhitelistParams(wallet, { recoveryAddress: FOREIGN, destinations: [{ address: DEST }, { address: DEST }] }, NETWORK), msgIs(/en double/, 'dest'));
  await assert.rejects(W.newWhitelistParams(wallet, { recoveryAddress: FOREIGN, destinations: [1, 2, 3, 4].map(() => ({ address: FOREIGN })) }, NETWORK), isSendError('dest'));
  await assert.rejects(W.newWhitelistParams(wallet, { recoveryAddress: GOLDEN.receive[0], destinations: dests }, NETWORK), isSendError('recovery'));
  await assert.rejects(W.buildWhitelist({ ...PARAMS, allowed: [{ ...ALLOWED[0], spk: '0001' }] }, NETWORK), msgIs(/Destination invalide/, 'dest'));
  await assert.rejects(W.buildWhitelist({ ...PARAMS, maxFee: '5000000' }, NETWORK), msgIs(/Plafond de frais inattendu/));
});

test('compilation, fiche, recompilation vérifiée, rôle', async () => {
  const { wallet } = await setupWallet();
  for (const version of [1, 2] as const) assert.equal((await W.buildWhitelist(PARAMS, NETWORK, version)).address, G[version].address);
  // Emplacements inutilisés : la première destination est répétée.
  assert.equal((await W.buildWhitelist({ ...PARAMS, allowed: [ALLOWED[0]] }, NETWORK)).address, (await W.buildWhitelist({ ...PARAMS, allowed: [ALLOWED[0]] }, NETWORK)).address);
  const rec = W.whitelistRecord({ ...PARAMS, allowed: [{ ...ALLOWED[0], label: ' a  b ' }, ALLOWED[1]] }, { address: G[2].address });
  assert.deepEqual(Object.keys(rec), ['kind', 'address', 'ownerPubkey', 'recoveryPubkey', 'allowed', 'maxFee', 'version', 'createdAt']);
  assert.equal(rec.allowed[0].label, 'a b');
  assert.equal((await W.verifiedBuild(rec, NETWORK)).address, G[2].address);
  await assert.rejects(W.verifiedBuild({ ...rec, allowed: [ALLOWED[1], ALLOWED[0]] }, NETWORK), msgIs(/ne correspond pas/));
  await assert.rejects(W.verifiedBuild({ ...rec, allowed: [{ ...ALLOWED[0], address: FOREIGN }, ALLOWED[1]] }, NETWORK), msgIs(/Destination enregistrée incohérente/));
  assert.equal(await W.roleOf(wallet, rec), 'owner');
  assert.equal(await W.roleOf(wallet, { ...rec, ownerPubkey: RECOVERY, recoveryPubkey: OWNER }), 'recovery');
  assert.equal(await W.roleOf(wallet, { ...rec, ownerPubkey: RECOVERY }), null);
});

test('état lu sur le nœud', async () => {
  const { wl, rpc } = await env(2);
  const st = await W.whitelistState(rpc, wl);
  assert.deepEqual(st.entries.map((e) => e.amount), [300_000_000n, 120_000_000n, 50_000_000n]);
  assert.equal(st.total, 470_000_000n);
  assert.equal(st.payable, 470_000_000n);
  rpc.list = Array.from({ length: 10 }, (_, i) => ({ ...rpc.list[1], outpoint: { transactionId: rpc.list[1].outpoint.transactionId, index: i } }));
  assert.equal((await W.whitelistState(rpc, wl)).payable, 8n * 50_000_000n);
});

for (const version of [1, 2] as const) {
  test(`plans et transactions v${version} : pay (exact, max, rendu replié, deux entrées), recover`, async () => {
    const { wl, connection, submitted } = await env(version);
    const g = G[version];
    const base = { connection, wl, networkId: NETWORK, feeRate: 1, destination: DEST };
    const run = async (plan: Parameters<typeof W.executePlan>[0]['plan']) => { await W.executePlan({ connection, plan, signer: fixedSigner }); return submitted[submitted.length - 1]; };
    const view = (p: { wl: unknown; entries: { amount: bigint }[] }) => ser({ ...p, wl: undefined, entries: p.entries.map((e) => e.amount) });

    const exact = await W.planPay({ ...base, amount: 100_000_000n });
    assert.equal(view(exact), ser({ op: 'pay', wl: undefined, networkId: NETWORK, entries: [300_000_000n], total: 300_000_000n, amount: 100_000_000n, fee: g.exact.fee, change: 200_000_000n - g.exact.fee, fold: false, destination: DEST, skipped: 0 }));
    const tx = await run(exact);
    assert.equal(sha(tx), g.exact.tx);
    // Version 2 : le rendu garde le Covenant ID de la première entrée ; la destination n'est jamais liée.
    assert.deepEqual(covenantsOf(tx), [null, version === 2 ? { authorizingInput: 0, covenantId: CID } : null]);

    const max = await W.planPay({ ...base, max: true });
    assert.equal(view(max), ser({ op: 'pay', wl: undefined, networkId: NETWORK, entries: [300_000_000n, 120_000_000n, 50_000_000n], total: 470_000_000n, amount: 470_000_000n - g.max.fee, fee: g.max.fee, change: 0n, destination: DEST, skipped: 0 }));
    assert.equal(sha(await run(max)), g.max.tx);

    const fold = await W.planPay({ ...base, amount: 290_000_000n });
    assert.equal(view(fold), ser({ op: 'pay', wl: undefined, networkId: NETWORK, entries: [300_000_000n], total: 300_000_000n, amount: 290_000_000n, fee: 10_000_000n, change: 0n, fold: true, destination: DEST, skipped: 0 }));
    assert.equal(sha(await run(fold)), g.fold.tx);

    const two = await W.planPay({ ...base, amount: 400_000_000n });
    assert.equal(view(two), ser({ op: 'pay', wl: undefined, networkId: NETWORK, entries: [300_000_000n, 120_000_000n], total: 420_000_000n, amount: 400_000_000n, fee: 20_000_000n, change: 0n, fold: true, destination: DEST, skipped: 0 }));
    assert.equal(sha(await run(two)), g.two.tx);

    const r = await W.planRecover({ ...base, destination: GOLDEN.change[0] });
    assert.equal(view(r), ser({ op: 'recover', wl: undefined, networkId: NETWORK, entries: [300_000_000n, 120_000_000n, 50_000_000n], total: 470_000_000n, amount: 470_000_000n - g.recover.fee, fee: g.recover.fee, destination: GOLDEN.change[0], skipped: 0 }));
    assert.equal(sha(await run(r)), g.recover.tx);
  });
}

test('paiement : transitions interdites', async () => {
  const e = await env(2);
  const base = { connection: e.connection, wl: e.wl, networkId: NETWORK, feeRate: 1, destination: DEST };
  await assert.rejects(W.planPay({ ...base, destination: GOLDEN.change[0], amount: 100_000_000n }), msgIs(/pas dans la liste blanche/, 'dest'));
  await assert.rejects(W.planPay({ ...base, amount: 19_999_999n }), msgIs(/Montant minimum/, 'amount'));
  await assert.rejects(W.planPay({ ...base, amount: 470_000_001n }), msgIs(/Fonds insuffisants : au plus 4,7 TKAS/, 'amount'));
  await assert.rejects(W.planPay({ ...base, max: true, feeRate: 10_000 }), msgIs(/au-delà du plafond du contrat/));
  await assert.rejects(W.planPay({ ...base, connection: { isReady: false, rpc: e.rpc }, amount: 1n }), /Aucun nœud connecté/);
  const all = e.rpc.list;
  e.rpc.list = [];
  await assert.rejects(W.planPay({ ...base, amount: 100_000_000n }), isSendError('empty'));
  await assert.rejects(W.planRecover(base), isSendError('empty'));
  e.rpc.list = [{ ...all[1], amount: 20_000_000n }];
  await assert.rejects(W.planPay({ ...base, max: true }), msgIs(/une fois les frais déduits/, 'amount'));
  await assert.rejects(W.planRecover(base), msgIs(/insuffisant pour couvrir les frais/));
});

test('exécution : fonds changés, destination, rôle, signature, refus du nœud', async () => {
  const e = await env(2);
  const base = { connection: e.connection, wl: e.wl, networkId: NETWORK, feeRate: 1, destination: DEST };
  const p = await W.planPay({ ...base, amount: 100_000_000n });
  const r = await W.planRecover(base);
  const all = e.rpc.list;
  e.rpc.list = [all[1], all[2]];
  await assert.rejects(W.executePlan({ connection: e.connection, plan: p, signer: fixedSigner }), isSendError('changed'));
  e.rpc.list = [{ ...all[0], amount: 1n }, all[1], all[2]];
  await assert.rejects(W.executePlan({ connection: e.connection, plan: r, signer: fixedSigner }), isSendError('changed'));
  e.rpc.list = all;
  await assert.rejects(W.executePlan({ connection: e.connection, plan: { ...p, destination: GOLDEN.change[0] }, signer: fixedSigner }), msgIs(/Destination non autorisée/));
  await assert.rejects(W.executePlan({ connection: e.connection, plan: p, signer: async () => [1] }), msgIs(/Signature de taille inattendue \(1 octets\)/, 'submit'));
  e.rpc.refuse = 'mass too high';
  await assert.rejects(W.executePlan({ connection: e.connection, plan: p, signer: fixedSigner }), msgIs(/^Le nœud a refusé la transaction : mass too high$/, 'submit'));
  e.rpc.refuse = null;
  await assert.rejects(W.executePlan({ connection: { isReady: false, rpc: e.rpc }, plan: p, signer: fixedSigner }), /plus connecté/);

  const ww = { connection: e.connection, wallet: e.wallet, book: e.book, password: TEST_PASSWORD };
  await assert.rejects(W.executeWithWallet({ ...ww, plan: p, role: 'recovery' }), msgIs(/ne détient pas la clé requise/));
  await assert.rejects(W.executeWithWallet({ ...ww, plan: r, role: 'owner' }), msgIs(/non autorisée pour ce rôle/));
  await assert.rejects(W.executeWithWallet({ ...ww, plan: p, role: 'owner', password: 'mauvais' }), WrongPasswordError);
  assert.equal(e.submitted.length, 0);
  assert.deepEqual(await W.executeWithWallet({ ...ww, plan: p, role: 'owner' }), { txid: 'ee'.repeat(32) });
});

test('sauvegarde et import (v1 et v2)', async () => {
  for (const version of [1, 2] as const) {
    const { wl } = await env(version);
    const json = await W.backupJson(wl, NETWORK);
    assert.equal(sha(json), G[version].backup);
    const rec = await W.importBackup(json, NETWORK);
    assert.deepEqual({ ...rec, createdAt: 0 }, { kind: 'whitelist', address: G[version].address, ...PARAMS, version, createdAt: 0, imported: true });
    const j = jsonObject(json);
    const bad = (patch: object) => W.importBackup(JSON.stringify({ ...j, ...patch }), NETWORK);
    await assert.rejects(W.importBackup('nul', NETWORK), msgIs(/Fichier illisible/));
    await assert.rejects(bad({ kind: 'x' }), msgIs(/pas une sauvegarde de liste blanche/));
    await assert.rejects(bad({ network: 'testnet-11' }), msgIs(/réseau « testnet-11 »/));
    await assert.rejects(bad({ allowed: [{ ...ALLOWED[0], spk: ALLOWED[1].spk }] }), msgIs(/destination de la sauvegarde est incohérente/));
    await assert.rejects(bad({ allowed: 'x' }), isSendError('dest'));
    await assert.rejects(bad({ address: G[version === 1 ? 2 : 1].address }), msgIs(/ne correspond pas au contrat recompilé/));
    await assert.rejects(bad({ abi: { ...record(j.abi), kcc1: { ...record(record(j.abi).kcc1), template_hash: '00' } } }), msgIs(/ABI KCC-1 \/ KCC-2/));
  }
});

test('outils hex internes', () => {
  assert.deepEqual(W._internals.hexToBytes('ff00'), [255, 0]);
  assert.equal(W._internals.bytesToHex(new Uint8Array([255, 0])), 'ff00');
});
