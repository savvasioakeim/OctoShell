// What the real ShellController sees of the world outside the page. One module
// stands in for @tauri-apps/* and @xterm/*: `invoke` answers from `world.commands`
// and records every call, `listen` lets a test deliver the backend's events.

export const world = {
  /** Every invoke, in order: { cmd, args }. */
  calls: [],
  /** cmd -> (args) => answer. Anything else resolves null, like an unused read. */
  commands: {},
  listeners: new Map(),
  reset() {
    this.calls = [];
    this.commands = {};
  },
};

export async function invoke(cmd, args) {
  world.calls.push({ cmd, args });
  const fn = world.commands[cmd];
  return fn ? fn(args) : null;
}

export async function listen(event, cb) {
  if (!world.listeners.has(event)) world.listeners.set(event, new Set());
  world.listeners.get(event).add(cb);
  return () => world.listeners.get(event).delete(cb);
}

/** The backend sends an event to the page. */
export function emitFromBackend(event, payload) {
  for (const cb of [...(world.listeners.get(event) ?? [])]) cb({ payload });
}

export const emit = async () => {};
export const emitTo = async () => {};
export const convertFileSrc = (p) => p;

export class Channel {
  onmessage = () => {};
}

class Disposable {
  dispose() {}
  activate() {}
}

const noEvent = () => ({ dispose() {} });

export class Terminal {
  options = {};
  cols = 80;
  rows = 24;
  textarea = null;
  element = null;
  buffer = { active: { type: "normal", cursorY: 0, baseY: 0, length: 0, getLine: () => undefined }, onBufferChange: noEvent };
  parser = { registerOscHandler: noEvent, registerCsiHandler: noEvent };
  constructor(options) {
    this.options = { ...options };
  }
  loadAddon() {}
  open() {}
  onData = noEvent;
  onResize = noEvent;
  onSelectionChange = noEvent;
  getSelection = () => "";
  write(_d, cb) {
    cb?.();
  }
  focus() {}
  resize() {}
  reset() {}
  clear() {}
  dispose() {}
}
export class FitAddon extends Disposable {
  fit() {}
  proposeDimensions() {
    return { cols: 80, rows: 24 };
  }
}
export class SerializeAddon extends Disposable {
  serialize = () => "";
}
export class WebglAddon extends Disposable {
  onContextLoss = noEvent;
}

// @tauri-apps/plugin-sql
class FakeDb {
  async execute() {
    return { rowsAffected: 0 };
  }
  async select() {
    return [];
  }
}
export default { load: async () => new FakeDb() };

// @tauri-apps/plugin-notification
export const isPermissionGranted = async () => false;
export const requestPermission = async () => "denied";
export const sendNotification = () => {};

// @tauri-apps/api/webviewWindow
export const getCurrentWebviewWindow = () => ({ label: "main", listen: async () => () => {}, setTitle: async () => {} });
export class WebviewWindow {
  static getByLabel = async () => null;
}
