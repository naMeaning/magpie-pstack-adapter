#!/usr/bin/env node
// pstack-magpie: pstack's model roles and status, kept in magpie so every computer and agent shares them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PANELS,
  PLUGIN_NAME,
  REGISTRY,
  ROLES,
  THINKING,
  availableModelsFromCli,
  checkSkill,
  configDir,
  dispatchHints,
  formatImportPlan,
  isRole,
  loadState,
  parseRule,
  planRuleImport,
  resolveRole,
  restoreSnapshot,
  rolesReport,
  setRole,
  statusReport,
  syncOptions,
  takeSnapshot,
  unsetRole,
} from "./lib.mjs";

const USAGE = `usage: pstack-magpie <command>

  status [--json] [--check-catalog]
                                  pstack skills in the magpie library, the role table, the router plugin
  roles [--json] [--check-catalog]
                                  each role, its group, availability, ceiling, and fallback
  role <role> [--json] [--check-catalog]
                                  the model to pass for one role (a group id, or "inherit");
                                  exits 1 when the role is disabled or unavailable
  set <role> <model>[,<model>…] [thinking=<level>]
                                  run a role on magpie models: writes routing group group/pstack-<role>
                                  (a pool is tried in order; a panel gives one seat per model;
                                  thinking=<level> sets the group's ceiling, never raises lower requests)
  unset <role>                    remove the role's group; it falls back again
  import-rule <file> [--apply] [--snapshot <file>] [--no-catalog] [--json]
                                  validate and preview a setup-pstack rule file (pstack-models.mdc / .md);
                                  pass --apply to write changes atomically (auto-rollback on error)
  restore <snapshot.json>         restore pstack-* groups and plugin options from a snapshot
  check <skill> [--json]          check library presence, agents, and local executables; exits 1 if not ready
  sync                            update router options (roles/panels/thinking/unavailable), keeping other flags

roles:    ${ROLES.join(", ")}
panels:   ${PANELS.join(", ")}
thinking: ${THINKING.join(", ")}`;

function out(value, json) {
  console.log(json ? JSON.stringify(value, null, 2) : value);
}

function afterChange() {
  const r = syncOptions(loadState());
  if (r.written) console.log(`router options updated (${PLUGIN_NAME})`);
  else if (r.reason !== "already current") console.log(`note: ${r.reason}; roles reach agents only through the model they pass`);
}

function takeFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx < 0) return { value: undefined, rest: argv };
  const val = argv[idx + 1];
  if (!val || val.startsWith("--")) throw new Error(`${flag} requires a value`);
  const rest = [...argv.slice(0, idx), ...argv.slice(idx + 2)];
  return { value: val, rest };
}

