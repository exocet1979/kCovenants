// Collage d'une adresse : choix entre image (QR code) et texte du presse-papiers (src/ui/qr-image).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pastedAddressText } from '../src/ui/qr-image.ts';

const item = (parts: Record<string, string>) => ({
  types: Object.keys(parts),
  getType: async (type: string) => new Blob([parts[type]], { type }),
});
const readable = (blob: Blob) => blob.text();
const unreadable = async () => null;

test('image : le texte du QR code est repris, avant tout texte brut', async () => {
  assert.equal(await pastedAddressText([item({ 'image/png': 'kaspa:qr' })], readable), 'kaspa:qr');
  assert.equal(await pastedAddressText([item({ 'text/plain': 'autre', 'image/png': 'kaspa:qr' })], readable), 'kaspa:qr');
  assert.equal(await pastedAddressText([item({ 'text/plain': 'autre' }), item({ 'image/png': 'kaspa:qr' })], readable), 'kaspa:qr');
});

test('texte : repris sans image, ou si l’image ne contient pas de QR code', async () => {
  assert.equal(await pastedAddressText([item({ 'text/plain': ' kaspa:qr\n' })], unreadable), 'kaspa:qr');
  assert.equal(await pastedAddressText([item({ 'image/png': 'x', 'text/plain': 'kaspa:qr' })], unreadable), 'kaspa:qr');
});

test('refusé : image sans QR code, presse-papiers vide ou sans contenu utile', async () => {
  await assert.rejects(pastedAddressText([item({ 'image/png': 'x' })], unreadable), /Aucun QR code lisible/);
  await assert.rejects(pastedAddressText([], unreadable), /ni QR code ni adresse/);
  await assert.rejects(pastedAddressText([item({ 'text/plain': '  ' })], unreadable), /ni QR code ni adresse/);
  await assert.rejects(pastedAddressText([item({ 'text/html': '<b>x</b>' })], unreadable), /ni QR code ni adresse/);
});
