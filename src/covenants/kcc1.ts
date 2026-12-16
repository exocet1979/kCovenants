// KCC-1 (Covenant Concepts, Byte Layouts, and ABI) : primitives de la convention, indépendantes du compilateur.
// Spécification : https://github.com/kaspanet/kccs/blob/main/kcc-0001.md (statut Final).
//
// Ce module ne dépend d'aucun WASM : il sert à VÉRIFIER, avant tout dépôt ou toute signature, que ce que produit
// le compilateur Silverscript respecte octet pour octet la convention :
//   - tags de dispatch = BLAKE3(FunctionSignature)[0:4], distincts (§3.5.1) ;
//   - script de signature = PushArguments || OP_DATA_4 tag || PushMinimal(R), uniquement des pushes (§3.6) ;
//   - enveloppe P2SH version 0 : OP_BLAKE2B OP_DATA_32 Blake2b(R) OP_EQUAL (§3.6) ;
//   - état encodé en PushExplicit, int sur 8 octets (§3.7.1), template et hash de template (§3.7, §3.7.3) ;
//   - programme de continuation R_next = prefix || EncodeState(next) || suffix (§3.7.5).
// Les implémentations BLAKE3 et BLAKE2b ci-dessous sont contrôlées par les vecteurs de conformité officiels
// (tools/kcc-conformance.mjs).

import { prop, isArray, parseJson, arrayOf, entriesOf } from '../util/json.ts';

/** Octets en entrée : Uint8Array ou tableau de nombres (0–255). */
export type ByteInput = Uint8Array | readonly number[];
/** Valeur d'un champ d'état ou d'un scalaire KCC-1 (selon le type : int, bool, byte, pubkey, string, byte[N]…). */
export type StateValue = bigint | number | boolean | string;
export interface StateField { readonly type: string; readonly value: StateValue }
/** Champ d'état déclaré (layout) : nom et type KCC-1. */
export interface StateDecl { readonly name: string; readonly type: string }
/** Push d'un script composé uniquement de pushes : position [start, end) et données poussées. */
export interface Push { start: number; end: number; data: Uint8Array; op: number }
export interface StateSpan { readonly offset: number; readonly len: number }
export interface ProgramParts { prefix: Uint8Array; state: Uint8Array; suffix: Uint8Array }
export interface ProgramEntry {
  name: string;
  signature: string;
  tag: string;
  /** Paramètres de l'entrée : nom (tel que fourni par le compilateur) et type KCC-1 canonique. */
  params: { name: unknown; type: string }[];
}
/** Description de programme vérifiée selon KCC-1 (résultat de verifyProgram). */
export interface VerifiedProgram {
  contract: string;
  program: Uint8Array;
  programHex: string;
  entries: ProgramEntry[];
  state: { span: { start: number; len: number }; layout: readonly StateDecl[]; values: StateValue[] };
  template: { prefix: Uint8Array; suffix: Uint8Array; hash: string };
  p2sh: { version: 0; script: string };
}
/** Ce dont verifySigScript a besoin d'un programme vérifié. */
export interface SigScriptProgram {
  readonly programHex: string;
  readonly entries: readonly { readonly name: string; readonly tag: string }[];
}

// --- BLAKE3 (sortie 32 octets, modes non clé et clé) -------------------------------------------------

const B3_IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const B3_PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1, CHUNK_END = 2, PARENT = 4, ROOT = 8, KEYED_HASH = 16;
const CHUNK_LEN = 1024, BLOCK_LEN = 64;

const rotr32 = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;

function b3g(s: number[], a: number, b: number, c: number, d: number, x: number, y: number): void {
  s[a] = (s[a] + s[b] + x) >>> 0; s[d] = rotr32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0;     s[b] = rotr32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b] + y) >>> 0; s[d] = rotr32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0;     s[b] = rotr32(s[b] ^ s[c], 7);
}

