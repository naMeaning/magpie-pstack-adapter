import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequest, _internal } from "../middleware/role-router.mjs";
import {
  canonical,
  checkSkill,
  middlewareOptions,
  parseRule,
  pstackGroups,
  pstackSkills,
  resolveRole,
} from "../skills/pstack-magpie/scripts/lib.mjs";

const groups = pstackGroups({
  groups: [
    { id: "pstack-general", members: ["a/one"], routing: "order" },
    { id: "pstack-feature", members: ["b/two"], note: "pstack feature · thinking=high" },
    { id: "pstack-arena-runners", members: ["a/one", "b/two", "c/three"] },
    { id: "intent-division", members: ["x/y"] },
  ],
});
const options = middlewareOptions(groups);

function ctx(protocol = "chat") {
  return { protocol, options, state: {} };
}

test("only pstack- groups are roles", () => {
  assert.deepEqual(Object.keys(groups).sort(), ["arena-runners", "feature", "general"]);
  assert.equal(groups.feature.thinking, "high");
});

test("unset roles fall back as pstack does", () => {
  assert.equal(resolveRole("bug-fix", groups).id, "group/pstack-general");
  assert.equal(resolveRole("interrogate-reviewers", groups).from, "general");
  assert.equal(resolveRole("general", {}).from, "inherit");
  assert.equal(resolveRole("feature", {}).id, null);
});

test("router sends a marked brief to its role's group", () => {
  const body = onRequest({ model: "opus", messages: [{ role: "user", content: "pstack:role=feature\nbuild" }] }, ctx());
  assert.equal(body.model, "group/pstack-feature");
  assert.equal(body.reasoning_effort, "high");
});

test("router gives a panel seat its member", () => {
  const body = onRequest({ model: "x", messages: [{ role: "user", content: "pstack:role=arena-runners seat=3\n" }] }, ctx());
  assert.equal(body.model, "c/three");
});

test("router leaves unmarked and later-turn markers alone", () => {
  assert.equal(onRequest({ model: "x", messages: [{ role: "user", content: "hello" }] }, ctx()), undefined);
  const later = { model: "x", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "pstack:role=feature" }] };
  assert.equal(onRequest(later, ctx()), undefined);
});

test("router reads Anthropic blocks and Codex-style Responses input", () => {
  const anth = { model: "claude", messages: [{ role: "user", content: [{ type: "text", text: "<system-reminder/>" }, { type: "text", text: "pstack:role=judgment" }] }] };
  assert.equal(onRequest(anth, ctx("anthropic")).model, "group/pstack-general");
  const resp = {
    model: "gpt",
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "dev" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "pstack:role=feature\ngo" }] },
      { type: "function_call", name: "x", call_id: "c", arguments: "{}" },
    ],
  };
  const out = onRequest(resp, ctx("responses"));
  assert.equal(out.model, "group/pstack-feature");
  assert.equal(out.reasoning.effort, "high");
});

test("an unset role with no general inherits the agent's model", () => {
  const body = { model: "mine", messages: [{ role: "user", content: "pstack:role=feature" }] };
  assert.equal(onRequest(body, { protocol: "chat", options: {}, state: {} }), undefined);
});

test("marker regex", () => {
  assert.ok(_internal.MARKER.test("<!-- pstack:role=bug-fix -->"));
  assert.ok(!_internal.MARKER.test("see pstack:role=feature inline"));
});

test("parseRule reads upstream's rule lines", () => {
  const roles = parseRule(`---\nalwaysApply: true\n---\n# budget: large\nfeature, refactoring: a/b\narena runners: a/b, gemini-4-neon-xhigh\n`);
  assert.deepEqual(roles, [
    { role: "feature", values: ["a/b"] },
    { role: "refactoring", values: ["a/b"] },
    { role: "arena-runners", values: ["a/b", "gemini-4-neon-xhigh"] },
  ]);
});

test("pstack skills are found by bundle, source or name", () => {
  const skills = pstackSkills({
    skills: [
      { name: "arena", source: { kind: "github", repo: "cursor/plugins", path: "pstack/skills/arena" }, agents: ["pi"] },
      { name: "tdd", bundle: "pstack", agents: [] },
      { name: "unslop", agents: ["codex"] },
      { name: "folo", agents: ["codex"] },
    ],
  });
  assert.deepEqual(skills.map((s) => s.name), ["arena", "tdd", "unslop"]);
});

test("checkSkill reports what is missing", () => {
  const state = { skills: [{ name: "arena", agents: ["pi"] }] };
  assert.equal(checkSkill("arena", state, () => true).ok, true);
  const r = checkSkill("make-bot-ui", state, () => false);
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 3);
});

test("canonical ignores key order", () => {
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: 3 }] }), canonical({ a: [{ c: 3, d: 2 }], b: 1 }));
});
