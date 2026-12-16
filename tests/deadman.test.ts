// Non-régression du dead man switch (src/covenants/deadman) : paramètres, compilation v1 / v2, état lu sur le nœud,
// plans checkin / withdraw (exact, max, rendu replié) / claim, transactions construites (signataire déterministe),
// transitions interdites, sauvegarde et import.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as D from '../src/covenants/deadman.ts';
import { SendError } from '../src/wallet/send.ts';
import { WrongPasswordError } from '../src/wallet/vault-crypto.ts';
import { NETWORK, GOLDEN, FOREIGN, FOREIGN_MAINNET, TEST_PASSWORD, resetStorage } from './helpers/fixtures.ts';
import { setupWallet, utxo } from './helpers/wallet-env.ts';
import { sdkRpc, nullable } from './helpers/sdk-fakes.ts';
import { covenantsOf, inputsOf, jsonObject, record } from './helpers/submitted.ts';
import { prop } from '../src/util/json.ts';

beforeEach(resetStorage);

const isSendError = (code?: string) => (e: unknown) => e instanceof SendError && (code === undefined || e.code === code);
const msgIs = (re: RegExp, code?: string) => (e: unknown) => isSendError(code)(e) && e instanceof Error && re.test(e.message);
const ser = (o: unknown) => JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const OWNER = GOLDEN.receive0Spk.slice(2, 66);
const HEIR = 'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659';
const CID = 'ab'.repeat(32);
const PARAMS = { ownerPubkey: OWNER, heirPubkey: HEIR, inactivityDaa: 36000 };
// Valeurs relevées sur le code JavaScript d'origine.
const G = {
  1: {
    address: 'kaspatest:pq2dxfrtr6scqhrqnemp2nearsz48gy794ntsvfqk28f9ecmhqu5sqw56nule',
    checkin: { fee: 4468n, tx: 'f5975ac46941a200d3bc00c9d323d6ca50af486a28f597536318dca99d0963f8' },
    wexact: { fee: 11667n, tx: 'e304c5997d16fb0a271abd2ec32e14c49914b1abc8d9e60af81c854b3a29eb7d' },
    wmax: { fee: 4457n, tx: '30e2bc233a2ac8ba0833e6a8c3ede41ca8df0c657889ac23eb5647a31646b529' },
    wfold: { tx: '1c3f832909cb6974c52ce7f3bfb86474fddd12f107b447efaab6309874d457bf' },
    claim: { fee: 1823n, tx: '8dc3c607d9de1dc903901b5260b2922d320b73a388744c1c445e0d5c49a7fbc1' },
    backup: 'e1c960e5754fc9b0a769cfbc3be0a16cc2471ec0b9e455c22e270fdb0f4ac360',
  },
  2: {
    address: 'kaspatest:pqnknlf8g4k7htp5fe64dkv37vhmhxgjavrhpgexvwpv2hv4kszn70nf9jj3d',
    checkin: { fee: 4357n, tx: '61d6492f75a883b032ba29450cbc7547f075ab6592584d092c89a5f1c68b1d65' },
    wexact: { fee: 2243n, tx: 'ff08fa5c9678983fa95f46eaaf2d3e867638917a2c8de6a8e6b183f4e9666620' },
    wmax: { fee: 4346n, tx: 'fd1d1ca5b3a34f60ac8cd8ae443da465ea952607f276b6d636b503fe9ca763f3' },
    wfold: { tx: '90845fd99295bd3eb2163195cd6cce10fc16ab14aed98b066ce5f616ca0b4a8b' },
    claim: { fee: 1786n, tx: '281ec4b6fe9ae0a5dc15f0c1dabf50f9df3a540e998f7be22af8c7864b7f040f' },
    backup: '8450602ce57a03ad911cd1a76f25d57d977312fa5e9ea14dc03fa01d52c0bd2a',
  },
} as const;

const fixedSigner = async () => [...new Array<number>(64).fill(7), 1];

