// Shared logic for the pstack-magpie CLI, the magpie tools plugin and the tests.
// Plain Node ESM, no dependencies: it runs from a synced skill folder on any computer.
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, extname, join } from "node:path";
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
// Levels magpie's `group set … levels=` accepts, in ascending order.
const MAGPIE_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

// The lines upstream's setup-pstack writes, and the role each one is.
export const UPSTREAM_LINES = {
  "feature, refactoring": ["feature", "refactoring"],
  feature: ["feature"],
  refactoring: ["refactoring"],
  "bug-fix": ["bug-fix"],
  "perf-issue": ["perf-issue"],
  hillclimb: ["hillclimb"],
  "judgment and prose": ["judgment"],
  judgment: ["judgment"],
  "strongest judgment": ["strongest-judgment"],
  "strongest-judgment": ["strongest-judgment"],
  "arena runners": ["arena-runners"],
  "arena-runners": ["arena-runners"],
  "arena cross-judge pool": ["arena-cross-judge-pool"],
  "arena-cross-judge-pool": ["arena-cross-judge-pool"],
  "swarm workers": ["swarm-workers"],
  "swarm-workers": ["swarm-workers"],
  "interrogate reviewers": ["interrogate-reviewers"],
  "interrogate-reviewers": ["interrogate-reviewers"],
  "ui-ux": ["ui-ux"],
  "ui/ux": ["ui-ux"],
  general: [GENERAL_ROLE],
};

export const REGISTRY = JSON.parse(readFileSync(join(here, "skills.json"), "utf8"));

export function isRole(name) {
  return ROLES.includes(name) || PANELS.includes(name);
}

export function isPanel(name) {
  return PANELS.includes(name);
}

export function groupId(role) {
  return `${GROUP_PREFIX}${role}`;
}

// magpie levels= string capping a group at `thinking` (lower levels and `none` stay available).
export function levelsForCeiling(thinking) {
  if (!thinking) return "";
  const cap = thinking === "off" ? "none" : thinking;
  const idx = MAGPIE_LEVELS.indexOf(cap);
  if (idx < 0) return "";
  return MAGPIE_LEVELS.slice(0, idx + 1).join(",");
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

// ---- availability & model catalog ---------------------------------------

// Strip magpie member qualifiers (:effort, :fast, #account) to get the base provider/model id.
export function baseMemberId(member) {
  let s = String(member ?? "").trim();
  const hash = s.indexOf("#");
  if (hash >= 0) s = s.slice(0, hash);
  if (s.endsWith(":fast")) s = s.slice(0, -5);
  const slash = s.indexOf("/");
  if (slash > 0) {
    const colon = s.indexOf(":", slash + 1);
    if (colon > 0) {
      const suf = s.slice(colon + 1);
      if (/^(?:none|off|minimal|low|medium|high|xhigh|max)(?:\+(?:none|off|minimal|low|medium|high|xhigh|max))*$/.test(suf)) {
        s = s.slice(0, colon);
      }
    }
  }
  return s;
}

// Parse `magpie models` output into the set of model ids magpie currently serves.
export function parseMagpieModelsOutput(text) {
  const models = new Set();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const m = raw.match(/^\s{2}((?:group\/|[a-zA-Z0-9._-]+\/)[^\s]+)(?:\s|$)/);
    if (m) models.add(m[1]);
  }
  return models;
}

export function availableModelsFromCli(env = process.env) {
  try {
    return parseMagpieModelsOutput(runMagpie(["models"], { env }));
  } catch {
    return null;
  }
}

