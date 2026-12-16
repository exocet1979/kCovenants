// Encodeur QR minimal, pour les tests uniquement : mode octets, correction L, versions 1 à 5
// (un seul bloc de correction), masque 0. Suit ISO/IEC 18004 ; suffit à fabriquer des QR codes
// d'adresses Kaspa que le lecteur (jsQR) doit savoir relire.

/** Octets de données et de correction par version (niveau L, un seul bloc). */
const CAPACITY_L: readonly { data: number; ec: number }[] = [
  { data: 19, ec: 7 }, { data: 34, ec: 10 }, { data: 55, ec: 15 }, { data: 80, ec: 20 }, { data: 108, ec: 26 },
];

// --- Corps de Galois GF(256), polynôme 0x11d --------------------------------
const EXP: number[] = [];
const LOG: number[] = new Array<number>(256).fill(0);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const mul = (a: number, b: number): number => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

/** Octets de correction Reed-Solomon de `data`. */
function reedSolomon(data: readonly number[], ecLen: number): number[] {
  // Polynôme générateur : produit des (x − α^i), i = 0 … ecLen − 1 (coefficients de tête en premier).
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array<number>(gen.length + 1).fill(0);
    gen.forEach((g, j) => { next[j] ^= g; next[j + 1] ^= mul(g, EXP[i]); });
    gen = next;
  }
  const rem = new Array<number>(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ (rem.shift() ?? 0);
    rem.push(0);
    for (let j = 0; j < ecLen; j++) rem[j] ^= mul(gen[j + 1], factor);
  }
  return rem;
}

/** Bits de format (niveau L, masque 0) : BCH(15,5) puis masque 0x5412. */
export function formatBits(): number {
  const data = 0b01000; // L = 01, masque = 000
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** Matrice QR (true = module foncé) du texte, en UTF-8. */
export function encodeQr(text: string): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)];
  const version = CAPACITY_L.findIndex((c) => 4 + 8 + bytes.length * 8 <= c.data * 8) + 1;
  if (version < 1) throw new RangeError('Texte trop long pour cet encodeur de test.');
  const { data: dataLen, ec: ecLen } = CAPACITY_L[version - 1];

  // Flux de bits : mode octets (0100), longueur sur 8 bits, données, terminateur, remplissage.
  const bits: number[] = [];
  const push = (v: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, 8);
  bytes.forEach((b) => push(b, 8));
  push(0, Math.min(4, dataLen * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) codewords.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; codewords.length < dataLen; pad ^= 0xec ^ 0x11) codewords.push(pad);
  const all = [...codewords, ...reedSolomon(codewords, ecLen)];

  const size = 17 + 4 * version;
  const m: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => { m[y][x] = dark; fn[y][x] = true; };

  // Motifs de repérage (+ séparateurs), alignement, synchronisation.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4);
      }
    }
  }
  if (version >= 2) {
    const c = 4 * version + 10;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) set(c + dx, c + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }

  // Informations de format (deux copies) et module foncé.
  const f = formatBits();
  const bit = (i: number) => ((f >> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true);

  // Données en zigzag (colonnes de deux, de droite à gauche), puis masque 0 : (x + y) pair.
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (fn[y][x]) continue;
        const dark = k < all.length * 8 ? ((all[k >> 3] >> (7 - (k & 7))) & 1) === 1 : false;
        k++;
        m[y][x] = dark !== ((x + y) % 2 === 0);
      }
    }
  }
  return m;
}

/** Image RGBA (fond blanc, marge de 4 modules) de la matrice, `scale` pixels par module. */
export function qrImage(text: string, scale = 4): { data: Uint8ClampedArray; width: number; height: number } {
  const m = encodeQr(text);
  const side = (m.length + 8) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  m.forEach((row, y) => row.forEach((dark, x) => {
    if (!dark) return;
    for (let py = 0; py < scale; py++) {
      for (let px = 0; px < scale; px++) {
        const o = (((y + 4) * scale + py) * side + (x + 4) * scale + px) * 4;
        data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
      }
    }
  }));
  return { data, width: side, height: side };
}
