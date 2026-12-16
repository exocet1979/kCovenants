// Non-régression des primitives KCC-1 (src/covenants/kcc1) en complément des vecteurs officiels
// (tools/kcc-conformance.mjs) : cas limites et chemins d'erreur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blake3, blake2b256, hexToBytes, bytesToHex, pushMinimal, pushExplicit, parsePushes, intStatePayload, statePayload,
  encodeState, decodeState, splitProgram, templateHash, continuationProgram, p2shScript, dispatchTypeName,
  functionSignature, dispatchTag, assertDistinctTags, verifySigScript,
} from '../src/covenants/kcc1.js';

test('hachages de référence', () => {
  assert.equal(bytesToHex(blake3(new Uint8Array(0))), 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
  assert.equal(bytesToHex(blake3([0x61, 0x62, 0x63])), '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
  assert.equal(bytesToHex(blake2b256(new Uint8Array(0))), '0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8');
  assert.equal(bytesToHex(blake2b256(new TextEncoder().encode('abc'))), 'bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319');
  const big = Uint8Array.from({ length: 3000 }, (_, i) => i & 0xff);
  assert.equal(bytesToHex(blake3(big)), bytesToHex(blake3(Array.from(big))));
  assert.throws(() => blake3([1], new Uint8Array(33)), /clé de hash de plus de 32 octets/);
});

test('hexadécimal', () => {
  assert.deepEqual(hexToBytes('00ffAB'), Uint8Array.of(0, 255, 171));
  assert.equal(bytesToHex([1, 2, 254]), '0102fe');
  assert.throws(() => hexToBytes('abc'), /hexadécimal invalide/);
  assert.throws(() => hexToBytes('zz'), /hexadécimal invalide/);
});

test('pushes et analyse', () => {
  assert.equal(bytesToHex(pushMinimal(new Uint8Array(0))), '00');
  assert.equal(bytesToHex(pushMinimal(Uint8Array.of(5))), '55');
  assert.equal(bytesToHex(pushMinimal(Uint8Array.of(0x81))), '4f');
  assert.equal(bytesToHex(pushMinimal(Uint8Array.of(0))), '0100');
  assert.equal(bytesToHex(pushExplicit(Uint8Array.of(5))), '0105');
  assert.equal(bytesToHex(pushMinimal(new Uint8Array(76))).slice(0, 4), '4c4c');
  assert.equal(bytesToHex(pushMinimal(new Uint8Array(256))).slice(0, 6), '4d0001');
  assert.equal(bytesToHex(pushMinimal(new Uint8Array(65536))).slice(0, 10), '4e00000100');
  const s = hexToBytes('00034142434f554c01ff');
  assert.deepEqual(parsePushes(s).map((p) => [p.start, p.end, bytesToHex(p.data), p.op]), [
    [0, 1, '', 0], [1, 5, '414243', 3], [5, 6, '81', 0x4f], [6, 7, '05', 0x55], [7, 10, 'ff', 0x4c],
  ]);
  assert.throws(() => parsePushes(Uint8Array.of(0xac)), /opcode non-push 0xac/);
  assert.throws(() => parsePushes(Uint8Array.of(3, 1)), /push tronqué/);
});

test('état : encodage, décodage canonique, refus', () => {
  assert.equal(bytesToHex(intStatePayload(-5n)), '0500000000000080');
  assert.throws(() => intStatePayload(1n << 63n), /hors de l’intervalle/);
  assert.equal(bytesToHex(statePayload('bool', true)), '01');
  assert.throws(() => statePayload('bool', 1), /bool attendu/);
  assert.equal(bytesToHex(statePayload('byte', 0x1ff)), 'ff');
  assert.throws(() => statePayload('pubkey', '00'), /pubkey de 32 octets/);
  assert.equal(bytesToHex(statePayload('byte[2]', 'abcd')), 'abcd');
  assert.throws(() => statePayload('byte[2]', 'ab'), /longueur incorrecte/);
  assert.equal(bytesToHex(statePayload('byte[]', '')), '');
  assert.throws(() => statePayload('sig', ''), /non pris en charge/);
  const fields = [{ type: 'bool', value: false }, { type: 'int', value: -7n }, { type: 'string', value: 'é' }, { type: 'byte', value: 3 }, { type: 'byte[]', value: 'aa' }];
  const enc = encodeState(fields);
  assert.equal(bytesToHex(enc), '0100080700000000000080' + '02c3a9' + '0103' + '01aa');
  assert.deepEqual(decodeState(enc, fields.map((f) => f.type)), [false, -7n, 'é', 3, 'aa']);
  assert.throws(() => decodeState(enc, ['bool']), /nombre de champs/);
  assert.throws(() => decodeState(hexToBytes('0102'), ['bool']), /bool d’état invalide/);
  assert.throws(() => decodeState(hexToBytes('0101'), ['int']), /8 octets attendu/);
  assert.throws(() => decodeState(hexToBytes('080000000000000080'), ['int']), /zéro négatif/);
  assert.throws(() => decodeState(hexToBytes('4c0101'), ['bool']), /non canonique/);
  assert.throws(() => decodeState(hexToBytes('020101'), ['byte']), /un octet attendu/);
});

test('templates, continuation, enveloppe P2SH', () => {
  const R = hexToBytes('aa0100bb');
  const parts = splitProgram(R, { offset: 1, len: 2 });
  assert.deepEqual([bytesToHex(parts.prefix), bytesToHex(parts.state), bytesToHex(parts.suffix)], ['aa', '0100', 'bb']);
  assert.throws(() => splitProgram(R, { offset: 3, len: 2 }), /plage d’état hors du programme/);
  assert.throws(() => splitProgram(R, { offset: 0.5, len: 1 }), /plage d’état/);
  assert.equal(bytesToHex(continuationProgram(parts.prefix, [{ type: 'bool', value: true }], parts.suffix)), 'aa0101bb');
  assert.equal(templateHash(parts.prefix, parts.suffix).length, 32);
  assert.equal(bytesToHex(p2shScript(R)), `aa20${bytesToHex(blake2b256(R))}87`);
});

test('noms de types et tags de dispatch', () => {
  assert.equal(dispatchTypeName('byte[4]'), 'byte[4]');
  assert.throws(() => dispatchTypeName('4byte'), /nom de type invalide/);
  assert.equal(dispatchTypeName({ kind: 'sig' }), 'sig');
  assert.equal(dispatchTypeName({ kind: 'bytes' }), 'byte[]');
  assert.equal(dispatchTypeName({ kind: 'bytes', len: 32 }), 'byte[32]');
  assert.equal(dispatchTypeName({ kind: 'array', element: { kind: 'int' }, length: 3 }), 'int[3]');
  assert.equal(dispatchTypeName({ kind: 'fixed_array', inner: 'bool', size: null }), 'bool[]');
  assert.equal(dispatchTypeName({ kind: 'struct', fields: [{ type: { kind: 'int' } }, { kind: 'bool' }] }), '{int,bool}');
  assert.equal(dispatchTypeName({ kind: 'record' }), '{}');
  assert.throws(() => dispatchTypeName({ kind: 'map' }), /type d'argument inconnu/);
  assert.throws(() => dispatchTypeName(undefined), /type d'argument inconnu/);
  assert.equal(functionSignature('pay', [{ type: { kind: 'sig' } }, { type: 'int' }]), 'pay(sig,int)');
  assert.match(dispatchTag('pay(sig)'), /^[0-9a-f]{8}$/);
  assert.equal(dispatchTag('pay(sig)'), '6d66d856');
  assert.throws(() => assertDistinctTags(['a', 'b', 'a']), /collision/);
  assertDistinctTags(['a', 'b']);
});

test('script de signature : forme exacte', () => {
  const R = hexToBytes('05');
  const program = { program: R, programHex: '05', entries: [{ name: 'pay', tag: '6d66d856' }] };
  const sig = new Uint8Array(65).fill(7);
  const good = Uint8Array.from([...pushMinimal(sig), 0x04, 0x6d, 0x66, 0xd8, 0x56, ...pushMinimal(R)]);
  assert.equal(verifySigScript(good, program, 'pay', 1), true);
  assert.equal(verifySigScript(bytesToHex(good), program, 'pay', 1), true);
  assert.throws(() => verifySigScript(good, program, 'autre', 1), /entrée autre inconnue/);
  assert.throws(() => verifySigScript(good, program, 'pay', 2), /nombre de pushes/);
  const badTag = Uint8Array.from(good); badTag[67] = 0;
  assert.throws(() => verifySigScript(badTag, program, 'pay', 1), /tag de dispatch absent ou incorrect/);
  assert.throws(() => verifySigScript(good, { ...program, programHex: '06' }, 'pay', 1), /n’est pas le programme R/);
  const notMinimal = Uint8Array.from([0x4c, 65, ...sig, 0x04, 0x6d, 0x66, 0xd8, 0x56, 0x55]);
  assert.throws(() => verifySigScript(notMinimal, program, 'pay', 1), /non encodé en PushMinimal/);
  const rNotMinimal = Uint8Array.from([...pushMinimal(sig), 0x04, 0x6d, 0x66, 0xd8, 0x56, 0x01, 0x05]);
  assert.throws(() => verifySigScript(rNotMinimal, program, 'pay', 1), /R non poussé en PushMinimal/);
});
