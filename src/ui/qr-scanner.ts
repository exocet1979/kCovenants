// Lecteur de QR code plein écran (caméra arrière du téléphone).
// Les images de la caméra sont décodées localement (jsQR) : rien n'est envoyé ni enregistré.
// La caméra est coupée dès qu'un résultat est accepté, à la fermeture, ou si la page passe
// en arrière-plan. Le décodeur n'est chargé qu'à l'ouverture du lecteur.
import { el as find } from './dom.ts';
import type jsQR from 'jsqr';
import { recipientFromQr } from '../wallet/qr-address.ts';
import { canPaste, decodeQrImage, pastedAddressText } from './qr-image.ts';
import { errorMessage } from '../util/json.ts';

/** Décodeur jsQR (chargé à la demande). */
type Decoder = typeof jsQR;

export interface QrScanOptions {
  /**
   * Texte lu dans un QR code. Renvoie null pour l'accepter (le lecteur se ferme), ou un message
   * d'erreur à afficher : le lecteur continue alors de chercher un autre QR code.
   */
  onScan: (text: string) => Promise<string | null>;
}

/** Message lisible pour un échec d'accès à la caméra. */
export function cameraErrorMessage(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Accès à la caméra refusé. Autorisez la caméra pour ce site dans les réglages du navigateur, puis réessayez.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'Aucune caméra disponible sur cet appareil.';
  if (name === 'NotReadableError') return 'La caméra est déjà utilisée par une autre application.';
  if (name === 'InsecureContext') return 'La caméra n’est accessible que sur une connexion sécurisée (https).';
  return 'Impossible d’ouvrir la caméra.';
}

/** Ouvre le lecteur ; se ferme seul après une lecture acceptée ou sur « Annuler ». */
export function openQrScanner({ onScan }: QrScanOptions): void {
  const root = document.createElement('div');
  root.className = 'qr-scanner';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'Scanner un QR code');
  root.innerHTML = `
    <video class="qr-video" playsinline muted autoplay></video>
    <div class="qr-frame" aria-hidden="true"></div>
    <div class="qr-panel">
      <p class="qr-status" aria-live="polite">Ouverture de la caméra…</p>
      <button type="button" class="btn btn-ghost btn-block" data-cancel>Annuler</button>
    </div>
  `;
  document.body.append(root);

  const video = find(root, 'video', HTMLVideoElement);
  const status = find(root, '.qr-status', HTMLElement);
  const cancel = find(root, '[data-cancel]', HTMLButtonElement);
  cancel.focus();

  let stream: MediaStream | null = null;
  let closed = false;
  let frame = 0;
  let busy = false;
  let lastRejected = '';
  const canvas = document.createElement('canvas');
  const ctx2d = canvas.getContext('2d', { willReadFrequently: true });

  const setStatus = (text: string, tone: '' | 'err' = '') => {
    status.textContent = text;
    status.dataset.tone = tone;
  };
  const stopCamera = () => {
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(frame);
    stopCamera();
    document.removeEventListener('visibilitychange', onHidden);
    document.removeEventListener('keydown', onKey);
    root.remove();
  };
  // Page en arrière-plan : la caméra ne doit pas rester allumée.
  const onHidden = () => { if (document.hidden) close(); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  document.addEventListener('visibilitychange', onHidden);
  document.addEventListener('keydown', onKey);
  cancel.addEventListener('click', close);

  async function start(): Promise<void> {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setStatus(cameraErrorMessage(Object.assign(new Error(), { name: 'InsecureContext' })), 'err');
      return;
    }
    const decoder = import('jsqr');
    decoder.catch(() => undefined); // échec signalé plus bas, si la caméra s'est ouverte
    let decode: Decoder;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      const mod = await decoder;
      decode = mod.default;
    } catch (err) {
      stopCamera();
      setStatus(cameraErrorMessage(err), 'err');
      return;
    }
    if (closed) { stopCamera(); return; }
    video.srcObject = stream;
    await video.play().catch(() => undefined);
    setStatus('Placez le QR code de l’adresse dans le cadre.');

    let last = 0;
    const tick = (now: number) => {
      if (closed) return;
      frame = requestAnimationFrame(tick);
      // Une analyse toutes les 120 ms environ suffit et ménage la batterie.
      if (busy || now - last < 120 || video.readyState < video.HAVE_CURRENT_DATA || !ctx2d) return;
      last = now;
      // Image réduite (640 px au plus) : décodage plus rapide, précision suffisante.
      const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);
      if (!w || !h) return;
      canvas.width = w;
      canvas.height = h;
      ctx2d.drawImage(video, 0, 0, w, h);
      const code = decode(ctx2d.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' });
      if (!code?.data || code.data === lastRejected) return;
      busy = true;
      const text = code.data;
      void onScan(text).then((error) => {
        if (closed) return;
        if (error === null) { close(); return; }
        lastRejected = text;
        setStatus(error, 'err');
      }).finally(() => { busy = false; });
    };
    frame = requestAnimationFrame(tick);
  }
  void start();
}