/** Fonction de compression : renvoie les 16 mots de sortie. */
function b3compress(cv: readonly number[], block: readonly number[], counter: number, blockLen: number, flags: number): number[] {
  const s: number[] = [...cv, B3_IV[0], B3_IV[1], B3_IV[2], B3_IV[3],
    Number(BigInt(counter) & 0xffffffffn), Number(BigInt(counter) >> 32n), blockLen, flags];
  let m = block.slice();
  for (let r = 0; r < 7; r++) {
    b3g(s, 0, 4, 8, 12, m[0], m[1]); b3g(s, 1, 5, 9, 13, m[2], m[3]);
    b3g(s, 2, 6, 10, 14, m[4], m[5]); b3g(s, 3, 7, 11, 15, m[6], m[7]);
    b3g(s, 0, 5, 10, 15, m[8], m[9]); b3g(s, 1, 6, 11, 12, m[10], m[11]);
    b3g(s, 2, 7, 8, 13, m[12], m[13]); b3g(s, 3, 4, 9, 14, m[14], m[15]);
    if (r < 6) m = B3_PERM.map((i) => m[i]);
  }
  for (let i = 0; i < 8; i++) { s[i] = (s[i] ^ s[i + 8]) >>> 0; s[i + 8] = (s[i + 8] ^ cv[i]) >>> 0; }
  return s;
}

function wordsLE(bytes: Uint8Array, len = 64): number[] {
  const w = new Array<number>(len / 4).fill(0);
  for (let i = 0; i < bytes.length; i++) w[i >> 2] |= bytes[i] << ((i & 3) * 8);
  return w.map((x) => x >>> 0);
}

/** Nœud de l'arbre BLAKE3 dont le dernier bloc reste à compresser. */
interface B3Output { cv: number[]; block: number[]; counter: number; blockLen: number; flags: number }

/** Dernier bloc d'un nœud, compressé plus tard (avec ou sans ROOT). */
function chunkOutput(key: number[], chunk: Uint8Array, counter: number, flags: number): B3Output {
  let cv = key;
  const nBlocks = Math.max(1, Math.ceil(chunk.length / BLOCK_LEN));
  for (let b = 0; b < nBlocks - 1; b++) {
    const f = flags | (b === 0 ? CHUNK_START : 0);
    cv = b3compress(cv, wordsLE(chunk.subarray(b * BLOCK_LEN, (b + 1) * BLOCK_LEN)), counter, BLOCK_LEN, f).slice(0, 8);
  }
  const last = chunk.subarray((nBlocks - 1) * BLOCK_LEN);
  return { cv, block: wordsLE(last), counter, blockLen: last.length, flags: flags | CHUNK_END | (nBlocks === 1 ? CHUNK_START : 0) };
}

const chainingValue = (o: B3Output): number[] => b3compress(o.cv, o.block, o.counter, o.blockLen, o.flags).slice(0, 8);
const parentOutput = (key: number[], left: number[], right: number[], flags: number): B3Output => ({ cv: key, block: [...left, ...right], counter: 0, blockLen: BLOCK_LEN, flags: flags | PARENT });

/** Sortie du sous-arbre couvrant `input` (chunks numérotés à partir de `firstChunk`). */
function subtreeOutput(key: number[], input: Uint8Array, firstChunk: number, flags: number): B3Output {
  if (input.length <= CHUNK_LEN) return chunkOutput(key, input, firstChunk, flags);
  const nChunks = Math.ceil(input.length / CHUNK_LEN);
  let leftChunks = 1;
  while (leftChunks * 2 < nChunks) leftChunks *= 2; // plus grande puissance de 2 strictement inférieure
  const split = leftChunks * CHUNK_LEN;
  const left = chainingValue(subtreeOutput(key, input.subarray(0, split), firstChunk, flags));
  const right = chainingValue(subtreeOutput(key, input.subarray(split), firstChunk + leftChunks, flags));
  return parentOutput(key, left, right, flags);
}

/**
 * Hash KCC-1 : BLAKE3, 32 octets. `key` (au plus 32 octets) active le mode clé, complété par des zéros (§3.2.1).
 */
