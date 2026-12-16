// Non-régression du Covenant ID KIP-20 (src/covenants/kip20) : lignée, masse de calcul, transaction genesis.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  covenantIdOf, lineagesOf, versionOf, computeMass, covenantTx, estimateCovenantFee, continuationOf, buildGenesis, txMass,
  CID_VERSION, LATEST_VERSION, P2PK_BUDGET, GRAMS_PER_BUDGET, MAX_GENESIS_INPUTS,
} from '../src/covenants/kip20.ts';
import { NETWORK, GOLDEN } from './helpers/fixtures.ts';
import { sdkTransaction } from './helpers/sdk-fakes.ts';
import { prop } from '../src/util/json.ts';
import { utxo } from './helpers/wallet-env.ts';

const ID = '3986dd70546c2d19edcfd744465d184542c1058b8189ac5c76a0593afe8b3bbc';

test('constantes et version', () => {
  assert.deepEqual([CID_VERSION, LATEST_VERSION, P2PK_BUDGET, GRAMS_PER_BUDGET, MAX_GENESIS_INPUTS], [2, 2, 10, 100n, 60]);
  assert.equal(versionOf({ version: 2 }), 2);
  assert.equal(versionOf({ version: 1 }), 1);
  assert.equal(versionOf(undefined), 1);
  assert.equal(versionOf({ version: '2' }), 1);
});

test('Covenant ID d’une UTXO et lignées', () => {
  assert.equal(covenantIdOf({ entry: { covenantId: ID.toUpperCase() } }), ID);
  assert.equal(covenantIdOf({ covenantId: ID }), ID);
  assert.equal(covenantIdOf({ covenantId: '0'.repeat(64) }), null);
  assert.equal(covenantIdOf({ covenantId: 'abc' }), null);
  assert.equal(covenantIdOf({}), null);
  assert.equal(covenantIdOf(null), null);
  const other = 'ff'.repeat(32);
  assert.deepEqual(lineagesOf([{ covenantId: ID }, {}, { entry: { covenantId: other } }, { covenantId: ID }, { covenantId: null }]), { ids: [ID, other], external: 2 });
  assert.deepEqual(continuationOf({ covenantId: ID }, 3), { authorizingInput: 3, covenantId: ID });
  assert.equal(continuationOf({}, 0), undefined);
});

test('masse de calcul (formule rusty-kaspa)', () => {
  const v1 = { version: 1, payload: '', inputs: [{ signatureScript: 'aa'.repeat(10), computeBudget: 10 }], outputs: [{ scriptPublicKey: `0000${'bb'.repeat(34)}`, covenant: {} }, { scriptPublicKey: { version: 0, script: 'cc'.repeat(34) } }] };
  // taille = 94 + (32+4+8+10+8+2) + 2 × (8+2+8+34) + 34 = 296 ; spk = 2 × 36 × 10 = 720 ; budget = 1000
  assert.equal(computeMass(v1), 2016n);
  const v0 = { version: 0, payload: '00', inputs: [{ signatureScript: '', sigOpCount: 1 }], outputs: [] };
  // taille = 95 + 52 = 147 ; sigops = 1000 ; transitoire = 294
  assert.equal(computeMass(v0), 1147n);
  const big = { version: 0, payload: 'ee'.repeat(2000), inputs: [], outputs: [] };
  assert.equal(computeMass(big), 4188n); // transitoire : (94 + 2000) × 4 × 0,5
  assert.equal(computeMass({ serializeToObject: () => v0 }), 1147n);
});

test('estimation des frais : point fixe', async () => {
  const masses = [1000n, 1200n, 1210n, 1210n];
  const built: bigint[] = [];
  let freed = 0;
  const fee = await estimateCovenantFee({
    networkId: NETWORK, inputs: [], v2: true, feeRate: 1.5,
    build: async (f: bigint) => { built.push(f); const m = masses[built.length - 1] ?? 0n; return sdkTransaction({ version: 1, payload: '', inputs: [], outputs: [], m, free: () => { freed++; }, serializeToObject: () => ({ version: 1, payload: 'ee'.repeat(Number(m) / 2 - 94), inputs: [], outputs: [] }) }); },
  });
  assert.equal(fee, 1815n);
  assert.deepEqual(built, [0n, 1500n, 1800n, 1815n]);
  assert.equal(freed, 4);
});

