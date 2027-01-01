// Recording with OBS, for the user and for agents. OctoShell has a scene of its own in OBS,
// brings it to the front to record a window or a page, and puts back what was there. It has a
// profile of its own too: a video as large as what it shows is sharp, and the user's stays as it is.
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { FONTS, LOOK, PLACES, SIZES, plan, toOut, toSource, type Cut, type Effect, type Effects, type Look, type Shot } from "./film";
import { lookAt } from "./frames";
import { makeFilm, Stopped } from "./makeFilm";
import { Obs, WrongPassword } from "./obs";

export type Target = { kind: "window"; id: string; name: string; mouse?: false; /** Only the page, of this many pixels, for a promo. */ promo?: { width: number; height: number } } | { kind: "page"; url: string; width?: number; height?: number } | { kind: "obs" };

/** The agent that records. */
export interface Owner {
  id: string;
  name: string;
  project: string;
  /** The user asked for this test themselves, so the switch for agents does not count. */
  asked?: true;
}

export interface Clip {
  id: string;
  path: string;
  title: string;
  at: number;
  seconds: number;
  /** Null for one the user made. */
  by: Omit<Owner, "id"> | null;
  /** What the agent did in its browser and what came of it, in seconds from the start. */
  steps?: { at: number; text: string }[];
  gaps?: Gap[];
  /** Of a promo, or of one that was cut: what was filmed, and what is laid over it. `path` is the finished video, once it is made. */
  film?: Film;
  /** Null when the file is gone. Not saved. */
  size?: number | null;
}

export interface Film {
  raw: string;
  seconds: number;
  shots: Shot[];
  effects: Effects;
  /** Without one it is as `LOOK`. */
  look?: Look;
  /** Without one it is whole. */
  cut?: Cut;
  /** Not a promo, only cut. */
  plain?: true;
  /** The effects and the look that are in the finished video, as `version` writes them. */
  made?: string;
  /** How far it is with the finished video, from 0 to 1. Not saved. */
  making?: number;
  /** Why it could not be made. Not saved. */
  failed?: string;
}

/** Whether the finished video is as the effects are now. */
export const isMade = (f: Film) => f.made === version(f);
/** The first promos had effects only. */
const version = (f: Film) => JSON.stringify(f.look || f.cut ? { effects: f.effects, look: f.look, cut: f.cut } : f.effects);
/** The effects that are in the finished video. */
export function madeWith(f: Film): Effects {
  const made = JSON.parse(f.made ?? "{}");
  return made.effects ?? made;
}
export const isPromo = (c: Clip) => !!c.film && !c.film.plain;
/** From a moment of what was filmed to the same one in the video as it is now, and back. */
export function timesOf({ film, path }: Clip) {
  if (!film?.made || path === film.raw) return { out: (t: number) => t, source: (t: number) => t, cut: undefined };
  const p = plan(film.shots, madeWith(film), film.seconds);
  const cut: Cut | undefined = JSON.parse(film.made).cut;
  const from = toOut(p, cut?.from ?? 0);
  return { out: (t: number) => toOut(p, t) - from, source: (t: number) => toSource(p, t + from), cut };
}

/** What a video is for. */
export type Kind = "promo" | "debugging" | "yours";
export const kindOf = (c: Clip): Kind => (isPromo(c) ? "promo" : c.by ? "debugging" : "yours");

interface Live {
  title: string;
  target: Target;
  since: number;
  owner: Owner | null;
  steps: { at: number; text: string }[];
  /** When it began. `since` moves on by each pause. */
  begun: number;
  pausedAt?: number;
  gaps: Gap[];
  /** Also while the agent thinks. */
  whole?: boolean;
  /** Of a promo. */
  shots?: Shot[];
}

/** A pause: where it is in the video, in seconds, and how long it was. */
interface Gap {
  at: number;
  ms: number;
}

/** What was changed in OBS, to be put back. */
interface Undo {
  scene?: string;
  profile?: string;
  muted: string[];
}

export interface RecordingState {
  /** `off` is an OBS whose remote control is switched off, `refused` one with another password. */
  link: "looking" | "missing" | "closed" | "off" | "refused" | "on";
  live: Live | null;
  /** On its way to start or to end. */
  busy: boolean;
  clips: Clip[];
  /** Agents get the tools to record. */
  agents: boolean;
  /** Of new promos. */
  look: Look;
}

