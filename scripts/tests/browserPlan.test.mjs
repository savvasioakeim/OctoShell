import { test } from "node:test";
import assert from "node:assert/strict";
import { readReport, tryPrompt } from "../../src/qa/browserPlan.ts";

test("the tester is told what to try, where, and as whom", () => {
  const o = { title: "Coupon", about: "10% off", steps: [{ n: 2, text: "press\nApply" }], folder: "C:\\shop", url: "http://localhost:4555", page: "[e1 button \"Apply\"]" };
  for (const part of ["2. press Apply", "http://localhost:4555", "C:\\shop", "as a new visitor", "[e1 button"]) assert.ok(tryPrompt(o).includes(part), part);
  assert.ok(tryPrompt({ ...o, loggedInAs: "Admin" }).includes("signed in as Admin"));
});

test("a report counts only for a step that was asked, with a reason", () => {
  assert.deepEqual(readReport({ step: 2, result: "failed", why: " nothing\ncame " }, [2]), { step: 2, result: "failed", shows: "", why: "nothing came" });
  assert.match(readReport({ step: 1, result: "failed", why: "x" }, [2, 3]).error, /The steps are 2, 3/);
  assert.match(readReport({ step: 2, result: "ok", why: "x" }, [2]).error, /passed, failed or person/);
  assert.match(readReport({ step: 2, result: "failed" }, [2]).error, /why is missing/);
});

test("a pass needs words of the page", () => {
  assert.match(readReport({ step: 2, result: "passed", why: "it works" }, [2]).error, /shows/);
  assert.equal(readReport({ step: 2, result: "passed", why: "it works", shows: "10% off" }, [2]).shows, "10% off");
});
