// Utilitaires d'affichage (src/ui/status) : échappement HTML (sécurité de l'interface) et formats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, formatInt, STATUS_META } from '../src/ui/status.ts';
import { Status } from '../src/node/connection.ts';

test('échappement HTML', () => {
  assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(12n), '12');
  assert.equal(escapeHtml(0), '0');
});

test('entiers et libellés d’état', () => {
  assert.equal(formatInt(null), '—');
  assert.equal(formatInt(undefined), '—');
  assert.equal(formatInt(1234567n), (1234567n).toLocaleString('fr-FR'));
  assert.equal(formatInt('42'), '42');
  assert.deepEqual(Object.keys(STATUS_META).sort(), Object.values(Status).sort());
  assert.deepEqual(STATUS_META[Status.UNSYNCED], { label: 'Non synchronisé', tone: 'warn' });
});