// Assess whether a single member of a group can actually be called.
export function memberStatus(member, group, providersById, groupsById, cliModels = null) {
  const base = baseMemberId(member);
  const offSet = new Set([...(group.off ?? []), ...(group.off ?? []).map(baseMemberId)]);
  if (offSet.has(member) || offSet.has(base)) return { member, ok: false, reason: "member is switched off in group" };
  if (base.startsWith("group/")) {
    const refId = base.slice("group/".length);
    const ref = groupsById.get(refId);
    if (!ref) return { member, ok: false, reason: `referenced group ${base} not found` };
    if (ref.disabled) return { member, ok: false, reason: `referenced group ${base} is disabled` };
    return { member, ok: true };
  }
  const slash = base.indexOf("/");
  if (slash <= 0 || slash === base.length - 1) return { member, ok: false, reason: "not a provider/model id" };
  const provId = base.slice(0, slash);
  const modelId = base.slice(slash + 1);
  const prov = providersById.get(provId);
  if (prov) {
    if (prov.off || prov.disabled) return { member, ok: false, reason: `provider "${provId}" is switched off` };
    if (Array.isArray(prov.delisted) && prov.delisted.includes(modelId)) {
      return { member, ok: false, reason: `model "${modelId}" is delisted on provider "${provId}"` };
    }
    if (Array.isArray(prov.models) && prov.models.length && !prov.models.includes(modelId)) {
      if (!cliModels || !cliModels.has(base)) {
        return { member, ok: false, reason: `model "${modelId}" is not listed on provider "${provId}"` };
      }
    }
  } else if (cliModels && cliModels.size && !cliModels.has(base)) {
    return { member, ok: false, reason: `provider "${provId}" is not configured or has no available "${base}"` };
  }
  if (cliModels && cliModels.size && !cliModels.has(base)) {
    return { member, ok: false, reason: `model "${base}" is not currently served by magpie` };
  }
  return { member, ok: true };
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

export function pstackGroups(providers, { cliModels = null } = {}) {
  const providersById = new Map((providers.providers ?? []).map((p) => [p.id, p]));
  const groupsById = new Map((providers.groups ?? []).map((g) => [g.id, g]));
  const out = {};
  for (const g of providers.groups ?? []) {
    if (!g.id?.startsWith(GROUP_PREFIX)) continue;
    const role = g.id.slice(GROUP_PREFIX.length);
    const members = g.members ?? [];
    const off = g.off ?? [];
    const disabled = Boolean(g.disabled);
    const memberStates = members.map((m) => memberStatus(m, g, providersById, groupsById, cliModels));
    const activeMembers = disabled ? [] : memberStates.filter((s) => s.ok).map((s) => s.member);
    const disabledMembers = memberStates.filter((s) => !s.ok);
    const issues = [];
    if (disabled) issues.push("group is disabled in magpie");
    if (!members.length) issues.push("group has no members");
    for (const bad of disabledMembers) issues.push(`${bad.member} (${bad.reason})`);
    const usable = !disabled && (isPanel(role) ? members.length > 0 && disabledMembers.length === 0 : activeMembers.length > 0);
    out[role] = {
      id: `group/${g.id}`,
      rawId: g.id,
      members,
      activeMembers,
      off,
      disabled,
      memberStates,
      disabledMembers,
      routing: g.routing ?? "smart",
      note: g.note ?? "",
      levels: g.levels ?? null,
      usable,
      issues,
      ...parseNote(g.note),
    };
  }
  return out;
}

export function loadState(env = process.env, { checkCatalog = false } = {}) {
  const dir = configDir(env);
  const library = readJson(join(dir, "library.json"), { skills: [] });
  const providers = readJson(join(dir, "providers.json"), { providers: [], groups: [] });
  const plugins = readJson(join(dir, "plugins.json"), { plugins: [] });
  const cliModels = checkCatalog ? availableModelsFromCli(env) : null;
  const plugin = (plugins.plugins ?? []).find((p) => (p.spec ?? "").includes(PLUGIN_NAME));
  return {
    configDir: dir,
    skillsDir: join(dir, "library", "skills"),
    skills: pstackSkills(library),
    groups: pstackGroups(providers, { cliModels }),
    providers,
    cliModels,
    plugin: plugin ? { spec: plugin.spec, on: !plugin.off, options: plugin.options ?? null } : null,
  };
}

// ---- roles -------------------------------------------------------------

// A role with its own group NEVER silently falls back when that group is disabled or unusable:
// the caller is told it is unavailable so it won't quietly swap models.
// Only an unconfigured role falls back: panel → judgment → general; other → general; general → inherit.
export function resolveRole(role, groups) {
  const own = groups[role];
  if (own) {
    const status = own.disabled
      ? "disabled"
      : !own.members.length
        ? "empty"
        : own.usable
          ? "ready"
          : isPanel(role)
            ? "degraded"
            : "unavailable";
    return {
      role,
      from: role,
      status,
      ...own,
      seats: isPanel(role)
        ? own.memberStates.map((s, i) => ({
            seat: i + 1,
            member: s.member,
            ok: !own.disabled && s.ok,
            reason: own.disabled ? "group is disabled in magpie" : s.reason ?? null,
          }))
        : undefined,
    };
  }
  const chain = isPanel(role) ? ["judgment", GENERAL_ROLE] : role === GENERAL_ROLE ? [] : [GENERAL_ROLE];
  for (const r of chain) {
    if (groups[r]) {
      const src = groups[r];
      const status = src.disabled
        ? "disabled"
        : !src.members.length
          ? "empty"
          : src.usable
            ? "ready"
            : isPanel(role)
              ? "degraded"
              : "unavailable";
      return {
        role,
        from: r,
        status,
        ...src,
        seats: isPanel(role)
          ? src.memberStates.map((s, i) => ({
              seat: i + 1,
              member: s.member,
              ok: !src.disabled && s.ok,
              reason: src.disabled ? "group is disabled in magpie" : s.reason ?? null,
            }))
          : undefined,
      };
    }
  }
  return {
    role,
    from: "inherit",
    status: "inherit",
    id: null,
    members: [],
    activeMembers: [],
    disabled: false,
    usable: true,
    issues: [],
    seats: isPanel(role) ? [] : undefined,
  };
}

export function roleTable(groups) {
  return [...ROLES, ...PANELS].map((role) => resolveRole(role, groups));
}

// Agent-specific dispatch hints for stable model pinning across compactions.
export function dispatchHints(resolved) {
  if (!resolved.id) return { kind: "inherit" };
  const ceiling = resolved.thinking ?? null;
  const piSuffix = ceiling ? `:${ceiling}` : "";
  if (isPanel(resolved.role)) {
    return {
      kind: "panel",
      group: resolved.id,
      thinkingCeiling: ceiling,
      seats: (resolved.seats ?? []).map((s) => ({
        seat: s.seat,
        member: s.member,
        ok: s.ok,
        reason: s.reason,
        marker: `pstack:role=${resolved.role} seat=${s.seat}`,
        piModel: s.ok ? `magpie/${s.member}${piSuffix}` : null,
        codexModel: s.ok ? s.member : null,
        opencodeModel: s.ok ? `magpie/${s.member}` : null,
      })),
    };
  }
  return {
    kind: "role",
    group: resolved.id,
    thinkingCeiling: ceiling,
    marker: `pstack:role=${resolved.role}`,
    piModel: resolved.usable ? `magpie/${resolved.id}${piSuffix}` : null,
    codexModel: resolved.usable ? resolved.id : null,
    opencodeModel: resolved.usable ? `magpie/${resolved.id}` : null,
  };
}

// Derived slice of the middleware options.
// Disabled/unavailable roles are recorded in `unavailable` so the middleware rejects them explicitly
// instead of silently falling back; disabled panel seats stay as `null` at their original 1-based slot.
export function derivedOptions(groups) {
  const roles = {};
  const panels = {};
  const thinking = {};
  const unavailable = {};
  for (const role of [...ROLES, ...PANELS]) {
    const r = resolveRole(role, groups);
    if (r.from === "inherit") continue;
    if (r.disabled) {
      unavailable[role] = `${r.id} is disabled in magpie`;
      continue;
    }
    if (!r.members.length) {
      unavailable[role] = `${r.id} has no members`;
      continue;
    }
    if (!isPanel(role) && !r.activeMembers.length) {
      unavailable[role] = `${r.id} has no available members (${r.issues.join("; ")})`;
      continue;
    }
    roles[role] = r.id;
    if (isPanel(role)) {
      panels[role] = r.seats.map((s) => (s.ok ? s.member : { disabled: true, member: s.member, reason: s.reason }));
    }
    const ceiling = groups[r.from]?.thinking;
    if (ceiling) thinking[role] = ceiling;
  }
  const derived = { roles, panels, thinking };
  if (Object.keys(unavailable).length) derived.unavailable = unavailable;
  return derived;
}

// Merge derived fields into existing plugin options, preserving user flags (enabled, applyThinking,
// log, and any unknown future keys).
export function mergePluginOptions(existing, groups) {
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
  delete base.roles;
  delete base.panels;
  delete base.thinking;
  delete base.unavailable;
  return { ...base, ...derivedOptions(groups) };
}

// Backwards-compatible export name used by existing callers/tests.
export function middlewareOptions(groups) {
  return derivedOptions(groups);
}

// magpie saves options with its own key order, so compare them key-sorted.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function optionsCurrent(state) {
  if (!state.plugin) return false;
  const want = mergePluginOptions(state.plugin.options, state.groups);
  return canonical(state.plugin.options ?? null) === canonical(want);
}

