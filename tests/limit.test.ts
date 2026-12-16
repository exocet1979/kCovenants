// Non-régression de la limite de dépense (src/covenants/limit) : paramètres, compilation v1 / v2, état lu sur le nœud,
// plans withdraw / recover, transactions construites (signataire déterministe), transitions interdites, sauvegarde.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as L from '../src/covenants/limit.ts';
import { SendError } from '../src/wallet/send.ts';
import { WrongPasswordError } from '../src/wallet/vault-crypto.ts';
import { NETWORK, GOLDEN, FOREIGN, TEST_PASSWORD, resetStorage } from './helpers/fixtures.ts';
import { setupWallet, utxo } from './helpers/wallet-env.ts';
import { sdkRpc, nullable } from './helpers/sdk-fakes.ts';
import { inputsOf, jsonObject, outputsOf, record } from './helpers/submitted.ts';
import { prop } from '../src/util/json.ts';

beforeEach(resetStorage);

const isSendError = (code?: string) => (e: unknown) => e instanceof SendError && (code === undefined || e.code === code);
const msgIs = (re: RegExp, code?: string) => (e: unknown) => isSendError(code)(e) && e instanceof Error && re.test(e.message);
const ser = (o: unknown) => JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const OWNER = GOLDEN.receive0Spk.slice(2, 66);
const RECOVERY = 'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659';
const CID = 'ab'.repeat(32);
const PARAMS = { ownerPubkey: OWNER, recoveryPubkey: RECOVERY, maxPerPeriod: '100000000', periodDaa: 36000 };
// Valeurs relevées sur le code JavaScript d'origine.
const G = {
  1: {
    address: 'kaspatest:pz7clwqu9nz6l6y96dphje5uat0gnpxluzashqz2mkp77q7s90le5qf5w9h4k',
    withdraw: { fee: 17504n, tx: 'd1d62756b5fd74bad0fbf8f97eab0b1a140e87808a4daf907fd0f5fe75f46865' },
    recover: { fee: 4541n, tx: '64dc9e4f9355ddaf972f9f99e3d0872fbcb8b1350c1902b67b00f55c9b74a45d' },
    backup: '048ca5e9ef9b5f6c3bae2a141588dc343f4a523f50fbe555c199f1d841c7204b',
  },
  2: {
    address: 'kaspatest:pzmrrnmg253qw4fv7d2wsharnnr3xqtch8lqnxxm3rh8zx7v404tq3jjg6s0f',
    withdraw: { fee: 2324n, tx: '0b7e09479e7e18ed636941cc44da4f617fd1230b13f075beef905bfe6d22aac4' },
    recover: { fee: 4589n, tx: 'e0cd082162cdb164a0d8c23fcaf98803d0fa168100f6bb896ededd0d67c66f82' },
    backup: 'ee5e85eef5dadfbd95902ecb48ca1fea63fc3411d8520083d181382b76b9e039',
  },
} as const;

// Plan altéré après coup (opération inconnue) : refusé à l'exécution par la garde défensive.
const withOp = <P extends object>(plan: P, op: string): P => { const bad = { ...plan }; Reflect.set(bad, 'op', op); return bad; };
const fixedSigner = async () => [...new Array<number>(64).fill(7), 1];

async function env(version: 1 | 2) {
  const { wallet, book } = await setupWallet();
  const address = G[version].address;
  const limit = { kind: 'limit', address, ...PARAMS, version, createdAt: 1 };
  // DAA virtuel 50 000, période 36 000 : 3 KAS (lignée CID) et 0,5 KAS mûrs, 5 KAS pas encore mûr.
  const list = [
    { ...(await utxo(1, 300_000_000n, address)), blockDaaScore: 1000n, covenantId: CID },
    { ...(await utxo(2, 50_000_000n, address)), blockDaaScore: 1000n },
    { ...(await utxo(3, 500_000_000n, address)), blockDaaScore: 45_000n },
  ];
  const submitted: string[] = [];
  const fake = {
    list,
    refuse: nullable<string>(),
    getUtxosByAddresses: async () => ({ entries: fake.list.map((e) => ({ ...e })) }),
    getBlockDagInfo: async () => ({ virtualDaaScore: 50_000n }),
    submitTransaction: async ({ transaction }: { transaction: { serializeToObject(): unknown } }) => {
      if (fake.refuse) throw new Error(fake.refuse);
      submitted.push(ser(transaction.serializeToObject()));
      return { transactionId: 'ee'.repeat(32) };
    },
  };
  const rpc = sdkRpc(fake, ['getUtxosByAddresses', 'getBlockDagInfo', 'submitTransaction']);
  return { wallet, book, limit, rpc, connection: { isReady: true, rpc }, submitted };
}

