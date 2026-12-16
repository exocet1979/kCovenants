// Cours du KAS (src/wallet/price) : validation, sources dans l'ordre avec secours, suivi (fetch simulé), formats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validPrice, fetchKasPrice, PriceFeed, formatUsd, formatUnitPrice, sompiToUsd } from '../src/wallet/price.ts';

/** fetch simulé : une réponse par URL appelée (dans l'ordre), et la liste des appels. */
function fakeFetch(responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init });
    const r = responses.shift();
    if (r === undefined) throw new Error('inattendu');
    if (r instanceof Error) throw r;
    return r;
  };
  return { impl, calls };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

test('validation du cours', () => {
  assert.equal(validPrice(0.05), 0.05);
  assert.equal(validPrice('0.05'), 0.05);
  for (const v of [0, -1, 1_000_000, Infinity, NaN, '', 'x', null, undefined, {}, 5n]) assert.equal(validPrice(v), null, String(v));
});

test('sources : principale, secours, échecs', async () => {
  let f = fakeFetch([json({ price: 0.1 })]);
  const p = await fetchKasPrice(f.impl);
  assert.equal(p.usd, 0.1);
  assert.equal(p.source, 'api.kaspa.org');
  assert.ok(p.at instanceof Date);
  assert.equal(f.calls[0].url, 'https://api.kaspa.org/info/price');
  assert.equal(f.calls[0].init?.credentials, 'omit');
  assert.equal(f.calls[0].init?.referrerPolicy, 'no-referrer');
  assert.equal(f.calls[0].init?.cache, 'no-store');

  f = fakeFetch([json({}, 500), json({ kaspa: { usd: '0.2' } })]);
  assert.deepEqual({ ...(await fetchKasPrice(f.impl)), at: null }, { usd: 0.2, source: 'CoinGecko', at: null });
  assert.equal(f.calls[1].url, 'https://api.coingecko.com/api/v3/simple/price?ids=kaspa&vs_currencies=usd');

  f = fakeFetch([json({ price: -1 }), new TypeError('réseau')]);
  await assert.rejects(fetchKasPrice(f.impl), /^TypeError: réseau$/);
  f = fakeFetch([new Error('a'), json(null)]);
  await assert.rejects(fetchKasPrice(f.impl), /^Error: réponse invalide$/);
  f = fakeFetch([json({}, 404), json({}, 503)]);
  await assert.rejects(fetchKasPrice(f.impl), /^Error: HTTP 503$/);
});

test('suivi : état, dernière valeur gardée en cas d’échec', async () => {
  const f = fakeFetch([json({ price: 0.3 }), json({}, 500), json({}, 500)]);
  const feed = new PriceFeed({ fetchImpl: f.impl, refreshMs: 5 });
  assert.deepEqual(feed.state, { usd: null, source: null, at: null, error: null });
  assert.equal(feed.timer, null);
  const seen: unknown[] = [];
  feed.addEventListener('change', (e) => { if (e instanceof CustomEvent) seen.push(e.detail); });
  await feed.refresh();
  assert.equal(feed.state.usd, 0.3);
  assert.equal(feed.state.error, null);
  const at = feed.state.at;
  await feed.refresh();
  assert.deepEqual(feed.state, { usd: 0.3, source: 'api.kaspa.org', at, error: 'HTTP 500' });
  assert.equal(seen.length, 2);
  assert.equal(seen[1], feed.state);
});

test('formats et conversion', () => {
  const n = (s: string) => s.replace(/[  ]/g, ' ');
  assert.equal(n(formatUsd(1234.567)), '1 234,57 $US');
  assert.equal(n(formatUnitPrice(0.0228634)), '0,02286 $US');
  assert.equal(n(formatUnitPrice(2)), '2,00 $US');
  assert.equal(sompiToUsd(null, 1), null);
  assert.equal(sompiToUsd(1n, null), null);
  assert.equal(sompiToUsd(250_000_000n, 0.1), 0.25);
  assert.equal(sompiToUsd('100000000', 2), 2);
  assert.equal(sompiToUsd(12_345_678_901_234_567_890n, 1), 123456789012.3456789);
});
