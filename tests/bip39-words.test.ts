// Liste BIP-39 anglaise (src/wallet/bip39-english) et suggestions de saisie (src/wallet/word-suggest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BIP39_ENGLISH } from '../src/wallet/bip39-english.ts';
import { suggestWords, completeWord, isBip39Word } from '../src/wallet/word-suggest.ts';
import { loadKaspa } from '../src/node/kaspa.ts';
import { TEST_PHRASE } from './helpers/fixtures.ts';

test('liste : identique au fichier officiel (empreinte SHA-256)', () => {
  // english.txt = les mots séparés par des fins de ligne, terminé par une fin de ligne.
  const file = `${BIP39_ENGLISH.join('\n')}\n`;
  assert.equal(createHash('sha256').update(file).digest('hex'), '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda');
  assert.equal(BIP39_ENGLISH.length, 2048);
  assert.equal(new Set(BIP39_ENGLISH).size, 2048);
  assert.ok(Object.isFrozen(BIP39_ENGLISH));
  // Propriété BIP-39 sur laquelle repose la complétion : 4 lettres identifient un mot.
  assert.equal(new Set(BIP39_ENGLISH.map((w) => w.slice(0, 4))).size, 2048);
});

test('liste : même ordre que le SDK Kaspa (entropie reconstruite depuis les indices)', async () => {
  const { Mnemonic } = await loadKaspa();
  for (const count of [12, 24, 12, 24, 24]) {
    const m = Mnemonic.random(count);
    const words = m.phrase.split(' ');
    const bits = words.map((w) => {
      const i = BIP39_ENGLISH.indexOf(w);
      assert.ok(i >= 0, 'mot du SDK absent de la liste');
      return i.toString(2).padStart(11, '0');
    }).join('');
    const entBits = (count * 11 * 32) / 33;
    const entropy = Buffer.from(bits.slice(0, entBits).match(/.{8}/g)?.map((b) => parseInt(b, 2)) ?? []);
    assert.equal(entropy.toString('hex'), m.entropy);
    // La somme de contrôle (premiers bits du SHA-256 de l'entropie) confirme aussi l'ordre.
    const hash = createHash('sha256').update(entropy).digest();
    const check = [...hash].map((b) => b.toString(2).padStart(8, '0')).join('').slice(0, entBits / 32);
    assert.equal(bits.slice(entBits), check);
  }
});

test('suggestions : préfixe, ordre, limite', () => {
  assert.deepEqual(suggestWords('ab'), ['abandon', 'ability', 'able', 'about']);
  assert.deepEqual(suggestWords('ab', 2), ['abandon', 'ability']);
  assert.deepEqual(suggestWords('  ZO '), ['zone', 'zoo']);
  assert.deepEqual(suggestWords('mush'), ['mushroom']);
  assert.deepEqual(suggestWords('act'), ['act', 'action', 'actor', 'actress']);
  // Mot complet qui n'en prolonge aucun autre : plus rien à proposer.
  assert.deepEqual(suggestWords('zoo'), []);
  for (const bad of ['', ' ', 'xq', 'ab1', 'é', 'a b']) assert.deepEqual(suggestWords(bad), [], bad);
});

test('complétion : seulement sans ambiguïté', () => {
  assert.equal(completeWord('mush'), 'mushroom');
  assert.equal(completeWord('aban'), 'abandon');
  assert.equal(completeWord('Zoo '), 'zoo');
  assert.equal(completeWord('act'), 'act'); // mot exact, même s'il en prolonge d'autres
  assert.equal(completeWord('ab'), null);   // plusieurs mots possibles
  assert.equal(completeWord('xyz'), null);
  assert.equal(completeWord(''), null);
  // Les 4 premières lettres de chaque mot suffisent toujours.
  for (const w of BIP39_ENGLISH) assert.equal(completeWord(w.slice(0, 4)), w);
});

test('appartenance à la liste', () => {
  for (const w of TEST_PHRASE.split(' ')) assert.ok(isBip39Word(w));
  assert.ok(isBip39Word(' About '));
  assert.ok(!isBip39Word('abou'));
  assert.ok(!isBip39Word('bitcoin'));
});