test('paramètres et compilation', async () => {
  const { wallet } = await setupWallet();
  assert.deepEqual(await L.newLimitParams(wallet, { recoveryAddress: FOREIGN, maxKas: '1', periodMs: 3_600_000 }, NETWORK), PARAMS);
  await assert.rejects(L.newLimitParams(wallet, { recoveryAddress: GOLDEN.receive[0], maxKas: '1', periodMs: 3_600_000 }, NETWORK), isSendError('recovery'));
  await assert.rejects(L.newLimitParams(wallet, { recoveryAddress: FOREIGN, maxKas: '0,1', periodMs: 3_600_000 }, NETWORK), isSendError('max'));
  // Plafond minimum à la création : 0,25 KAS (0,2 KAS ne permettait aucun retrait, frais compris).
  for (const maxKas of ['0,2', '0,24999999']) {
    await assert.rejects(L.newLimitParams(wallet, { recoveryAddress: FOREIGN, maxKas, periodMs: 3_600_000 }, NETWORK), msgIs(/au moins 0,25 KAS/, 'max'));
  }
  assert.equal((await L.newLimitParams(wallet, { recoveryAddress: FOREIGN, maxKas: '0,25', periodMs: 3_600_000 }, NETWORK)).maxPerPeriod, '25000000');
  await assert.rejects(L.newLimitParams(wallet, { recoveryAddress: FOREIGN, maxKas: 'x', periodMs: 3_600_000 }, NETWORK), isSendError('amount'));
  await assert.rejects(L.newLimitParams(wallet, { recoveryAddress: FOREIGN, maxKas: '1', periodMs: 0 }, NETWORK), isSendError('period'));
  await assert.rejects(L.buildLimit({ ...PARAMS, maxPerPeriod: String(Number.MAX_SAFE_INTEGER + 2) }, NETWORK), msgIs(/trop élevé/, 'max'));
  await assert.rejects(L.buildLimit({ ...PARAMS, recoveryPubkey: 'zz' }, NETWORK), /Clés publiques invalides/);
  for (const version of [1, 2] as const) assert.equal((await L.buildLimit(PARAMS, NETWORK, version)).address, G[version].address);
  assert.equal((await L.buildLimit(PARAMS, NETWORK)).address, G[2].address);
  assert.equal(L.LIMIT_SOURCE, L.LIMIT_SOURCES[2]);
  assert.equal(L.sourceOf({ version: 2 }), L.LIMIT_SOURCES[2]);
});

test('fiche, recompilation vérifiée, rôle', async () => {
  const { wallet } = await setupWallet();
  const rec = L.limitRecord(PARAMS, { address: G[2].address }, { name: 'x' });
  assert.deepEqual(Object.keys(rec), ['kind', 'address', 'ownerPubkey', 'recoveryPubkey', 'maxPerPeriod', 'periodDaa', 'version', 'createdAt', 'name']);
  assert.equal((await L.verifiedBuild(rec, NETWORK)).address, G[2].address);
  await assert.rejects(L.verifiedBuild({ ...rec, periodDaa: 1 }, NETWORK), msgIs(/ne correspond pas/));
  assert.equal(await L.roleOf(wallet, rec), 'owner');
  assert.equal(await L.roleOf(wallet, { ...rec, ownerPubkey: RECOVERY, recoveryPubkey: OWNER }), 'recovery');
  assert.equal(await L.roleOf(wallet, { ...rec, ownerPubkey: RECOVERY }), null);
});

test('état lu sur le nœud : UTXO mûre la plus grosse, plafond, prochaine période', async () => {
  const { limit, rpc } = await env(2);
  const st = await L.limitState(rpc, limit);
  assert.deepEqual(st.entries.map((e) => e.amount), [500_000_000n, 300_000_000n, 50_000_000n]);
  assert.equal(st.total, 850_000_000n);
  assert.equal(st.ready?.amount, 300_000_000n);
  assert.equal(st.allowance, 100_000_000n);
  assert.equal(st.nextInDaa, 31_000);
  assert.equal(st.virtualDaa, 50_000n);
  rpc.list = [rpc.list[1]];
  assert.equal((await L.limitState(rpc, limit)).allowance, 50_000_000n);
  assert.equal((await L.limitState(rpc, limit)).nextInDaa, 0);
});

