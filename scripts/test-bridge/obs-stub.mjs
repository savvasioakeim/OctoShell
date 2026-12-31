// A stand-in for OBS: the part of obs-websocket 5 that OctoShell uses, with a password. What
// it answers follows what OBS 33.1 answered on 2026-12-30 and 31.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/** A page of 640x400 at 60 frames per second: something flashes for one frame, a box moves, a word changes. */
const VIDEO = new URL("./recording.mp4", import.meta.url);
const KINDS = ["color_source_v3", "window_capture", "browser_source"];
const PASSWORD = "stub password";
const sha = (t) => crypto.createHash("sha256").update(t).digest("base64");
const PIXEL = "data:image/jpg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z";

/** `at` is the file where a test build looks for the settings of OBS. */
export async function startObs(at, videos) {
  const obs = {
    asked: [], recording: false, streaming: false, scene: "Mine", scenes: ["Mine"],
    inputs: {}, items: {}, loads: 0, muted: { Desktop: false, Mic: false, Off: true }, file: "",
    profile: "Theirs", wrote: [], window: [1001, 700],
    profiles: { Theirs: { video: { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 }, "Audio.SampleRate": "48000", "Audio.ChannelSetup": "Stereo" } },
    windows: [{ itemName: "[game.exe]: My game", itemValue: "My game:Class:game.exe", itemEnabled: true }],
  };
  const sockets = new Set();
  const send = (s, o) => {
    const body = Buffer.from(JSON.stringify(o));
    const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
    s.write(Buffer.concat([head, body]));
  };
  const state = (outputState) => sockets.forEach((s) => send(s, { op: 5, d: { eventType: "RecordStateChanged", eventIntent: 64, eventData: { outputActive: obs.recording, outputState, outputPath: obs.file || null } } }));
  const stop = () => {
    obs.halted = false;
    obs.recording = false;
    setTimeout(() => state("OBS_WEBSOCKET_OUTPUT_STOPPED"), 200);
    return { outputPath: obs.file };
  };
  const mine = () => obs.profiles[obs.profile];
  const change = (d) => { obs.wrote.push(obs.profile); Object.assign(mine(), d); return {}; };
  const answers = {
    GetProfileList: () => ({ currentProfileName: obs.profile, profiles: Object.keys(obs.profiles) }),
    // It answers first and changes later.
    CreateProfile: (d) => { setTimeout(() => { obs.profiles[d.profileName] = { ...structuredClone(obs.profiles.Theirs), "SimpleOutput.RecQuality": "Stream", "SimpleOutput.RecEncoder": "nvenc" }; obs.profile = d.profileName; obs.quality = "Stream"; }, 150); return {}; },
    SetCurrentProfile: (d) => { obs.profile = d.profileName; obs.quality = mine()["SimpleOutput.RecQuality"]; return {}; },
    GetProfileParameter: (d) => ({ parameterValue: mine()[`${d.parameterCategory}.${d.parameterName}`] ?? null }),
    SetProfileParameter: (d) => change({ [`${d.parameterCategory}.${d.parameterName}`]: d.parameterValue }),
    SetRecordDirectory: () => change({}),
    SetVideoSettings: (d) => (obs.recording ? null : change({ video: d })),
    GetReplayBufferStatus: () => ({ outputActive: false }),
    GetInputSettings: (d) => ({ inputSettings: obs.inputs[d.inputName] }),
    GetSceneItemTransform: () => ({ sceneItemTransform: { sourceWidth: obs.window[0], sourceHeight: obs.window[1] } }),
    GetRecordStatus: () => ({ outputActive: obs.recording }),
    GetStreamStatus: () => ({ outputActive: obs.streaming }),
    GetSceneList: () => ({ currentProgramSceneName: obs.scene, scenes: obs.scenes.map((sceneName) => ({ sceneName })) }),
    CreateScene: (d) => { obs.scenes.push(d.sceneName); return {}; },
    GetInputList: () => ({ inputs: Object.keys(obs.inputs).map((inputName) => ({ inputName })) }),
    GetSceneItemList: () => ({ sceneItems: Object.keys(obs.items).map((sourceName) => ({ sourceName })) }),
    GetInputKindList: () => ({ inputKinds: KINDS }),
    GetVideoSettings: () => mine().video,
    CreateInput: (d) => { if (!KINDS.includes(d.inputKind)) return null; obs.inputs[d.inputName] = d.inputSettings; obs.items[d.inputName] = d.sceneItemEnabled; return { sceneItemId: Object.keys(obs.items).length }; },
    SetSceneItemIndex: () => ({}),
    SetSceneItemTransform: (d) => { obs.placed = d.sceneItemTransform; return {}; },
    GetInputPropertiesListPropertyItems: () => ({ propertyItems: [...obs.windows, ...(obs.more?.() ?? [])] }),
    SetInputSettings: (d) => { Object.assign(obs.inputs[d.inputName], d.inputSettings); return {}; },
    PressInputPropertiesButton: (d) => { if (d.propertyName === "refreshnocache") obs.loads++; return {}; },
    GetSceneItemId: (d) => ({ sceneItemId: Object.keys(obs.items).indexOf(d.sourceName) + 1 }),
    SetSceneItemEnabled: (d) => { obs.items[Object.keys(obs.items)[d.sceneItemId - 1]] = d.sceneItemEnabled; return {}; },
    SetCurrentProgramScene: (d) => { obs.scene = d.sceneName; return {}; },
    GetSpecialInputs: () => ({ desktop1: "Desktop", mic1: "Mic", mic2: "Off", mic3: null }),
    GetInputMute: (d) => ({ inputMuted: obs.muted[d.inputName] }),
    SetInputMute: (d) => { obs.muted[d.inputName] = d.inputMuted; return {}; },
    GetRecordDirectory: () => ({ recordDirectory: videos }),
    GetSourceScreenshot: () => ({ imageData: PIXEL }),
    StartRecord: () => {
      // As OBS does: it says yes, and then nothing.
      if (!fs.existsSync(videos) || obs.quality !== mine()["SimpleOutput.RecQuality"]) return {};
      obs.recording = true;
      obs.file = `${videos.replace(/\\/g, "/")}/${Date.now()}.mp4`;
      fs.copyFileSync(VIDEO, obs.file);
      obs.size = `${mine().video.baseWidth}x${mine().video.baseHeight}`;
      setTimeout(() => state("OBS_WEBSOCKET_OUTPUT_STARTED"), 100);
      return {};
    },
    PauseRecord: () => { if (obs.halted) return null; obs.halted = true; obs.paused = Date.now(); return {}; },
    ResumeRecord: () => { if (!obs.halted) return null; obs.halted = false; obs.resumed = Date.now(); return {}; },
    StopRecord: () => (obs.recording ? stop() : null),
  };
  const server = http.createServer();
  server.on("upgrade", (req, s) => {
    s.on("error", () => {});
    s.on("close", () => sockets.delete(s));
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const salt = "salt", challenge = "challenge";
    send(s, { op: 0, d: { obsWebSocketVersion: "stub", rpcVersion: 1, authentication: { salt, challenge } } });
    let buf = Buffer.alloc(0);
    s.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 6) {
        const short = buf[1] & 127;
        const at = short === 126 ? 4 : 2;
        const size = short === 126 ? buf.readUInt16BE(2) : short;
        if (buf.length < at + 4 + size) return;
        const text = Buffer.from(buf.subarray(at + 4, at + 4 + size).map((b, i) => b ^ buf[at + (i % 4)]));
        const kind = buf[0] & 15;
        buf = buf.subarray(at + 4 + size);
        if (kind === 8) return s.end();
        const { op, d } = JSON.parse(text);
        if (op === 1) {
          if (d.authentication === sha(sha(PASSWORD + salt) + challenge)) { sockets.add(s); send(s, { op: 2, d: { negotiatedRpcVersion: 1 } }); }
          else s.end(Buffer.from([0x88, 2, 4009 >> 8, 4009 & 255]));
        } else if (op === 8) {
          const moves = d.requests.filter((r) => r.requestType !== "Sleep");
          obs.moves = [...(obs.moves ?? []), moves.map((r) => r.requestData.sceneItemTransform)];
          setTimeout(() => send(s, { op: 9, d: { requestId: d.requestId, results: [] } }), moves.length * 16);
        } else if (op === 6) {
          obs.asked.push(d.requestType);
          const responseData = answers[d.requestType]?.(d.requestData ?? {});
          send(s, { op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: responseData ? { result: true, code: 100 } : { result: false, code: 204 }, responseData } });
        }
      }
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const settings = (more = {}) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, JSON.stringify({ server_enabled: true, server_port: server.address().port, server_password: PASSWORD, ...more }));
  };
  settings();
  return Object.assign(obs, { stop, settings, close: () => { sockets.forEach((s) => s.destroy()); server.close(); fs.rmSync(at, { force: true }); } });
}

/** The open windows of Edge and Chrome, as OBS lists them. */
export const browserWindows = () => execFileSync("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process msedge,chrome -EA 0 | % MainWindowTitle | ? { $_ }; exit 0"]).toString().split(/\r?\n/).filter(Boolean)
  .map((t) => ({ itemName: `[msedge.exe]: ${t}`, itemValue: `${t}:Chrome_WidgetWin_1:msedge.exe`, itemEnabled: true }));
