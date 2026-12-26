import assert from "node:assert/strict";
import { test } from "node:test";
import { addTo, alsoIn, dropChat, dropProject, give, leftOn, projectsOf, readChatProjects, startChat, takeFrom } from "../../src/projects/chatProjects.ts";

const fresh = (b, chat) => give(startChat(b, chat), chat, []);
const old = { ...readChatProjects(null, ["a", "b"]), open: "old" };

test("chats from before have all that was open then, and a new one what it is given", () => {
  assert.deepEqual(projectsOf(old, "old"), ["a", "b"]);
  assert.deepEqual(projectsOf(old, "older"), ["a", "b"]);
  const b = fresh(old, "new");
  assert.equal(b.open, "new");
  assert.deepEqual(projectsOf(b, "new"), []);
  assert.deepEqual(projectsOf(b, "old"), ["a", "b"]);
});

test("a project added to one chat is not in the others", () => {
  let b = addTo(old, "old", "c");
  assert.deepEqual(projectsOf(b, "old"), ["a", "b", "c"]);
  assert.deepEqual(projectsOf(b, "older"), ["a", "b"]);
  assert.equal(addTo(b, "old", "c"), b);
  b = takeFrom(b, "old", "a");
  assert.deepEqual(projectsOf(b, "old"), ["b", "c"]);
});

test("clearing the chat keeps its projects and the one in front", () => {
  const b = startChat(leftOn(old, "old", "b"), "new");
  assert.deepEqual([projectsOf(b, "new"), b.last.new], [["a", "b"], "b"]);
});

test("a project is somewhere else only where it was put", () => {
  assert.equal(alsoIn(old, "a"), undefined);
  const b = addTo(fresh(old, "new"), "new", "a");
  assert.equal(alsoIn(b, "a"), undefined);
  assert.equal(alsoIn({ ...b, open: "old" }, "a"), "new");
  assert.equal(alsoIn({ ...dropChat(b, "new"), open: "old" }, "a"), undefined);
});

test("a removed project leaves every chat", () => {
  const b = dropProject(addTo(fresh(old, "new"), "new", "a"), "a");
  assert.deepEqual([projectsOf(b, "new"), projectsOf(b, "old")], [[], ["b"]]);
});

test("before the first chat is known, and with nothing stored", () => {
  const b = addTo(readChatProjects(null, []), null, "a");
  assert.deepEqual(projectsOf(b, "first"), ["a"]);
  assert.deepEqual(projectsOf(readChatProjects({ open: "x", chats: { x: [] } }, ["a"]), "y"), ["a"]);
  assert.deepEqual(projectsOf(readChatProjects({ chats: { x: ["b"] } }, ["a"]), "y"), []);
});