for (const version of [1, 2] as const) {
  test(`plans et transactions v${version} : withdraw, recover`, async () => {
    const { limit, connection, submitted } = await env(version);
    const g = G[version];
    const w = await L.planWithdraw({ connection, limit, networkId: NETWORK, feeRate: 1, amount: 60_000_000n, destination: FOREIGN });
    assert.equal(ser({ ...w, limit: undefined, entry: w.entry.amount }), ser({
      op: 'withdraw', limit: undefined, networkId: NETWORK, entry: 300_000_000n, amount: 60_000_000n, fee: g.withdraw.fee,
      received: 60_000_000n - g.withdraw.fee, rest: 240_000_000n, destination: FOREIGN, total: 300_000_000n,
    }));
    await L.executePlan({ connection, plan: w, signer: fixedSigner });
    assert.equal(sha(submitted[0]), g.withdraw.tx);
    const tx = submitted[0];
    assert.deepEqual(outputsOf(tx).map((o) => [prop(o, 'value'), prop(o, 'covenant') ?? null]), [
      ['240000000n', version === 2 ? { authorizingInput: 0, covenantId: CID } : null], [`${60_000_000n - g.withdraw.fee}n`, null],
    ]);
    assert.deepEqual(inputsOf(tx).map((i) => prop(i, 'sequence')), ['36000n']);

    const r = await L.planRecover({ connection, limit, networkId: NETWORK, feeRate: 1, destination: FOREIGN });
    assert.equal(ser({ ...r, limit: undefined, entries: r.entries.length }), ser({
      op: 'recover', limit: undefined, networkId: NETWORK, entries: 3, total: 850_000_000n, fee: g.recover.fee,
      received: 850_000_000n - g.recover.fee, destination: FOREIGN, skipped: 0,
    }));
    await L.executePlan({ connection, plan: r, signer: fixedSigner });
    assert.equal(sha(submitted[1]), g.recover.tx);
  });
}

test('retrait : transitions interdites', async () => {
  const e = await env(2);
  const base = { connection: e.connection, limit: e.limit, networkId: NETWORK, feeRate: 1, destination: FOREIGN };
  await assert.rejects(L.planWithdraw({ ...base, amount: 100_000_001n }), msgIs(/Au plus 1 TKAS sur cette période/, 'amount'));
  await assert.rejects(L.planWithdraw({ ...base, amount: 0n }), msgIs(/Montant invalide/, 'amount'));
  await assert.rejects(L.planWithdraw({ ...base, amount: 20_000_000n }), msgIs(/une fois les frais déduits/, 'amount'));
  e.rpc.list = [{ ...e.rpc.list[0], amount: 110_000_000n }];
  await assert.rejects(L.planWithdraw({ ...base, amount: 100_000_000n }), msgIs(/reste sur la limite serait trop petit/, 'amount'));
  e.rpc.list = [{ ...e.rpc.list[0], blockDaaScore: 49_000n }];
  await assert.rejects(L.planWithdraw({ ...base, amount: 60_000_000n }), isSendError('locked'));
  e.rpc.list = [];
  await assert.rejects(L.planWithdraw({ ...base, amount: 60_000_000n }), isSendError('empty'));
  await assert.rejects(L.planRecover(base), isSendError('empty'));
  e.rpc.list = [{ ...(await utxo(9, 20_000_000n, G[2].address)), blockDaaScore: 1n }];
  await assert.rejects(L.planRecover(base), msgIs(/insuffisant pour couvrir les frais/));
  await assert.rejects(L.planWithdraw({ ...base, connection: { isReady: false, rpc: e.rpc }, amount: 1n }), /Aucun nœud connecté/);
});

test('plafond minimum : le plafond entier se retire, avec 0,2 KAS au moins pour le destinataire', async () => {
  const e = await env(2);
  const limitWith = async (max: bigint) => {
    const params = { ...PARAMS, maxPerPeriod: String(max) };
    const built = await L.buildLimit(params, NETWORK, 2);
    e.rpc.list = [{ ...(await utxo(1, 50_000_000n, built.address)), blockDaaScore: 1000n, covenantId: CID }];
    return { kind: 'limit', address: built.address, ...params, version: 2, createdAt: 1 };
  };
  // Taux de frais : minimum du testnet (100) et dix fois plus.
  for (const feeRate of [100, 1000]) {
    const limit = await limitWith(L.MIN_MAX_PER_PERIOD);
    const w = await L.planWithdraw({ connection: e.connection, limit, networkId: NETWORK, feeRate, amount: L.MIN_MAX_PER_PERIOD, destination: FOREIGN });
    assert.ok(w.received >= L.MIN_AMOUNT, `reçu ${w.received} au taux ${feeRate}`);
  }
  // L'ancien minimum (0,2 KAS) ne permettait aucun retrait : c'est le défaut corrigé.
  const old = await limitWith(L.MIN_AMOUNT);
  await assert.rejects(L.planWithdraw({ connection: e.connection, limit: old, networkId: NETWORK, feeRate: 100, amount: L.MIN_AMOUNT, destination: FOREIGN }),
    msgIs(/une fois les frais déduits/, 'amount'));
});

