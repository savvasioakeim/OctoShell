// JetBrains Mono, bundled so it renders identically offline (the app font).
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/jetbrains-mono/700.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App } from "./App";
import { QaWindow } from "./qa/QaWindow";
import { ShellController } from "./shell/ShellController";
import { initPlatform } from "./platform/platform";
import { settingsStore } from "./settings/settingsStore";
import { applyCachedPalette } from "./util/theme";
import { startCloseSaves } from "./util/lifecycle";
import { setLaunchMode } from "./util/place";

async function bootstrap() {
  // The colours from the last run, before anything is drawn. The chosen theme
  // loads asynchronously (see util/theme) and will confirm or correct this; the
  // point is that the window never opens in the wrong palette first.
  applyCachedPalette();
  // Same for the interface size, which is read straight from settings (those are
  // in localStorage, so they are already in hand). Without this the window opens
  // at the default size and resizes itself once React mounts.
  document.documentElement.style.fontSize = `${settingsStore.getSnapshot().appearance.fontSize}px`;

  // Which OS, which shells: everything platform-specific reads this synchronously
  // later, so it must be in place before the first render or the first PTY.
  await initPlatform();
  // The test build has its own phone port, so it never takes the installed
  // app's (see runtime_paths in lib.rs).
  settingsStore.adoptPhonePort((await invoke<{ phonePortDefault: number }>("runtime_paths")).phonePortDefault);

  // The floating QA window loads the same bundle; render its UI instead of
  // the full app (no shell/PTY) when we're in that webview.
  if (getCurrentWindow().label === "qa") {
    createRoot(document.getElementById("root")!).render(<QaWindow />);
    // The test driver reaches this window with `window: "qa"` (src/testbridge).
    // A release bundle drops this, as it does App's.
    if (__TEST_BRIDGE__) {
      void import("./testbridge/testBridge").then((m) =>
        m.startTestBridge({
          tabs: () => [],
          activeId: () => "",
          front: () => "",
          load: () => Promise.resolve(),
          select: () => {},
          build: () => Promise.resolve(null),
          open: () => Promise.reject(new Error("open_tab works in the main window only")),
          close: () => {},
          reopen: () => Promise.resolve(null),
          remove: () => [],
          closed: () => [],
          chats: {
            setForeground: () => false,
            newSession: () => {
              throw new Error("new_session works in the main window only");
            },
            messageCount: () => null,
            storedOpen: () => 0,
          },
        }),
      );
    }
    return;
  }

  // Drafts reach disk on blur, close and quit (the main window holds them all).
  startCloseSaves();
  // Where the window opens: where it was left, or fresh (System, On launch).
  setLaunchMode(() => settingsStore.getSnapshot().system.onLaunch);

  const controller = new ShellController("main");
  // Listeners must be registered before the shell emits its first prompt.
  await controller.init();

  createRoot(document.getElementById("root")!).render(<App initial={controller} />);
}

bootstrap().catch((err) => {
  console.error("OctoShell failed to start:", err);
  document.getElementById("root")!.innerHTML = `<pre class="p-4 text-red-400">${err}</pre>`;
});