async function main(argv) {
  const [cmd, ...rawRest] = argv;
  const json = rawRest.includes("--json");
  const apply = rawRest.includes("--apply");
  const checkCatalog = rawRest.includes("--check-catalog");
  const noCatalog = rawRest.includes("--no-catalog");
  let rest = rawRest.filter((a) => !["--json", "--apply", "--check-catalog", "--no-catalog"].includes(a));
  const snapFlag = takeFlagValue(rest, "--snapshot");
  const snapshotPath = snapFlag.value;
  const args = snapFlag.rest;

  switch (cmd) {
    case "status": {
      const state = loadState(process.env, { checkCatalog });
      return out(json ? state : statusReport(state), json);
    }
    case "roles": {
      const state = loadState(process.env, { checkCatalog });
      const rows = [...ROLES, ...PANELS].map((r) => {
        const res = resolveRole(r, state.groups);
        return { ...res, dispatch: dispatchHints(res) };
      });
      return out(json ? rows : rolesReport(state.groups), json);
    }
    case "role": {
      const [role] = args;
      if (!role) throw new Error("name a role");
      if (!isRole(role)) throw new Error(`unknown role "${role}". Roles: ${[...ROLES, ...PANELS].join(", ")}`);
      const r = resolveRole(role, loadState(process.env, { checkCatalog }).groups);
      const payload = { ...r, dispatch: dispatchHints(r) };
      if (!r.usable) {
        out(json ? payload : `${role}: ${r.status} (${r.issues.join("; ")})`, json);
        process.exit(1);
      }
      return out(json ? payload : r.id ?? "inherit", json);
    }
    case "set": {
      const [role, list, ...kv] = args;
      if (!role || !list) throw new Error("usage: pstack-magpie set <role> <model>[,<model>…] [thinking=<level>]");
      const thinking = kv.find((a) => a.startsWith("thinking="))?.slice("thinking=".length);
      const models = list
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const before = loadState().groups[role];
      if (before) {
        const prev = `${before.members.join(", ")}${before.thinking ? ` (thinking≤${before.thinking})` : ""}${before.disabled ? " [disabled]" : ""}`;
        const next = `${models.join(", ")}${thinking ? ` (thinking≤${thinking})` : ""}`;
        console.log(`~ ${role}: ${prev} → ${next}`);
      }
      setRole(role, models, { thinking });
      console.log(`✓ ${role} → group/pstack-${role}`);
      return afterChange();
    }
    case "unset": {
      const [role] = args;
      unsetRole(role);
      console.log(`✓ ${role} unset`);
      return afterChange();
    }
    case "import-rule": {
      const [file] = args;
      if (!file) throw new Error("name the rule file");
      const text = readFileSync(file, "utf8");
      const parsed = parseRule(text);
      if (!parsed.length) throw new Error("no pstack role lines found");
      const state = loadState();
      const availableModels = noCatalog ? null : availableModelsFromCli();
      const planned = planRuleImport(parsed, state, { availableModels });
      if (!planned.ok) {
        out(json ? planned : formatImportPlan(planned), json);
        process.exit(1);
      }
      if (!apply) {
        if (json) return out({ ...planned, applied: false }, true);
        console.log(formatImportPlan(planned));
        console.log("\nPreview only (nothing written). Re-run with --apply to commit these changes.");
        return;
      }

      const toWrite = planned.plan.filter((item) => item.action === "create" || item.action === "update");
      if (!toWrite.length) {
        if (json) return out({ ...planned, applied: true, written: 0 }, true);
        console.log(formatImportPlan(planned));
        console.log("\nAlready up to date (nothing changed).");
        return;
      }

      const snapshot = takeSnapshot();
      const savedPath =
        snapshotPath ||
        join(configDir(), "backups", `pstack-magpie-import-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      mkdirSync(join(savedPath, ".."), { recursive: true });
      writeFileSync(savedPath, JSON.stringify(snapshot, null, 2) + "\n");

      try {
        for (const item of toWrite) {
          setRole(item.role, item.models, { thinking: item.thinking ?? undefined });
        }
        const synced = syncOptions(loadState());
        if (json) {
          return out({ ...planned, applied: true, written: toWrite.length, snapshot: savedPath, synced }, true);
        }
        console.log(formatImportPlan(planned));
        console.log(`\n✓ applied ${toWrite.length} role(s); snapshot saved at ${savedPath}`);
        if (synced.written) console.log(`router options updated (${PLUGIN_NAME})`);
      } catch (err) {
        try {
          restoreSnapshot(snapshot);
        } catch (rbErr) {
          throw new Error(`${err.message} (rollback failed: ${rbErr.message}; snapshot at ${savedPath})`);
        }
        throw new Error(`${err.message} (rolled back all changes; snapshot at ${savedPath})`);
      }
      return;
    }
    case "restore": {
      const [file] = args;
      if (!file) throw new Error("name the snapshot file");
      const snapshot = JSON.parse(readFileSync(file, "utf8"));
      restoreSnapshot(snapshot);
      return out(`✓ restored ${snapshot.groups?.length ?? 0} pstack group(s) from ${file}`);
    }
    case "check": {
      const [skill] = args;
      if (!skill) throw new Error("name a skill");
      const state = loadState();
      const r = checkSkill(skill, state);
      if (json) {
        out(r, true);
        if (!r.ok) process.exit(1);
        return;
      }
      const lines = [`${skill}: ${r.ok ? "ready" : "not ready"}${r.known ? "" : " (not a known pstack skill)"}`];
      if (r.agents.length) lines.push(`  agents: ${r.agents.join(", ")}`);
      if (r.needs.length) lines.push(`  needs from the agent: ${r.needs.join(", ")} (see the host table in pstack-magpie's SKILL.md)`);
      for (const p of r.problems) lines.push(`  ✗ ${p}`);
      out(lines.join("\n"));
      if (!r.ok) process.exit(1);
      return;
    }
    case "sync": {
      const r = syncOptions(loadState(process.env, { checkCatalog }));
      return out(r.written ? "router options updated" : r.reason);
    }
    case "skills":
      return out(Object.keys(REGISTRY).join("\n"));
    case undefined:
    case "help":
    case "-h":
    case "--help":
      return out(USAGE);
    default:
      throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`pstack-magpie: ${err.message}`);
  process.exit(1);
});
