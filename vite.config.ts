import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Tauri expects a fixed dev port and does not need to clear the screen.
export default defineConfig({
  // Tailwind 4 runs as a Vite plugin rather than through PostCSS. It only
  // touches stylesheets that use its directives, which is why the font CSS
  // from @fontsource passes through untouched.
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  // The test bridge (src/testbridge) goes only into a debug build. The Tauri CLI
  // sets TAURI_ENV_DEBUG=true for `tauri dev` and `tauri build --debug`; without
  // it `__TEST_BRIDGE__` compiles to false and the module is dropped.
  define: {
    __TEST_BRIDGE__: JSON.stringify(process.env.TAURI_ENV_DEBUG === "true"),
  },
  server: {
    port: 1420,
    strictPort: true,
    // Rust's own files, tens of thousands of them once built.
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: "es2021",
    // Tauri packs every built file into the app, and a release has no use for these.
    sourcemap: process.env.TAURI_ENV_DEBUG === "true",
  },
});