export function blake3(input: ByteInput, key?: ByteInput): Uint8Array {
  const data = input instanceof Uint8Array ? input : Uint8Array.from(input);
  let k = B3_IV, flags = 0;
  if (key !== undefined) {
    if (key.length > 32) throw new Error('KCC-1 : clé de hash de plus de 32 octets.');
    const k32 = new Uint8Array(32); k32.set(key);
    k = wordsLE(k32, 32); flags = KEYED_HASH;
  }
  const o = subtreeOutput(k, data, 0, flags);
  const words = b3compress(o.cv, o.block, o.counter, o.blockLen, o.flags | ROOT).slice(0, 8);
  const out = new Uint8Array(32);
  words.forEach((w, i) => { for (let j = 0; j < 4; j++) out[i * 4 + j] = (w >>> (8 * j)) & 0xff; });
  return out;
}

// --- BLAKE2b-256 (non clé, sans sel) : engagement de l'enveloppe P2SH -------------------------------

const M64 = (1n << 64n) - 1n;
const B2_IV = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n];
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const rotr64 = (x: bigint, n: number): bigint => ((x >> BigInt(n)) | (x << BigInt(64 - n))) & M64;

function b2compress(h: bigint[], block: Uint8Array, t: bigint, last: boolean): void {
  const m = Array.from({ length: 16 }, (_, i) => {
    let w = 0n; for (let j = 7; j >= 0; j--) w = (w << 8n) | BigInt(block[i * 8 + j]); return w;
  });
  const v = [...h, ...B2_IV];
  v[12] ^= t & M64; v[13] ^= t >> 64n;
  if (last) v[14] ^= M64;
  const G = (a: number, b: number, c: number, d: number, x: bigint, y: bigint): void => {
    v[a] = (v[a] + v[b] + x) & M64; v[d] = rotr64(v[d] ^ v[a], 32);
    v[c] = (v[c] + v[d]) & M64;     v[b] = rotr64(v[b] ^ v[c], 24);
    v[a] = (v[a] + v[b] + y) & M64; v[d] = rotr64(v[d] ^ v[a], 16);
    v[c] = (v[c] + v[d]) & M64;     v[b] = rotr64(v[b] ^ v[c], 63);
  };
  for (let r = 0; r < 12; r++) {
    const s = B2_SIGMA[r % 10];
    G(0, 4, 8, 12, m[s[0]], m[s[1]]); G(1, 5, 9, 13, m[s[2]], m[s[3]]);
    G(2, 6, 10, 14, m[s[4]], m[s[5]]); G(3, 7, 11, 15, m[s[6]], m[s[7]]);
    G(0, 5, 10, 15, m[s[8]], m[s[9]]); G(1, 6, 11, 12, m[s[10]], m[s[11]]);
    G(2, 7, 8, 13, m[s[12]], m[s[13]]); G(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
}

/** BLAKE2b avec une sortie de 32 octets (§3.6). */
export function blake2b256(input: ByteInput): Uint8Array {
  const data = input instanceof Uint8Array ? input : Uint8Array.from(input);
  const h = B2_IV.slice();
  h[0] ^= 0x01010000n ^ 32n; // longueur de sortie 32, sans clé
  const n = Math.max(1, Math.ceil(data.length / 128));
  for (let i = 0; i < n; i++) {
    const block = new Uint8Array(128);
    block.set(data.subarray(i * 128, (i + 1) * 128));
    const last = i === n - 1;
    b2compress(h, block, BigInt(last ? data.length : (i + 1) * 128), last);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 8; j++) out[i * 8 + j] = Number((h[i] >> BigInt(8 * j)) & 0xffn);
  return out;
}

// --- Utilitaires d'octets ---------------------------------------------------------------------------

export const hexToBytes = (h: string): Uint8Array => {
  const s = String(h);
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error('KCC-1 : hexadécimal invalide.');
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(i * 2, i * 2 + 2), 16));
};
export const bytesToHex = (b: ArrayLike<number>): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const concat = (...parts: ArrayLike<number>[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const le = (n: number | bigint, bytes: number): Uint8Array => Uint8Array.from({ length: bytes }, (_, i) => Number((BigInt(n) >> BigInt(8 * i)) & 0xffn));
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

// --- Pushes (§3.4.2) ---------------------------------------------------------------------------------

const OP_0 = 0x00, OP_PUSHDATA1 = 0x4c, OP_PUSHDATA2 = 0x4d, OP_PUSHDATA4 = 0x4e, OP_1NEGATE = 0x4f, OP_1 = 0x51;
const OP_BLAKE2B = 0xaa, OP_DATA_32 = 0x20, OP_EQUAL = 0x87, OP_DATA_4 = 0x04;

function lengthPush(b: Uint8Array): Uint8Array {
  const n = b.length;
  if (n <= 75) return concat([n], b);
  if (n <= 255) return concat([OP_PUSHDATA1, n], b);
  if (n <= 65535) return concat([OP_PUSHDATA2], le(n, 2), b);
  return concat([OP_PUSHDATA4], le(n, 4), b);
}

/** PushMinimal : arguments d'invocation. */
export function pushMinimal(b: Uint8Array): Uint8Array {
  if (b.length === 0) return Uint8Array.of(OP_0);
  if (b.length === 1 && b[0] >= 1 && b[0] <= 16) return Uint8Array.of(OP_1 + b[0] - 1);
  if (b.length === 1 && b[0] === 0x81) return Uint8Array.of(OP_1NEGATE);
  return lengthPush(b);
}

/** PushExplicit : champs d'état encodés. */
export const pushExplicit = (b: Uint8Array): Uint8Array => (b.length === 0 ? Uint8Array.of(OP_0) : lengthPush(b));

/**
 * Découpe un script composé uniquement de pushes. Renvoie [{ start, end, data, op }] ou lève une erreur
 * si un opcode non-push apparaît (exigence « push-only » du script de signature, §3.6).
 */
export function parsePushes(script: Uint8Array): Push[] {
  const out: Push[] = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i], start = i;
    let len: number | undefined;
    i++;
    if (op === OP_0) len = 0;
    else if (op >= 0x01 && op <= 0x4b) len = op;
    else if (op === OP_PUSHDATA1) { len = script[i]; i += 1; }
    else if (op === OP_PUSHDATA2) { len = script[i] | (script[i + 1] << 8); i += 2; }
    else if (op === OP_PUSHDATA4) { len = (script[i] | (script[i + 1] << 8) | (script[i + 2] << 16) | (script[i + 3] << 24)) >>> 0; i += 4; }
    else if (op === OP_1NEGATE) { out.push({ start, end: i, data: Uint8Array.of(0x81), op }); continue; }
    else if (op >= OP_1 && op <= 0x60) { out.push({ start, end: i, data: Uint8Array.of(op - OP_1 + 1), op }); continue; }
    else throw new Error(`KCC-1 : opcode non-push 0x${op.toString(16)} dans le script de signature.`);
    if (len === undefined || i + len > script.length) throw new Error('KCC-1 : push tronqué.');
    out.push({ start, end: i + len, data: script.subarray(i, i + len), op });
    i += len;
  }
  return out;
}

