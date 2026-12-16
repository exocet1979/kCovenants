// Encodeur QR de l'écran Recevoir (src/wallet/qr-encode) : vecteurs de la norme, puis relecture par
// jsQR (décodeur indépendant) pour chaque niveau, version et masque, et pour des adresses réelles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import { encodeQr, formatBits, reedSolomon, penalty, qrImageData, qrSvgPath, dataCapacity } from '../src/wallet/qr-encode.ts';
import type { QrLevel } from '../src/wallet/qr-encode.ts';
import { GOLDEN } from './helpers/fixtures.ts';

const decode = (m: boolean[][], scale = 3) => {
  const img = qrImageData(m, scale);
  return jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
};

test('vecteurs de la norme : correction Reed-Solomon et bits de format', () => {
  // « HELLO WORLD », version 1-M : 16 octets de données → 10 octets de correction.
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(reedSolomon(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  assert.equal(formatBits('M', 5).toString(2), '100000011001110'); // exemple de l'annexe C
  assert.equal(formatBits('L', 0).toString(2), '111011111000100');
});

test('capacités : versions 1 à 6, niveaux L et M', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((v) => dataCapacity(v, 'L')), [19, 34, 55, 80, 108, 136]);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((v) => dataCapacity(v, 'M')), [16, 28, 44, 64, 86, 108]);
});

test('relecture jsQR : chaque niveau, chaque version, chaque masque', () => {
  const levels: QrLevel[] = ['L', 'M'];
  for (const level of levels) {
    for (let version = 1; version <= 6; version++) {
      const max = dataCapacity(version, level) - 2; // en-tête mode + longueur : 12 bits
      const text = 'kaspa:qr0123456789abcdefghjkmnpqrstuvwxyz'.repeat(4).slice(0, max);
      for (let mask = 0; mask < 8; mask++) {
        const m = encodeQr(text, { level, mask });
        assert.equal(m.length, 17 + 4 * version, `${level} v${version}`);
        assert.equal(decode(m)?.data, text, `${level} v${version} masque ${mask}`);
      }
    }
  }
});

test('adresses Kaspa (testnet et mainnet) : relues à l’identique, masque de pénalité minimale', () => {
  const addrs = [...GOLDEN.receive, GOLDEN.receive[0].replace('kaspatest:', 'kaspa:')];
  for (const a of addrs) {
    const m = encodeQr(a);
    assert.equal(m.length, 37); // niveau M, version 5
    assert.equal(decode(m)?.data, a);
    const best = Math.min(...Array.from({ length: 8 }, (_, mask) => penalty(encodeQr(a, { mask }))));
    assert.equal(penalty(m), best);
  }
});

test('tracé SVG : un carré par module foncé, marge de 4 modules', () => {
  const m = encodeQr('kaspa');
  const { path, side } = qrSvgPath(m);
  assert.equal(side, m.length + 8);
  assert.equal(path.split('M').length - 1, m.flat().filter(Boolean).length);
  assert.match(path, /^M4 4h1v1h-1z/); // coin du motif de repérage en haut à gauche
});

test('refus : texte trop long, masque invalide', () => {
  assert.throws(() => encodeQr('x'.repeat(107)), /Texte trop long/);
  assert.doesNotThrow(() => encodeQr('x'.repeat(106)));
  assert.throws(() => encodeQr('kaspa', { mask: 8 }), /Masque invalide/);
});
