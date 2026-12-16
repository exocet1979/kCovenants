// QR codes pour les tests : l'encodeur de l'app (src/wallet/qr-encode.ts), rendu en image RGBA
// pour jsQR et pour la fausse caméra des tests dans le navigateur.
import { encodeQr, qrImageData } from '../../src/wallet/qr-encode.ts';
import type { QrLevel } from '../../src/wallet/qr-encode.ts';

export { encodeQr, formatBits } from '../../src/wallet/qr-encode.ts';

/** Image RGBA (fond blanc, marge de 4 modules) du QR code du texte, `scale` pixels par module. */
export function qrImage(text: string, scale = 4, opts: { level?: QrLevel; mask?: number } = {}): { data: Uint8ClampedArray; width: number; height: number } {
  return qrImageData(encodeQr(text, opts), scale);
}
