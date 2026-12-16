import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { onRequest, _internal } from "../middleware/role-router.mjs";
import {
  canonical,
  checkSkill,
  derivedOptions,
  dispatchHints,
  formatImportPlan,
  hasExecutable,
  levelsForCeiling,
  mergePluginOptions,
  middlewareOptions,
  optionsCurrent,
  parseMagpieModelsOutput,
  parseRule,
  parseRuleEntry,
  planRuleImport,
  pstackGroups,
  pstackSkills,
  resolveRole,
} from "../skills/pstack-magpie/scripts/lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "skills", "pstack-magpie", "scripts", "pstack-magpie.mjs");

const baseProviders = {
  providers: [
    { id: "a", models: ["one"] },
    { id: "b", models: ["two"] },
    { id: "c", models: ["three"] },
  ],
  groups: [
    { id: "pstack-general", members: ["a/one"], routing: "order" },
    { id: "pstack-feature", members: ["b/two"], note: "pstack feature · thinking=high" },
    { id: "pstack-arena-runners", members: ["a/one", "b/two", "c/three"], note: "pstack arena-runners · thinking=high" },
    { id: "intent-division", members: ["x/y"] },
  ],
};

const groups = pstackGroups(baseProviders);
const options = middlewareOptions(groups);

function makeCtx(protocol = "chat", opts = options) {
  const rejected = [];
  return {
    protocol,
    options: opts,
    state: {},
    rejected,
    reject(status, message) {
      const err = { __rejected: true, status, message };
      rejected.push(err);
      return err;
    },
  };
}

// =========================================================================
// Existing core behavior
// =========================================================================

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

test("pstack skills are found by bundle, source or name", () => {
  const skills = pstackSkills({
    skills: [
      { name: "arena", source: { kind: "github", repo: "cursor/plugins", path: "pstack/skills/arena" }, agents: ["pi"] },
      { name: "tdd", bundle: "pstack", agents: [] },
      { name: "unslop", agents: ["codex"] },
      { name: "folo", agents: ["codex"] },
    ],
  });
  assert.deepEqual(
    skills.map((s) => s.name),
    ["arena", "tdd", "unslop"],
  );
});

test("canonical ignores key order", () => {
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: 3 }] }), canonical({ a: [{ c: 3, d: 2 }], b: 1 }));
});

// =========================================================================
// Issue 1: import-rule parsing, full pre-validation, diffs, atomic rollback, idempotency
// =========================================================================

test("issue 1: parseRule separates model id and thinking level", () => {
  assert.deepEqual(parseRuleEntry("provider/model xhigh"), {
    raw: "provider/model xhigh",
    kind: "model",
    model: "provider/model",
    thinking: "xhigh",
  });
  assert.deepEqual(parseRuleEntry("provider/model:high"), {
    raw: "provider/model:high",
    kind: "model",
    model: "provider/model",
    thinking: "high",
  });
  assert.equal(parseRuleEntry("provider/model bogus").kind, "invalid");
  assert.equal(parseRuleEntry("inherit-parent").kind, "inherit");

  const parsed = parseRule(`---
description: pstack per-role model choices
alwaysApply: true
---
# defaults: 3
# budget: large (xhigh)
feature, refactoring: a/one xhigh
bug-fix: b/two high
arena runners: a/one high, b/two high, c/three xhigh
`);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].role, "feature");
  assert.equal(parsed[0].entries[0].model, "a/one");
  assert.equal(parsed[0].entries[0].thinking, "xhigh");
  assert.equal(parsed[1].role, "refactoring");
  assert.equal(parsed[3].entries.length, 3);
  assert.equal(parsed[3].entries[2].thinking, "xhigh");
});

