// Connexion au nœud (src/node/connection) : transitions d'état vérifiables sans réseau.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NodeConnection, Status, ConnectionEvent } from '../src/node/connection.ts';

test('URL de nœud invalide : erreur explicite, puis déconnexion', async () => {
  const c = new NodeConnection();
  const seen: string[] = [];
  c.addEventListener('change', (e) => {
    assert.ok(e instanceof ConnectionEvent && e instanceof CustomEvent);
    seen.push(e.detail.status);
  });
  assert.equal(c.isReady, false);
  assert.equal(await c.ping(), null);
  await c.connect({ networkId: 'testnet-10', mode: 'url', url: ' http://127.0.0.1:1 ' });
  assert.deepEqual(seen, [Status.LOADING, Status.ERROR]);
  assert.equal(c.state.error, 'URL invalide : elle doit commencer par ws:// ou wss://');
  assert.equal(c.state.networkId, 'testnet-10');
  assert.equal(c.state.mode, 'url');
  await c.disconnect();
  assert.deepEqual(c.state, { status: Status.IDLE, error: null, info: null, url: null, networkId: 'testnet-10', mode: 'url', latencyMs: null, daaScore: null });
  await c.disconnect();
  assert.equal(seen.length, 3, 'déjà inactif : aucun nouvel événement');
  await c.selectNetwork('mainnet');
  assert.equal(c.state.networkId, 'mainnet');
  assert.equal(c.state.status, Status.IDLE);
});
