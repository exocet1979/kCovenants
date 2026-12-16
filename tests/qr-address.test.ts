// Lecture d'une adresse de destinataire dans le texte d'un QR code (src/wallet/qr-address).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressCandidateFromQr, recipientFromQr } from '../src/wallet/qr-address.ts';
import { GOLDEN, NETWORK } from './helpers/fixtures.ts';
import { encodeQr, formatBits, qrImage } from './helpers/qr-encode.ts';
import jsQR from 'jsqr';

const addr = GOLDEN.receive[0];
const bare = addr.slice(addr.indexOf(':') + 1);

test('candidat : préfixe, paramètres, casse, espaces', () => {
  assert.equal(addressCandidateFromQr(addr, NETWORK), addr);
  assert.equal(addressCandidateFromQr(`  ${addr}\n`, NETWORK), addr);
  assert.equal(addressCandidateFromQr(`${addr}?amount=12.5&label=x`, NETWORK), addr);
  assert.equal(addressCandidateFromQr(addr.toUpperCase(), NETWORK), addr);
  assert.equal(addressCandidateFromQr(bare, NETWORK), addr);
  assert.equal(addressCandidateFromQr(bare, 'mainnet'), `kaspa:${bare}`);
  assert.equal(addressCandidateFromQr('   ', NETWORK), '');
});

test('adresse validée : acceptée telle quelle, sans préfixe ou avec paramètres', async () => {
  assert.equal(await recipientFromQr(addr, NETWORK), addr);
  assert.equal(await recipientFromQr(bare, NETWORK), addr);
  assert.equal(await recipientFromQr(`${addr.toUpperCase()}?amount=1`, NETWORK), addr);
});

test('refusée : autre réseau, texte quelconque, adresse altérée', async () => {
  // Même adresse sans préfixe, lue sur mainnet : la somme de contrôle ne correspond plus.
  await assert.rejects(recipientFromQr(bare, 'mainnet'), /Adresse invalide/);
  await assert.rejects(recipientFromQr(addr, 'mainnet'), /autre réseau/);
  await assert.rejects(recipientFromQr('https://example.com/pay', NETWORK), /Adresse invalide/);
  await assert.rejects(recipientFromQr('', NETWORK), /Adresse invalide/);
  const altered = `${addr.slice(0, -1)}${addr.endsWith('n') ? 'm' : 'n'}`;
  await assert.rejects(recipientFromQr(altered, NETWORK), /Adresse invalide/);
});

test('encodeur : bits de format et taille conformes à la norme', () => {
  assert.equal(formatBits().toString(2), '111011111000100'); // niveau L, masque 0
  assert.equal(encodeQr('hello').length, 21);                // version 1
  assert.equal(encodeQr(addr, { level: 'L' }).length, 33);   // 77 octets en L → version 4
  assert.equal(encodeQr(addr).length, 37);                   // 77 octets en M → version 5
});

test('QR code d’adresse : décodé par jsQR (le décodeur du lecteur) puis validé', async () => {
  for (const content of [addr, `${addr}?amount=1.5`, bare, GOLDEN.receive[2]]) {
    const img = qrImage(content);
    const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
    assert.equal(code?.data, content);
    const expected = content === GOLDEN.receive[2] ? GOLDEN.receive[2] : addr;
    assert.equal(await recipientFromQr(code?.data ?? '', NETWORK), expected);
  }
});