// --- Scalaires et état (§3.4.3, §3.4.4, §3.7.1) ------------------------------------------------------

/** Charge utile d'un int dans l'état : 8 octets, petit-boutiste, signe-magnitude. */
export function intStatePayload(v: StateValue): Uint8Array {
  const x = BigInt(v);
  const max = (1n << 63n) - 1n;
  if (x > max || x < -max) throw new Error('KCC-1 : entier hors de l’intervalle int.');
  const mag = le(x < 0n ? -x : x, 8);
  if (x < 0n) mag[7] |= 0x80;
  return mag;
}

/** Charge utile canonique d'un champ d'état scalaire, selon son type KCC-1. */
export function statePayload(type: string, value: StateValue): Uint8Array {
  switch (type) {
    case 'int': return intStatePayload(value);
    case 'bool': if (typeof value !== 'boolean') throw new Error('KCC-1 : bool attendu.'); return Uint8Array.of(value ? 1 : 0);
    case 'byte': return Uint8Array.of(Number(value) & 0xff);
    case 'pubkey': { const b = hexToBytes(String(value)); if (b.length !== 32) throw new Error('KCC-1 : pubkey de 32 octets attendue.'); return b; }
    case 'string': return utf8(String(value));
    default: {
      const fixed = /^byte\[(\d+)\]$/.exec(type);
      if (fixed) { const b = hexToBytes(String(value)); if (b.length !== Number(fixed[1])) throw new Error(`KCC-1 : ${type} de longueur incorrecte.`); return b; }
      if (type === 'byte[]') return hexToBytes(String(value));
      throw new Error(`KCC-1 : type d'état non pris en charge ici (${type}).`);
    }
  }
}