async function env(version: 1 | 2) {
  const { wallet, book } = await setupWallet();
  const address = G[version].address;
  const dm = { kind: 'deadman', address, ...PARAMS, version, createdAt: 1 };
  // DAA virtuel 50 000, période 36 000 : 0,5 KAS réclamable (le plus ancien), 3 KAS (lignée CID) et 1,2 KAS non.
  const list = [
    { ...(await utxo(1, 300_000_000n, address)), blockDaaScore: 20_000n, covenantId: CID },
    { ...(await utxo(2, 50_000_000n, address)), blockDaaScore: 5_000n },
    { ...(await utxo(3, 120_000_000n, address)), blockDaaScore: 45_000n },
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
  return { wallet, book, dm, rpc, connection: { isReady: true, rpc }, submitted };
}

test('paramètres, compilation, fiche, rôle', async () => {
  const { wallet } = await setupWallet();
  assert.deepEqual(await D.newDeadmanParams(wallet, { heirAddress: FOREIGN, periodMs: 3_600_000 }, NETWORK), PARAMS);
  // Erreur d'adresse du bénéficiaire : rattachée au champ « heir ».
  await assert.rejects(D.newDeadmanParams(wallet, { heirAddress: FOREIGN_MAINNET, periodMs: 3_600_000 }, NETWORK), isSendError('heir'));
  await assert.rejects(D.newDeadmanParams(wallet, { heirAddress: GOLDEN.receive[0], periodMs: 3_600_000 }, NETWORK), msgIs(/autre wallet/, 'heir'));
  await assert.rejects(D.newDeadmanParams(wallet, { heirAddress: FOREIGN, periodMs: 0 }, NETWORK), isSendError('period'));
  await assert.rejects(D.buildDeadman({ ...PARAMS, heirPubkey: 'x' }, NETWORK), /Clés publiques invalides/);
  for (const version of [1, 2] as const) assert.equal((await D.buildDeadman(PARAMS, NETWORK, version)).address, G[version].address);
  assert.equal(D.DEADMAN_SOURCE, D.DEADMAN_SOURCES[2]);
  assert.equal(D.sourceOf({ version: 1 }), D.DEADMAN_SOURCES[1]);
  const rec = D.deadmanRecord(PARAMS, { address: G[2].address }, { label: 'x' });
  assert.deepEqual(Object.keys(rec), ['kind', 'address', 'ownerPubkey', 'heirPubkey', 'inactivityDaa', 'version', 'createdAt', 'label']);
  assert.equal((await D.verifiedBuild(rec, NETWORK)).address, G[2].address);
  await assert.rejects(D.verifiedBuild({ ...rec, inactivityDaa: 1 }, NETWORK), msgIs(/ne correspond pas/));
  assert.equal(await D.roleOf(wallet, rec), 'owner');
  assert.equal(await D.roleOf(wallet, { ...rec, ownerPubkey: HEIR, heirPubkey: OWNER }), 'heir');
  assert.equal(await D.roleOf(wallet, { ...rec, ownerPubkey: HEIR }), null);
});

test('état lu sur le nœud : échéance, réclamable, alerte', async () => {
  const { dm, rpc } = await env(2);
  const st = await D.deadmanState(rpc, dm);
  assert.deepEqual(st.entries.map((e) => e.amount), [50_000_000n, 300_000_000n, 120_000_000n]);
  assert.equal(st.total, 470_000_000n);
  assert.deepEqual(st.claimable.map((e) => e.amount), [50_000_000n]);
  assert.equal(st.claimableTotal, 50_000_000n);
  assert.equal(st.remainingDaa, 0);
  assert.equal(st.warn, true);
  assert.equal(st.virtualDaa, 50_000n);
  rpc.list = [rpc.list[2]];
  const young = await D.deadmanState(rpc, dm);
  assert.equal(young.remainingDaa, 31_000);
  assert.equal(young.warn, false);
  rpc.list = [];
  const empty = await D.deadmanState(rpc, dm);
  assert.equal(empty.remainingDaa, 36_000);
  assert.equal(empty.warn, false);
});

for (const version of [1, 2] as const) {
  test(`plans et transactions v${version} : checkin, withdraw (exact, max, rendu replié), claim`, async () => {
    const { dm, connection, submitted } = await env(version);
    const g = G[version];
    const base = { connection, dm, networkId: NETWORK, feeRate: 1 };
    const view = (p: { dm: unknown; entries: { amount: bigint }[] }) => ser({ ...p, dm: undefined, entries: p.entries.map((e) => e.amount) });
    const run = async (plan: Parameters<typeof D.executePlan>[0]['plan']) => { await D.executePlan({ connection, plan, signer: fixedSigner }); return submitted[submitted.length - 1]; };
    const all = [50_000_000n, 300_000_000n, 120_000_000n];

    const c = await D.planCheckin(base);
    assert.equal(view(c), ser({ op: 'checkin', dm: undefined, networkId: NETWORK, entries: all, total: 470_000_000n, amount: 470_000_000n - g.checkin.fee, fee: g.checkin.fee, change: 0n, destination: G[version].address, skipped: 0 }));
    await run(c);
    assert.equal(sha(submitted[0]), g.checkin.tx);

    const w = await D.planWithdraw({ ...base, amount: 100_000_000n, destination: FOREIGN });
    assert.equal(view(w), ser({ op: 'withdraw', dm: undefined, networkId: NETWORK, entries: [300_000_000n], total: 300_000_000n, amount: 100_000_000n, fee: g.wexact.fee, change: 200_000_000n - g.wexact.fee, destination: FOREIGN, skipped: 0 }));
    const wt = await run(w);
    assert.equal(sha(submitted[1]), g.wexact.tx);
    // Version 2 : le rendu revient au contrat avec le Covenant ID de la première entrée.
    assert.deepEqual(covenantsOf(wt), [null, version === 2 ? { authorizingInput: 0, covenantId: CID } : null]);

    const m = await D.planWithdraw({ ...base, max: true, destination: FOREIGN });
    assert.equal(view(m), ser({ op: 'withdraw', dm: undefined, networkId: NETWORK, entries: [300_000_000n, 120_000_000n, 50_000_000n], total: 470_000_000n, amount: 470_000_000n - g.wmax.fee, fee: g.wmax.fee, change: 0n, destination: FOREIGN, skipped: 0 }));
    await run(m);
    assert.equal(sha(submitted[2]), g.wmax.tx);

    const f = await D.planWithdraw({ ...base, amount: 460_000_000n, destination: FOREIGN });
    assert.equal(view(f), ser({ op: 'withdraw', dm: undefined, networkId: NETWORK, entries: [300_000_000n, 120_000_000n, 50_000_000n], total: 470_000_000n, amount: 460_000_000n, fee: 10_000_000n, change: 0n, destination: FOREIGN, skipped: 0 }));
    await run(f);
    assert.equal(sha(submitted[3]), g.wfold.tx);

    const cl = await D.planClaim({ ...base, destination: GOLDEN.change[0] });
    assert.equal(view(cl), ser({ op: 'claim', dm: undefined, networkId: NETWORK, entries: [50_000_000n], total: 50_000_000n, amount: 50_000_000n - g.claim.fee, fee: g.claim.fee, change: 0n, destination: GOLDEN.change[0], skipped: 0, notYet: 420_000_000n }));
    const ct = await run(cl);
    assert.equal(sha(submitted[4]), g.claim.tx);
    assert.deepEqual(inputsOf(ct).map((i) => prop(i, 'sequence')), ['36000n']);
  });
}

test('signe de vie v2 : la plus ancienne UTXO porte la lignée', async () => {
  const e = await env(2);
  e.rpc.list = [{ ...e.rpc.list[0], blockDaaScore: 1n }, e.rpc.list[2]];
  const c = await D.planCheckin({ connection: e.connection, dm: e.dm, networkId: NETWORK, feeRate: 1 });
  await D.executePlan({ connection: e.connection, plan: c, signer: fixedSigner });
  assert.deepEqual(covenantsOf(e.submitted[0]), [{ authorizingInput: 0, covenantId: CID }]);
});

test('plans : transitions interdites', async () => {
  const e = await env(2);
  const base = { connection: e.connection, dm: e.dm, networkId: NETWORK, feeRate: 1 };
  await assert.rejects(D.planWithdraw({ ...base, amount: 100_000_000n, destination: G[2].address }), msgIs(/Je suis toujours là/, 'dest'));
  await assert.rejects(D.planWithdraw({ ...base, amount: 19_999_999n, destination: FOREIGN }), msgIs(/Montant minimum/, 'amount'));
  await assert.rejects(D.planWithdraw({ ...base, amount: 470_000_000n, destination: FOREIGN }), msgIs(/Fonds insuffisants : au plus 4,7 TKAS/, 'amount'));
  await assert.rejects(D.planCheckin({ ...base, connection: { isReady: false, rpc: e.rpc } }), /Aucun nœud connecté/);
  const all = e.rpc.list;
  e.rpc.list = [all[2]];
  await assert.rejects(D.planClaim({ ...base, destination: FOREIGN }), isSendError('locked'));
  e.rpc.list = [];
  await assert.rejects(D.planCheckin(base), isSendError('empty'));
  await assert.rejects(D.planWithdraw({ ...base, max: true, destination: FOREIGN }), isSendError('empty'));
  await assert.rejects(D.planClaim({ ...base, destination: FOREIGN }), isSendError('empty'));
  e.rpc.list = [{ ...all[1], amount: 20_000_000n }];
  await assert.rejects(D.planCheckin(base), msgIs(/insuffisant pour couvrir les frais/));
  await assert.rejects(D.planWithdraw({ ...base, max: true, destination: FOREIGN }), msgIs(/une fois les frais déduits/, 'amount'));
  await assert.rejects(D.planClaim({ ...base, destination: FOREIGN }), msgIs(/insuffisant pour couvrir les frais/));
});

test('exécution : fonds changés, plan incohérent, rôle, signature, refus du nœud', async () => {
  const e = await env(2);
  const base = { connection: e.connection, dm: e.dm, networkId: NETWORK, feeRate: 1 };
  const w = await D.planWithdraw({ ...base, amount: 100_000_000n, destination: FOREIGN });
  const cl = await D.planClaim({ ...base, destination: FOREIGN });
  const all = e.rpc.list;
  e.rpc.list = [all[1], all[2]];
  await assert.rejects(D.executePlan({ connection: e.connection, plan: w, signer: fixedSigner }), isSendError('changed'));
  // L'UTXO réclamable doit l'être encore au moment de signer.
  e.rpc.list = [all[0], { ...all[1], blockDaaScore: 49_000n }, all[2]];
  await assert.rejects(D.executePlan({ connection: e.connection, plan: cl, signer: fixedSigner }), isSendError('changed'));
  e.rpc.list = all;
  await assert.rejects(D.executePlan({ connection: e.connection, plan: { ...w, fee: w.fee + 1n }, signer: fixedSigner }), /Plan incohérent/);
  await assert.rejects(D.executePlan({ connection: e.connection, plan: w, signer: async () => [] }), msgIs(/Signature de taille inattendue \(0 octets\)/, 'submit'));
  e.rpc.refuse = 'lock time not reached';
  await assert.rejects(D.executePlan({ connection: e.connection, plan: cl, signer: fixedSigner }), msgIs(/période d’inactivité n’est pas écoulée/, 'submit'));
  await assert.rejects(D.executePlan({ connection: e.connection, plan: w, signer: fixedSigner }), msgIs(/^Le nœud a refusé la transaction : lock time/, 'submit'));
  e.rpc.refuse = null;
  await assert.rejects(D.executePlan({ connection: { isReady: false, rpc: e.rpc }, plan: w, signer: fixedSigner }), /plus connecté/);

  const ww = { connection: e.connection, wallet: e.wallet, book: e.book, password: TEST_PASSWORD };
  await assert.rejects(D.executeWithWallet({ ...ww, plan: w, role: 'heir' }), msgIs(/ne détient pas la clé requise/));
  await assert.rejects(D.executeWithWallet({ ...ww, plan: cl, role: 'owner' }), msgIs(/non autorisée pour ce rôle/));
  await assert.rejects(D.executeWithWallet({ ...ww, plan: w, role: 'owner', password: 'mauvais' }), WrongPasswordError);
  assert.equal(e.submitted.length, 0);
  assert.deepEqual(await D.executeWithWallet({ ...ww, plan: w, role: 'owner' }), { txid: 'ee'.repeat(32) });
});

test('sauvegarde et import (v1 et v2)', async () => {
  for (const version of [1, 2] as const) {
    const { dm } = await env(version);
    const json = await D.backupJson(dm, NETWORK);
    assert.equal(sha(json), G[version].backup);
    const rec = await D.importBackup(json, NETWORK);
    assert.deepEqual({ ...rec, createdAt: 0 }, { kind: 'deadman', address: G[version].address, ...PARAMS, version, createdAt: 0, imported: true });
    const j = jsonObject(json);
    const bad = (patch: object) => D.importBackup(JSON.stringify({ ...j, ...patch }), NETWORK);
    await assert.rejects(D.importBackup('', NETWORK), msgIs(/Fichier illisible/));
    await assert.rejects(bad({ kind: 'kcovenants.limit.v1' }), msgIs(/pas une sauvegarde de dead man switch/));
    await assert.rejects(bad({ network: 'mainnet' }), msgIs(/réseau « mainnet »/));
    await assert.rejects(bad({ address: G[version === 1 ? 2 : 1].address }), msgIs(/ne correspond pas au contrat recompilé/));
    await assert.rejects(bad({ abi: { ...record(j.abi), kcc2: { authorities: [] } } }), msgIs(/ABI KCC-1 \/ KCC-2/));
    await assert.rejects(bad({ inactivityDaa: 'x' }), isSendError('period'));
  }
});

test('outils internes', () => {
  assert.deepEqual(D._internals.hexToBytes('0102'), [1, 2]);
  assert.equal(D._internals.bytesToHex([1, 2]), '0102');
});
