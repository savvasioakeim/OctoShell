// The Chrome DevTools Protocol over one connection: commands to the browser, or to one of its
// pages by its session. https://chromedevtools.github.io/devtools-protocol/

type Data = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export class Cdp {
  private waiting = new Map<number, { ok: (d: Any) => void; no: (e: Error) => void }>();
  private n = 0;
  private constructor(private ws: WebSocket) {}

  static connect(port: number, path: string, on: { event: (method: string, params: Any, session: string | undefined) => void; closed: () => void }): Promise<Cdp> {
    return new Promise((ok, no) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      const cdp = new Cdp(ws);
      let open = false;
      ws.onopen = () => { open = true; ok(cdp); };
      ws.onclose = () => {
        for (const w of cdp.waiting.values()) w.no(new Error("the browser was closed"));
        cdp.waiting.clear();
        if (open) on.closed();
        else no(new Error("the browser does not answer"));
      };
      ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (!d.id) return on.event(d.method, d.params, d.sessionId);
        const w = cdp.waiting.get(d.id);
        cdp.waiting.delete(d.id);
        if (d.error) w?.no(new Error(d.error.message));
        else w?.ok(d.result);
      };
    });
  }

  ask(method: string, params: Data = {}, sessionId?: string): Promise<Any> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("the browser was closed"));
    const id = ++this.n;
    return new Promise((ok, no) => {
      this.waiting.set(id, { ok, no });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
}