test('exécution : fonds changés, rôle, signature, refus du nœud', async () => {
  const e = await env(2);
  const base = { connection: e.connection, limit: e.limit, networkId: NETWORK, feeRate: 1, destination: FOREIGN };
  const w = await L.planWithdraw({ ...base, amount: 60_000_000n });
  const r = await L.planRecover(base);
  const all = e.rpc.list;
  e.rpc.list = [all[0], all[2]];
  await assert.rejects(L.executePlan({ connection: e.connection, plan: r, signer: fixedSigner }), isSendError('changed'));
  e.rpc.list = [{ ...all[0], amount: 300_000_001n }, all[1], all[2]];
  await assert.rejects(L.executePlan({ connection: e.connection, plan: w, signer: fixedSigner }), isSendError('changed'));
  e.rpc.list = all;
  await assert.rejects(L.executePlan({ connection: e.connection, plan: withOp(w, 'autre'), signer: fixedSigner }), /Opération inconnue/);
  await assert.rejects(L.executePlan({ connection: e.connection, plan: w, signer: async () => [1, 2] }), msgIs(/Signature de taille inattendue \(2 octets\)/, 'submit'));
  e.rpc.refuse = 'sequence lock not met';
  await assert.rejects(L.executePlan({ connection: e.connection, plan: w, signer: fixedSigner }), msgIs(/la période n’est pas écoulée/, 'submit'));
  await assert.rejects(L.executePlan({ connection: e.connection, plan: r, signer: fixedSigner }), msgIs(/^Le nœud a refusé la transaction : sequence/, 'submit'));
  e.rpc.refuse = null;

  const ww = { connection: e.connection, wallet: e.wallet, book: e.book, password: TEST_PASSWORD };
  await assert.rejects(L.executeWithWallet({ ...ww, plan: w, role: 'recovery' }), msgIs(/ne détient pas la clé requise/));
  await assert.rejects(L.executeWithWallet({ ...ww, plan: r, role: 'owner' }), msgIs(/non autorisée pour ce rôle/));
  await assert.rejects(L.executeWithWallet({ ...ww, plan: w, role: 'owner', password: 'mauvais' }), WrongPasswordError);
  assert.equal(e.submitted.length, 0);
  assert.deepEqual(await L.executeWithWallet({ ...ww, plan: w, role: 'owner' }), { txid: 'ee'.repeat(32) });
  assert.equal(inputsOf(e.submitted[0]).length, 1);
});

test('sauvegarde et import (v1 et v2)', async () => {
  for (const version of [1, 2] as const) {
    const { limit } = await env(version);
    const json = await L.backupJson(limit, NETWORK);
    assert.equal(sha(json), G[version].backup);
    const rec = await L.importBackup(json, NETWORK);
    assert.deepEqual({ ...rec, createdAt: 0 }, { kind: 'limit', address: G[version].address, ...PARAMS, version, createdAt: 0, imported: true });
    const j = jsonObject(json);
    const bad = (patch: object) => L.importBackup(JSON.stringify({ ...j, ...patch }), NETWORK);
    await assert.rejects(L.importBackup('[', NETWORK), msgIs(/Fichier illisible/));
    await assert.rejects(bad({ kind: 'kcovenants.vault.v1' }), msgIs(/pas une sauvegarde de limite/));
    await assert.rejects(bad({ network: 'mainnet' }), msgIs(/réseau « mainnet »/));
    await assert.rejects(bad({ address: G[version === 1 ? 2 : 1].address }), msgIs(/ne correspond pas au contrat recompilé/));
    await assert.rejects(bad({ abi: { ...record(j.abi), kcc2: {} } }), msgIs(/ABI KCC-1 \/ KCC-2/));
    await assert.rejects(bad({ maxPerPeriod: '1' }), isSendError('max'));
  }
});

test('outils hex internes', () => {
  assert.deepEqual(L._internals.hexToBytes('0aff'), [10, 255]);
  assert.equal(L._internals.bytesToHex([10, 255]), '0aff');
});