test("issue 1: planRuleImport validates entire file before writing and reports diffs", () => {
  const catalog = new Set(["a/one", "b/two", "c/three"]);
  const state = { groups, cliModels: catalog };

  // Line 1 valid, line 2 unknown model -> whole plan fails
  const bad = parseRule(`feature: a/one xhigh\nbug-fix: z/unknown high\n`);
  const badPlan = planRuleImport(bad, state, { availableModels: catalog });
  assert.equal(badPlan.ok, false);
  assert.ok(badPlan.errors.some((e) => e.includes("z/unknown")));

  // Valid plan shows update vs create vs unchanged
  const good = parseRule(`feature: b/two high\nbug-fix: a/one xhigh\ngeneral: b/two low\n`);
  const goodPlan = planRuleImport(good, state, { availableModels: catalog });
  assert.equal(goodPlan.ok, true);
  assert.equal(goodPlan.plan.find((p) => p.role === "feature").action, "unchanged");
  assert.equal(goodPlan.plan.find((p) => p.role === "bug-fix").action, "create");
  assert.equal(goodPlan.plan.find((p) => p.role === "general").action, "update");
  const diffText = formatImportPlan(goodPlan);
  assert.match(diffText, /^= feature:/m);
  assert.match(diffText, /^\+ bug-fix:/m);
  assert.match(diffText, /^~ general:/m);
});

