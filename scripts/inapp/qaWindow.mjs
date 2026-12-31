// The QA window is another webview than the one the bridge reaches, so it is driven through
// WebView2's own debugging port, on Windows only. Import it before the app is launched.
import fs from "node:fs";
import { sleep } from "../test-bridge/client.mjs";

if (process.platform !== "win32") {
  console.log("SKIP  the QA window can only be driven on Windows");
  process.exit(0);
}
const PORT = 9337;
process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${PORT}`;

/** The QA window, by the script it runs. */
export async function qaWindow() {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200)) {
    const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).catch(() => []);
    for (const page of pages.filter((p) => p.type === "page")) {
      const socket = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
      let n = 0;
      const run = (expression) => new Promise((ok, no) => {
        const id = ++n;
        const heard = (e) => {
          const m = JSON.parse(e.data);
          if (m.id !== id) return;
          socket.removeEventListener("message", heard);
          if (m.result?.exceptionDetails) no(new Error(m.result.exceptionDetails.exception?.description));
          else ok(m.result?.result?.value);
        };
        socket.addEventListener("message", heard);
        socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
      });
      if (await run('(document.body?.innerText ?? "").includes("What to check") || (document.body?.innerText ?? "").toLowerCase().includes("what to check")')) {
        const text = () => run('(document.body?.innerText ?? "")');
        return {
          run, text,
          /** A picture of the window, as a PNG file. */
          picture: (file) => new Promise((ok) => {
            const id = ++n;
            const heard = (e) => {
              const m = JSON.parse(e.data);
              if (m.id !== id) return;
              socket.removeEventListener("message", heard);
              fs.writeFileSync(file, Buffer.from(m.result.data, "base64"));
              ok(file);
            };
            socket.addEventListener("message", heard);
            socket.send(JSON.stringify({ id, method: "Page.captureScreenshot", params: { captureBeyondViewport: false } }));
          }),
          shows: async (part, seconds = 30) => {
            for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) if ((await text()).includes(part)) return true;
            return false;
          },
          click: (name) => run(`(() => { const b = [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === ${JSON.stringify(name)} || b.title === ${JSON.stringify(name)}); if (!b) throw new Error("no button " + ${JSON.stringify(name)}); b.click(); })()`),
          tick: (i) => run(`document.querySelectorAll("input[type=checkbox]")[${i}].click()`),
          ticks: async () => JSON.stringify(await run('[...document.querySelectorAll("input[type=checkbox]")].map((c) => c.checked)')),
        };
      }
      socket.close();
    }
  }
  throw new Error("the QA window did not open");
}
