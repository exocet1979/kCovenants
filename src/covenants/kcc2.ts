// KCC-2 (Authority Schemes) : registre canonique des schémas d'autorité, sur un octet.
// Spécification : https://github.com/kaspanet/kccs/blob/main/kcc-0002.md (statut Final).
//
//   0x00 p2pk-schnorr/v1   pubkey (32 o)                  signature Schnorr valide de cette clé
//   0x01 p2pkh-schnorr/v1  byte[32] = Hash(pubkey)        clé révélée qui correspond + signature Schnorr
//   0x02 p2pkh-ecdsa/v1    byte[32] = Hash(clé ECDSA 33 o) clé révélée qui correspond + signature ECDSA
//   0x03 p2sh/v1           byte[32] = Blake2b(R)          entrée co-dépensée dont le script public est ce P2SH
//   0x04 covenant-id/v1    byte[32] = Covenant ID KIP-20  entrée co-dépensée portant ce Covenant ID
//   0x05–0x7f              réservés : DOIVENT être rejetés
//   0x80–0xff              schémas personnalisés (kCovenants n'en définit aucun : rejetés aussi)
//
// Les contrats kCovenants utilisent tous le schéma FIXE 0x00 (p2pk-schnorr/v1) pour chacun de leurs rôles
// (owner, recovery, heir) : la valeur d'autorité est la clé publique x-only de 32 octets, et l'approbation est
// `checkSig(sig, clé)`, exactement la vérification minimale de KCC-2 §2.2 (cf. kcc-0002/reference-code.md §1).
// KCC-2 §2.4 permet un schéma fixe ; les déclarations complètes (rôle, champ, schéma, règles) sont dans specs.js.

import { blake3, blake2b256, hexToBytes, bytesToHex } from './kcc1.ts';
import type { StateValue } from './kcc1.ts';

/** Schéma d'autorité standard KCC-2 : octet, nom, type et longueur de la valeur d'autorité. */
export interface AuthorityScheme {
  readonly byte: number;
  readonly name: string;
  readonly valueType: string;
  readonly valueLen: number;
}

export const P2PK_SCHNORR = 0x00;
export const P2PKH_SCHNORR = 0x01;
export const P2PKH_ECDSA = 0x02;
export const P2SH = 0x03;
export const COVENANT_ID = 0x04;

const SCHEMES: Readonly<Partial<Record<number, AuthorityScheme>>> = Object.freeze({
  [P2PK_SCHNORR]: Object.freeze({ byte: P2PK_SCHNORR, name: 'p2pk-schnorr/v1', valueType: 'pubkey', valueLen: 32 }),
  [P2PKH_SCHNORR]: Object.freeze({ byte: P2PKH_SCHNORR, name: 'p2pkh-schnorr/v1', valueType: 'byte[32]', valueLen: 32 }),
  [P2PKH_ECDSA]: Object.freeze({ byte: P2PKH_ECDSA, name: 'p2pkh-ecdsa/v1', valueType: 'byte[32]', valueLen: 32 }),
  [P2SH]: Object.freeze({ byte: P2SH, name: 'p2sh/v1', valueType: 'byte[32]', valueLen: 32 }),
  [COVENANT_ID]: Object.freeze({ byte: COVENANT_ID, name: 'covenant-id/v1', valueType: 'byte[32]', valueLen: 32 }),
});

/** Description d'un schéma standard ; rejette les octets réservés (0x05–0x7f) et personnalisés inconnus. */
export function schemeOf(byte: number): AuthorityScheme {
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) throw new Error('KCC-2 : octet de schéma invalide.');
  const s = SCHEMES[byte];
  if (s) return s;
  if (byte <= 0x7f) throw new Error(`KCC-2 : octet de schéma 0x${byte.toString(16).padStart(2, '0')} réservé, refusé.`);
  throw new Error(`KCC-2 : schéma personnalisé 0x${byte.toString(16)} non pris en charge par kCovenants.`);
}

/** Vérifie le type et la longueur exacte d'une valeur d'autorité (hex) pour un schéma. */
export function checkAuthorityValue(byte: number, valueHex: StateValue): string {
  const s = schemeOf(byte);
  const b = hexToBytes(String(valueHex).toLowerCase());
  if (b.length !== s.valueLen) throw new Error(`KCC-2 : une valeur ${s.name} fait exactement ${s.valueLen} octets.`);
  return bytesToHex(b);
}

/**
 * Valeur d'autorité d'un schéma à partir de son matériau :
 * clé publique (0x00, 0x01 : 32 o ; 0x02 : 33 o compressée), redeem script R (0x03) ou Covenant ID (0x04).
 */
export function authorityValue(byte: number, materialHex: string): string {
  const m = hexToBytes(String(materialHex).toLowerCase());
  switch (schemeOf(byte).byte) {
    case P2PK_SCHNORR: if (m.length !== 32) throw new Error('KCC-2 : clé Schnorr de 32 octets attendue.'); return bytesToHex(m);
    case P2PKH_SCHNORR: if (m.length !== 32) throw new Error('KCC-2 : clé Schnorr de 32 octets attendue.'); return bytesToHex(blake3(m));
    case P2PKH_ECDSA: if (m.length !== 33 || (m[0] !== 2 && m[0] !== 3)) throw new Error('KCC-2 : clé ECDSA compressée de 33 octets attendue.'); return bytesToHex(blake3(m));
    case P2SH: return bytesToHex(blake2b256(m));
    case COVENANT_ID: if (m.length !== 32) throw new Error('KCC-2 : Covenant ID de 32 octets attendu.'); return bytesToHex(m);
    default: throw new Error('KCC-2 : schéma inconnu.');
  }
}
