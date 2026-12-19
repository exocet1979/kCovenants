// Préférences (src/settings) : valeurs par défaut, lecture tolérante, écriture des seuls champs connus.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadSettings, saveSettings } from '../src/settings.ts';
import { resetStorage } from './helpers/fixtures.ts';

beforeEach(resetStorage);
const DEFAULTS = { networkId: 'testnet-10', mode: 'resolver', url: 'ws://127.0.0.1:17210', urls: {}, autoConnect: false, historyIndexer: true, hideBalance: false };

test('valeurs par défaut et données invalides', () => {
  assert.deepEqual(loadSettings(), DEFAULTS);
  for (const raw of ['null', '{corrompu', '42', '"x"', '[]']) {
    localStorage.setItem('kc.settings.v1', raw);
    assert.deepEqual(loadSettings(), DEFAULTS, raw);
  }
  localStorage.setItem('kc.settings.v1', JSON.stringify({ networkId: 3, mode: 'autre', url: null, autoConnect: 'true', historyIndexer: 0, hideBalance: 'true' }));
  assert.deepEqual(loadSettings(), DEFAULTS);
});

test('aller-retour', () => {
  const s = { networkId: 'mainnet', mode: 'url' as const, url: 'wss://n.example:443', urls: { 'testnet-10': 'ws://t.example' }, autoConnect: true, historyIndexer: false, hideBalance: true };
  saveSettings({ ...s, ...{ secret: 'jamais stocké' } });
  assert.deepEqual(loadSettings(), s);
  assert.ok(!(localStorage.getItem('kc.settings.v1') ?? '').includes('secret'));
});
