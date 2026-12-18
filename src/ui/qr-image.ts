// QR code d'adresse sous forme d'image : copie vers le presse-papiers (écran Recevoir) et lecture
// depuis le presse-papiers (champs d'adresse). Tout est traité localement : rien n'est envoyé ni
// enregistré, et le presse-papiers n'est lu que sur un geste de l'utilisateur.
import type jsQR from 'jsqr';
import { encodeQr, qrImageData } from '../wallet/qr-encode.ts';

type Decoder = typeof jsQR;

let decoder: Promise<Decoder | undefined> | null = null;
/** Décodeur jsQR, chargé à la demande ; un échec de chargement n'est pas mémorisé. */
export function loadDecoder(): Promise<Decoder | undefined> {
  decoder ??= import('jsqr').then((mod) => mod.default).catch(() => { decoder = null; return undefined; });
  return decoder;
}

/** Image PNG du QR code (12 pixels par module, fond blanc) ; null si elle ne peut pas être produite. */
export async function qrPng(text: string): Promise<Blob | null> {
  const img = qrImageData(encodeQr(text), 12);
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const pixels = ctx.createImageData(img.width, img.height);
  pixels.data.set(img.data);
  ctx.putImageData(pixels, 0, 0);
  return new Promise((resolve) => { canvas.toBlob(resolve, 'image/png'); });
}

/** Le navigateur sait copier une image. */
export const canCopyImage = (): boolean =>
  typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function';

/** Le navigateur sait lire le presse-papiers (images comprises). */
export const canPaste = (): boolean => typeof navigator.clipboard?.read === 'function';

/** Texte du QR code contenu dans une image (photo, capture d'écran…) ; null si aucun n'est lisible. */
export async function decodeQrImage(blob: Blob): Promise<string | null> {
  const decode = await loadDecoder();
  if (!decode) throw new Error('Lecteur de QR code indisponible. Vérifiez la connexion, puis réessayez.');
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); } catch { return null; }
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    // Plusieurs tailles : un petit QR code dans une grande capture demande plus de détails.
    const longest = Math.max(bitmap.width, bitmap.height);
    for (const size of new Set([1000, 2000, 500].map((max) => Math.min(max, longest)))) {
      const w = Math.max(1, Math.round(bitmap.width * size / longest));
      const h = Math.max(1, Math.round(bitmap.height * size / longest));
      canvas.width = w;
      canvas.height = h;
      ctx.fillStyle = '#fff'; // image à fond transparent
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      const text = decode(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' })?.data;
      if (text) return text;
    }
    return null;
  } finally {
    bitmap.close();
  }
}

/** Partie utile d'un ClipboardItem. */
type PastedItem = Pick<ClipboardItem, 'types' | 'getType'>;

/**
 * Texte à traiter comme une adresse : celui du QR code si le presse-papiers contient une image
 * lisible, sinon son texte brut. Lève une erreur affichable si rien n'est exploitable.
 */
export async function pastedAddressText(
  items: readonly PastedItem[], decodeImage: (blob: Blob) => Promise<string | null> = decodeQrImage,
): Promise<string> {
  let sawImage = false;
  for (const item of items) {
    const type = item.types.find((t) => t.startsWith('image/'));
    if (!type) continue;
    sawImage = true;
    const text = await decodeImage(await item.getType(type));
    if (text) return text;
  }
  for (const item of items) {
    if (!item.types.includes('text/plain')) continue;
    const text = (await (await item.getType('text/plain')).text()).trim();
    if (text) return text;
  }
  throw new Error(sawImage
    ? 'Aucun QR code lisible dans l’image copiée.'
    : 'Le presse-papiers ne contient ni QR code ni adresse.');
}