// Helper: fake magpie binary backed by a temp config dir so CLI tests are 100% isolated & fast.
function createFakeMagpieEnv({ failOnGroup } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pstack-cli-test-"));
  const cfg = join(dir, "cfg");
  mkdirSync(join(cfg, "library", "skills"), { recursive: true });
  writeFileSync(
    join(cfg, "providers.json"),
    JSON.stringify({
      providers: [
        { id: "a", models: ["one"] },
        { id: "b", models: ["two"] },
        { id: "c", models: ["three"] },
      ],
      groups: [
        { id: "pstack-general", name: "pstack-general", members: ["a/one"], routing: "order", note: "pstack general · thinking=low" },
      ],
    }),
  );
  writeFileSync(
    join(cfg, "plugins.json"),
    JSON.stringify({
      plugins: [
        {
          spec: "github:naMeaning/magpie-pstack-adapter",
          options: { enabled: false, applyThinking: false, log: true, customFlag: { keep: 42 }, roles: {} },
        },
      ],
    }),
  );
  writeFileSync(join(cfg, "library.json"), JSON.stringify({ skills: [{ name: "arena", agents: ["pi"] }] }));

  const bin = join(dir, "fake-magpie.mjs");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cfg = process.env.MAGPIE_CONFIG_DIR;
const failOn = process.env.FAKE_FAIL_GROUP || "";
const [cmd, sub, ...rest] = process.argv.slice(2);
const pFile = join(cfg, "providers.json");
const plFile = join(cfg, "plugins.json");
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const write = (f, d) => writeFileSync(f, JSON.stringify(d, null, 2));

if (cmd === "data") { console.log("files: " + cfg); process.exit(0); }
if (cmd === "models") {
  console.log("  a\\n  a/one\\n  b\\n  b/two\\n  c\\n  c/three");
  process.exit(0);
}
if (cmd === "group" && (sub === "add" || sub === "set")) {
  const [id, ...kvs] = rest;
  if (failOn && id === failOn) { console.error("simulated failure on " + id); process.exit(1); }
  const data = read(pFile);
  let g = data.groups.find((x) => x.id === id);
  if (sub === "add") {
    if (g) data.groups = data.groups.filter((x) => x.id !== id);
    g = { id, name: id, members: [], routing: "order" };
    data.groups.push(g);
  }
  if (!g) { console.error("no group " + id); process.exit(1); }
  for (const kv of kvs) {
    const i = kv.indexOf("=");
    const k = kv.slice(0, i), v = kv.slice(i + 1);
    if (k === "models") g.members = v.split(",").filter(Boolean);
    else if (k === "routing") g.routing = v;
    else if (k === "note") g.note = v;
    else if (k === "levels") g.levels = v ? v.split(",") : undefined;
  }
  write(pFile, data);
  process.exit(0);
}
if (cmd === "group" && sub === "rm") {
  const [id] = rest;
  const data = read(pFile);
  data.groups = data.groups.filter((x) => x.id !== id);
  write(pFile, data);
  process.exit(0);
}
if (cmd === "plugin" && sub === "options") {
  const [, raw] = rest;
  const data = read(plFile);
  data.plugins[0].options = raw === "off" ? undefined : JSON.parse(raw);
  write(plFile, data);
  process.exit(0);
}
console.error("unsupported fake-magpie cmd:", process.argv.slice(2).join(" "));
process.exit(1);
`,
  );
  chmodSync(bin, 0o755);
  const env = { ...process.env, MAGPIE_BIN: bin, MAGPIE_CONFIG_DIR: cfg };
  if (failOnGroup) env.FAKE_FAIL_GROUP = failOnGroup;
  return { dir, cfg, env };
}

test("issue 1: CLI import-rule previews by default, applies idempotently, and rolls back on mid-way failure", () => {
  const { dir, cfg, env } = createFakeMagpieEnv();
  try {
    const ruleFile = join(dir, "pstack-models.md");
    writeFileSync(ruleFile, "feature, refactoring: b/two xhigh\nbug-fix: c/three high\n");

    // 1. Default preview writes nothing
    const pre = spawnSync(process.execPath, [CLI, "import-rule", ruleFile], { encoding: "utf8", env });
    assert.equal(pre.status, 0, pre.stderr);
    assert.match(pre.stdout, /Preview only/);
    assert.equal(JSON.parse(readFileSync(join(cfg, "providers.json"), "utf8")).groups.length, 1);

    // 2. Simulated failure on the 2nd group rolls back the 1st group and preserves options
    const snapBefore = readFileSync(join(cfg, "providers.json"), "utf8");
    const optBefore = readFileSync(join(cfg, "plugins.json"), "utf8");
    const failRun = spawnSync(process.execPath, [CLI, "import-rule", ruleFile, "--apply"], {
      encoding: "utf8",
      env: { ...env, FAKE_FAIL_GROUP: "pstack-refactoring" },
    });
    assert.notEqual(failRun.status, 0);
    assert.match(failRun.stderr, /rolled back all changes/);
    const afterRollback = JSON.parse(readFileSync(join(cfg, "providers.json"), "utf8"));
    assert.deepEqual(
      afterRollback.groups.map((g) => g.id),
      ["pstack-general"],
    );
    assert.equal(
      canonical(JSON.parse(readFileSync(join(cfg, "plugins.json"), "utf8")).plugins[0].options),
      canonical(JSON.parse(optBefore).plugins[0].options),
    );
    assert.ok(snapBefore.length > 0);

    // 3. Real apply writes all 3 new groups and keeps custom plugin options
    const snapFile = join(dir, "snap.json");
    const okRun = spawnSync(process.execPath, [CLI, "import-rule", ruleFile, "--apply", "--snapshot", snapFile], {
      encoding: "utf8",
      env,
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    const groupsNow = JSON.parse(readFileSync(join(cfg, "providers.json"), "utf8")).groups;
    assert.deepEqual(
      groupsNow.map((g) => g.id).sort(),
      ["pstack-bug-fix", "pstack-feature", "pstack-general", "pstack-refactoring"],
    );
    assert.deepEqual(
      groupsNow.find((g) => g.id === "pstack-feature").levels,
      ["none", "minimal", "low", "medium", "high", "xhigh"],
    );

    // 4. Re-running import-rule --apply is idempotent (writes 0)
    const rerun = spawnSync(process.execPath, [CLI, "import-rule", ruleFile, "--apply", "--json"], {
      encoding: "utf8",
      env,
    });
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.equal(JSON.parse(rerun.stdout).written, 0);

    // 5. Manual restore returns to the pre-import snapshot
    const restored = spawnSync(process.execPath, [CLI, "restore", snapFile], { encoding: "utf8", env });
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(
      JSON.parse(readFileSync(join(cfg, "providers.json"), "utf8")).groups.map((g) => g.id),
      ["pstack-general"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// Issue 2: sync preserves user switches and unknown/future option fields
// =========================================================================

test("issue 2: mergePluginOptions & CLI sync preserve enabled/applyThinking/log and unknown fields", () => {
  const existing = {
    enabled: false,
    applyThinking: false,
    log: true,
    futureOption: { nested: [1, 2, 3] },
    roles: { old: "group/pstack-old" },
  };
  const merged = mergePluginOptions(existing, groups);
  assert.equal(merged.enabled, false);
  assert.equal(merged.applyThinking, false);
  assert.equal(merged.log, true);
  assert.deepEqual(merged.futureOption, { nested: [1, 2, 3] });
  assert.equal(merged.roles.feature, "group/pstack-feature");
  assert.equal(merged.roles.old, undefined);
  assert.equal(optionsCurrent({ plugin: { options: merged }, groups }), true);

  // CLI sync end-to-end
  const { dir, cfg, env } = createFakeMagpieEnv();
  try {
    const r = spawnSync(process.execPath, [CLI, "sync"], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    const saved = JSON.parse(readFileSync(join(cfg, "plugins.json"), "utf8")).plugins[0].options;
    assert.equal(saved.enabled, false);
    assert.equal(saved.applyThinking, false);
    assert.equal(saved.log, true);
    assert.deepEqual(saved.customFlag, { keep: 42 });
    assert.equal(saved.roles.general, "group/pstack-general");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// Issue 3: disabled groups/members/providers & invalid seat numbers
// =========================================================================

test("issue 3: disabled group, disabled panel seat, disabled provider, and out-of-range seats fail explicitly", () => {
  const disabledProviders = {
    providers: [
      { id: "a", models: ["one"] },
      { id: "b", models: ["two"] },
      { id: "c", models: ["three"], off: true },
    ],
    groups: [
      { id: "pstack-general", members: ["a/one"], routing: "order" },
      { id: "pstack-judgment", members: ["b/two"], disabled: true },
      { id: "pstack-arena-runners", members: ["a/one", "b/two", "c/three"], off: ["b/two"] },
      { id: "pstack-ui-ux", members: ["b/two", "c/three"] }, // pool: b/two is active, c/three provider off
    ],
  };
  const g = pstackGroups(disabledProviders);

  // Disabled role never silently falls back to general
  const j = resolveRole("judgment", g);
  assert.equal(j.status, "disabled");
  assert.equal(j.usable, false);
  assert.equal(j.from, "judgment");

  // Pool with one active + one off provider stays usable with activeMembers=[b/two]
  const ux = resolveRole("ui-ux", g);
  assert.equal(ux.usable, true);
  assert.deepEqual(ux.activeMembers, ["b/two"]);

  // Panel preserves 1-based slot indices, marks disabled seats
  const arena = resolveRole("arena-runners", g);
  assert.equal(arena.status, "degraded");
  assert.equal(arena.usable, false);
  assert.equal(arena.seats[0].ok, true);
  assert.equal(arena.seats[1].ok, false);
  assert.equal(arena.seats[2].ok, false);

  const opts = derivedOptions(g);
  assert.ok(opts.unavailable.judgment);

  // Middleware rejects disabled role (409) instead of falling back
  const c1 = makeCtx("chat", opts);
  const r1 = onRequest({ model: "main", messages: [{ role: "user", content: "pstack:role=judgment\ncheck" }] }, c1);
  assert.equal(r1.__rejected, true);
  assert.equal(r1.status, 409);

  // Middleware rejects disabled seat 2 and seat 3 (provider off) instead of routing to them
  for (const badSeat of [2, 3]) {
    const c = makeCtx("chat", opts);
    const r = onRequest(
      { model: "main", messages: [{ role: "user", content: `pstack:role=arena-runners seat=${badSeat}\nreview` }] },
      c,
    );
    assert.equal(r.__rejected, true);
    assert.equal(r.status, 409);
  }

  // Seat 1 still works
  const cOk = makeCtx("chat", opts);
  const rOk = onRequest(
    { model: "main", messages: [{ role: "user", content: "pstack:role=arena-runners seat=1\nreview" }] },
    cOk,
  );
  assert.equal(rOk.model, "a/one");

  // Out-of-range seats (0, 4, -1) are rejected (400), never wrapped around!
  for (const invalid of [0, 4, -1]) {
    const c = makeCtx("chat", options);
    const r = onRequest(
      { model: "main", messages: [{ role: "user", content: `pstack:role=arena-runners seat=${invalid}\ngo` }] },
      c,
    );
    assert.equal(r.__rejected, true);
    assert.equal(r.status, 400);
    assert.match(r.message, /refusing to wrap/);
  }
});

// =========================================================================
// Issue 4: stable pinning across compaction & dispatch hints
// =========================================================================

test("issue 4: dispatchHints gives explicit Pi/Codex model pinning for roles and direct seat members", () => {
  const f = dispatchHints(resolveRole("feature", groups));
  assert.equal(f.piModel, "magpie/group/pstack-feature:high");
  assert.equal(f.codexModel, "group/pstack-feature");

  const arena = dispatchHints(resolveRole("arena-runners", groups));
  assert.equal(arena.kind, "panel");
  assert.equal(arena.seats[2].seat, 3);
  assert.equal(arena.seats[2].piModel, "magpie/c/three:high");
  assert.equal(arena.seats[2].codexModel, "c/three");

  // Request already explicitly pinned to the target group/seat is not re-overwritten by marker
  const c = makeCtx("chat", options);
  const pinned = onRequest(
    { model: "group/pstack-feature", messages: [{ role: "user", content: "pstack:role=feature\nbuild" }] },
    c,
  );
  assert.equal(pinned, undefined); // no mutation needed, passes straight through
});

// =========================================================================
// Issue 5: strict header-only marker matching (no false triggers in chat/code)
// =========================================================================

test("issue 5: markers inside prose or code blocks never trigger routing", () => {
  const samples = [
    "看这个例子：\n```\npstack:role=feature\n```",
    "请解释一下：\npstack:role=feature\n为什么这么写？",
    "Here is a sample brief:\n\npstack:role=arena-runners seat=2\ndo work",
    "see pstack:role=feature inline",
  ];
  for (const content of samples) {
    const c = makeCtx("chat", options);
    assert.equal(onRequest({ model: "main", messages: [{ role: "user", content }] }, c), undefined);
  }
});

test("issue 5: accepts line-1 marker, pi-subagents Task: prefix, and worker.md line 1 + marker line 2", () => {
  // Line 1 marker
  assert.equal(
    onRequest({ model: "main", messages: [{ role: "user", content: "pstack:role=feature\nbuild" }] }, makeCtx()).model,
    "group/pstack-feature",
  );
  // HTML comment marker on line 1
  assert.equal(
    onRequest({ model: "main", messages: [{ role: "user", content: "<!-- pstack:role=feature -->\nbuild" }] }, makeCtx()).model,
    "group/pstack-feature",
  );
  // pi-subagents "Task: " prefix
  assert.equal(
    onRequest({ model: "main", messages: [{ role: "user", content: "Task: pstack:role=feature\nbuild" }] }, makeCtx()).model,
    "group/pstack-feature",
  );
  // Pstack worker.md on line 1 + marker on line 2 (with and without Task: prefix)
  for (const prefix of ["", "Task: "]) {
    const brief = `${prefix}Read /home/u/.config/magpie/library/skills/poteto-mode/worker.md before anything else.\npstack:role=arena-runners seat=3\nReview diff`;
    assert.equal(onRequest({ model: "main", messages: [{ role: "user", content: brief }] }, makeCtx()).model, "c/three");
  }
  // Later turn marker still ignored
  const later = {
    model: "main",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "pstack:role=feature" },
    ],
  };
  assert.equal(onRequest(later, makeCtx()), undefined);
});

test("issue 5: works with Anthropic content blocks and Codex Responses input", () => {
  const anth = {
    model: "claude",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "<system-reminder>ctx</system-reminder>" },
          { type: "text", text: "pstack:role=judgment\ncheck" },
        ],
      },
    ],
  };
  assert.equal(onRequest(anth, makeCtx("anthropic")).model, "group/pstack-general");

  const resp = {
    model: "gpt",
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "dev" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md" }] },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Read /abs/worker.md before anything else.\npstack:role=feature\ngo" }],
      },
      { type: "function_call", name: "x", call_id: "c", arguments: "{}" },
    ],
  };
  assert.equal(onRequest(resp, makeCtx("responses")).model, "group/pstack-feature");
});

// =========================================================================
// Issue 6: thinking level is a strict ceiling (never raises low/off/absent)
// =========================================================================

test("issue 6: chat & responses cap above ceiling, keep low/none/absent unchanged", () => {
  // feature has ceiling=high
  // 1. xhigh -> capped down to high
  const hi = onRequest(
    { model: "main", reasoning_effort: "xhigh", messages: [{ role: "user", content: "pstack:role=feature\ngo" }] },
    makeCtx("chat"),
  );
  assert.equal(hi.reasoning_effort, "high");

  // 2. low -> stays low (never raised!)
  const lo = onRequest(
    { model: "main", reasoning_effort: "low", messages: [{ role: "user", content: "pstack:role=feature\ngo" }] },
    makeCtx("chat"),
  );
  assert.equal(lo.reasoning_effort, "low");

  // 3. none -> stays none (never turned on!)
  const off = onRequest(
    { model: "main", reasoning_effort: "none", messages: [{ role: "user", content: "pstack:role=feature\ngo" }] },
    makeCtx("chat"),
  );
  assert.equal(off.reasoning_effort, "none");

  // 4. absent -> stays absent (never injected!)
  const none = onRequest(
    { model: "main", messages: [{ role: "user", content: "pstack:role=feature\ngo" }] },
    makeCtx("chat"),
  );
  assert.equal(none.reasoning_effort, undefined);

  // 5. Responses API: xhigh capped to high, low preserved, absent stays absent
  const rHi = onRequest(
    { model: "main", reasoning: { effort: "xhigh" }, input: "pstack:role=feature\ngo" },
    makeCtx("responses"),
  );
  assert.equal(rHi.reasoning.effort, "high");
  const rLo = onRequest(
    { model: "main", reasoning: { effort: "low" }, input: "pstack:role=feature\ngo" },
    makeCtx("responses"),
  );
  assert.equal(rLo.reasoning.effort, "low");
  const rAbs = onRequest({ model: "main", input: "pstack:role=feature\ngo" }, makeCtx("responses"));
  assert.equal(rAbs.reasoning, undefined);
});

test("issue 6: anthropic & gemini ceiling enforcement", () => {
  // Anthropic output_config.effort xhigh -> high; low -> low
  const aHi = onRequest(
    {
      model: "claude",
      output_config: { effort: "xhigh" },
      messages: [{ role: "user", content: "pstack:role=feature\ngo" }],
    },
    makeCtx("anthropic"),
  );
  assert.equal(aHi.output_config.effort, "high");

  const aLo = onRequest(
    {
      model: "claude",
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "pstack:role=feature\ngo" }],
    },
    makeCtx("anthropic"),
  );
  assert.equal(aLo.output_config.effort, "low");

  // Anthropic legacy thinking.budget_tokens: 32768 capped to high (16384), 2048 stays 2048, disabled stays disabled
  const aBudHi = onRequest(
    {
      model: "claude",
      thinking: { type: "enabled", budget_tokens: 32768 },
      messages: [{ role: "user", content: "pstack:role=feature\ngo" }],
    },
    makeCtx("anthropic"),
  );
  assert.equal(aBudHi.thinking.budget_tokens, 16384);

  const aBudLo = onRequest(
    {
      model: "claude",
      thinking: { type: "enabled", budget_tokens: 2048 },
      messages: [{ role: "user", content: "pstack:role=feature\ngo" }],
    },
    makeCtx("anthropic"),
  );
  assert.equal(aBudLo.thinking.budget_tokens, 2048);

  const aOff = onRequest(
    {
      model: "claude",
      thinking: { type: "disabled" },
      messages: [{ role: "user", content: "pstack:role=feature\ngo" }],
    },
    makeCtx("anthropic"),
  );
  assert.equal(aOff.thinking.type, "disabled");

  // Gemini thinkingBudget / thinkingLevel
  const gHi = onRequest(
    {
      model: "gemini",
      generationConfig: { thinkingConfig: { thinkingBudget: 24576, thinkingLevel: "XHIGH" } },
      contents: [{ role: "user", parts: [{ text: "pstack:role=feature\ngo" }] }],
    },
    makeCtx("gemini"),
  );
  assert.equal(gHi.generationConfig.thinkingConfig.thinkingBudget, 8192);
  assert.equal(gHi.generationConfig.thinkingConfig.thinkingLevel, "HIGH");

  const gLo = onRequest(
    {
      model: "gemini",
      generationConfig: { thinkingConfig: { thinkingBudget: 1024, thinkingLevel: "LOW" } },
      contents: [{ role: "user", parts: [{ text: "pstack:role=feature\ngo" }] }],
    },
    makeCtx("gemini"),
  );
  assert.equal(gLo.generationConfig.thinkingConfig.thinkingBudget, 1024);
  assert.equal(gLo.generationConfig.thinkingConfig.thinkingLevel, "LOW");

  // levelsForCeiling helper
  assert.equal(levelsForCeiling("high"), "none,minimal,low,medium,high");
  assert.equal(levelsForCeiling("off"), "none");
  assert.equal(levelsForCeiling(undefined), "");
});

// =========================================================================
// Issue 7: cross-platform executable check (no sh) & non-zero exit on failure
// =========================================================================

test("issue 7: hasExecutable works without sh on POSIX and Windows PATHEXT", () => {
  const dir = mkdtempSync(join(tmpdir(), "pstack-path-test-"));
  try {
    // POSIX executable vs non-executable file
    const posixExe = join(dir, "mytool");
    const posixNonExe = join(dir, "notexe");
    writeFileSync(posixExe, "#!/bin/sh\n");
    chmodSync(posixExe, 0o755);
    writeFileSync(posixNonExe, "plain");
    chmodSync(posixNonExe, 0o644);

    // PATH contains ONLY our temp dir (no /bin/sh anywhere!)
    assert.equal(hasExecutable("mytool", { env: { PATH: dir }, platform: "linux" }), true);
    assert.equal(hasExecutable("mytool", { env: { PATH: dir }, platform: "darwin" }), true);
    assert.equal(hasExecutable("notexe", { env: { PATH: dir }, platform: "linux" }), false);
    assert.equal(hasExecutable("missing", { env: { PATH: dir }, platform: "linux" }), false);

    // Windows PATHEXT (.exe, .cmd) without sh
    writeFileSync(join(dir, "git.exe"), "mz");
    writeFileSync(join(dir, "gh.cmd"), "@echo off");
    const winEnv = { Path: `"${dir}"`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    assert.equal(hasExecutable("git", { env: winEnv, platform: "win32" }), true);
    assert.equal(hasExecutable("gh", { env: winEnv, platform: "win32" }), true);
    assert.equal(hasExecutable("git.exe", { env: winEnv, platform: "win32" }), true);
    assert.equal(hasExecutable("nope", { env: winEnv, platform: "win32" }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issue 7: CLI check exits 1 when skill check fails (text and --json)", () => {
  const { dir, env } = createFakeMagpieEnv();
  try {
    // make-bot-ui is not in library and cursorOnly -> ok:false -> exit 1
    const rJson = spawnSync(process.execPath, [CLI, "check", "make-bot-ui", "--json"], { encoding: "utf8", env });
    assert.equal(rJson.status, 1);
    assert.equal(JSON.parse(rJson.stdout).ok, false);

    const rText = spawnSync(process.execPath, [CLI, "check", "make-bot-ui"], { encoding: "utf8", env });
    assert.equal(rText.status, 1);
    assert.match(rText.stdout, /not ready/);

    // arena is in library and git exists on this machine -> exit 0
    const rOk = spawnSync(process.execPath, [CLI, "check", "arena", "--json"], { encoding: "utf8", env });
    assert.equal(rOk.status, 0);
    assert.equal(JSON.parse(rOk.stdout).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseMagpieModelsOutput extracts provider/model and group/ ids", () => {
  const out = `  Routing groups
  group/intent-division   智能路由  low/high
  DeepSeek
  deepseek/deepseek-v4-flash   DeepSeek V4 Flash  none/low
  sub2api/gpt-6.3-astra        low/high
  http://127.0.0.1:3425/v1
`;
  const set = parseMagpieModelsOutput(out);
  assert.deepEqual([...set].sort(), ["deepseek/deepseek-v4-flash", "group/intent-division", "sub2api/gpt-6.3-astra"]);
});