// ---- mutating roles & snapshots ----------------------------------------

export function validateRoleArgs(role, models, thinking) {
  if (!isRole(role)) throw new Error(`unknown role "${role}". Roles: ${[...ROLES, ...PANELS].join(", ")}`);
  if (!models.length) throw new Error("name at least one model (provider/model or group/<id>)");
  if (models.length > 8) throw new Error("a role holds at most 8 models");
  if (thinking && !THINKING.includes(thinking)) throw new Error(`thinking is one of ${THINKING.join(", ")}`);
}

export function setRole(role, models, { thinking, env = process.env } = {}) {
  validateRoleArgs(role, models, thinking);
  const kind = isPanel(role) ? "panel, one seat per model" : "pool, first model first";
  const note = `pstack ${role} · ${kind}${thinking ? ` · thinking=${thinking}` : ""}`;
  const id = groupId(role);
  const state = loadState(env);
  const exists = Boolean(state.groups[role]);
  if (exists) {
    // Use `group set` when updating so existing fields like `disabled`/`stays` aren't silently wiped.
    runMagpie(["group", "set", id, `models=${models.join(",")}`, "routing=order"], { env });
  } else {
    runMagpie(["group", "add", id, `models=${models.join(",")}`, "routing=order"], { env });
  }
  const setArgs = ["group", "set", id, `note=${note}`, `levels=${levelsForCeiling(thinking)}`];
  runMagpie(setArgs, { env });
}

