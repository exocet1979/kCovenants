// Chargement du SDK et shim CSP de `new Function` (src/node/kaspa) : seul le polyfill exact est remplacé.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadKaspa } from '../src/node/kaspa.ts';

const POLYFILL = `
            if (!this.requestAnimationFrame){
                if (this.setImmediate)
                    this.requestAnimationFrame = (callback)=>setImmediate(callback)
                else
                    this.requestAnimationFrame = (callback)=>setTimeout(callback, 0)
            }
        `;

test('SDK chargé une seule fois', async () => {
  const a = await loadKaspa();
  const b = await loadKaspa();
  assert.equal(a, b);
  assert.equal(typeof a.Mnemonic, 'function');
});

test('shim : polyfill requestAnimationFrame remplacé, le reste transmis', async () => {
  await loadKaspa();
  assert.equal(Reflect.get(globalThis, 'requestAnimationFrame'), undefined);
  const poly: unknown = new Function(POLYFILL);
  assert.equal(typeof poly, 'function');
  Reflect.apply(Function.prototype.call, poly, [undefined]);
  const raf: unknown = Reflect.get(globalThis, 'requestAnimationFrame');
  assert.equal(typeof raf, 'function');
  await new Promise<void>((resolve) => { Reflect.apply(Function.prototype.call, raf, [undefined, resolve]); });
  Reflect.deleteProperty(globalThis, 'requestAnimationFrame');

  const host: { requestAnimationFrame?: unknown } = {};
  Reflect.apply(Function.prototype.call, new Function(POLYFILL.replace(/\n/g, ' ')), [host]);
  assert.equal(typeof host.requestAnimationFrame, 'function');

  assert.equal(new Function('a', 'return a + 1')(1), 2);
  assert.equal(Function('return 3')(), 3);
});
