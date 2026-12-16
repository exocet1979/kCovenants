// Non-régression du registre local des contrats (src/covenants/registry) : compartiments wallet × réseau, clés de
// stockage, fusion à l'enregistrement, suppression, effacement des time-locks, stockage absent ou corrompu.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/covenants/registry.ts';
import { resetStorage } from './helpers/fixtures.ts';
import { parseJson } from '../src/util/json.ts';

beforeEach(resetStorage);

const raw = (key: string): unknown => parseJson(localStorage.getItem(key) ?? 'null');

const KINDS = [
  { key: 'kc.timelocks.v1', list: R.listLocks, save: R.saveLock, remove: R.removeLock },
  { key: 'kc.vaults.v1', list: R.listVaults, save: R.saveVault, remove: R.removeVault },
  { key: 'kc.limits.v1', list: R.listLimits, save: R.saveLimit, remove: R.removeLimit },
  { key: 'kc.whitelists.v1', list: R.listWhitelists, save: R.saveWhitelist, remove: R.removeWhitelist },
  { key: 'kc.deadmen.v1', list: R.listDeadmen, save: R.saveDeadman, remove: R.removeDeadman },
] as const;

for (const k of KINDS) {
  test(`${k.key} : ajout, fusion, compartiments, suppression`, () => {
    assert.deepEqual(k.list('w1', 'testnet-10'), []);
    // Fiches avec des champs quelconques (le registre les conserve tels quels).
    const first = { address: 'a', label: 'x', n: 1 };
    k.save('w1', 'testnet-10', first);
    k.save('w1', 'testnet-10', { address: 'b' });
    k.save('w1', 'mainnet', { address: 'a' });
    k.save('w2', 'testnet-10', { address: 'c' });
    // Fusion : les champs existants restent, les nouveaux l'emportent, l'ordre est conservé.
    const update = { address: 'a', n: 2 };
    k.save('w1', 'testnet-10', update);
    assert.deepEqual(k.list('w1', 'testnet-10'), [{ address: 'a', label: 'x', n: 2 }, { address: 'b' }]);
    assert.deepEqual(raw(k.key), {
      'testnet-10|w1': [{ address: 'a', label: 'x', n: 2 }, { address: 'b' }],
      'mainnet|w1': [{ address: 'a' }],
      'testnet-10|w2': [{ address: 'c' }],
    });
    k.remove('w1', 'testnet-10', 'a');
    assert.deepEqual(k.list('w1', 'testnet-10'), [{ address: 'b' }]);
    // Suppression dans un compartiment absent : il est créé vide.
    k.remove('w3', 'testnet-10', 'z');
    assert.deepEqual(raw(k.key), {
      'testnet-10|w1': [{ address: 'b' }],
      'mainnet|w1': [{ address: 'a' }],
      'testnet-10|w2': [{ address: 'c' }],
      'testnet-10|w3': [],
    });
    // Les autres types de contrats ne sont pas touchés.
    for (const o of KINDS) if (o.key !== k.key) assert.equal(localStorage.getItem(o.key), null);
  });

  test(`${k.key} : stockage absent, illisible ou corrompu`, () => {
    localStorage.setItem(k.key, '{pas du json');
    assert.deepEqual(k.list('w1', 'testnet-10'), []);
    k.save('w1', 'testnet-10', { address: 'a' });
    assert.deepEqual(raw(k.key), { 'testnet-10|w1': [{ address: 'a' }] });
    localStorage.setItem(k.key, 'null');
    assert.deepEqual(k.list('w1', 'testnet-10'), []);
    localStorage.setItem(k.key, '"texte"');
    assert.deepEqual(k.list('w1', 'testnet-10'), []);
    // Compartiment qui n'est pas une liste : ignoré à la lecture, remplacé à l'enregistrement.
    localStorage.setItem(k.key, JSON.stringify({ 'testnet-10|w1': { address: 'a' }, autre: 1 }));
    assert.deepEqual(k.list('w1', 'testnet-10'), []);
    k.save('w1', 'testnet-10', { address: 'b' });
    assert.deepEqual(raw(k.key), { 'testnet-10|w1': [{ address: 'b' }], autre: 1 });
    // Éléments quelconques conservés tels quels ; seul l'élément de même adresse est fusionné.
    localStorage.setItem(k.key, JSON.stringify({ 'testnet-10|w1': [1, 'a', [], { address: 'a', x: 1 }] }));
    assert.deepEqual(k.list('w1', 'testnet-10'), [1, 'a', [], { address: 'a', x: 1 }]);
    const extra = { address: 'a', y: 2 };
    k.save('w1', 'testnet-10', extra);
    assert.deepEqual(k.list('w1', 'testnet-10'), [1, 'a', [], { address: 'a', x: 1, y: 2 }]);
    k.remove('w1', 'testnet-10', 'a');
    assert.deepEqual(k.list('w1', 'testnet-10'), [1, 'a', []]);
    // Élément null : la lecture de son adresse échoue (enregistrement comme suppression), rien n'est écrit.
    localStorage.setItem(k.key, JSON.stringify({ 'testnet-10|w1': [null] }));
    assert.throws(() => k.save('w1', 'testnet-10', { address: 'a' }), TypeError);
    assert.throws(() => k.remove('w1', 'testnet-10', 'a'), TypeError);
    assert.deepEqual(raw(k.key), { 'testnet-10|w1': [null] });
    // Compartiment corrompu (ni liste ni absent) : la suppression échoue sans rien écrire.
    localStorage.setItem(k.key, JSON.stringify({ 'testnet-10|w1': 'x' }));
    assert.throws(() => k.remove('w1', 'testnet-10', 'a'), TypeError);
    assert.deepEqual(raw(k.key), { 'testnet-10|w1': 'x' });
    // Racine en tableau : lue comme un objet sans compartiment ; l'enregistrement ne survit pas à JSON.stringify.
    localStorage.setItem(k.key, '[]');
    assert.deepEqual(k.list('w1', 'testnet-10'), []);
    k.save('w1', 'testnet-10', { address: 'a' });
    assert.equal(localStorage.getItem(k.key), '[]');
  });
}

test('clearLocks : efface les time-locks du wallet, sur tous les réseaux, et rien d’autre', () => {
  R.saveLock('w1', 'testnet-10', { address: 'a' });
  R.saveLock('w1', 'mainnet', { address: 'b' });
  R.saveLock('xw1', 'mainnet', { address: 'c' });
  R.saveLock('w1x', 'mainnet', { address: 'd' });
  R.saveVault('w1', 'mainnet', { address: 'v' });
  R.clearLocks('w1');
  // Compartiments « réseau|w1 » uniquement : « xw1 » et « w1x » sont d'autres wallets.
  assert.deepEqual(raw('kc.timelocks.v1'), { 'mainnet|xw1': [{ address: 'c' }], 'mainnet|w1x': [{ address: 'd' }] });
  assert.deepEqual(R.listVaults('w1', 'mainnet'), [{ address: 'v' }]);
  localStorage.removeItem('kc.timelocks.v1');
  R.clearLocks('w1');
  assert.equal(localStorage.getItem('kc.timelocks.v1'), '{}');
});