/** EncodeState : concaténation des PushExplicit(StatePayload) dans l'ordre de déclaration. */
export const encodeState = (fields: readonly StateField[]): Uint8Array => concat(...fields.map(({ type, value }) => pushExplicit(statePayload(type, value))));

/** Décode un état encodé : exactement un push par champ, encodage canonique, sans octet en trop (§3.7.1). */
export function decodeState(bytes: Uint8Array, types: readonly string[]): StateValue[] {
  const pushes = parsePushes(bytes);
  if (pushes.length !== types.length) throw new Error('KCC-1 : nombre de champs d’état incorrect.');
  return types.map((type, i) => {
    const p = pushes[i];
    const raw = bytes.subarray(p.start, p.end);
    let value: StateValue;
    if (type === 'bool') {
      if (p.data.length !== 1 || p.data[0] > 1) throw new Error('KCC-1 : bool d’état invalide.');
      value = p.data[0] === 1;
    } else if (type === 'int') {
      if (p.data.length !== 8) throw new Error('KCC-1 : int d’état de 8 octets attendu.');
      const d = Uint8Array.from(p.data); const neg = (d[7] & 0x80) !== 0; d[7] &= 0x7f;
      let m = 0n; for (let j = 7; j >= 0; j--) m = (m << 8n) | BigInt(d[j]);
      if (neg && m === 0n) throw new Error('KCC-1 : zéro négatif non canonique.');
      value = neg ? -m : m;
    } else if (type === 'string') {
      value = new TextDecoder('utf-8', { fatal: true }).decode(p.data);
    } else if (type === 'byte') {
      if (p.data.length !== 1) throw new Error('KCC-1 : byte d’état d’un octet attendu.');
      value = p.data[0];
    } else value = bytesToHex(p.data);
    if (bytesToHex(raw) !== bytesToHex(pushExplicit(statePayload(type, value)))) throw new Error('KCC-1 : champ d’état non canonique.');
    return value;
  });
}

// --- Templates (§3.7, §3.7.3, §3.7.5) ---------------------------------------------------------------

/** Découpe R selon le span d'état déclaré : { prefix, state, suffix }. */
export const splitProgram = (R: Uint8Array, span: StateSpan): ProgramParts => splitAt(R, span.offset, span.len);

/** splitProgram pour un span lu dans un artefact (non typé) : mêmes contrôles. */
function splitAt(R: Uint8Array, offset: unknown, len: unknown): ProgramParts {
  if (typeof offset !== 'number' || typeof len !== 'number'
    || !Number.isInteger(offset) || !Number.isInteger(len) || offset < 0 || len < 0 || offset + len > R.length) {
    throw new Error('KCC-1 : plage d’état hors du programme.');
  }
  return { prefix: R.subarray(0, offset), state: R.subarray(offset, offset + len), suffix: R.subarray(offset + len) };
}

/** TemplateHash(prefix, suffix) = Hash(LE64(len(prefix)) || prefix || LE64(len(suffix)) || suffix). */
export const templateHash = (prefix: Uint8Array, suffix: Uint8Array): Uint8Array => blake3(concat(le(prefix.length, 8), prefix, le(suffix.length, 8), suffix));

/** Programme de continuation sous le même template. */
export const continuationProgram = (prefix: Uint8Array, nextState: readonly StateField[], suffix: Uint8Array): Uint8Array => concat(prefix, encodeState(nextState), suffix);

// --- Enveloppe P2SH (§3.6) ---------------------------------------------------------------------------

