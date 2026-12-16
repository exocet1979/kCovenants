// Non-régression du vault avec clé de récupération (src/covenants/vault) : clés, compilation des deux états, état
// lu sur le nœud, plans unvault / complete / recover, transactions construites (signataire déterministe), transitions
// interdites (fonds changés, rôle, signature), sauvegarde et import.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as V from '../src/covenants/vault.ts';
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
const RECOVERY = 'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659'; // clé de FOREIGN
const CID = 'ab'.repeat(32);
// Valeurs relevées sur le code JavaScript d'origine.
const ADDR = {
  1: { vault: 'kaspatest:pppgfuxlu5pgsgsel2d3e3ywua6tglr3926uq0szan805spnjwm5qkxudq8up', unvaulting: 'kaspatest:pq9gyxwake7je92stfjclnrw68mx8s0cjrthrx4d247vsjfksec2q7s6h7t7w' },
  2: { vault: 'kaspatest:prw78u03rx0a72g275qfahapv2ep8wztygy4jms052y4hzurm6wzs5d67xaf4', unvaulting: 'kaspatest:ppnxlhvjgutnf90p9fx3kxetka8623sed3xw5wcj8nxj30g3yv93qasswpzd6' },
} as const;
const PLANS = {
  1: {
    unvault: { fee: 3840n, feeEach: 1920n, tx: 'ffdfc954ba52afa8fb8c0d016b07314590d1ab0a9e05aecc82b201240671e915' },
    complete: { fee: 1956n, tx: 'ae7a831e0aa3b57592aad4fe29ebfbd40c50c9523375148f52cb896508d0505e' },
    recover: { fee: 7756n, tx: '13d2f2d772e8eb2e6d72f4622362c352da386bf7d614122db611e773dae267c7' },
    backup: 'a2fcf309ad4cb5715c31932199ee41b08b26b372461436fea397cad1dbe3f148',
  },
  2: {
    unvault: { fee: 3900n, feeEach: 1950n, tx: '9fa39b12e88580fa85b26690e4f1e970e6cf40faebedceee07745011f10a224e' },
    complete: { fee: 1969n, tx: 'f9db9ccf6eebfca88e647daf53fe2be4908b3083f7450a165578c99d38c772cd' },
    recover: { fee: 7821n, tx: 'ba0611e688e7cf753d97ef96aa469077c450923216b0501ec7addc512e897591' },
    backup: '4149e805253e15883183493c9909fd1223be2cccde3f88b46ea50eec7c466ac1',
  },
} as const;
const PARAMS = { ownerPubkey: OWNER, recoveryPubkey: RECOVERY, delayDaa: 36000, maxFee: '1000000' };

/** Signataire déterministe : 64 octets fixes + SIGHASH_ALL (les transactions construites sont alors reproductibles). */
// Plan altéré après coup (opération inconnue) : refusé à l'exécution par la garde défensive.
const withOp = <P extends object>(plan: P, op: string): P => { const bad = { ...plan }; Reflect.set(bad, 'op', op); return bad; };
const fixedSigner = async () => [...new Array<number>(64).fill(7), 1];

