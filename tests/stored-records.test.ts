// Fiches du registre local (localStorage) : les gardes de type acceptent toute fiche telle que l'app l'écrit
// (création, import, opération), et refusent une fiche à laquelle il manque un champ ou dont un champ a un autre type.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStoredLock } from '../src/ui/timelock.ts';
import { isStoredVault } from '../src/ui/vault.ts';
import { isStoredLimit } from '../src/ui/limit.ts';
import { isStoredWhitelist } from '../src/ui/whitelist.ts';
import { isStoredDeadman } from '../src/ui/deadman.ts';
import { vaultRecord } from '../src/covenants/vault.ts';
import { limitRecord } from '../src/covenants/limit.ts';
import { whitelistRecord } from '../src/covenants/whitelist.ts';
import { deadmanRecord } from '../src/covenants/deadman.ts';
import { parseJson } from '../src/util/json.ts';

const A = 'kaspatest:qqcontrat';
const PK1 = 'aa'.repeat(32);
const PK2 = 'bb'.repeat(32);
// Passage par JSON, comme dans le registre : les undefined disparaissent, les bigint n'y sont jamais.
const stored = (v: unknown): unknown => parseJson(JSON.stringify(v));
const without = (v: object, key: string): unknown => Object.fromEntries(Object.entries(v).filter(([k]) => k !== key));

test('time-lock : fiches écrites par l\'app acceptées, fiches abîmées refusées', () => {
  const lock = { address: A, unlockAt: 1_800_000_000_000, ownerPubkey: PK1, amount: '100000000', version: 2, createdAt: 1 };
  for (const v of [lock, { ...lock, status: 'pending' }, { ...lock, status: 'funded', fundTxId: 'ab', covenantId: undefined },
    { ...lock, status: 'funded', fundTxId: 'ab', covenantId: 'cd' }, { ...lock, status: 'unlocked', unlockTxId: 'ef' },
    { address: A, unlockAt: 1, ownerPubkey: PK1 }, { ...lock, covenantId: null }]) {
    assert.equal(isStoredLock(stored(v)), true, JSON.stringify(v));
  }
  for (const v of [without(lock, 'unlockAt'), { ...lock, unlockAt: '1' }, { ...lock, ownerPubkey: 5 }, { ...lock, fundTxId: 7 },
    { ...lock, version: null }, null, 'x', []]) {
    assert.equal(isStoredLock(v), false, JSON.stringify(v));
  }
});

test('vault : fiches créées, importées et après opération acceptées', () => {
  const p = { ownerPubkey: PK1, recoveryPubkey: PK2, delayDaa: 864_000, maxFee: '1000000' };
  const built = { vaultAddress: A, unvaultingAddress: 'kaspatest:qqretrait' };
  const created = vaultRecord(p, built, { role: 'owner', recoveryAddress: 'kaspatest:qqrecup', amount: '5' });
  const imported = { ...vaultRecord(p, built, { imported: true, version: 2 }), role: 'recovery', status: 'funded' };
  for (const v of [created, { ...created, status: 'pending' }, { ...created, status: 'funded', fundTxId: 'ab', covenantId: 'cd' },
    imported, { ...imported, lastTxId: 'ef', lastOp: 'recover' }, { ...created, role: null }]) {
    assert.equal(isStoredVault(stored(v)), true, JSON.stringify(v));
  }
  for (const v of [without(created, 'unvaultingAddress'), { ...created, delayDaa: '1' }, { ...created, role: 'heir' }, { ...created, maxFee: 3 }]) {
    assert.equal(isStoredVault(stored(v)), false, JSON.stringify(v));
  }
});

test('limite : fiches créées, importées et après opération acceptées', () => {
  const p = { ownerPubkey: PK1, recoveryPubkey: PK2, maxPerPeriod: '50000000', periodDaa: 864_000 };
  const created = limitRecord(p, { address: A }, { role: 'owner', recoveryAddress: 'kaspatest:qqrecup', amount: '5' });
  const imported = { ...limitRecord(p, { address: A }, { imported: true, version: 1 }), role: 'recovery', status: 'funded' };
  for (const v of [created, { ...created, status: 'funded', fundTxId: 'ab' }, imported, { ...imported, lastTxId: 'ef', lastOp: 'withdraw' }]) {
    assert.equal(isStoredLimit(stored(v)), true, JSON.stringify(v));
  }
  for (const v of [without(created, 'periodDaa'), { ...created, maxPerPeriod: null }, { ...created, role: 'heir' }]) {
    assert.equal(isStoredLimit(stored(v)), false, JSON.stringify(v));
  }
});

test('liste blanche : fiches créées, importées et après opération acceptées', () => {
  const p = {
    ownerPubkey: PK1, recoveryPubkey: PK2, maxFee: '50000000',
    allowed: [{ address: 'kaspatest:qqdest1', spk: '0000aa', label: ' Cold  wallet ' }, { address: 'kaspatest:qqdest2', spk: '0000bb', label: '' }],
  };
  const created = whitelistRecord(p, { address: A }, { role: 'owner', recoveryAddress: 'kaspatest:qqrecup', amount: '5' });
  const imported = { ...whitelistRecord(p, { address: A }, { imported: true, version: 2 }), role: 'recovery', status: 'funded' };
  for (const v of [created, { ...created, status: 'funded', fundTxId: 'ab', covenantId: 'cd' }, imported, { ...imported, lastTxId: 'ef', lastOp: 'pay' }]) {
    assert.equal(isStoredWhitelist(stored(v)), true, JSON.stringify(v));
  }
  for (const v of [without(created, 'allowed'), { ...created, allowed: [{ address: 'kaspatest:qqdest1' }] }, { ...created, allowed: 'x' }, { ...created, role: 'heir' }]) {
    assert.equal(isStoredWhitelist(stored(v)), false, JSON.stringify(v));
  }
});

test('dead man switch : fiches créées, importées et après opération acceptées', () => {
  const p = { ownerPubkey: PK1, heirPubkey: PK2, inactivityDaa: 6000 };
  const created = deadmanRecord(p, { address: A }, { role: 'owner', heirAddress: 'kaspatest:qqheir', amount: '5' });
  const imported = { ...deadmanRecord(p, { address: A }, { imported: true, version: 2 }), role: 'heir', status: 'funded' };
  for (const v of [created, { ...created, status: 'funded', fundTxId: 'ab' }, imported,
    { ...created, lastTxId: 'ef', lastOp: 'checkin', lastCheckin: 1_800_000_000_000 }, { ...imported, lastTxId: 'ef', lastOp: 'claim' }]) {
    assert.equal(isStoredDeadman(stored(v)), true, JSON.stringify(v));
  }
  for (const v of [without(created, 'heirPubkey'), { ...created, inactivityDaa: '6000' }, { ...created, role: 'recovery' }, { ...created, lastCheckin: 'hier' }]) {
    assert.equal(isStoredDeadman(stored(v)), false, JSON.stringify(v));
  }
});
