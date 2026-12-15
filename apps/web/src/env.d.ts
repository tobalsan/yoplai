/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_MAGE_DEV?: string;
  readonly VITE_MAGE_UI_PORT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
