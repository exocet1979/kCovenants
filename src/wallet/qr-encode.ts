// Encodeur QR (ISO/IEC 18004) pour afficher une adresse de réception : mode octets, versions 1 à 6,
// correction L ou M (M par défaut : ~15 % de modules abîmés tolérés), plusieurs blocs entrelacés,
// meilleur des 8 masques selon les pénalités de la norme. Aucune dépendance.
// L'interface relit le résultat avec jsQR avant de l'afficher (contre-vérification).

/** Niveau de correction pris en charge. */
export type QrLevel = 'L' | 'M';

/** Structure d'une version : octets de correction par bloc, puis groupes [nombre de blocs, octets de données par bloc]. */
interface Layout { readonly ec: number; readonly groups: readonly (readonly [number, number])[] }

// Tableaux 9 de la norme, versions 1 à 6.
const LAYOUTS: Record<QrLevel, readonly Layout[]> = {
  L: [
    { ec: 7, groups: [[1, 19]] }, { ec: 10, groups: [[1, 34]] }, { ec: 15, groups: [[1, 55]] },
    { ec: 20, groups: [[1, 80]] }, { ec: 26, groups: [[1, 108]] }, { ec: 18, groups: [[2, 68]] },
  ],
  M: [
    { ec: 10, groups: [[1, 16]] }, { ec: 16, groups: [[1, 28]] }, { ec: 26, groups: [[1, 44]] },
    { ec: 18, groups: [[2, 32]] }, { ec: 24, groups: [[2, 43]] }, { ec: 16, groups: [[4, 27]] },
  ],
};
/** Indicateur de niveau dans les bits de format. */
const LEVEL_BITS: Record<QrLevel, number> = { L: 0b01, M: 0b00 };

