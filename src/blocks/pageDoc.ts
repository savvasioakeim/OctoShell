// The page an ```html block of a reply is shown as. The HTML is an agent's, which may
// have it from anywhere, so it gets no scripts, no network and no way to another page.
//
// `sandbox=""` on the frame ends scripts, forms and popups. The policy ends the network.
// A link or a refresh would still take the frame elsewhere, which only the policy of the
// window around it can stop: ours does in the app, and `pageFile` brings its own.

export const PAGE_POLICY = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'";

const head = (extra = "") => `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">${extra}`;

export const isHtml = (lang: string): boolean => /^html?$/i.test(lang.trim());

/** `html` with the policy before anything of its own. White, as a browser's page is. */
export function pageDoc(html: string): string {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? "";
  return `<!doctype html>${head("<style>:root{color-scheme:light;background:#fff}</style>")}${html.slice(doctype.length)}`;
}

/** The file for the browser: the same page in the same kind of frame. */
export function pageFile(html: string): string {
  const doc = pageDoc(html).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<!doctype html>${head("<title>HTML preview</title><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>")}<iframe sandbox="" srcdoc="${doc}"></iframe>`;
}