export function unsetRole(role, { env = process.env } = {}) {
  if (!isRole(role)) throw new Error(`unknown role "${role}"`);
  runMagpie(["group", "rm", groupId(role)], { env });
}

export function syncOptions(state, { env = process.env } = {}) {
  if (!state.plugin) return { written: false, reason: `the ${PLUGIN_NAME} magpie plugin is not added` };
  const want = mergePluginOptions(state.plugin.options, state.groups);
  if (canonical(state.plugin.options ?? null) === canonical(want)) {
    return { written: false, reason: "already current", options: want };
  }
  runMagpie(["plugin", "options", PLUGIN_NAME, JSON.stringify(want)], { env });
  return { written: true, options: want };
}

// Snapshot the pstack-* groups and the plugin options so a multi-role import can roll back cleanly.
export function takeSnapshot(env = process.env) {
  const dir = configDir(env);
  const providers = readJson(join(dir, "providers.json"), { groups: [] });
  const plugins = readJson(join(dir, "plugins.json"), { plugins: [] });
  const plugin = (plugins.plugins ?? []).find((p) => (p.spec ?? "").includes(PLUGIN_NAME));
  const groups = (providers.groups ?? []).filter((g) => g.id?.startsWith(GROUP_PREFIX));
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    configDir: dir,
    groups,
    pluginOptions: plugin?.options ?? null,
    hasPlugin: Boolean(plugin),
  };
}

export function restoreSnapshot(snapshot, { env = process.env } = {}) {
  const current = loadState(env);
  const wantedById = new Map((snapshot.groups ?? []).map((g) => [g.id, g]));
  // Remove groups that did not exist in the snapshot.
  for (const g of Object.values(current.groups)) {
    if (!wantedById.has(g.rawId)) {
      runMagpie(["group", "rm", g.rawId], { env });
    }
  }
  // Recreate / restore groups from the snapshot.
  for (const g of snapshot.groups ?? []) {
    const members = g.members ?? [];
    if (!members.length) continue;
    runMagpie(["group", "add", g.id, `models=${members.join(",")}`, `routing=${g.routing ?? "order"}`], { env });
    const fields = [];
    if (g.note) fields.push(`note=${g.note}`);
    if (Array.isArray(g.levels) && g.levels.length) fields.push(`levels=${g.levels.join(",")}`);
    if (fields.length) runMagpie(["group", "set", g.id, ...fields], { env });
  }
  // Preserve raw magpie fields CLI cannot set (disabled, off) directly if any existed in snapshot.
  const needsRaw = (snapshot.groups ?? []).some((g) => g.disabled || (Array.isArray(g.off) && g.off.length));
  if (needsRaw) {
    const pFile = join(configDir(env), "providers.json");
    const providers = readJson(pFile, { groups: [] });
    for (const g of providers.groups ?? []) {
      const orig = wantedById.get(g.id);
      if (!orig) continue;
      if (orig.disabled) g.disabled = true;
      else delete g.disabled;
      if (Array.isArray(orig.off) && orig.off.length) g.off = [...orig.off];
      else delete g.off;
    }
    writeFileSync(pFile, JSON.stringify(providers, null, 2) + "\n");
  }
  if (snapshot.hasPlugin) {
    if (snapshot.pluginOptions && typeof snapshot.pluginOptions === "object") {
      runMagpie(["plugin", "options", PLUGIN_NAME, JSON.stringify(snapshot.pluginOptions)], { env });
    } else {
      runMagpie(["plugin", "options", PLUGIN_NAME, "off"], { env });
    }
  }
}

