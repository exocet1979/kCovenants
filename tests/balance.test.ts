// Non-régression du suivi de solde (src/wallet/balance).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BalanceTracker, BalanceEvent, BalanceStatus, formatKas, unitFor, SOMPI_PER_KAS } from '../src/wallet/balance.ts';
import { Status } from '../src/node/connection.ts';

test('formatage des montants', () => {
  assert.equal(SOMPI_PER_KAS, 100_000_000n);
  assert.equal(formatKas(null), '—');
  assert.equal(formatKas(undefined), '—');
  assert.equal(formatKas(0n), '0');
  assert.equal(formatKas(1n), '0,00000001');
  assert.equal(formatKas(150_000_000n), '1,5');
  assert.equal(formatKas(123_456_789_012_345n), '1\u202f234\u202f567,89012345');
  assert.equal(formatKas(-250_000_000n), '-2,5');
  assert.equal(formatKas('100000000'), '1');
  assert.equal(formatKas(123_456_789n, { maxDecimals: 2 }), '1,23');
  assert.equal(formatKas(100_000_001n, { maxDecimals: 2 }), '1');
  assert.equal(unitFor('testnet-10'), 'TKAS');
  assert.equal(unitFor('mainnet'), 'KAS');
  assert.equal(unitFor(undefined), 'KAS');
});

class FakeConnection extends EventTarget {
  isReady = true;
  state: { status: string; info: { hasUtxoIndex: boolean } | null } = { status: Status.CONNECTED, info: { hasUtxoIndex: true } };
  calls: string[] = [];
  balances = new Map<string, bigint>();
  fail = false;
  rpc = {
    subscribeUtxosChanged: async (a: string[]) => { this.calls.push(`sub ${a.join(',')}`); },
    unsubscribeUtxosChanged: async (a: string[]) => { this.calls.push(`unsub ${a.join(',')}`); },
    getBalancesByAddresses: async ({ addresses }: { addresses: string[] }) => {
      if (this.fail) throw new Error('nœud en panne');
      return { entries: addresses.map((address) => ({ address, balance: this.balances.get(address) ?? 0n })) };
    },
  };
}

test('suivi : abonnements, total, adresses financées, erreurs', async () => {
  const c = new FakeConnection();
  const t = new BalanceTracker(c);
  const events: string[] = [];
  t.addEventListener('change', (e) => { if (e instanceof BalanceEvent) events.push(e.detail.status); });
  assert.equal(t.state.status, BalanceStatus.NONE);

  c.balances.set('a', 5n).set('b', 7n);
  await t.setAddresses(['a', 'b', 'a']);
  assert.deepEqual(t.addresses, ['a', 'b']);
  assert.deepEqual(c.calls, ['sub a,b']);
  assert.equal(t.state.status, BalanceStatus.OK);
  assert.equal(t.state.sompi, 12n);
  assert.equal(t.state.partial, false);
  assert.deepEqual([...t.state.byAddress], [['a', 5n], ['b', 7n]]);
  assert.deepEqual(t.fundedAddresses(), ['a', 'b']);
  assert.deepEqual(events, [BalanceStatus.OFFLINE, BalanceStatus.LOADING, BalanceStatus.OK]);

  await t.setAddresses(['a', 'b']); // inchangé : rien
  assert.equal(c.calls.length, 1);

  c.balances.set('c', 0n);
  await t.setAddresses(['b', 'c']);
  assert.deepEqual(c.calls, ['sub a,b', 'unsub a', 'sub c']);
  assert.equal(t.state.sompi, 7n);
  assert.deepEqual(t.fundedAddresses(), ['b']);

  c.fail = true;
  await t.refresh();
  assert.equal(t.state.status, BalanceStatus.ERROR);
  assert.equal(t.state.error, 'nœud en panne');

  c.state = { status: Status.UNSYNCED, info: { hasUtxoIndex: false } };
  await t.refresh();
  assert.equal(t.state.status, BalanceStatus.NO_INDEX);

  c.isReady = false;
  await t.refresh();
  assert.equal(t.state.status, BalanceStatus.OFFLINE);

  await t.setAddresses([]);
  assert.equal(t.state.status, BalanceStatus.NONE);
  assert.equal(t.state.sompi, null);
});

test('événements de connexion', async () => {
  const c = new FakeConnection();
  const t = new BalanceTracker(c);
  c.state = { status: Status.UNSYNCED, info: { hasUtxoIndex: true } };
  c.balances.set('a', 3n);
  await t.setAddresses(['a']);
  assert.equal(t.state.partial, true);
  c.dispatchEvent(new CustomEvent('change', { detail: { status: Status.ERROR } }));
  assert.equal(t.state.status, BalanceStatus.OFFLINE);
  assert.equal(t.state.sompi, 3n, 'le dernier solde connu reste affiché');
  c.state = { status: Status.CONNECTED, info: { hasUtxoIndex: true } };
  c.dispatchEvent(new Event('ready'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(t.state.status, BalanceStatus.OK);
  assert.deepEqual(c.calls, ['sub a', 'sub a'], 'nouvelle connexion : abonnements refaits');
  c.balances.set('a', 4n);
  c.dispatchEvent(new Event('utxos-changed'));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.state.sompi, 4n);
});
