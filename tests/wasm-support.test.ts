// Détection de WebAssembly (src/node/wasm-support).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webAssemblyProblem, assertWebAssembly } from '../src/node/wasm-support.ts';

test('WebAssembly disponible', () => {
  assert.equal(webAssemblyProblem(), null);
  assertWebAssembly();
});

test('WebAssembly absent : message et code d’erreur', () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'WebAssembly');
  assert.ok(saved);
  Reflect.deleteProperty(globalThis, 'WebAssembly');
  try {
    assert.match(webAssemblyProblem() ?? '', /^WebAssembly est désactivé ou absent de ce navigateur/);
    assert.throws(assertWebAssembly, (e: unknown) => e instanceof Error && 'code' in e && e.code === 'WASM_UNAVAILABLE');
  } finally {
    Object.defineProperty(globalThis, 'WebAssembly', saved);
  }
});
