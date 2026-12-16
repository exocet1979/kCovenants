// Détection de la disponibilité de WebAssembly, indispensable au SDK Kaspa et au compilateur Silverscript.
//
// Cas connus où WebAssembly est indisponible :
//   - Mode Isolement (Lockdown Mode) d'iOS / iPadOS / macOS : Safari supprime WebAssembly ;
//   - navigateur trop ancien : Safari < 16 ne connaît pas la directive CSP 'wasm-unsafe-eval',
//     donc notre CSP (qui interdit 'unsafe-eval') y bloque la compilation WASM ;
//   - WebAssembly désactivé par une politique du navigateur ou une extension.

// Plus petit module WASM valide : en-tête « \0asm » + version 1.
const EMPTY_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function isAppleTouchDevice(): boolean {
  const ua = navigator.userAgent || '';
  // Les iPad récents s'annoncent comme un Mac : on les reconnaît à l'écran tactile.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function isApple(): boolean {
  return isAppleTouchDevice() || /Macintosh/.test(navigator.userAgent || '');
}

/**
 * Renvoie null si WebAssembly est utilisable, sinon un message expliquant le problème et la marche à suivre.
 */
export function webAssemblyProblem(): string | null {
  // Pas de cache : le test est instantané, et l'utilisateur peut changer le réglage puis réessayer.
  return detect();
}

function detect(): string | null {
  let reason: 'missing' | 'blocked';
  if (typeof WebAssembly !== 'object' || WebAssembly === null || typeof WebAssembly.Module !== 'function') {
    reason = 'missing';
  } else {
    try {
      new WebAssembly.Module(EMPTY_MODULE);
      return null;
    } catch {
      reason = 'blocked';
    }
  }

  if (isApple()) {
    const where = isAppleTouchDevice()
      ? 'Dans Safari, touchez « aA » dans la barre d’adresse → Réglages du site web → désactivez « Mode Isolement », puis rechargez la page. '
        + '(Ou : Réglages → Confidentialité et sécurité → Mode Isolement → Configurer la navigation web → Sites web exclus.)'
      : 'Dans Safari : menu Safari → Réglages pour ce site web → désactivez « Mode Isolement », puis rechargez la page.';
    return reason === 'missing'
      ? `WebAssembly est désactivé dans ce navigateur, probablement par le Mode Isolement (Lockdown Mode). `
        + `Le SDK Kaspa en a besoin pour se connecter et signer. ${where} `
        + `Le reste de l’appareil reste protégé par le Mode Isolement.`
      : `WebAssembly est bloqué dans ce navigateur. Si le Mode Isolement est activé : ${where} `
        + `Sinon, mettez à jour iOS / Safari (version 16 ou plus récente requise).`;
  }
  return reason === 'missing'
    ? 'WebAssembly est désactivé ou absent de ce navigateur. Le SDK Kaspa en a besoin pour se connecter et signer : '
      + 'réactivez WebAssembly (politique du navigateur, extension de sécurité) ou utilisez un navigateur récent.'
    : 'WebAssembly est bloqué dans ce navigateur (politique de sécurité, extension ou version trop ancienne). '
      + 'Mettez à jour le navigateur ou autorisez WebAssembly pour ce site.';
}

/** Lève une erreur explicite si WebAssembly est indisponible. */
export function assertWebAssembly(): void {
  const problem = webAssemblyProblem();
  if (problem) {
    const err: Error & { code?: string } = new Error(problem);
    err.code = 'WASM_UNAVAILABLE';
    throw err;
  }
}