async function env(version: 1 | 2) {
  const { wallet, book } = await setupWallet();
  const a = ADDR[version];
  const vault = { kind: 'vault', address: a.vault, unvaultingAddress: a.unvaulting, ...PARAMS, version, createdAt: 1 };
  // Au coffre : 3 ; 2 KAS (lignée CID), 0,05 KAS (sous le minimum d'unvault), 0,8 KAS. En retrait : 2 KAS mûr (lignée
  // CID), 0,7 KAS pas encore mûr (DAA virtuel 50 000, délai 36 000).
  const list = [
    { ...(await utxo(1, 300_000_000n, a.vault)), covenantId: CID },
    await utxo(2, 5_000_000n, a.vault),
    await utxo(3, 80_000_000n, a.vault),
    { ...(await utxo(4, 200_000_000n, a.unvaulting)), blockDaaScore: 1000n, covenantId: CID },
    { ...(await utxo(5, 70_000_000n, a.unvaulting)), blockDaaScore: 40_000n },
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
  return { wallet, book, vault, rpc, connection: { isReady: true, rpc }, submitted };
}

test('clé de récupération désignée par une adresse', async () => {
  assert.equal(await V.pubkeyFromAddress(` ${FOREIGN} `, NETWORK), RECOVERY);
  await assert.rejects(V.pubkeyFromAddress('kaspatest:invalide', NETWORK), isSendError('recovery'));
  await assert.rejects(V.pubkeyFromAddress(undefined, NETWORK), isSendError('recovery'));
  await assert.rejects(V.pubkeyFromAddress(FOREIGN_MAINNET, NETWORK), msgIs(/commencer par « kaspatest: »/, 'recovery'));
  await assert.rejects(V.pubkeyFromAddress(ADDR[2].vault, NETWORK), msgIs(/pas une adresse de contrat/, 'recovery'));
});

test('paramètres : délai, clés distinctes, plafond de frais', async () => {
  assert.equal(V.delayToDaa(3_600_000), 36_000);
  assert.equal(V.daaToMs(36_000), 3_600_000);
  const { wallet } = await setupWallet();
  assert.deepEqual(await V.newVaultParams(wallet, FOREIGN, 3_600_000, NETWORK), PARAMS);
  await assert.rejects(V.newVaultParams(wallet, GOLDEN.receive[0], 3_600_000, NETWORK), isSendError('recovery'));
  await assert.rejects(V.newVaultParams(wallet, FOREIGN, 0, NETWORK), isSendError('delay'));
  await assert.rejects(V.buildVault({ ...PARAMS, delayDaa: V.MAX_DELAY_DAA + 1 }, NETWORK), isSendError('delay'));
  await assert.rejects(V.buildVault({ ...PARAMS, maxFee: '999999' }, NETWORK), /Plafond de frais inattendu/);
  await assert.rejects(V.buildVault({ ...PARAMS, ownerPubkey: 'AB'.repeat(32) }, NETWORK), /Clés publiques invalides/);
});

test('compilation : deux états, transition unvault vérifiée (v1 et v2)', async () => {
  for (const version of [1, 2] as const) {
    const b = await V.buildVault(PARAMS, NETWORK, version);
    assert.deepEqual(Object.keys(b), ['vaulted', 'unvaulting', 'vaultAddress', 'unvaultingAddress']);
    assert.equal(b.vaultAddress, ADDR[version].vault);
    assert.equal(b.unvaultingAddress, ADDR[version].unvaulting);
    assert.equal(b.vaulted.program.template.hash, b.unvaulting.program.template.hash);
  }
  assert.equal(V.VAULT_SOURCE, V.VAULT_SOURCES[2]);
  assert.equal(V.sourceOf({}), V.VAULT_SOURCES[1]);
  assert.ok(!V.VAULT_SOURCES[1].includes('\r'));
});

test('fiche, recompilation vérifiée, rôle du wallet', async () => {
  const { wallet } = await setupWallet();
  const b = await V.buildVault(PARAMS, NETWORK);
  const rec = V.vaultRecord(PARAMS, b, { name: 'x' });
  assert.deepEqual(Object.keys(rec), ['kind', 'address', 'unvaultingAddress', 'ownerPubkey', 'recoveryPubkey', 'delayDaa', 'maxFee', 'version', 'createdAt', 'name']);
  assert.equal(rec.version, 2);
  assert.equal(typeof rec.createdAt, 'number');
  assert.equal((await V.verifiedBuild(rec, NETWORK)).vaultAddress, ADDR[2].vault);
  await assert.rejects(V.verifiedBuild({ ...rec, version: 1 }, NETWORK), msgIs(/ne correspond pas aux adresses enregistrées/));
  assert.equal(await V.roleOf(wallet, rec), 'owner');
  assert.equal(await V.roleOf(wallet, { ...rec, ownerPubkey: RECOVERY, recoveryPubkey: OWNER }), 'recovery');
  assert.equal(await V.roleOf(wallet, { ...rec, ownerPubkey: RECOVERY, recoveryPubkey: RECOVERY }), null);
});

test('état du vault lu sur le nœud', async () => {
  const { vault, rpc } = await env(2);
  const st = await V.vaultState(rpc, vault);
  assert.equal(st.virtualDaa, 50_000n);
  assert.equal(st.vaulted.total, 385_000_000n);
  assert.equal(st.vaulted.entries.length, 3);
  assert.equal(st.unvaulting.total, 270_000_000n);
  assert.equal(st.unvaulting.matured.length, 1);
  assert.equal(st.unvaulting.maturedTotal, 200_000_000n);
  assert.equal(st.unvaulting.remainingDaa, 26_000);
});

for (const version of [1, 2] as const) {
  test(`plans et transactions v${version} : unvault, complete, recover`, async () => {
    const { vault, connection, submitted } = await env(version);
    const g = PLANS[version];

    const u = await V.planUnvault({ connection, vault, networkId: NETWORK, feeRate: 1 });
    assert.deepEqual(ser({ ...u, vault: undefined, entries: u.entries.length }), ser({
      op: 'unvault', skipped: 1, vault: undefined, networkId: NETWORK, entries: 2, total: 380_000_000n, fee: g.unvault.fee,
      received: 380_000_000n - g.unvault.fee, destination: ADDR[version].unvaulting, feeEach: g.unvault.feeEach,
    }));
    assert.equal(u.vault, vault);
    await V.executePlan({ connection, plan: u, signer: fixedSigner });
    const ut = submitted[0];
    assert.equal(sha(submitted[0]), g.unvault.tx);
    // Continuations : version 2 → seule la sortie de l'entrée porteuse d'un Covenant ID est liée ; version 1 → aucune.
    assert.deepEqual(covenantsOf(ut), version === 2 ? [{ authorizingInput: 0, covenantId: CID }, null] : [null, null]);

    const c = await V.planComplete({ connection, vault, networkId: NETWORK, feeRate: 1, destination: FOREIGN });
    assert.deepEqual(ser({ ...c, vault: undefined, entries: c.entries.length }), ser({
      op: 'complete', vault: undefined, networkId: NETWORK, entries: 1, total: 200_000_000n, fee: g.complete.fee, received: 200_000_000n - g.complete.fee, destination: FOREIGN,
    }));
    await V.executePlan({ connection, plan: c, signer: fixedSigner });
    assert.equal(sha(submitted[1]), g.complete.tx);
    assert.deepEqual(inputsOf(submitted[1]).map((i) => prop(i, 'sequence')), ['36000n']);

    const r = await V.planRecover({ connection, vault, networkId: NETWORK, feeRate: 1, destination: FOREIGN });
    assert.deepEqual(ser({ ...r, vault: undefined, entries: r.entries.length }), ser({
      op: 'recover', skipped: 0, vault: undefined, networkId: NETWORK, entries: 5, total: 655_000_000n, fee: g.recover.fee, received: 655_000_000n - g.recover.fee, destination: FOREIGN,
    }));
    await V.executePlan({ connection, plan: r, signer: fixedSigner });
    assert.equal(sha(submitted[2]), g.recover.tx);
  });
}

test('plans : transitions interdites', async () => {
  const e = await env(2);
  const base = { connection: e.connection, vault: e.vault, networkId: NETWORK, feeRate: 1, destination: FOREIGN };
  await assert.rejects(V.planUnvault({ ...base, connection: { isReady: false, rpc: e.rpc } }), /Aucun nœud connecté/);
  await assert.rejects(V.planUnvault({ ...base, vault: { ...e.vault, delayDaa: 1 } }), msgIs(/ne correspond pas/));
  // Frais au-delà du plafond du contrat (par entrée).
  await assert.rejects(V.planUnvault({ ...base, feeRate: 1000 }), msgIs(/plafond du contrat/));

  const all = e.rpc.list;
  e.rpc.list = all.filter((x) => x.address === ADDR[2].unvaulting);
  await assert.rejects(V.planUnvault(base), msgIs(/Aucun fonds au coffre/, 'empty'));
  e.rpc.list = [all[1]];
  await assert.rejects(V.planUnvault(base), msgIs(/trop petites/, 'empty'));
  e.rpc.list = all.filter((x) => x.address === ADDR[2].vault);
  await assert.rejects(V.planComplete(base), msgIs(/Aucun retrait en cours/, 'empty'));
  e.rpc.list = [all[4]];
  await assert.rejects(V.planComplete(base), isSendError('locked'));
  e.rpc.list = [];
  await assert.rejects(V.planRecover(base), isSendError('empty'));
  e.rpc.list = [{ ...all[4], amount: 1000n, blockDaaScore: 1n }];
  await assert.rejects(V.planComplete(base), msgIs(/insuffisant pour couvrir les frais/));
  await assert.rejects(V.planRecover(base), msgIs(/insuffisant pour couvrir les frais/));
});

test('exécution : fonds changés, signature invalide, refus du nœud', async () => {
  const e = await env(2);
  const base = { connection: e.connection, vault: e.vault, networkId: NETWORK, feeRate: 1, destination: FOREIGN };
  const u = await V.planUnvault(base);
  const c = await V.planComplete(base);
  const r = await V.planRecover(base);
  const all = e.rpc.list;

  e.rpc.list = all.filter((x) => x !== all[2]);
  await assert.rejects(V.executePlan({ connection: e.connection, plan: u, signer: fixedSigner }), msgIs(/au coffre ont changé/, 'changed'));
  await assert.rejects(V.executePlan({ connection: e.connection, plan: r, signer: fixedSigner }), msgIs(/du vault ont changé/, 'changed'));
  e.rpc.list = all.filter((x) => x !== all[3]);
  await assert.rejects(V.executePlan({ connection: e.connection, plan: c, signer: fixedSigner }), msgIs(/en retrait ont changé/, 'changed'));
  e.rpc.list = all;

  await assert.rejects(V.executePlan({ connection: e.connection, plan: withOp(u, 'autre'), signer: fixedSigner }), /Opération inconnue/);
  await assert.rejects(V.executePlan({ connection: { isReady: false, rpc: e.rpc }, plan: u, signer: fixedSigner }), /plus connecté/);
  await assert.rejects(V.executePlan({ connection: e.connection, plan: u, signer: async () => new Array<number>(64).fill(7) }), msgIs(/Signature de taille inattendue \(64 octets\)/, 'submit'));
  e.rpc.refuse = 'input sequence not finalized';
  await assert.rejects(V.executePlan({ connection: e.connection, plan: c, signer: fixedSigner }), msgIs(/délai d’opposition n’est pas écoulé/, 'submit'));
  await assert.rejects(V.executePlan({ connection: e.connection, plan: u, signer: fixedSigner }), msgIs(/^Le nœud a refusé la transaction : input sequence/, 'submit'));
  assert.equal(e.submitted.length, 0);
});

test('signature avec le wallet : rôle, clé, mot de passe', async () => {
  const e = await env(2);
  const base = { connection: e.connection, vault: e.vault, networkId: NETWORK, feeRate: 1, destination: FOREIGN };
  const u = await V.planUnvault(base);
  const r = await V.planRecover(base);
  const w = { connection: e.connection, wallet: e.wallet, book: e.book, password: TEST_PASSWORD };
  await assert.rejects(V.executeWithWallet({ ...w, plan: u, role: 'recovery' }), msgIs(/ne détient pas la clé requise/));
  await assert.rejects(V.executeWithWallet({ ...w, plan: r, role: 'owner' }), msgIs(/non autorisée pour ce rôle/));
  await assert.rejects(V.executeWithWallet({ ...w, plan: u, role: 'owner', password: 'mauvais' }), WrongPasswordError);
  assert.deepEqual(await V.executeWithWallet({ ...w, plan: u, role: 'owner' }), { txid: 'ee'.repeat(32) });
  const inputs = inputsOf(e.submitted[0]);
  assert.equal(inputs.length, 2);
  for (const i of inputs) assert.equal(String(prop(i, 'signatureScript')).length, 818);
});

test('signature brute : opcode de push retiré, SIGHASH_ALL exigé', () => {
  const sig = `${'07'.repeat(64)}01`;
  assert.deepEqual(V.rawSignature(sig), V._internals.hexToBytes(sig));
  assert.deepEqual(V.rawSignature(`41${sig}`), V._internals.hexToBytes(sig));
  assert.throws(() => V.rawSignature(`${'07'.repeat(64)}81`), /SIGHASH_ALL/);
  assert.throws(() => V.rawSignature('07'.repeat(64)), /SIGHASH_ALL/);
  assert.equal(V._internals.bytesToHex([1, 171]), '01ab');
});

test('sauvegarde et import (v1 et v2)', async () => {
  for (const version of [1, 2] as const) {
    const { vault } = await env(version);
    const json = await V.backupJson(vault, NETWORK);
    assert.equal(sha(json), PLANS[version].backup);
    const rec = await V.importBackup(json, NETWORK);
    assert.deepEqual({ ...rec, createdAt: 0 }, { kind: 'vault', address: ADDR[version].vault, unvaultingAddress: ADDR[version].unvaulting, ...PARAMS, version, createdAt: 0, imported: true });

    const j = jsonObject(json);
    const bad = (patch: object) => V.importBackup(JSON.stringify({ ...j, ...patch }), NETWORK);
    await assert.rejects(V.importBackup('{', NETWORK), msgIs(/Fichier illisible/));
    await assert.rejects(bad({ kind: 'autre' }), msgIs(/pas une sauvegarde de vault/));
    await assert.rejects(bad({ network: 'mainnet' }), msgIs(/réseau « mainnet »/));
    await assert.rejects(bad({ source: 'contract X {}' }), msgIs(/diffère/));
    await assert.rejects(bad({ vaultAddress: ADDR[version === 1 ? 2 : 1].vault }), msgIs(/ne correspondent pas au contrat recompilé/));
    await assert.rejects(bad({ abi: { ...record(j.abi), contract: 'Autre' } }), msgIs(/ABI KCC-1 \/ KCC-2/));
    await assert.rejects(bad({ delayDaa: 0 }), isSendError('delay'));
  }
});