/** Script public (version 0) du P2SH qui engage R : OP_BLAKE2B OP_DATA_32 Blake2b(R) OP_EQUAL. */
export const p2shScript = (R: Uint8Array): Uint8Array => concat([OP_BLAKE2B, OP_DATA_32], blake2b256(R), [OP_EQUAL]);

// --- Entrées et tags de dispatch (§3.4.1, §3.5) -----------------------------------------------------

/** TypeName / DispatchTypeName d'un type de l'artefact Silverscript (ABI JSON du compilateur). */
export function dispatchTypeName(t: unknown): string {
  if (typeof t === 'string') { // nom de type KCC-1 déjà canonique (ex. « byte[4] »)
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\[(0|[1-9]\d*)?\])*$/.test(t)) throw new Error(`KCC-1 : nom de type invalide (${t}).`);
    return t;
  }
  const kind = prop(t, 'kind');
  switch (kind) {
    case 'int': case 'bool': case 'byte': case 'string': case 'pubkey': case 'sig': case 'datasig':
      return kind;
    case 'array': case 'fixed_array': case 'bytes': {
      const elem = kind === 'bytes' ? 'byte' : dispatchTypeName(prop(t, 'element') ?? prop(t, 'elem') ?? prop(t, 'inner'));
      const n = prop(t, 'len') ?? prop(t, 'length') ?? prop(t, 'size');
      return n === undefined || n === null ? `${elem}[]` : `${elem}[${n}]`;
    }
    case 'struct': case 'record':
      return `{${arrayOf(prop(t, 'fields') ?? [], 'KCC-1 : champs').map((f) => dispatchTypeName(prop(f, 'type') ?? f)).join(',')}}`;
    default: throw new Error(`KCC-1 : type d'argument inconnu (${JSON.stringify(t)}).`);
  }
}

export const functionSignature = (name: string, params: readonly unknown[]): string => `${name}(${params.map((p) => dispatchTypeName(prop(p, 'type'))).join(',')})`;
export const dispatchTag = (signature: string): string => bytesToHex(blake3(utf8(signature)).subarray(0, 4));

/** Un producteur de programme DOIT refuser des tags de dispatch en double (§3.5.1). */
export function assertDistinctTags(tags: readonly string[]): void {
  if (new Set(tags).size !== tags.length) throw new Error('KCC-1 : tags de dispatch en collision.');
}

/**
 * Vérifie un artefact Silverscript contre KCC-1 et renvoie la description de programme vérifiée.
 * Lève une erreur au moindre écart : l'appelant bloque alors l'opération.
 * @param artifact      artefact JSON du compilateur (texte ou déjà décodé)
 * @param contractName
 * @param expect        layout d'état attendu (vide : programme sans état)
 */
