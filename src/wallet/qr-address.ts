// Adresse de destinataire lue dans un QR code (écran « Envoyer »).
// Seule l'adresse est reprise : tout paramètre après « ? » (montant, libellé…) est ignoré,
// l'utilisateur saisit et vérifie lui-même le montant. La validité de l'adresse et le réseau
// sont contrôlés ensuite par validateRecipient (SDK Kaspa), comme pour une saisie à la main.
import { addressPrefixFor, validateRecipient } from './send.ts';

/**
 * Adresse candidate extraite du texte d'un QR code, sans validation :
 * « kaspa:qr…?amount=1 » → « kaspa:qr… ». Les QR en majuscules (mode alphanumérique) sont
 * ramenés en minuscules. Sans préfixe, celui du réseau courant est ajouté : la somme de
 * contrôle de l'adresse couvre le préfixe, une adresse d'un autre réseau reste donc refusée.
 */
export function addressCandidateFromQr(text: string, networkId: string): string {
  const raw = text.trim().split('?')[0].trim().toLowerCase();
  if (!raw) return '';
  return raw.includes(':') ? raw : `${addressPrefixFor(networkId)}:${raw}`;
}

/** Adresse validée pour le réseau courant ; lève une SendError (code « to ») sinon. */
export async function recipientFromQr(text: string, networkId: string): Promise<string> {
  return validateRecipient(addressCandidateFromQr(text, networkId), networkId);
}