const SCENE = "OctoShell";
const PROFILE = "OctoShell";
const WINDOW = "OctoShell window";
const PAGE = "OctoShell page";
/** Behind the page: OBS shows one without a background of its own as see-through. */
const PAPER = "OctoShell paper";
/** An agent that forgets to stop. */
const AGENT_LIMIT_MS = 10 * 60_000;
/** What encoders take. */
const [LEAST, MOST] = [160, 4096];
const QUALITY = { high: "HQ", small: "Small" };
const ENCODERS = ["x264", "nvenc", "amd", "qsv", "apple_h264"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Where the finished video of a promo is, or will be. */
const finished = (f: Film) => f.raw.replace(/\.[^.\\/]+$/, "") + (f.plain ? " cut.mp4" : " promo.mp4");

/** The steps of a promo, for an agent. */
const listed = (f: Film) => f.shots.map((s, i) => {
  const e = f.effects[i] ?? {};
  return [`${i + 1}. ${s.text}`, !s.box && "(nothing to point at)", e.zoom !== undefined && `zoom ${e.zoom}`, e.light && "highlighted", e.text && `text ${JSON.stringify(e.text)}`, e.by && "(set by the user)"].filter(Boolean).join(", ");
});

class RecordingStore {
  private state: RecordingState;
  private listeners = new Set<() => void>();
  private obs: Obs | null = null;
  private connecting: Promise<void> | null = null;
  private watchers = 0;
  private undo: Undo = { muted: [] };
  /** One change to OBS at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  private onStarted: (() => void) | null = null;
  private onEnded = new Set<(clip: Clip | null) => void>();
  private holds = new Set<string>();
  private holding: Promise<void> = Promise.resolve();
  private limit: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    const left = loadJSON<{ live: Live | null; undo: Undo }>(KEY.recordingLeft, { live: null, undo: { muted: [] } });
    this.undo = left.undo;
    this.state = { link: "looking", live: left.live, busy: false, clips: loadJSON<Clip[]>(KEY.recordingClips, []), agents: loadJSON<boolean>(KEY.recordingAgents, false), look: { ...LOOK, ...loadJSON<Partial<Look>>(KEY.recordingLook, {}) } };
    if (this.state.agents) void invoke("agents_may_record", { on: true }).catch(() => {});
    // Closed in the middle of one: OBS went on.
    if (left.live) void this.connect();
  }

  getSnapshot = () => this.state;
  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  };
  private set(patch: Partial<RecordingState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }
  private saveLeft() {
    saveJSON(KEY.recordingLeft, { live: this.state.live, undo: this.undo });
  }
  private setClips(clips: Clip[]) {
    this.set({ clips });
    saveJSON(KEY.recordingClips, clips.map(({ size: _, ...c }) => (c.film ? { ...c, film: { ...c.film, making: undefined, failed: undefined } } : c)));
  }

  setAgents(on: boolean) {
    this.set({ agents: on });
    saveJSON(KEY.recordingAgents, on);
    void invoke("agents_may_record", { on }).catch(() => {});
  }

  setLook(look: Look) {
    this.set({ look });
    saveJSON(KEY.recordingLook, look);
  }

  // ---- the link ----

  /** While the workspace is on screen: keep looking for OBS, and leave its scenes as they were. */
  watch(): () => void {
    this.watchers++;
    let over = false;
    void this.sizes();
    void (async () => {
      while (!over) {
        if (!this.obs) await this.connect();
        await sleep(2000);
      }
    })();
    return () => {
      over = true;
      if (!--this.watchers) void this.alone(async () => { if (!this.state.live) await this.putBack(); }).catch(() => {});
    };
  }

  private connect(): Promise<void> {
    return (this.connecting ??= (async () => {
      const setup = await invoke<{ installed: boolean; enabled: boolean; port: number | null; password: string | null }>("obs_setup");
      try {
        if (!setup.port) throw new Error("OBS has no settings to connect with");
        const obs = await Obs.connect(setup.port, setup.password, { event: (t, d) => this.event(t, d), closed: () => this.lost() });
        this.obs = obs;
        const { outputActive } = await obs.ask("GetRecordStatus");
        if (!outputActive) {
          if (this.state.live) this.set({ live: null });
          await this.putBack();
        }
        this.set({ link: "on" });
        // Its agent ended with the app, and nobody else would stop it.
        if (this.state.live?.owner) void this.stop().catch(() => {});
      } catch (e) {
        this.obs = null;
        this.set({ link: !setup.installed ? "missing" : e instanceof WrongPassword ? "refused" : setup.enabled ? "closed" : "off" });
      }
    })().finally(() => { this.connecting = null; }));
  }

  private lost() {
    this.obs = null;
    this.set({ link: "closed", live: null });
    this.end(null);
    this.saveLeft();
  }

  /** For an agent, that can't open OBS by itself. */
  private async reach(): Promise<void> {
    if (!this.obs) await this.connect();
    if (this.state.link === "closed") {
      await this.open();
      for (let i = 0; i < 20 && !this.obs; i++) {
        await sleep(1000);
        await this.connect();
      }
    }
    if (this.state.link === "missing") throw new Error("OBS is not installed. Tell the user.");
    if (this.state.link === "off") throw new Error("OBS does not let other programs in. Tell the user to open the Media workspace of OctoShell, which says what to switch on.");
    if (this.state.link === "refused") throw new Error("OBS did not take the password. Tell the user to restart OBS.");
    if (!this.obs) throw new Error("OBS did not open. Tell the user.");
  }

  open(): Promise<void> {
    return invoke("obs_open");
  }

  private ask(type: string, data?: Record<string, unknown>) {
    if (!this.obs) throw new Error("OBS is not connected");
    return this.obs.ask(type, data);
  }

  private alone<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.then(work, work);
    this.turn = next.catch(() => {});
    return next;
  }

  // ---- what is recorded ----

  private async profile(): Promise<string> {
    return (await this.ask("GetProfileList")).currentProfileName;
  }

  /** OBS answers before it has changed, and what is set meanwhile goes to the profile it had. */
  private async toProfile(profileName: string, how: "SetCurrentProfile" | "CreateProfile" = "SetCurrentProfile"): Promise<void> {
    await this.ask(how, { profileName });
    for (let i = 0; i < 50; i++) {
      if ((await this.profile()) === profileName) return;
      await sleep(100);
    }
    throw new Error(`OBS did not change to its profile ${profileName}`);
  }

  private async parameter(parameterCategory: string, parameterName: string): Promise<string | null> {
    return (await this.ask("GetProfileParameter", { parameterCategory, parameterName })).parameterValue;
  }

  private async setParameter(parameterCategory: string, parameterName: string, parameterValue: string): Promise<void> {
    if ((await this.profile()) !== PROFILE) throw new Error("OBS changed its profile meanwhile");
    await this.ask("SetProfileParameter", { parameterCategory, parameterName, parameterValue });
  }

  /** Into our profile, made the first time. False when OBS can't change now: it records with the user's then. */
  private async enter(): Promise<boolean> {
    const { currentProfileName: theirs, profiles } = await this.ask("GetProfileList");
    if (theirs === PROFILE) return true;
    const { outputActive } = await this.ask("GetReplayBufferStatus").catch(() => ({ outputActive: false }));
    // With another sound than a new profile has, OBS asks its user to restart it.
    if (outputActive || (await this.parameter("Audio", "SampleRate")) !== "48000" || (await this.parameter("Audio", "ChannelSetup")) !== "Stereo") return false;
    const { recordDirectory } = await this.ask("GetRecordDirectory");
    this.undo.profile = theirs;
    this.saveLeft();
    if (!profiles.includes(PROFILE)) {
      await this.toProfile(PROFILE, "CreateProfile");
      await this.setParameter("SimpleOutput", "RecQuality", QUALITY.high);
      // OBS takes the quality when it comes into a profile, and doesn't record until then.
      await this.toProfile(theirs);
    }
    await this.toProfile(PROFILE);
    await this.ask("SetRecordDirectory", { recordDirectory });
    return true;
  }

  /** Make the picture of OBS as large as this. */
  private async resize(width: number, height: number, fps: number): Promise<void> {
    const shrink = Math.min(1, MOST / Math.max(width, height));
    // Encoders want it even.
    const [w, h] = [width, height].map((n) => Math.max(LEAST, 2 * Math.floor((n * shrink) / 2)));
    const now = await this.ask("GetVideoSettings");
    if (now.baseWidth === w && now.baseHeight === h && now.outputWidth === w && now.outputHeight === h && now.fpsNumerator === fps && now.fpsDenominator === 1) return;
    if ((await this.profile()) !== PROFILE) throw new Error("OBS changed its profile meanwhile");
    await this.ask("SetVideoSettings", { baseWidth: w, baseHeight: h, outputWidth: w, outputHeight: h, fpsNumerator: fps, fpsDenominator: 1 });
  }

  /** Smaller when it doesn't fit, never larger: that blurs. OBS scales its sources when the size
   *  of its picture changes, so that has to be said too. */
  private async fit(sceneItemId: number): Promise<void> {
    const { baseWidth, baseHeight } = await this.ask("GetVideoSettings");
    await this.ask("SetSceneItemTransform", {
      sceneName: SCENE,
      sceneItemId,
      sceneItemTransform: { cropLeft: 0, cropTop: 0, cropRight: 0, cropBottom: 0, scaleX: 1, scaleY: 1, boundsType: "OBS_BOUNDS_MAX_ONLY", boundsAlignment: 0, boundsWidth: baseWidth, boundsHeight: baseHeight, positionX: 0, positionY: 0, alignment: 5 },
    });
  }

  /** How large the window is, once OBS has it. */
  private async measure(sceneItemId: number): Promise<{ width: number; height: number } | null> {
    let before = "";
    for (let i = 0; i < 15; i++) {
      await sleep(200);
      const { sourceWidth: width, sourceHeight: height } = (await this.ask("GetSceneItemTransform", { sceneName: SCENE, sceneItemId })).sceneItemTransform;
      const now = `${width}x${height}`;
      // At first it may be the size of the window before.
      if (width > 0 && height > 0 && now === before && i > 1) return { width, height };
      before = now;
    }
    return null;
  }

  /** Our scene, with this in it. Made again when the user removed it or changed collection. */
  private async build(): Promise<void> {
    const { scenes } = await this.ask("GetSceneList");
    if (!scenes.some((s: { sceneName: string }) => s.sceneName === SCENE)) await this.ask("CreateScene", { sceneName: SCENE });
    const { inputs } = await this.ask("GetInputList");
    const { sceneItems } = await this.ask("GetSceneItemList", { sceneName: SCENE });
    const { baseWidth, baseHeight } = await this.ask("GetVideoSettings");
    const { inputKinds } = await this.ask("GetInputKindList");
    // A kind that OBS has changed is only known with its version, as in color_source_v3.
    const newest = (kind: string) => (inputKinds as string[]).filter((k) => k.replace(/_v\d+$/, "") === kind).sort().pop();
    for (const [inputName, kind, inputSettings] of [
      [PAPER, "color_source", { color: 0xffffffff, width: baseWidth, height: baseHeight }],
      // The title has to match: another window of the same program is not what was chosen.
      [WINDOW, "window_capture", { method: 2, priority: 1, cursor: true, client_area: true }],
      [PAGE, "browser_source", { width: baseWidth, height: baseHeight, fps: 60, shutdown: true }],
    ] as const) {
      if (sceneItems.some((i: { sourceName: string }) => i.sourceName === inputName)) continue;
      const inputKind = newest(kind);
      if (!inputKind) continue;
      inputs.some((i: { inputName: string }) => i.inputName === inputName)
        ? await this.ask("CreateSceneItem", { sceneName: SCENE, sourceName: inputName })
        : await this.ask("CreateInput", { sceneName: SCENE, inputName, inputKind, inputSettings, sceneItemEnabled: false });
      if (inputName !== PAPER) continue;
      const { sceneItemId } = await this.ask("GetSceneItemId", { sceneName: SCENE, sourceName: PAPER });
      await this.ask("SetSceneItemIndex", { sceneName: SCENE, sceneItemId, sceneItemIndex: 0 });
    }
  }

  /** The open windows, as OBS names them. */
  windows(): Promise<{ id: string; name: string }[]> {
    return this.alone(async () => {
      await this.build();
      const { propertyItems } = await this.ask("GetInputPropertiesListPropertyItems", { inputName: WINDOW, propertyName: "window" }).catch(() => {
        throw new Error("This OBS can't record a window from here");
      });
      return propertyItems
        .filter((w: { itemValue: string; itemEnabled: boolean }) => w.itemValue && w.itemEnabled)
        .map((w: { itemName: string; itemValue: string }) => ({ id: w.itemValue, name: w.itemName.replace(/^\[(.+?)\]: (.*)$/, "$2 ($1)") }));
    });
  }

  /** Bring it to the front in OBS: a source that is not there has no picture. */
  show(target: Target): Promise<void> {
    return this.alone(() => (this.state.live ? Promise.resolve() : this.front(target)));
  }

  private async front(target: Target, fps = 60): Promise<void> {
    if (target.kind === "obs") return this.putBack();
    for (const [ask, what] of [["GetStreamStatus", "streaming"], ["GetVirtualCamStatus", "running its virtual camera"]] as const) {
      // Without a virtual camera installed, the question is an error.
      const { outputActive } = await this.ask(ask).catch(() => ({ outputActive: false }));
      if (outputActive) throw new Error(`OBS is ${what}, and changing its scene would show there. Record the scene it has now, or end that first.`);
    }
    const sized = await this.enter();
    await this.build();
    const page = target.kind === "page" && sized ? { width: target.width ?? 1920, height: target.height ?? 1080 } : {};
    const [name, other, inputSettings] = target.kind === "window" ? [WINDOW, PAGE, { window: target.id, cursor: target.mouse ?? true }] : [PAGE, WINDOW, { url: target.url, ...page, css: "" }];
    await this.ask("SetInputSettings", { inputName: name, inputSettings });
    // Its own css takes the background, the margins and the scrolling of a page away.
    // With the address it had, OBS keeps the page as it was before the last change to it.
    if (name === PAGE) await this.ask("PressInputPropertiesButton", { inputName: PAGE, propertyName: "refreshnocache" });
    for (const sourceName of [other, PAPER, name]) {
      const item = await this.ask("GetSceneItemId", { sceneName: SCENE, sourceName }).catch(() => null);
      if (item) await this.ask("SetSceneItemEnabled", { sceneName: SCENE, sceneItemId: item.sceneItemId, sceneItemEnabled: sourceName === name || (sourceName === PAPER && name === PAGE) });
    }
    const { currentProgramSceneName } = await this.ask("GetSceneList");
    if (currentProgramSceneName !== SCENE) {
      this.undo.scene = currentProgramSceneName;
      this.saveLeft();
      await this.ask("SetCurrentProgramScene", { sceneName: SCENE });
    }
    const { sceneItemId } = await this.ask("GetSceneItemId", { sceneName: SCENE, sourceName: name });
    if (sized) {
      const size = target.kind === "page" ? { width: target.width ?? 1920, height: target.height ?? 1080 } : await this.measure(sceneItemId);
      const promo = target.kind === "window" ? target.promo : undefined;
      if (size && promo) {
        const [w, h] = [Math.min(size.width, Math.round(promo.width)), Math.min(size.height, Math.round(promo.height))];
        await this.resize(w, h, fps);
        const { baseWidth, baseHeight } = await this.ask("GetVideoSettings");
        const scale = Math.max(baseWidth / w, baseHeight / h);
        // All of it, as large as it is on the screen: film.ts goes closer later.
        await this.ask("SetSceneItemTransform", {
          sceneName: SCENE,
          sceneItemId,
          sceneItemTransform: { boundsType: "OBS_BOUNDS_NONE", alignment: 5, cropLeft: 0, cropTop: 0, cropRight: Math.round(size.width - w), cropBottom: Math.round(size.height - h), scaleX: scale, scaleY: scale, positionX: 0, positionY: 0 },
        });
        return;
      }
      if (size) await this.resize(size.width, size.height, fps);
    }
    await this.fit(sceneItemId);
    if (name !== PAGE) return;
    const paper = await this.ask("GetSceneItemId", { sceneName: SCENE, sourceName: PAPER }).catch(() => null);
    if (!paper) return;
    const { baseWidth: width, baseHeight: height } = await this.ask("GetVideoSettings");
    await this.ask("SetInputSettings", { inputName: PAPER, inputSettings: { width, height } });
    await this.fit(paper.sceneItemId);
  }

  private async putBack(): Promise<void> {
    const { scene, profile, muted } = this.undo;
    if (!this.obs || (!scene && !profile && !muted.length)) return;
    this.undo = { muted: [] };
    for (const inputName of muted) await this.ask("SetInputMute", { inputName, inputMuted: false }).catch(() => {});
    if (scene) {
      const { currentProgramSceneName } = await this.ask("GetSceneList");
      // The user went to another scene meanwhile.
      if (currentProgramSceneName === SCENE) await this.ask("SetCurrentProgramScene", { sceneName: scene }).catch(() => {});
    }
    if (profile && (await this.profile()) === PROFILE) await this.toProfile(profile).catch(() => {});
    this.saveLeft();
  }

  /** What OBS shows now, as a `data:` URL. */
  async picture(imageWidth: number): Promise<string> {
    const { currentProgramSceneName } = await this.ask("GetSceneList");
    return (await this.ask("GetSourceScreenshot", { sourceName: currentProgramSceneName, imageFormat: "jpg", imageWidth })).imageData;
  }

  // ---- recording ----

  start(title: string, target: Target, { owner = null, sound = false, fps, whole }: { owner?: Owner | null; sound?: boolean; fps?: number; whole?: boolean } = {}): Promise<void> {
    return this.alone(async () => {
      const { live } = this.state;
      if (live) throw new Error(`Already recording "${live.title}"${live.owner ? ` for ${live.owner.project}` : ""}`);
      this.set({ busy: true });
      try {
        if ((await this.ask("GetRecordStatus")).outputActive) throw new Error("OBS is recording something else");
        await this.front(target, fps);
        if (!sound && target.kind !== "obs") {
          for (const inputName of Object.values(await this.ask("GetSpecialInputs"))) {
            if (!inputName || (await this.ask("GetInputMute", { inputName })).inputMuted) continue;
            this.undo.muted.push(inputName as string);
            this.saveLeft();
            await this.ask("SetInputMute", { inputName, inputMuted: true });
          }
        }
        await invoke("record_folder", { path: (await this.ask("GetRecordDirectory")).recordDirectory });
        // The window's first picture, or the page to load.
        await sleep(target.kind === "page" ? 2000 : 800);
        const started = new Promise<void>((ok, no) => {
          this.onStarted = ok;
          setTimeout(() => no(new Error("OBS did not start to record. Try it in OBS: it says why there")), 8000);
        });
        await this.ask("StartRecord");
        await started;
        this.set({ live: { title, target, since: Date.now(), begun: Date.now(), gaps: [], owner, steps: [], whole, ...(target.kind === "window" && target.promo ? { shots: [] } : {}) } });
        this.saveLeft();
        if (owner) this.limit = setTimeout(() => void this.stop().catch(() => {}), AGENT_LIMIT_MS);
      } catch (e) {
        await this.putBack().catch(() => {});
        throw e;
      } finally {
        this.onStarted = null;
        this.set({ busy: false });
      }
    });
  }

  /** Resolves with the video, once OBS has written it. */
  stop(): Promise<Clip> {
    return this.alone(async () => {
      if (!this.state.live) throw new Error("Nothing is being recorded");
      this.set({ busy: true });
      try {
        const ended = new Promise<Clip | null>((ok) => {
          this.onEnded.add(ok);
          setTimeout(() => ok(null), 30_000);
        });
        await this.ask("StopRecord");
        const clip = await ended;
        if (!clip) throw new Error("OBS did not finish the video");
        await this.putBack().catch(() => {});
        return clip;
      } finally {
        this.set({ busy: false });
      }
    });
  }

  private event(type: string, data: Record<string, unknown>) {
    if (type !== "RecordStateChanged") return;
    if (data.outputState === "OBS_WEBSOCKET_OUTPUT_STARTED") this.onStarted?.();
    // Also when the user stopped it in OBS.
    if (data.outputState !== "OBS_WEBSOCKET_OUTPUT_STOPPED") return;
    const { live } = this.state;
    if (!live) return;
    const path = String(data.outputPath);
    const clip: Clip = {
      id: crypto.randomUUID(),
      path,
      ...(live.shots?.length ? { film: { raw: path, seconds: ((live.pausedAt ?? Date.now()) - live.since) / 1000, shots: live.shots, effects: {}, look: this.state.look } } : {}),
      title: live.title,
      at: live.begun ?? live.since,
      seconds: Math.round(((live.pausedAt ?? Date.now()) - live.since) / 1000),
      ...(live.steps?.length ? { steps: live.steps } : {}),
      ...(live.gaps?.length ? { gaps: live.gaps } : {}),
      by: live.owner && { name: live.owner.name, project: live.owner.project },
    };
    this.holds.clear();
    this.set({ live: null });
    this.setClips([clip, ...this.state.clips]);
    this.saveLeft();
    this.end(clip);
    void this.sizes().then(() => { if (clip.film) void this.make(clip.id); });
    if (!this.state.busy) void this.alone(() => this.putBack()).catch(() => {});
  }

  private end(clip: Clip | null) {
    clearTimeout(this.limit);
    this.onEnded.forEach((tell) => tell(clip));
    this.onEnded.clear();
  }

  /** How OBS records in our profile. Nothing given only asks. */
  settings(change: { quality?: keyof typeof QUALITY; bitrate?: number; encoder?: string; cursor?: boolean }): Promise<Record<string, unknown>> {
    return this.alone(async () => {
      if (this.state.live) throw new Error("Something is being recorded. Try again when it ends");
      const { profile, scene } = this.undo;
      try {
        if (!(await this.enter())) throw new Error("OBS can't change its profile now: its replay buffer runs, or its sound is not 48 kHz stereo. It records with the user's own settings");
        await this.build();
        if (change.bitrate) {
          await this.setParameter("SimpleOutput", "RecQuality", "Stream");
          await this.setParameter("SimpleOutput", "VBitrate", String(change.bitrate));
        } else if (change.quality) await this.setParameter("SimpleOutput", "RecQuality", QUALITY[change.quality]);
        for (const name of change.encoder ? ["RecEncoder", "StreamEncoder"] : []) await this.setParameter("SimpleOutput", name, change.encoder!);
        if (change.cursor !== undefined) await this.ask("SetInputSettings", { inputName: WINDOW, inputSettings: { cursor: change.cursor } }).catch(() => {});
        const quality = await this.parameter("SimpleOutput", "RecQuality");
        const { inputSettings } = await this.ask("GetInputSettings", { inputName: WINDOW }).catch(() => ({ inputSettings: {} }));
        return {
          ...(quality === "Stream" ? { bitrate: Number(await this.parameter("SimpleOutput", "VBitrate")) } : { quality: quality === QUALITY.small ? "small" : "high" }),
          encoder: await this.parameter("SimpleOutput", "RecEncoder"),
          cursor: inputSettings.cursor ?? true,
          folder: (await this.ask("GetRecordDirectory")).recordDirectory,
        };
      } finally {
        // It takes them when it comes in again. With our scene on screen that is at once.
        const theirs = this.undo.profile;
        if (theirs && (profile || scene)) {
          await this.toProfile(theirs).catch(() => {});
          await this.toProfile(PROFILE).catch(() => {});
        } else await this.putBack().catch(() => {});
      }
    });
  }

  /** Not a frame while one of these goes on: the user signs in, or the agent thinks. */
  hold(id: string, why: "signIn" | "thinking"): Promise<void> {
    if (!id || this.state.live?.owner?.id !== id) return Promise.resolve();
    this.holds.add(why);
    return this.settleHolds();
  }
  release(why: "signIn" | "thinking"): Promise<void> {
    return this.holds.delete(why) ? this.settleHolds() : this.holding;
  }
  private settleHolds(): Promise<void> {
    this.holding = this.holding.then(async () => {
      const { live } = this.state;
      if (!live || this.holds.size > 0 === !!live.pausedAt) return;
      try {
        await this.ask(live.pausedAt ? "ResumeRecord" : "PauseRecord");
      } catch {
        const secret = this.holds.has("signIn");
        this.holds.clear();
        // Rather no video than one with that in it.
        if (secret || live.pausedAt) void this.stop().catch(() => {});
        return;
      }
      const now = Date.now();
      const { live: still } = this.state;
      if (!still) return;
      if (!still.pausedAt) return this.set({ live: { ...still, pausedAt: now } });
      // The video knows nothing of that time.
      const away = now - still.pausedAt;
      this.set({ live: { ...still, pausedAt: undefined, since: still.since + away, gaps: [...(still.gaps ?? []), { at: (still.pausedAt - still.since) / 1000, ms: away }] } });
    });
    return this.holding;
  }
  /** Whether what this agent does in its browser is filmed, without the time it thinks. */
  skipsThinking(id: string): boolean {
    const { live } = this.state;
    return !!live && live.owner?.id === id && live.target.kind === "window" && live.target.mouse === false && !live.whole;
  }

  /** Something that an agent did in its browser, or that happened there. */
  note(id: string, text: string): void {
    const { live } = this.state;
    const at = this.now(id);
    if (at === undefined || !live || live.steps.length >= 300) return;
    live.steps.push({ at, text });
  }
  /** One step of a promo. */
  shot(id: string, shot: Shot): void {
    const { live } = this.state;
    if (live?.owner?.id === id) live.shots?.push(shot);
  }
  /** Where the video of this agent is now, in seconds. */
  now(id: string): number | undefined {
    const { live } = this.state;
    return live?.owner?.id === id ? Math.round((live.pausedAt ?? Date.now()) - live.since) / 1000 : undefined;
  }

  // ---- the videos ----

  private async sizes(): Promise<void> {
    const { clips } = this.state;
    const sizes = await invoke<(number | null)[]>("clip_sizes", { paths: [...clips.map((c) => c.path), ...clips.flatMap((c) => (c.film ? [c.film.raw] : []))] }).catch(() => null);
    if (!sizes) return;
    const size = new Map(clips.map((c, i) => [c.id, sizes[i]]));
    this.set({ clips: this.state.clips.map((c) => (size.has(c.id) ? { ...c, size: size.get(c.id) } : c)) });
  }

  rename(id: string, title: string): void {
    const name = title.replace(/\s+/g, " ").trim().slice(0, 120);
    if (name) this.setClips(this.state.clips.map((c) => (c.id === id ? { ...c, title: name } : c)));
  }

  async remove(clip: Clip): Promise<void> {
    this.wanted.delete(clip.id);
    await invoke("clip_delete", { path: clip.path });
    if (clip.film && clip.film.raw !== clip.path) await invoke("clip_delete", { path: clip.film.raw });
    this.setClips(this.state.clips.filter((c) => c.id !== clip.id));
  }

  // ---- promos ----

  /** Which effects each is to be made with. Newer ones stop the older. */
  private wanted = new Map<string, string>();
  private making: Promise<void> = Promise.resolve();
  private film(id: string, patch: Partial<Film>, more: Partial<Clip> = {}) {
    const clips = this.state.clips.map((c) => (c.id === id && c.film ? { ...c, ...more, film: { ...c.film, ...patch } } : c));
    // How far it is changes often, and is not kept.
    if (Object.keys(patch).length === 1 && patch.making) this.set({ clips });
    else this.setClips(clips);
  }

  /** Write the finished video, with the effects as they are now. Resolves also when it could not. */
  make(id: string): Promise<void> {
    const film = this.state.clips.find((c) => c.id === id)?.film;
    if (!film) return Promise.resolve();
    const want = version(film);
    if (this.wanted.get(id) === want) return this.making;
    this.wanted.set(id, want);
    this.film(id, { making: 0.001, failed: undefined });
    return (this.making = this.making.then(async () => {
      const over = () => this.wanted.get(id) !== want;
      try {
        if (over()) return;
        if (film.plain && !film.cut) {
          // Whole again, which is what was filmed.
          await invoke("clip_delete", { path: finished(film) });
          this.setClips(this.state.clips.map((c) => (c.id === id ? { ...c, path: film.raw, seconds: Math.max(1, Math.round(film.seconds)), film: undefined } : c)));
          await this.sizes();
          return;
        }
        const seconds = await makeFilm(film, (making) => { if (!over()) this.film(id, { making }); }, over);
        if (over()) return;
        this.film(id, { made: want, making: undefined }, { path: finished(film), seconds: Math.max(1, Math.round(seconds)) });
        await this.sizes();
      } catch (e) {
        if (!(e instanceof Stopped) && !over()) this.film(id, { making: undefined, failed: words(e) });
      } finally {
        if (!over()) this.wanted.delete(id);
      }
    }));
  }

  /** Change what is laid over one shot. The finished video stays as it is until `make`. */
  setEffect(id: string, shot: number, effect: Effect | null): void {
    const film = this.state.clips.find((c) => c.id === id)?.film;
    if (!film) return;
    const effects = { ...film.effects };
    if (effect) effects[shot] = effect;
    else delete effects[shot];
    this.film(id, { effects });
  }
  /** How the words and highlights of this one look. */
  setFilmLook(id: string, look: Look): void {
    this.film(id, { look });
  }

  /** Which part of it stays, none for all of it. `seconds` is how long what was filmed is. */
  setCut(id: string, cut: Cut | undefined, seconds: number): void {
    const clip = this.state.clips.find((c) => c.id === id);
    if (!clip) return;
    if (clip.film) {
      if (clip.film.plain && !cut && !clip.film.made && !clip.film.making) this.setClips(this.state.clips.map((c) => (c.id === id ? { ...c, film: undefined } : c)));
      else this.film(id, { cut });
    } else if (cut) this.setClips(this.state.clips.map((c) => (c.id === id ? { ...c, film: { raw: c.path, seconds, shots: [], effects: {}, plain: true, cut } } : c)));
  }

  // ---- agents ----

  private findClip(path: string, owner: Owner, promo = false): Clip {
    const same = (p: string) => p.replace(/\\/g, "/") === path;
    const clip = this.state.clips.find((c) => (path ? same(c.path) || (!!c.film && (same(c.film.raw) || same(finished(c.film)))) : c.by?.project === owner.project && (!promo || isPromo(c))));
    if (!clip) throw new Error(path ? "that is not a video of OctoShell's Media workspace" : `this project has no ${promo ? "promo" : "recording"} yet`);
    return clip;
  }

  /** The clip, once its finished video is there. */
  private async finish(clip: Clip): Promise<Clip> {
    const now = () => this.state.clips.find((c) => c.id === clip.id) ?? clip;
    for (const end = Date.now() + 30_000; now().film?.making; await sleep(200)) if (Date.now() > end) throw new Error("the finished video is still being made. Call it again");
    if (now().film?.failed) throw new Error(`the finished video could not be made: ${now().film!.failed}. What was filmed is in ${clip.film!.raw}`);
    return now();
  }

  private readLook(want: Record<string, unknown>, now: Look): Look {
    const look = { ...now };
    const { place, font, size, resolution } = want;
    if (place === "near") look.at = null;
    else if (typeof place === "string") {
      if (!(place in PLACES)) throw new Error(`place is near or one of ${Object.keys(PLACES).join(", ")}`);
      look.at = PLACES[place as keyof typeof PLACES];
    }
    if (font !== undefined) {
      if (!FONTS.includes(font as string)) throw new Error(`font is one of ${FONTS.join(", ")}`);
      look.font = font as string;
    }
    if (typeof size === "number" && isFinite(size)) look.size = Math.round(Math.min(90, Math.max(20, size)));
    for (const [name, key] of [["text_color", "text"], ["back_color", "back"], ["highlight_color", "light"]] as const) {
      if (want[name] === undefined) continue;
      if (!/^#[0-9a-f]{6}$/i.test(String(want[name]))) throw new Error(`${name} is a colour such as #7c5cff`);
      look[key] = String(want[name]).toLowerCase();
    }
    if (resolution !== undefined) {
      const found = SIZES.find(([, name]) => name === resolution);
      if (!found) throw new Error(`resolution is one of ${SIZES.map(([, name]) => name).join(", ")}`);
      look.most = found[0];
    }
    return look;
  }

  /** What an agent wants to be laid over its promo. */
  private effects(args: Record<string, unknown>, owner: Owner): Record<string, unknown> {
    const clip = this.findClip(typeof args.path === "string" ? args.path.trim().replace(/\\/g, "/") : "", owner, true);
    if (!clip.film || clip.film.plain) throw new Error("that video is not a promo: only what was recorded with promo: true has steps to change");
    const { shots, effects } = clip.film;
    const next = { ...effects };
    const kept: string[] = [];
    for (const s of (Array.isArray(args.steps) ? args.steps : []) as Record<string, unknown>[]) {
      const i = Number(s?.step) - 1;
      if (!shots[i]) throw new Error(`there is no step ${s?.step}. There are ${shots.length}`);
      if (!shots[i].box) throw new Error(`step ${i + 1} has no place on the page that can be shown`);
      if (next[i]?.by === "user" && args.user_asked !== true) {
        kept.push(`step ${i + 1} is as the user set it, and stays`);
        continue;
      }
      const e: Effect = { ...next[i] };
      if (s.zoom === null) delete e.zoom;
      else if (typeof s.zoom === "number" && isFinite(s.zoom)) e.zoom = Math.min(2.5, Math.max(1, s.zoom));
      if (s.highlight === true) e.light = true;
      else if (s.highlight === false) delete e.light;
      if (typeof s.text === "string") {
        const text = s.text.replace(/\s+/g, " ").trim();
        if (text.length > 90) throw new Error(`the text of step ${i + 1} is too long: at most 90 letters`);
        if (text) e.text = text;
        else delete e.text;
      }
      next[i] = e;
    }
    let look = clip.film.look ?? LOOK;
    if (args.look && typeof args.look === "object") {
      if (args.user_asked !== true) kept.push("the look is the user's choice, and stays");
      else look = this.readLook(args.look as Record<string, unknown>, look);
    }
    const film = { ...clip.film, effects: next, ...(clip.film.look || look !== LOOK ? { look } : {}) };
    this.film(clip.id, { effects: next, look: film.look });
    if (!isMade(film)) void this.make(clip.id);
    return { ok: true, path: finished(film), steps: listed(film), look: { place: Object.entries(PLACES).find(([, p]) => p.x === look.at?.x && p.y === look.at?.y)?.[0] ?? look.at ?? "near", font: look.font, size: look.size, text_color: look.text, back_color: look.back, highlight_color: look.light, resolution: SIZES.find(([n]) => n === look.most)?.[1] }, ...(kept.length ? { kept } : {}), note: "The finished video is being made again. Look at it with recording_frames." };
  }

  /** Carry out one request of an agent's recording tools. */
  async answer(op: string, args: Record<string, unknown>, owner: Owner, titled = "", promo?: { width: number; height: number }): Promise<Record<string, unknown>> {
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const mine = this.state.live?.owner?.id === owner.id;
    const number = (v: unknown, least: number, most: number) => (typeof v === "number" && isFinite(v) ? Math.min(most, Math.max(least, v)) : undefined);
    /** A file, as an agent opens pictures by path. */
    const look = async () => invoke<string>("save_dropped_file", { name: "recording.jpg", data: (await this.picture(1280)).split(",")[1] });
    try {
      if (!this.state.agents && !owner.asked) throw new Error("The user does not let agents record. It is a switch in OctoShell's Media workspace.");
      if (op === "rec_stop") {
        if (!mine) throw new Error("You are not recording");
        const promo = !!this.state.live?.shots?.length;
        if (promo) {
          // Whoever watches sees how it ended.
          await this.release("thinking");
          await sleep(1700);
        }
        const { path, seconds, film } = await this.stop();
        if (!film) return { ok: true, path, seconds };
        return { ok: true, path: finished(film), seconds, steps: listed(film), note: "The finished video is being made from what was filmed, and recording_frames waits for it. With promo_effects you can highlight up to four of these steps and write a few words next to them, without filming again." };
      }
      if (op === "rec_frames") {
        const path = text(args.path).replace(/\\/g, "/");
        const clip = await this.finish(this.findClip(path, owner));
        await this.sizes();
        const every = number(args.every_ms, 1, 3_600_000);
        const [from, to] = [number(args.from, 0, 1e6), number(args.to, 0, 1e6)];
        const { out, source, cut } = timesOf(clip);
        const steps = clip.steps?.filter((s) => !cut || (s.at >= cut.from && s.at <= cut.to)).map((s) => ({ ...s, at: Math.round(out(s.at) * 1000) / 1000 })).filter((s) => s.at >= (from ?? 0) - 0.5 && s.at <= (to ?? Infinity));
        return { ok: true, video: clip.path, ...(steps?.length ? { did: steps.slice(0, 100).map((s) => `${s.at} ${s.text}`) } : {}), ...(await lookAt(clip.path, (at) => { const t = source(at); return clip.at + t * 1000 + (clip.gaps ?? []).reduce((sum, g) => sum + (g.at < t ? g.ms : 0), 0); }, { from, to, every })) };
      }
      if (op === "rec_effects") return this.effects(args, owner);
      if (op === "rec_picture") {
        if (!mine) throw new Error("You are not recording");
        return { ok: true, picture: await look() };
      }
      await this.reach();
      if (op === "rec_windows") return { ok: true, windows: await this.windows() };
      if (op === "rec_settings") {
        const { quality, encoder, cursor } = args;
        if (quality !== undefined && !Object.keys(QUALITY).includes(quality as string)) throw new Error("quality is high or small");
        if (encoder !== undefined && !ENCODERS.includes(encoder as string)) throw new Error(`encoder is one of ${ENCODERS.join(", ")}`);
        return { ok: true, ...(await this.settings({ quality, encoder, bitrate: number(args.bitrate, 500, 200_000), cursor: typeof cursor === "boolean" ? cursor : undefined } as Parameters<RecordingStore["settings"]>[0])) };
      }
      if (op !== "rec_start") throw new Error(`unknown request ${op}`);
      const title = text(args.title);
      if (!title) throw new Error("title is required");
      const url = text(args.url);
      if (url && !/^https?:\/\//i.test(url)) throw new Error("url must start with http:// or https://");
      let chosen = (text(args.window) && (await this.windows()).find((w) => w.id === args.window)) || undefined;
      // The window of its browser, which has this title for a moment.
      for (let i = 0; titled && !chosen && i < 15; i++) {
        await sleep(200);
        chosen = (await this.windows()).find((w) => w.id.startsWith(titled));
        if (chosen) chosen = { ...chosen, name: "Browser" };
      }
      if (titled && !chosen) throw new Error("the browser's window was not found");
      if (!url && !chosen) throw new Error("give a url, or the id of a window that is open now, from recordable_windows");
      await this.start(title, chosen ? { kind: "window", ...chosen, ...(titled ? { mouse: false as const, promo } : {}) } : { kind: "page", url, width: number(args.width, LEAST, MOST), height: number(args.height, LEAST, MOST) }, { owner, fps: Math.round(number(args.fps, 1, 120) ?? 60), whole: args.waits === true });
      return { ok: true, recording: true, picture: await look().catch(() => null), note: "It is recording. Call stop_recording when you have shown it. It stops by itself after 10 minutes." };
    } catch (e) {
      return { ok: false, error: words(e) };
    }
  }

  /** An agent's turn ended, and it can't stop its recording any more. */
  turnEnded(id: string): void {
    if (this.state.live?.owner?.id === id) void this.stop().catch(() => {});
  }
}

export const recordingStore = new RecordingStore();
export const useRecording = () => useSyncExternalStore(recordingStore.subscribe, recordingStore.getSnapshot);
