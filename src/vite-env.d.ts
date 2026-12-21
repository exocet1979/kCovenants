/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** « 1 » : build d'autotest de l'app iOS (voir src/selftest.ts). */
  readonly VITE_KC_SELFTEST?: string;
}
