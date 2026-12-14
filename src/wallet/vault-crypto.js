// Chiffrement local de la phrase de récupération (WebCrypto uniquement, aucune dépendance).
//
//   clé    = PBKDF2-HMAC-SHA256(mot de passe, sel aléatoire 16 o, 600 000 itérations) → 256 bits
//   chiffre = AES-256-GCM(clé, IV aléatoire 12 o, phrase en UTF-8)
//
// 600 000 itérations = recommandation OWASP 2023+ pour PBKDF2-SHA256.
// La clé dérivée est non extractible. Rien ici n'est journalisé.

const ITERATIONS = 600_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

const toB64 = (u8) => btoa(String.fromCharCode(...u8));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(password, salt, iterations) {
  const pwKey = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    pwKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** @returns {Promise<object>} enveloppe chiffrée sérialisable (aucune donnée en clair). */
export async function encryptSecret(plaintext, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, ITERATIONS);
  const data = enc.encode(plaintext);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  data.fill(0);
  return {
    v: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS, salt: toB64(salt) },
    cipher: { name: 'AES-GCM', iv: toB64(iv) },
    ct: toB64(ct),
  };
}

/** Déchiffre l'enveloppe. Lève `WrongPasswordError` si le mot de passe est faux. */
export async function decryptSecret(envelope, password) {
  if (envelope?.v !== 1 || envelope.kdf?.name !== 'PBKDF2' || envelope.kdf?.hash !== 'SHA-256' || envelope.cipher?.name !== 'AES-GCM') {
    throw new Error('Format de coffre inconnu');
  }
  // Paramètres relus depuis le stockage : bornés pour refuser un coffre affaibli (itérations abaissées)
  // ou piégé (itérations démesurées qui bloqueraient la page).
  const { iterations } = envelope.kdf;
  if (!Number.isSafeInteger(iterations) || iterations < ITERATIONS || iterations > 10_000_000) {
    throw new Error('Coffre invalide : paramètres de chiffrement inattendus.');
  }
  let salt;
  let iv;
  try {
    salt = fromB64(envelope.kdf.salt);
    iv = fromB64(envelope.cipher.iv);
  } catch {
    throw new Error('Coffre invalide : données illisibles.');
  }
  if (salt.length !== 16 || iv.length !== 12) throw new Error('Coffre invalide : sel ou IV de taille inattendue.');
  const key = await deriveKey(password, salt, iterations);
  try {
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv }, key, fromB64(envelope.ct),
    ));
    const s = dec.decode(pt);
    pt.fill(0);
    return s;
  } catch {
    throw new WrongPasswordError();
  }
}

export class WrongPasswordError extends Error {
  constructor() { super('Mot de passe incorrect'); this.name = 'WrongPasswordError'; }
}
