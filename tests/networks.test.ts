// Réseaux proposés (src/node/networks) et changement de réseau dans les préférences.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS, networkById, networkLabel, defaultNodeUrl } from '../src/node/networks.ts';
import { loadSettings, saveSettings, switchNetwork } from '../src/settings.ts';
import { INDEXERS, EXPLORERS } from '../src/history/indexer.ts';
import { resetStorage } from './helpers/fixtures.ts';

beforeEach(resetStorage);

test('mainnet et testnet-10, ports de rusty-kaspa', () => {
  assert.deepEqual(NETWORKS.map((n) => [n.id, n.defaultPort, n.real]), [['mainnet', 17110, true], ['testnet-10', 17210, false]]);
  for (const n of NETWORKS) assert.ok(INDEXERS[n.id] && EXPLORERS[n.id], n.id);
  assert.equal(networkById('testnet-11'), undefined);
  assert.equal(networkLabel('mainnet'), 'Mainnet');
  assert.equal(networkLabel('simnet'), 'simnet');
  assert.equal(networkLabel(null), '—');
  assert.equal(defaultNodeUrl('mainnet'), 'ws://127.0.0.1:17110');
});

test('changement de réseau : chaque réseau garde son propre nœud', () => {
  const s = { ...loadSettings(), mode: 'url' as const, url: 'wss://test.example', autoConnect: true, hideBalance: true };
  switchNetwork(s, 'mainnet');
  assert.equal(s.networkId, 'mainnet');
  assert.equal(s.url, 'ws://127.0.0.1:17110', 'jamais le nœud de l’autre réseau');
  assert.equal(s.mode, 'url', 'un utilisateur de son propre nœud n’est pas renvoyé vers un nœud public');
  s.url = 'wss://main.example';
  saveSettings(s);
  const r = loadSettings();
  assert.deepEqual(r, s);
  switchNetwork(r, 'testnet-10');
  assert.equal(r.url, 'wss://test.example');
  switchNetwork(r, 'mainnet');
  assert.equal(r.url, 'wss://main.example');
  assert.ok(r.autoConnect && r.hideBalance);
});

test('réseau inconnu : refusé, et jamais lu depuis le stockage', () => {
  const s = loadSettings();
  assert.throws(() => switchNetwork(s, 'testnet-11'), /Réseau inconnu/);
  assert.equal(s.networkId, 'testnet-10');
  localStorage.setItem('kc.settings.v1', JSON.stringify({ networkId: 'autre', urls: { mainnet: 3, 'testnet-10': 'ws://t', autre: 'ws://x' } }));
  assert.equal(loadSettings().networkId, 'testnet-10');
  assert.deepEqual(loadSettings().urls, { 'testnet-10': 'ws://t' });
});
