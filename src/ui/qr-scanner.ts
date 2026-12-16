// Lecteur de QR code plein écran (caméra arrière du téléphone).
// Les images de la caméra sont décodées localement (jsQR) : rien n'est envoyé ni enregistré.
// La caméra est coupée dès qu'un résultat est accepté, à la fermeture, ou si la page passe
// en arrière-plan. Le décodeur n'est chargé qu'à l'ouverture du lecteur.
import { el as find } from './dom.ts';
import type jsQR from 'jsqr';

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