test('transaction de dépense de covenant : versions 0 et 1', async () => {
  const entry = await utxo(5, 1_000_000n, GOLDEN.receive[0]);
  const v0 = await covenantTx({ v2: false, inputs: [{ entry, sigScript: 'ab' }], outputs: [{ value: 900_000n, address: GOLDEN.receive[1] }] });
  const o0 = v0.serializeToObject();
  assert.equal(o0.version, 0);
  assert.equal(o0.inputs[0].sigOpCount, 1);
  assert.equal(o0.inputs[0].signatureScript, 'ab');
  // Champ covenant (KIP-20) : présent à l'exécution, absent des déclarations du SDK.
  assert.equal(prop(o0.outputs[0], 'covenant'), undefined);
  assert.equal(await txMass(NETWORK, v0, [], false), 111_111n); // masse SDK (stockage KIP-9 incluse)
  await assert.rejects(covenantTx({ v2: false, inputs: [{ entry, sigScript: '' }], outputs: [{ value: 1n, address: GOLDEN.receive[1], covenant: { authorizingInput: 0, covenantId: ID } }] }), /version 0 ne peut pas porter/);

  const v1 = await covenantTx({ v2: true, inputs: [{ entry, sigScript: 'ab', sequence: 7n, budget: 12 }], outputs: [{ value: 900_000n, address: GOLDEN.receive[1], covenant: { authorizingInput: 0, covenantId: ID } }], lockTime: 5n });
  const o1 = v1.serializeToObject();
  assert.equal(o1.version, 1);
  assert.equal(o1.inputs[0].sigOpCount, 0);
  assert.equal(o1.inputs[0].computeBudget, 12);
  assert.equal(String(o1.inputs[0].sequence), '7');
  assert.equal(String(o1.lockTime), '5');
  assert.deepEqual(prop(o1.outputs[0], 'covenant'), { authorizingInput: 0, covenantId: ID });
  assert.equal(await txMass(NETWORK, v1, [], true), computeMass(v1));
  for (const budget of [undefined, -1, 65_536, 1.5]) {
    await assert.rejects(covenantTx({ v2: true, inputs: [{ entry, sigScript: '', budget }], outputs: [] }), /Budget de calcul invalide/);
  }
});

test('genesis : sélection, frais, Covenant ID', async () => {
  const entries = [await utxo(1, 300_000_000n, GOLDEN.receive[0]), await utxo(2, 50_000_000n, GOLDEN.receive[0])];
  const base = { entries, to: GOLDEN.receive[1], change: GOLDEN.change[0], feeRate: 1, networkId: NETWORK };
  const g = await buildGenesis({ ...base, amount: 100_000_000n, max: false });
  assert.ok(g);
  assert.equal(g.fee, 2072n);
  assert.equal(g.received, 100_000_000n);
  assert.equal(g.hasChange, true);
  assert.equal(g.covenantId, ID);
  assert.equal(g.inputs.length, 1);
  assert.equal(computeMass(g.tx), 2006n);
  const o = g.tx.serializeToObject();
  assert.equal(o.id, '23386c2971bf59063846f51cd62abbed93d409038e0f90caa03091a0cad1a559');
  assert.deepEqual(o.outputs.map((x: { value: bigint }) => x.value), [100_000_000n, 199_997_928n]);

  const m = await buildGenesis({ ...base, amount: null, max: true });
  assert.ok(m);
  assert.equal(m.fee, 2780n);
  assert.equal(m.received, 349_997_220n);
  assert.equal(m.hasChange, false);
  assert.equal(m.covenantId, '74b2495240b282d8cf34a1ef6b4bca22c4e0301e73ffebf197d53065772c77e1');
  assert.equal(m.tx.serializeToObject().id, '7527281df8b2ce8213e5246af051d25ce55d298ecd1d2a41975e42e64ef295bf');

  assert.equal(await buildGenesis({ ...base, amount: 400_000_000n, max: false }), null);
  assert.equal(await buildGenesis({ ...base, entries: [], amount: 1n, max: false }), null);
});
