// The remote control of OBS (obs-websocket 5): a request gets one answer, and events come
// by themselves. https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md

type Data = Record<string, unknown>;

/** OBS wants a password and this was not it. */
export class WrongPassword extends Error {}

async function hash(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...bytes));
}

export class Obs {
  private waiting = new Map<string, { ok: (d: Data) => void; no: (e: Error) => void }>();
  private n = 0;
  private constructor(private ws: WebSocket) {}

  static connect(port: number, password: string | null, on: { event: (type: string, data: Data) => void; closed: () => void }): Promise<Obs> {
    return new Promise((ok, no) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const obs = new Obs(ws);
      let open = false;
      const slow = setTimeout(() => ws.close(), 5000);
      ws.onclose = (e) => {
        clearTimeout(slow);
        for (const w of obs.waiting.values()) w.no(new Error("OBS closed"));
        obs.waiting.clear();
        if (open) on.closed();
        else no(e.code === 4009 ? new WrongPassword() : new Error("OBS does not answer"));
      };
      ws.onmessage = async (m) => {
        const { op, d } = JSON.parse(m.data);
        if (op === 0) {
          const { challenge, salt } = d.authentication ?? {};
          const authentication = challenge && (await hash((await hash((password ?? "") + salt)) + challenge));
          // 64: only what happens to the outputs.
          ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, authentication, eventSubscriptions: 64 } }));
        } else if (op === 2) {
          open = true;
          clearTimeout(slow);
          ok(obs);
        } else if (op === 5) {
          on.event(d.eventType, d.eventData ?? {});
        } else if (op === 9) {
          obs.waiting.get(d.requestId)?.ok({});
          obs.waiting.delete(d.requestId);
        } else if (op === 7) {
          const w = obs.waiting.get(d.requestId);
          obs.waiting.delete(d.requestId);
          if (d.requestStatus.result) w?.ok(d.responseData ?? {});
          else w?.no(new Error(`OBS refused ${d.requestType}${d.requestStatus.comment ? `: ${d.requestStatus.comment}` : ` (${d.requestStatus.code})`}`));
        }
      };
    });
  }

  /** One request for each frame that OBS draws. Done when the last one is. */
  frames(requestType: string, each: Data[]): Promise<Data> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("OBS closed"));
    const requestId = String(++this.n);
    const requests = each.flatMap((requestData) => [{ requestType, requestData }, { requestType: "Sleep", requestData: { sleepFrames: 1 } }]);
    return new Promise((ok, no) => {
      this.waiting.set(requestId, { ok, no });
      // 1: in step with its frames.
      this.ws.send(JSON.stringify({ op: 8, d: { requestId, executionType: 1, haltOnFailure: false, requests } }));
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ask(requestType: string, requestData: Data = {}): Promise<any> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("OBS closed"));
    const requestId = String(++this.n);
    return new Promise((ok, no) => {
      this.waiting.set(requestId, { ok, no });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }
}