/** Octets de données disponibles pour une version et un niveau. */
export const dataCapacity = (version: number, level: QrLevel): number =>
  LAYOUTS[level][version - 1].groups.reduce((s, [n, d]) => s + n * d, 0);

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
export function reedSolomon(data: readonly number[], ecLen: number): number[] {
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

/** Bits de format (15 bits) : niveau et masque, BCH(15,5), puis masque 0x5412. */
export function formatBits(level: QrLevel = 'L', mask = 0): number {
  const data = (LEVEL_BITS[level] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** Les 8 masques de la norme : vrai quand le module (x = colonne, y = ligne) est inversé. */
const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Suite de mots de code (données puis correction), entrelacés bloc par bloc. */
function codewords(bytes: readonly number[], version: number, level: QrLevel): number[] {
  const layout = LAYOUTS[level][version - 1];
  const dataLen = dataCapacity(version, level);
  // Flux de bits : mode octets (0100), longueur sur 8 bits (versions 1 à 9), données, terminateur, remplissage.
  const bits: number[] = [];
  const push = (v: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, 8);
  bytes.forEach((b) => push(b, 8));
  push(0, Math.min(4, dataLen * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < dataLen; pad ^= 0xec ^ 0x11) data.push(pad);

  // Découpage en blocs, correction par bloc, puis entrelacement (données, puis correction).
  const blocks: number[][] = [];
  let at = 0;
  for (const [count, size] of layout.groups) {
    for (let b = 0; b < count; b++) { blocks.push(data.slice(at, at + size)); at += size; }
  }
  const ecs = blocks.map((b) => reedSolomon(b, layout.ec));
  const out: number[] = [];
  const longest = Math.max(...blocks.map((b) => b.length));
  for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < layout.ec; i++) for (const e of ecs) out.push(e[i]);
  return out;
}

/** Score de pénalité d'une matrice (règles N1 à N4 de la norme) : le plus bas est le plus lisible. */
export function penalty(m: readonly (readonly boolean[])[]): number {
  const size = m.length;
  let score = 0;
  const at = (x: number, y: number, horizontal: boolean) => (horizontal ? m[y][x] : m[x][y]);
  for (const horizontal of [true, false]) {
    for (let a = 0; a < size; a++) {
      // N1 : séries de 5 modules ou plus de la même couleur.
      let run = 1;
      for (let b = 1; b < size; b++) {
        if (at(b, a, horizontal) === at(b - 1, a, horizontal)) {
          run++;
          if (run === 5) score += 3; else if (run > 5) score += 1;
        } else run = 1;
      }
      // N3 : motif 1:1:3:1:1 bordé de 4 modules clairs.
      for (let b = 0; b + 10 < size; b++) {
        const seq = Array.from({ length: 11 }, (_, k) => at(b + k, a, horizontal));
        const s = seq.map((d) => (d ? '1' : '0')).join('');
        if (s === '10111010000' || s === '00001011101') score += 40;
      }
    }
  }
  // N2 : blocs 2×2 de la même couleur.
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const c = m[y][x];
      if (m[y][x + 1] === c && m[y + 1][x] === c && m[y + 1][x + 1] === c) score += 3;
    }
  }
  // N4 : écart à 50 % de modules foncés, par pas de 5 %.
  const dark = m.reduce((s, row) => s + row.filter(Boolean).length, 0);
  score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
  return score;
}

/** Matrice QR du texte (UTF-8) : true = module foncé, sans la marge. */
export function encodeQr(text: string, { level = 'M', mask }: { level?: QrLevel; mask?: number } = {}): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)];
  let version = 0;
  for (let v = 1; v <= LAYOUTS[level].length; v++) {
    if (4 + 8 + bytes.length * 8 <= dataCapacity(v, level) * 8) { version = v; break; }
  }
  if (!version) throw new RangeError('Texte trop long pour un QR code de version 6.');
  const all = codewords(bytes, version, level);
  const size = 17 + 4 * version;

  // Motifs fixes : repérage (+ séparateurs), alignement, synchronisation, module foncé.
  const base: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => { base[y][x] = dark; fn[y][x] = true; };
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
  if (version >= 2) { // versions 2 à 6 : un seul motif d'alignement, centré en (4v + 10, 4v + 10)
    const c = 4 * version + 10;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) set(c + dx, c + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  // Zones de format réservées (remplies plus bas, selon le masque).
  for (let i = 0; i < 9; i++) { fn[8][i] = true; fn[i][8] = true; }
  for (let i = 0; i < 8; i++) { fn[8][size - 1 - i] = true; fn[size - 1 - i][8] = true; }
  set(8, size - 8, true);

  // Placement des données en zigzag (colonnes de deux, de droite à gauche) ; bits de reste à 0.
  const raw = base.map((row) => [...row]);
  const dataCells: [number, number][] = [];
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = upward ? size - 1 - vert : vert;
        if (fn[y][x]) continue;
        raw[y][x] = k < all.length * 8 ? ((all[k >> 3] >> (7 - (k & 7))) & 1) === 1 : false;
        dataCells.push([x, y]);
        k++;
      }
    }
  }

  const build = (maskId: number): boolean[][] => {
    const m = raw.map((row) => [...row]);
    const inv = MASKS[maskId];
    for (const [x, y] of dataCells) if (inv(x, y)) m[y][x] = !m[y][x];
    const f = formatBits(level, maskId);
    const bit = (i: number) => ((f >> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
    m[7][8] = bit(6);
    m[8][8] = bit(7);
    m[8][7] = bit(8);
    for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) m[size - 15 + i][8] = bit(i);
    return m;
  };
  if (mask !== undefined) {
    if (!Number.isInteger(mask) || mask < 0 || mask > 7) throw new RangeError('Masque invalide (0 à 7).');
    return build(mask);
  }
  let best = build(0);
  let bestScore = penalty(best);
  for (let id = 1; id < 8; id++) {
    const m = build(id);
    const s = penalty(m);
    if (s < bestScore) { best = m; bestScore = s; }
  }
  return best;
}

/** Tracé SVG (un chemin) de la matrice, marge de 4 modules ; une unité = un module. */
export function qrSvgPath(m: readonly (readonly boolean[])[]): { path: string; side: number } {
  let path = '';
  m.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x + 4} ${y + 4}h1v1h-1z`; }));
  return { path, side: m.length + 8 };
}

/** Image RGBA (fond blanc, marge de 4 modules), `scale` pixels par module. */
export function qrImageData(m: readonly (readonly boolean[])[], scale = 4): { data: Uint8ClampedArray; width: number; height: number } {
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
