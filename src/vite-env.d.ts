/// <reference types="vite/client" />

/** True in a debug build (`TAURI_ENV_DEBUG`, see vite.config.ts): the build that
 *  carries the test bridge. */
declare const __TEST_BRIDGE__: boolean;