export function verifyProgram(artifact: unknown, contractName: string, expect: { readonly state?: readonly StateDecl[] } = {}): VerifiedProgram {
  const art = typeof artifact === 'string' ? parseJson(artifact) : artifact;
  const c = prop(prop(art, 'contracts'), contractName);
  if (!c) throw new Error(`KCC-1 : contrat ${contractName} absent de l'artefact.`);
  const compiled = prop(c, 'compiled');
  const R = bytesOf(prop(compiled, 'bytecode') ?? []);
  if (!R.length) throw new Error('KCC-1 : programme vide.');

  // Entrées et tags (§3.5.1) : au moins une entrée, tag recalculé, tous distincts.
  const entries = entriesOf(prop(c, 'entries') ?? {}).map(([name, e]): ProgramEntry => {
    const params = arrayOf(prop(e, 'params') ?? [], 'KCC-1 : paramètres');
    const signature = functionSignature(name, params);
    const tag = dispatchTag(signature);
    if (String(prop(e, 'dispatch_tag')).toLowerCase() !== tag) throw new Error(`KCC-1 : tag de dispatch de ${signature} incorrect.`);
    return { name, signature, tag, params: params.map((p) => ({ name: prop(p, 'name'), type: dispatchTypeName(prop(p, 'type')) })) };
  });
  if (!entries.length) throw new Error('KCC-1 : un programme doit avoir au moins une entrée.');
  assertDistinctTags(entries.map((e) => e.tag));

  // État et template (§3.7).
  const stateLayout = expect.state ?? [];
  const declared = arrayOf(prop(prop(c, 'runtime_state'), 'fields') ?? [], 'KCC-1 : état').map((f) => ({ name: prop(f, 'name'), type: dispatchTypeName(prop(f, 'type')) }));
  if (JSON.stringify(declared) !== JSON.stringify(stateLayout)) throw new Error('KCC-1 : layout d’état inattendu.');
  const span = prop(compiled, 'state_span') ?? { offset: 0, len: 0 };
  const offset = prop(span, 'offset');
  const len = prop(span, 'len');
  if (!stateLayout.length && (offset !== 0 || len !== 0)) throw new Error('KCC-1 : un programme sans état doit déclarer state.start = state.len = 0.');
  const parts = splitAt(R, offset, len);
  const state = stateLayout.length ? decodeState(parts.state, stateLayout.map((f) => f.type)) : [];
  const tHash = templateHash(parts.prefix, parts.suffix);
  const declaredHash = prop(compiled, 'template_hash');
  if (declaredHash && bytesToHex(bytesOf(declaredHash)) !== bytesToHex(tHash)) throw new Error('KCC-1 : hash de template incorrect.');

  return {
    contract: contractName,
    program: R,
    programHex: bytesToHex(R),
    entries,
    // span validé par splitAt : start = longueur du préfixe, len = longueur de l'état.
    state: { span: { start: parts.prefix.length, len: parts.state.length }, layout: stateLayout, values: state },
    template: { prefix: parts.prefix, suffix: parts.suffix, hash: bytesToHex(tHash) },
    p2sh: { version: 0, script: bytesToHex(p2shScript(R)) },
  };
}

/**
 * Vérifie la forme d'un script de signature P2SH (§3.6) :
 * push-only, arguments en PushMinimal, puis OP_DATA_4 <tag de l'entrée>, puis PushMinimal(R) en dernier.
 * @param sigScript
 * @param program   résultat de verifyProgram
 * @param entryName
 * @param argCount  nombre de pushes d'arguments attendus
 */
export function verifySigScript(sigScript: string | Uint8Array, program: SigScriptProgram, entryName: string, argCount: number): true {
  const s = typeof sigScript === 'string' ? hexToBytes(sigScript) : sigScript;
  const pushes = parsePushes(s);
  const entry = program.entries.find((e) => e.name === entryName);
  if (!entry) throw new Error(`KCC-1 : entrée ${entryName} inconnue.`);
  if (pushes.length !== argCount + 2) throw new Error('KCC-1 : nombre de pushes incorrect dans le script de signature.');
  for (const p of pushes.slice(0, argCount)) {
    if (bytesToHex(s.subarray(p.start, p.end)) !== bytesToHex(pushMinimal(p.data))) throw new Error('KCC-1 : argument non encodé en PushMinimal.');
  }
  const tagPush = pushes[argCount];
  if (tagPush.op !== OP_DATA_4 || bytesToHex(tagPush.data) !== entry.tag) throw new Error('KCC-1 : tag de dispatch absent ou incorrect.');
  const last = pushes[argCount + 1];
  if (bytesToHex(last.data) !== program.programHex) throw new Error('KCC-1 : le dernier push n’est pas le programme R.');
  if (bytesToHex(s.subarray(last.start, last.end)) !== bytesToHex(pushMinimal(last.data))) throw new Error('KCC-1 : R non poussé en PushMinimal.');
  return true;
}

/**
 * Octets d'un champ d'artefact (tableau de nombres) : même résultat que `Uint8Array.from(v)` pour un tableau ou une
 * chaîne ; tout autre valeur (absente, nombre, objet) donne un programme vide, refusé par l'appelant.
 */
function bytesOf(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return Uint8Array.from(v);
  if (isArray(v) || typeof v === 'string') return Uint8Array.from(v, (x) => Number(x));
  return new Uint8Array(0);
}