/** Caméra utilisable : contexte sécurisé (https ou localhost) et API disponible. */
export function canScan(): boolean {
  return window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/**
 * Boutons « Scanner un QR code » (caméra) et « Coller » (QR code copié en image, ou adresse en texte)
 * pour le champ d'adresse `field` (attribut name) du même formulaire ; `errKey` désigne sa zone
 * d'erreur `[data-err-<errKey>]`, effacée après une lecture. Chaque bouton n'apparaît que si le
 * navigateur le permet.
 */
export function scanButtonHtml(field: string, errKey: string): string {
  const scan = canScan() ? `<button type="button" class="btn btn-ghost btn-sm scan-btn" data-scan="${field}" data-scan-err="${errKey}">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8 12h8"/></svg>
          Scanner un QR code</button>` : '';
  const paste = canPaste() ? `<button type="button" class="btn btn-ghost btn-sm scan-btn" data-paste="${field}" data-scan-err="${errKey}" aria-label="Coller un QR code ou une adresse">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-3"/><path d="M9 3h6v4H9z"/></svg>
          Coller</button>` : '';
  return scan || paste ? `<div class="scan-row">${scan}${paste}</div>` : '';
}

/**
 * Relie chaque bouton `[data-scan]` de `form` à son champ d'adresse : l'adresse lue est validée
 * pour le réseau courant (SDK) puis écrite dans le champ, et l'erreur du champ est effacée.
 * Seule l'adresse est reprise ; aucune autre action n'est déclenchée. Même traitement pour
 * `[data-paste]`, et pour une image collée directement dans le champ (Ctrl+V).
 */
export function bindAddressScans(form: HTMLFormElement, networkId: () => string): void {
  const fieldOf = (name = '') => {
    const field = form.elements.namedItem(name);
    return field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field : null;
  };
  const errorOf = (key = '') => {
    const err = form.querySelector(`[data-err-${key}]`);
    return err instanceof HTMLElement ? err : null;
  };

  form.querySelectorAll('[data-scan]').forEach((btn) => {
    if (!(btn instanceof HTMLElement)) return;
    btn.addEventListener('click', () => {
      const field = fieldOf(btn.dataset.scan);
      if (!field) return;
      openQrScanner({
        onScan: async (text) => {
          try {
            field.value = await recipientFromQr(text, networkId());
            const err = errorOf(btn.dataset.scanErr);
            if (err) err.hidden = true;
            return null;
          } catch (ex) {
            const msg = errorMessage(ex);
            return msg === 'Adresse invalide.' ? 'Ce QR code ne contient pas d’adresse Kaspa valide.' : msg;
          }
        },
      });
    });
  });

  form.querySelectorAll('[data-paste]').forEach((btn) => {
    if (!(btn instanceof HTMLButtonElement)) return;
    const field = fieldOf(btn.dataset.paste);
    if (!field) return;
    /** Remplit le champ avec l'adresse lue, ou affiche l'erreur sans toucher à la saisie en cours. */
    const fill = async (read: Promise<string>): Promise<void> => {
      const err = errorOf(btn.dataset.scanErr);
      btn.disabled = true;
      try {
        field.value = await recipientFromQr(await read, networkId());
        if (err) err.hidden = true;
      } catch (ex) {
        if (!err) return;
        const msg = errorMessage(ex);
        const denied = ex instanceof Error && ex.name === 'NotAllowedError';
        err.textContent = denied ? 'Collage refusé ou annulé.'
          : msg === 'Adresse invalide.' ? 'Le contenu collé n’est pas une adresse Kaspa valide.' : msg;
        err.hidden = false;
      } finally {
        btn.disabled = false;
      }
    };
    // Lecture lancée directement dans le geste : Safari l'exige (et affiche sa bulle « Coller »).
    btn.addEventListener('click', () => {
      void fill(navigator.clipboard.read().then((items) => pastedAddressText(items)));
    });
    field.addEventListener('paste', (e) => {
      if (!(e instanceof ClipboardEvent) || e.clipboardData?.getData('text')) return; // texte : collage normal
      const image = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      if (!image) return;
      e.preventDefault();
      void fill(pastedAddressText([{ types: [image.type], getType: async () => image }], decodeQrImage));
    });
  });
}
