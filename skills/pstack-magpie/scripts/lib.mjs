// Shared logic for the pstack-magpie CLI, the magpie tools plugin and the tests.
// Plain Node ESM, no dependencies: it runs from a synced skill folder on any computer.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const PLUGIN_NAME = "magpie-pstack-adapter";
export const GROUP_PREFIX = "pstack-";
export const GENERAL_ROLE = "general";

export const ROLES = [
  "feature",
  "refactoring",
  "bug-fix",
  "perf-issue",
  "hillclimb",
  "judgment",
  "strongest-judgment",
  "swarm-workers",
  "ui-ux",
  GENERAL_ROLE,
];

export const PANELS = ["arena-runners", "arena-cross-judge-pool", "interrogate-reviewers"];

export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// The lines upstream's setup-pstack writes, and the role each one is.
export const UPSTREAM_LINES = {
  "feature, refactoring": ["feature", "refactoring"],
  "bug-fix": ["bug-fix"],
  "perf-issue": ["perf-issue"],
  hillclimb: ["hillclimb"],
  "judgment and prose": ["judgment"],
  "arena runners": ["arena-runners"],
  "arena cross-judge pool": ["arena-cross-judge-pool"],
  "swarm workers": ["swarm-workers"],
  "interrogate reviewers": ["interrogate-reviewers"],
};

export const REGISTRY = JSON.parse(readFileSync(join(here, "skills.json"), "utf8"));

export function isRole(name) {
  return ROLES.includes(name) || PANELS.includes(name);
}

export function groupId(role) {
  return `${GROUP_PREFIX}${role}`;
}

// ---- magpie --------------------------------------------------------------

export function magpieBin(env = process.env) {
  return env.MAGPIE_BIN || "magpie";
}

export function runMagpie(args, { env = process.env, input } = {}) {
  const r = spawnSync(magpieBin(env), args, { encoding: "utf8", env, input: input ?? "", timeout: 60_000 });
  if (r.error) throw new Error(`could not run magpie: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`magpie ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

export function configDir(env = process.env) {
  if (env.MAGPIE_CONFIG_DIR) return env.MAGPIE_CONFIG_DIR;
  try {
    const out = execFileSync(magpieBin(env), ["data"], { encoding: "utf8", env, timeout: 15_000 });
    const m = out.match(/^files:\s*(.+)$/m);
    if (m) return m[1].trim();
  } catch {}
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "magpie");
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf8"));
}

// ---- reading what magpie holds ------------------------------------------

export function isPstackSkill(entry) {
  if (entry.bundle === "pstack") return true;
  const src = entry.source;
  if (src?.repo === "cursor/plugins" && /(^|\/)pstack\//.test(src.path ?? "")) return true;
  return Object.hasOwn(REGISTRY, entry.name);
}

export function pstackSkills(library) {
  return (library.skills ?? []).filter(isPstackSkill).map((s) => ({
    name: s.name,
    agents: s.agents ?? [],
    source: s.bundle ? `bundle:${s.bundle}` : s.source ? `${s.source.kind}:${s.source.repo}/${s.source.path ?? ""}` : "local",
  }));
}

export function parseNote(note = "") {
  const m = note.match(/thinking=([a-z]+)/);
  return { thinking: m && THINKING.includes(m[1]) ? m[1] : undefined };
}

export function pstackGroups(providers) {
  const out = {};
  for (const g of providers.groups ?? []) {
    if (!g.id?.startsWith(GROUP_PREFIX)) continue;
    const role = g.id.slice(GROUP_PREFIX.length);
    out[role] = { id: `group/${g.id}`, members: g.members ?? [], routing: g.routing ?? "smart", ...parseNote(g.note) };
  }
  return out;
}

export function loadState(env = process.env) {
  const dir = configDir(env);
  const library = readJson(join(dir, "library.json"), { skills: [] });
  const providers = readJson(join(dir, "providers.json"), { groups: [] });
  const plugins = readJson(join(dir, "plugins.json"), { plugins: [] });
  const plugin = (plugins.plugins ?? []).find((p) => (p.spec ?? "").includes(PLUGIN_NAME));
  return {
    configDir: dir,
    skillsDir: join(dir, "library", "skills"),
    skills: pstackSkills(library),
    groups: pstackGroups(providers),
    plugin: plugin ? { spec: plugin.spec, on: !plugin.off, options: plugin.options ?? null } : null,
  };
}

// ---- roles -------------------------------------------------------------

// A role with no group falls back as pstack does: a panel to judgment, then general;
// any other role to general; general to the model of the agent that starts it.
export function resolveRole(role, groups) {
  const chain = PANELS.includes(role) ? [role, "judgment", GENERAL_ROLE] : role === GENERAL_ROLE ? [role] : [role, GENERAL_ROLE];
  for (const r of chain) {
    if (groups[r]) return { role, from: r, ...groups[r] };
  }
  return { role, from: "inherit", id: null, members: [] };
}

export function roleTable(groups) {
  return [...ROLES, ...PANELS].map((role) => resolveRole(role, groups));
}

// What the role-router middleware is handed as its options.
export function middlewareOptions(groups) {
  const roles = {};
  const panels = {};
  const thinking = {};
  for (const role of [...ROLES, ...PANELS]) {
    const r = resolveRole(role, groups);
    if (!r.id) continue;
    roles[role] = r.id;
    if (PANELS.includes(role)) panels[role] = r.members;
    if (groups[role]?.thinking) thinking[role] = groups[role].thinking;
  }
  return { roles, panels, thinking };
}

// magpie saves options with its own key order, so compare them key-sorted.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function optionsCurrent(state) {
  return canonical(state.plugin?.options ?? null) === canonical(middlewareOptions(state.groups));
}

export function setRole(role, models, { thinking, env = process.env } = {}) {
  if (!isRole(role)) throw new Error(`unknown role "${role}". Roles: ${[...ROLES, ...PANELS].join(", ")}`);
  if (!models.length) throw new Error("name at least one model (provider/model or group/<id>)");
  if (models.length > 8) throw new Error("a role holds at most 8 models");
  if (thinking && !THINKING.includes(thinking)) throw new Error(`thinking is one of ${THINKING.join(", ")}`);
  const kind = PANELS.includes(role) ? "panel, one seat per model" : "pool, first model first";
  const note = `pstack ${role} · ${kind}${thinking ? ` · thinking=${thinking}` : ""}`;
  runMagpie(["group", "add", groupId(role), `models=${models.join(",")}`, "routing=order"], { env });
  runMagpie(["group", "set", groupId(role), `note=${note}`], { env });
}

export function unsetRole(role, { env = process.env } = {}) {
  if (!isRole(role)) throw new Error(`unknown role "${role}"`);
  runMagpie(["group", "rm", groupId(role)], { env });
}

export function syncOptions(state, { env = process.env } = {}) {
  if (!state.plugin) return { written: false, reason: `the ${PLUGIN_NAME} magpie plugin is not added` };
  const want = middlewareOptions(state.groups);
  if (optionsCurrent(state)) return { written: false, reason: "already current", options: want };
  runMagpie(["plugin", "options", PLUGIN_NAME, JSON.stringify(want)], { env });
  return { written: true, options: want };
}

export function parseRule(text) {
  const roles = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line === "---" || /^[a-zA-Z]+:\s*(true|false|.*overrides)/.test(line)) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const label = line.slice(0, i).trim();
    const targets = UPSTREAM_LINES[label];
    if (!targets) continue;
    const values = line.slice(i + 1).split(",").map((s) => s.trim()).filter(Boolean);
    for (const role of targets) roles.push({ role, values });
  }
  return roles;
}

