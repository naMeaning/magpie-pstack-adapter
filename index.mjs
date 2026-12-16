// magpie tools plugin: pstack's role table and skill checks for every agent, as MCP tools at
// /mcp/magpie/tools (named magpie-pstack-adapter_roles, _role, _check). Runs in magpie's Bun host.
import {
  PANELS,
  ROLES,
  checkSkill,
  dispatchHints,
  isRole,
  loadState,
  resolveRole,
  rolesReport,
} from "./skills/pstack-magpie/scripts/lib.mjs";

const roleArg = {
  type: "object",
  properties: { role: { type: "string", description: `A pstack role: ${[...ROLES, ...PANELS].join(", ")}` } },
  required: ["role"],
};

export const PstackTools = async () => ({
  tool: {
    roles: {
      description:
        "pstack's model roles: the magpie routing group each role runs on (group/pstack-<role>), availability status, thinking ceiling, and fallback. Read before spawning a pstack delegate.",
      args: { type: "object", properties: {} },
      async execute() {
        return rolesReport(loadState().groups);
      },
    },
    role: {
      description:
        "The model to pass for one pstack role, its availability status, thinking ceiling, panel seats, and agent-specific dispatch hints (Pi, Codex, OpenCode). model is null when the role inherits the starting agent's model.",
      args: roleArg,
      async execute({ role }) {
        if (!isRole(role)) {
          return { error: `unknown role "${role}". Roles: ${[...ROLES, ...PANELS].join(", ")}` };
        }
        const r = resolveRole(role, loadState().groups);
        return {
          role,
          status: r.status,
          usable: r.usable,
          issues: r.issues,
          model: r.id,
          from: r.from,
          members: r.members,
          activeMembers: r.activeMembers,
          seats: r.seats ?? null,
          thinkingCeiling: r.thinking ?? null,
          dispatch: dispatchHints(r),
        };
      },
    },
    check: {
      description:
        "Whether a pstack skill is in the magpie library, which agents have it, what it needs from the agent (delegation, structured-question), and whether its executables are installed.",
      args: {
        type: "object",
        properties: { skill: { type: "string", description: "A pstack skill name, such as arena" } },
        required: ["skill"],
      },
      async execute({ skill }) {
        return checkSkill(skill, loadState());
      },
    },
  },
});