// ---- rule parsing & safe import ----------------------------------------

// Parse a single rule value token such as:
//   "provider/model"
//   "provider/model xhigh"
//   "provider/model:high"
//   "inherit-parent" | "auto"
export function parseRuleEntry(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  if (trimmed === "inherit-parent" || trimmed === "auto" || trimmed === "inherit") {
    return { raw: trimmed, kind: "inherit", model: null, thinking: null };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) {
    const token = parts[0];
    // Support provider/model:level shorthand too.
    const m = token.match(/^([^/\s]+\/[^:\s]+):(off|minimal|low|medium|high|xhigh|max)$/);
    if (m) return { raw: trimmed, kind: "model", model: m[1], thinking: m[2] };
    return { raw: trimmed, kind: "model", model: token, thinking: null };
  }
  if (parts.length === 2) {
    const [model, level] = parts;
    const norm = level.toLowerCase();
    if (THINKING.includes(norm)) {
      return { raw: trimmed, kind: "model", model, thinking: norm };
    }
    return { raw: trimmed, kind: "invalid", model, thinking: level, error: `unknown thinking level "${level}" (expected one of ${THINKING.join(", ")})` };
  }
  return { raw: trimmed, kind: "invalid", model: null, thinking: null, error: `cannot parse "${trimmed}"` };
}

export function parseRule(text) {
  const roles = [];
  let inFrontmatter = false;
  const lines = String(text ?? "").split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    if (line === "---") {
      inFrontmatter = !inFrontmatter;
      continue;
    }
    if (inFrontmatter) continue;
    if (line.startsWith("#")) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const label = line.slice(0, i).trim();
    const targets = UPSTREAM_LINES[label];
    if (!targets) continue;
    const rawValues = line
      .slice(i + 1)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const entries = rawValues.map(parseRuleEntry).filter(Boolean);
    for (const role of targets) {
      roles.push({ role, line: idx + 1, label, values: rawValues, entries });
    }
  }
  return roles;
}

// Validate a parsed rule completely before touching magpie, and produce a per-role diff plan.
export function planRuleImport(parsed, state, { availableModels = null } = {}) {
  const known = availableModels ?? state.cliModels;
  const errors = [];
  const plan = [];
  const seen = new Set();

  for (const item of parsed) {
    const { role, line, entries } = item;
    if (seen.has(role)) {
      errors.push(`line ${line}: duplicate role "${role}"`);
      continue;
    }
    seen.add(role);

    const models = [];
    const levels = new Set();
    const skipped = [];

    for (const e of entries) {
      if (e.kind === "invalid") {
        errors.push(`line ${line} (${role}): ${e.error}`);
        continue;
      }
      if (e.kind === "inherit") {
        skipped.push(`${e.raw} (inherit)`);
        continue;
      }
      if (!e.model.includes("/")) {
        errors.push(`line ${line} (${role}): "${e.model}" is not a magpie provider/model id`);
        continue;
      }
      if (known && known.size && !known.has(e.model)) {
        errors.push(`line ${line} (${role}): model "${e.model}" is not available in magpie`);
        continue;
      }
      models.push(e.model);
      if (e.thinking) levels.add(e.thinking);
    }

    if (models.length > 8) {
      errors.push(`line ${line} (${role}): has ${models.length} models (maximum 8)`);
    }

    // If a role lists multiple levels on different entries, pick the highest as ceiling and note it.
    let thinking = null;
    if (levels.size === 1) {
      thinking = [...levels][0];
    } else if (levels.size > 1) {
      const sorted = [...levels].sort((a, b) => THINKING.indexOf(a) - THINKING.indexOf(b));
      thinking = sorted[sorted.length - 1];
    }

    const existing = state.groups[role] ?? null;
    const same =
      existing &&
      !existing.disabled &&
      models.length > 0 &&
      canonical(existing.members) === canonical(models) &&
      (existing.thinking ?? null) === (thinking ?? null);

    let action;
    if (!models.length) action = "skip-inherit";
    else if (!existing) action = "create";
    else if (same) action = "unchanged";
    else action = "update";

    plan.push({
      role,
      line,
      action,
      models,
      thinking,
      skipped,
      mixedLevels: levels.size > 1 ? [...levels] : null,
      existing: existing
        ? { members: existing.members, thinking: existing.thinking ?? null, disabled: existing.disabled, off: existing.off, note: existing.note }
        : null,
    });
  }

  return { ok: errors.length === 0, errors, plan };
}

