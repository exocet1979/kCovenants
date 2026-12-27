// Autotest du build iOS, lancé sur un simulateur iPhone par GitHub Actions (.github/workflows/ios.yml). Il vérifie,
// dans le WebView de l'app, ce qu'on ne peut pas essayer hors d'un Mac : WebAssembly, WebCrypto, SDK Kaspa,
// compilateur Silverscript et connexion à un nœud testnet.
//
// Présent seulement dans un build fait avec VITE_KC_SELFTEST=1 : ni le site ni l'app distribuée ne le contiennent.
// Aucune clé privée n'est utilisée : une clé publique fixe, et un texte sans valeur chiffré puis déchiffré.
import { isNativeApp } from './platform.ts';
import { encryptSecret, decryptSecret } from './wallet/vault-crypto.ts';
import { loadKaspa } from './node/kaspa.ts';
import { NodeConnection, Status } from './node/connection.ts';
import { compileProgram } from './covenants/program.ts';
import { CONTRACT_SPECS } from './covenants/specs.ts';
import { TIMELOCK_SOURCES } from './covenants/timelock.ts';
import {
  biometricUnavailable, createCredential, hasBiometric, removeBiometric, saveBiometric, sealWithCredential, unlockPassword,
} from './wallet/biometric.ts';
import { errorMessage } from './util/json.ts';

const PUBKEY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'; // point générateur de secp256k1
const hexBytes = (h: string): number[] => (h.match(/../g) ?? []).map((b) => parseInt(b, 16));

const within = <T>(ms: number, p: Promise<T>): Promise<T> => Promise.race([
  p, new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('sans réponse')), ms); }),
]);

export async function runSelfTest(): Promise<void> {
  const log = (m: string): void => console.log(`[kc-selftest] ${m}`);
  const step = async (name: string, fn: () => Promise<string>): Promise<void> => {
    try { log(`OK ${name} : ${await fn()}`); } catch (e) { log(`FAIL ${name} : ${errorMessage(e)}`); }
  };
  log(`start native=${String(isNativeApp())} secure=${String(globalThis.isSecureContext)} origin=${location.origin}`);
  await step('webcrypto', async () => {
    const envelope = await encryptSecret('texte sans valeur', 'mot de passe jetable');
    if (await decryptSecret(envelope, 'mot de passe jetable') !== 'texte sans valeur') throw new Error('aller-retour différent');
    return 'PBKDF2 + AES-GCM';
  });
  await step('sdk', async () => {
    const k = await loadKaspa();
    const pk = new k.PublicKey(`02${PUBKEY}`);
    const address = pk.toAddress('testnet-10').toString();
    pk.free();
    return address;
  });
  await step('silverscript', async () => {
    const spec = CONTRACT_SPECS.timelock;
    const b = await compileProgram(spec, TIMELOCK_SOURCES[1], [{ kind: 'bytes', value: hexBytes(PUBKEY) }, { kind: 'int', value: 1_900_000_000_000 }], 'testnet-10');
    return b.address;
  });
  await step('node', async () => {
    const c = new NodeConnection();
    await c.connect({ networkId: 'testnet-10', mode: 'resolver' });
    const s = c.state;
    await c.disconnect();
    if (s.status !== Status.CONNECTED && s.status !== Status.UNSYNCED) throw new Error(s.error ?? s.status);
    return `${s.info?.networkId ?? '?'} via ${s.url ?? 'resolver SDK'}`;
  });
  // Face ID simulé : le workflow envoie « visage reconnu » au simulateur tant que l'autotest dure.
  await step('biometric', async () => {
    const reason = await biometricUnavailable();
    if (reason) throw new Error(reason);
    const walletId = 'autotest';
    const password = 'mot de passe jetable';
    const credentialId = await createCredential('autotest');
    saveBiometric(walletId, await within(60_000, sealWithCredential({ walletId, password, credentialId })));
    if (await within(60_000, unlockPassword(walletId)) !== password) throw new Error('aller-retour différent');
    const record = await sealWithCredential({ walletId, password, credentialId });
    removeBiometric(walletId);
    if (hasBiometric(walletId)) throw new Error('accès non supprimé');
    // Même enregistrement, secret effacé du trousseau : doit être refusé.
    saveBiometric(walletId, record);
    const refused = await within(60_000, unlockPassword(walletId)).then(() => false, () => true);
    removeBiometric(walletId);
    if (!refused) throw new Error('secret encore lisible après suppression');
    return 'trousseau : création, lecture, suppression';
  });
  log('end');
}