// ---- checks ------------------------------------------------------------

export function hasExecutable(name) {
  return spawnSync("sh", ["-c", `command -v "$1" >/dev/null 2>&1`, "sh", name]).status === 0;
}

export function checkSkill(name, state, has = hasExecutable) {
  const entry = REGISTRY[name];
  const inLibrary = state.skills.find((s) => s.name === name);
  const problems = [];
  if (!inLibrary) problems.push(`not in the magpie library`);
  if (inLibrary && !inLibrary.agents.length) problems.push(`in the library but given to no agent`);
  if (entry?.cursorOnly) problems.push(`built on Cursor-only features (Automations); it cannot run outside Cursor`);
  const missing = (entry?.executables ?? []).filter((x) => !has(x));
  if (missing.length) problems.push(`missing executables: ${missing.join(", ")}`);
  const needs = entry?.needs ?? [];
  return {
    skill: name,
    known: Boolean(entry),
    agents: inLibrary?.agents ?? [],
    needs,
    executables: entry?.executables ?? [],
    problems,
    ok: problems.length === 0,
  };
}

// ---- reports -----------------------------------------------------------

export function statusReport(state) {
  const lines = [];
  lines.push(`magpie config     ${state.configDir}`);
  lines.push(`library skills    ${state.skillsDir}`);
  lines.push(`pstack skills     ${state.skills.length} in the library`);
  const byAgents = new Map();
  for (const s of state.skills) {
    const k = s.agents.join(",") || "(no agent)";
    byAgents.set(k, (byAgents.get(k) ?? 0) + 1);
  }
  for (const [k, n] of byAgents) lines.push(`  ${String(n).padStart(3)} → ${k}`);
  const missing = Object.keys(REGISTRY).filter((n) => !state.skills.some((s) => s.name === n));
  if (missing.length) lines.push(`  not in the library: ${missing.join(", ")}`);
  lines.push(`plugin            ${state.plugin ? `${state.plugin.spec}${state.plugin.on ? "" : " (off)"}` : "not added (no role router, no MCP tools)"}`);
  if (state.plugin) {
    lines.push(`router options    ${optionsCurrent(state) ? "current" : "stale: run `pstack-magpie sync`"}`);
  }
  lines.push("", rolesReport(state.groups));
  return lines.join("\n");
}

export function rolesReport(groups) {
  const rows = roleTable(groups).map((r) => {
    const via = r.from === r.role ? "" : r.from === "inherit" ? "inherit (the starting agent's model)" : `via ${r.from}`;
    const models = r.members.length ? r.members.join(", ") : "";
    return [r.role, r.id ?? "-", r.thinking ?? "-", [models, via].filter(Boolean).join("  ")];
  });
  const w = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i].length), ["role", "model", "thinking"][i].length));
  const fmt = (r) => r.map((c, i) => (i < 3 ? c.padEnd(w[i]) : c)).join("  ");
  return [fmt(["role", "model", "thinking", "members"]), ...rows.map(fmt)].join("\n");
}
