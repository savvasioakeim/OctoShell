// Pure: the document an ```html fence is shown as, in the feed's sandboxed
// frame and in the file "Open in browser" writes.
//
// The frame is `<iframe sandbox="">` with this as its srcdoc, so scripts,
// forms, popups and top navigation are off whatever the HTML says. It also
// inherits the app's CSP (tauri.conf.json): style-src there allows
// 'unsafe-inline', so the agent's <style> blocks and style attributes apply,
// and Tauri adds no style nonce because index.html has no <style> element.
// The policy below can only narrow that: no network at all, images and fonts
// only as data: URLs.

export const PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";

const HEAD =
  `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">` +
  // A browser's blank page, whatever the app's theme. The agent's own styles
  // come later and win.
  "<style>:root{color-scheme:light;background:Canvas}</style>";

/** Does this fence language get Render and Open in browser? */
export function isHtmlFence(lang: string): boolean {
  const l = lang.trim().toLowerCase();
  return l === "html" || l === "htm";
}

/** The fence's HTML with the policy in front. A doctype stays first (or is
 *  added), so the page renders in standards mode as it would in a browser. */
export function previewDoc(html: string): string {
  const body = html.trimStart();
  const doctype = /^<!doctype[^>]*>/i.exec(body);
  if (doctype) return doctype[0] + HEAD + body.slice(doctype[0].length);
  return "<!doctype html>" + HEAD + body;
}
