#!/usr/bin/env node
// pstack-magpie: pstack's model roles and status, kept in magpie so every computer and agent shares them.
import {
  PANELS,
  PLUGIN_NAME,
  ROLES,
  REGISTRY,
  THINKING,
  checkSkill,
  parseRule,
  loadState,
  resolveRole,
  rolesReport,
  setRole,
  statusReport,
  syncOptions,
  unsetRole,
} from "./lib.mjs";

const USAGE = `usage: pstack-magpie <command>

  status [--json]                 pstack skills in the magpie library, the role table, the router plugin
  roles [--json]                  each role, the magpie group it runs on, and where an unset one falls back
  role <role>                     the model to pass for one role (a group id, or "inherit")
  set <role> <model>[,<model>…] [thinking=<level>]
                                  run a role on magpie models: writes routing group group/pstack-<role>
                                  (a pool is tried in order; a panel gives one seat per model)
  unset <role>                    remove the role's group; it falls back again
  import-rule <file>              take the roles from a setup-pstack rule file (pstack-models.mdc / .md)
  check <skill> [--json]          is a pstack skill in the library, given to agents, and are its executables here
  sync                            write the role table into the router plugin's options

roles:  ${ROLES.join(", ")}
panels: ${PANELS.join(", ")}
thinking: ${THINKING.join(", ")}`;

function out(value, json) {
  console.log(json ? JSON.stringify(value, null, 2) : value);
}

function afterChange() {
  const r = syncOptions(loadState());
  if (r.written) console.log(`router options updated (${PLUGIN_NAME})`);
  else if (r.reason !== "already current") console.log(`note: ${r.reason}; roles reach agents only through the model they pass`);
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const json = rest.includes("--json");
  const args = rest.filter((a) => a !== "--json");
  switch (cmd) {
    case "status": {
      const state = loadState();
      return out(json ? state : statusReport(state), json);
    }
    case "roles": {
      const state = loadState();
      return out(json ? [...ROLES, ...PANELS].map((r) => resolveRole(r, state.groups)) : rolesReport(state.groups), json);
    }
    case "role": {
      const [role] = args;
      if (!role) throw new Error("name a role");
      const r = resolveRole(role, loadState().groups);
      return out(json ? r : r.id ?? "inherit", json);
    }
    case "set": {
      const [role, list, ...kv] = args;
      if (!role || !list) throw new Error("usage: pstack-magpie set <role> <model>[,<model>…] [thinking=<level>]");
      const thinking = kv.find((a) => a.startsWith("thinking="))?.slice("thinking=".length);
      setRole(role, list.split(",").map((s) => s.trim()).filter(Boolean), { thinking });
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
      const { readFileSync } = await import("node:fs");
      const roles = parseRule(readFileSync(file, "utf8"));
      if (!roles.length) throw new Error("no pstack role lines found");
      const skipped = [];
      for (const { role, values } of roles) {
        const models = values.filter((v) => v.includes("/"));
        const dropped = values.filter((v) => !v.includes("/"));
        if (!models.length) {
          skipped.push(`${role} (${values.join(", ")}: not a magpie provider/model)`);
          continue;
        }
        setRole(role, models);
        console.log(`✓ ${role} → ${models.join(", ")}${dropped.length ? `  (dropped, not magpie models: ${dropped.join(", ")})` : ""}`);
      }
      if (skipped.length) console.log(`left unset, so they fall back: ${skipped.join("; ")}`);
      return afterChange();
    }
    case "check": {
      const [skill] = args;
      if (!skill) throw new Error("name a skill");
      const state = loadState();
      const r = checkSkill(skill, state);
      if (json) return out(r, true);
      const lines = [`${skill}: ${r.ok ? "ready" : "not ready"}${r.known ? "" : " (not a known pstack skill)"}`];
      if (r.agents.length) lines.push(`  agents: ${r.agents.join(", ")}`);
      if (r.needs.length) lines.push(`  needs from the agent: ${r.needs.join(", ")} (see the host table in pstack-magpie's SKILL.md)`);
      for (const p of r.problems) lines.push(`  ✗ ${p}`);
      return out(lines.join("\n"));
    }
    case "sync": {
      const r = syncOptions(loadState());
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

