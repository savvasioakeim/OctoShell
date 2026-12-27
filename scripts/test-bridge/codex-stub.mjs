// A stand-in for codex-acp, so a scenario can run Codex turns without an account. It
// answers as version 2.18.0 does. A turn says "turn N: <last line>", where N counts the
// turns of this conversation, and then "read: <text>" for each message it was given.
//
// Marks in the prompt: `[wait 3000]` works that long, `[ask]` asks for approval first,
// `[deaf]` does not hear a cancel, `[refuse]` takes no message while it works.
import readline from "node:readline";

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const say = (text) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
let turns = 0;
let turn = null;

const end = (stopReason) => {
  const { id, timer } = turn;
  clearTimeout(timer);
  turn = null;
  send({ id, result: { stopReason } });
};

const on = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: {}, _meta: { steering: { supported: true } } }),
  "session/new": () => ({ sessionId: "s" }),
  "session/set_config_option": () => ({ configOptions: [] }),
  "session/prompt": ({ prompt }, id) => {
    const text = prompt[0].text.trim().split("\n").at(-1);
    turn = { id, text };
    say(`turn ${++turns}: ${text}`);
    if (text.includes("[ask]"))
      send({ id: "ask", method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t", title: "rm things" }, options: [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "n", name: "No", kind: "reject_once" }] } });
    else turn.timer = setTimeout(() => end("end_turn"), Number(/\[wait (\d+)\]/.exec(text)?.[1] ?? 50));
  },
  "session/cancel": () => {
    if (!turn || turn.text.includes("[deaf]")) return;
    // The real one waits for what it asked, too.
    if (turn.text.includes("[ask]") && !turn.answered) turn.cancelled = true;
    else end("cancelled");
  },
  "_session/steering": ({ prompt, _meta }) => {
    if (turn?.text.includes("[refuse]")) throw new Error("not now");
    if (!turn) return { outcome: _meta?.steering?.idleBehavior === "promptRequired" ? "promptRequired" : "startedNewTurn" };
    say(`read: ${prompt[0].text}`);
    return { outcome: "injected" };
  },
};

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === "ask" && !method && turn) {
    turn.answered = true;
    return end(turn.cancelled ? "cancelled" : "end_turn");
  }
  if (!method) return;
  try {
    const result = on[method]?.(params, id);
    if (id !== undefined && method !== "session/prompt") send({ id, result: result ?? {} });
  } catch (e) {
    send({ id, error: { code: -32603, message: e.message } });
  }
}).on("close", () => process.exit());