export function formatImportPlan(result) {
  const lines = [];
  for (const item of result.plan) {
    const target = item.models.length ? `${item.models.join(", ")}${item.thinking ? ` (thinking≤${item.thinking})` : ""}` : "inherit";
    if (item.action === "create") {
      lines.push(`+ ${item.role}: (unset) → ${target}`);
    } else if (item.action === "update") {
      const prev = `${item.existing.members.join(", ")}${item.existing.thinking ? ` (thinking≤${item.existing.thinking})` : ""}${item.existing.disabled ? " [disabled]" : ""}`;
      lines.push(`~ ${item.role}: ${prev} → ${target}`);
    } else if (item.action === "unchanged") {
      lines.push(`= ${item.role}: ${target} (no change)`);
    } else {
      lines.push(`- ${item.role}: left unset (${item.skipped.join(", ") || "no models"})`);
    }
    if (item.mixedLevels) {
      lines.push(`  note: multiple levels (${item.mixedLevels.join(", ")}), using ceiling ${item.thinking}`);
    }
  }
  if (result.errors.length) {
    lines.push("", "Validation failed (nothing written):");
    for (const e of result.errors) lines.push(`  ✗ ${e}`);
  }
  return lines.join("\n");
}

// ---- checks (cross-platform, no shell dependency) ----------------------

export function hasExecutable(name, { env = process.env, platform = process.platform } = {}) {
  if (!name || typeof name !== "string") return false;
  const pathVar = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : delimiter;
  const dirs = pathVar
    .split(sep)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  if (!dirs.length) return false;

  const isWin = platform === "win32";
  const rawExts = isWin
    ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim())
        .filter(Boolean)
    : [""];
  const exts = isWin ? [...new Set(rawExts.flatMap((e) => [e, e.toLowerCase(), e.toUpperCase()]))] : rawExts;
  const hasExt = isWin && Boolean(extname(name));
  const candidates = hasExt ? [name] : exts.map((e) => (e ? `${name}${e}` : name));

  for (const dir of dirs) {
    for (const file of candidates) {
      const full = join(dir, file);
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        if (!isWin) {
          if ((st.mode & 0o111) === 0) continue;
          accessSync(full, constants.X_OK);
        }
        return true;
      } catch {}
    }
  }
  return false;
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
  lines.push(
    `plugin            ${state.plugin ? `${state.plugin.spec}${state.plugin.on ? "" : " (off)"}` : "not added (no role router, no MCP tools)"}`,
  );
  const groupCount = Object.keys(state.groups).length;
  const broken = roleTable(state.groups).filter((r) => r.from === r.role && !r.usable);
  if (state.plugin) {
    const synced = optionsCurrent(state);
    const label = !synced
      ? "stale: run `pstack-magpie sync`"
      : groupCount === 0
        ? "current (empty: all roles inherit)"
        : broken.length
          ? `current (${broken.length} role(s) unavailable)`
          : "current";
    lines.push(`router options    ${label}`);
  }
  lines.push("", rolesReport(state.groups));
  return lines.join("\n");
}

export function rolesReport(groups) {
  const rows = roleTable(groups).map((r) => {
    const tag =
      r.status === "disabled"
        ? "[DISABLED]"
        : r.status === "empty"
          ? "[EMPTY]"
          : r.status === "degraded"
            ? "[SEAT OFF]"
            : r.status === "unavailable"
              ? "[UNAVAILABLE]"
              : "";
    const via = r.from === r.role ? "" : r.from === "inherit" ? "inherit (the starting agent's model)" : `via ${r.from}`;
    const membersText = isPanel(r.role) && r.seats?.length
      ? r.seats.map((s) => (s.ok ? `${s.seat}:${s.member}` : `${s.seat}:${s.member} [OFF]`)).join(", ")
      : r.members.join(", ");
    const detail = [tag, membersText, via].filter(Boolean).join("  ");
    return [r.role, r.id ?? "-", r.thinking ? `≤${r.thinking}` : "-", detail];
  });
  const w = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i].length), ["role", "model", "ceiling"][i].length));
  const fmt = (r) => r.map((c, i) => (i < 3 ? c.padEnd(w[i]) : c)).join("  ");
  return [fmt(["role", "model", "ceiling", "members"]), ...rows.map(fmt)].join("\n");
}
