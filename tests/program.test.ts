// Non-régression de la couche programme (src/covenants/program) : compilation par le compilateur Silverscript
// embarqué, vérification KCC-1 / KCC-2, scripts de signature, ABI publiable, contrôle des sauvegardes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  compileProgram, entrySigScript, placeholderSigScript, programAbi, sourceVersion, checkImportedAbi, programOf, COMPILER, SIG_LEN,
} from '../src/covenants/program.ts';
import type { CtorArg } from '../src/covenants/program.ts';
import { CONTRACT_SPECS } from '../src/covenants/specs.ts';
import { SendError } from '../src/wallet/send.ts';
import { NETWORK } from './helpers/fixtures.ts';
import { parseJson } from '../src/util/json.ts';

const src = (f: string) => readFileSync(new URL(`../src/covenants/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const k1 = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const k2 = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const bytes = (h: string): CtorArg => ({ kind: 'bytes', value: Array.from(Buffer.from(h, 'hex')) });
const int = (value: number): CtorArg => ({ kind: 'int', value });

test('compilation et vérification d’un contrat sans état (TimeLock v1)', async () => {
  const spec = CONTRACT_SPECS.timelock;
  const b = await compileProgram(spec, src(spec.files[1]), [bytes(k1), int(1_900_000_000_000)], NETWORK);
  assert.match(b.address, /^kaspatest:p/);
  assert.equal(b.redeemHex, b.program.programHex);
  assert.deepEqual(b.immutables, [
    { name: 'owner', type: 'pubkey', annotation: 'KCC-2 p2pk-schnorr/v1', value: k1 },
    { name: 'unlockAt', type: 'int', annotation: 'temporal : millisecondes Unix, comparé à tx.time', value: 1_900_000_000_000 },
  ]);
  assert.equal(programOf(spec, b.artifact), b.program, 'programme vérifié mis en cache');
  const sig = await entrySigScript(spec, b.artifact, 'unlock', new Uint8Array(SIG_LEN).fill(1));
  assert.ok(sig.startsWith(`41${'01'.repeat(65)}04`));
  assert.ok(sig.endsWith(b.redeemHex));
  assert.equal((await placeholderSigScript(spec, b.artifact, 'unlock')).length, sig.length);
  await assert.rejects(entrySigScript(spec, b.artifact, 'autre', new Uint8Array(SIG_LEN)), /Entrée autre inconnue/);
  await assert.rejects(entrySigScript(spec, b.artifact, 'unlock', new Uint8Array(64)), /Signature de taille inattendue/);
  await assert.rejects(compileProgram(spec, src(spec.files[1]), [bytes(k1)], NETWORK), /nombre de paramètres incorrect/);
  await assert.rejects(compileProgram(spec, src(spec.files[1]), [bytes(k1.slice(2)), int(1)], NETWORK), /KCC-2 : une valeur p2pk-schnorr\/v1 fait exactement 32 octets/);
});

test('contrat à état (RecoveryVault v2) : ABI KCC-1 / KCC-2 / KIP-20', async () => {
  const spec = CONTRACT_SPECS.vault;
  const args = (u: boolean): CtorArg[] => [bytes(k1), bytes(k2), int(36_000), int(1_000_000), { kind: 'bool', value: u }];
  const builds = [await compileProgram(spec, src(spec.files[2]), args(false), NETWORK), await compileProgram(spec, src(spec.files[2]), args(true), NETWORK)];
  assert.notEqual(builds[0].address, builds[1].address);
  const abi = programAbi(spec, builds, 2);
  assert.deepEqual(abi.conventions, ['KCC-1', 'KCC-2', 'KIP-20']);
  assert.equal(abi.compiler, COMPILER);
  assert.equal(abi.contract, 'RecoveryVault');
  assert.deepEqual(abi.kcc1.entrypoints.map((e: { signature: string }) => e.signature).sort(), ['complete(sig)', 'recover(sig)', 'unvault(sig)']);
  assert.deepEqual(abi.kcc1.instances.map((i: { state: unknown }) => i.state), [{ unvaulting: false }, { unvaulting: true }]);
  assert.deepEqual(abi.kcc2.authorities.map((a) => [a.role, a.scheme_byte, a.value]), [['owner', '0x00', k1], ['recovery', '0x00', k2]]);
  assert.deepEqual(abi.kip20?.entrypoints, [
    { name: 'unvault', lineage: 'continue', compute_budget: 10 },
    { name: 'complete', lineage: 'terminal', compute_budget: 10 },
    { name: 'recover', lineage: 'terminal', compute_budget: 10 },
  ]);
  const v1abi = programAbi(spec, builds, 1);
  assert.deepEqual(v1abi.conventions, ['KCC-1', 'KCC-2']);
  assert.equal('kip20' in v1abi, false);

  checkImportedAbi(undefined, abi);
  checkImportedAbi(parseJson(JSON.stringify(abi)), abi);
  // Sauvegarde dont la clé de récupération a été remplacée par celle du propriétaire.
  const tampered = { ...abi, kcc2: { ...abi.kcc2, authorities: abi.kcc2.authorities.map((a, i) => (i === 1 ? { ...a, value: k1 } : a)) } };
  assert.throws(() => checkImportedAbi(parseJson(JSON.stringify(tampered)), abi), /ne correspond pas au contrat recompilé/);
});

test('version du contrat d’une sauvegarde', () => {
  const sources = { 1: 'source v1', 2: 'source v2' };
  assert.equal(sourceVersion(sources, { source: 'source v2' }), 2);
  assert.equal(sourceVersion(sources, { source: 'source v1', contractVersion: '1' }), 1);
  assert.throws(() => sourceVersion(sources, { source: 'source v1\r\n' }), (e: unknown) => e instanceof SendError && /diffère/.test(e.message));
  assert.throws(() => sourceVersion(sources, { source: 'source v2', contractVersion: 1 }), /Version de contrat incohérente/);
  assert.throws(() => sourceVersion(sources, undefined), SendError);
});
