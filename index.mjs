// magpie tools plugin: pstack's role table and skill checks for every agent, as MCP tools at
// /mcp/magpie/tools (named magpie-pstack-adapter_roles, _role, _check). Runs in magpie's Bun host.
import { PANELS, ROLES, checkSkill, loadState, resolveRole, rolesReport } from "./skills/pstack-magpie/scripts/lib.mjs";

const roleArg = {
  type: "object",
  properties: { role: { type: "string", description: `A pstack role: ${[...ROLES, ...PANELS].join(", ")}` } },
  required: ["role"],
};

export const PstackTools = async () => ({
  tool: {
    roles: {
      description:
        "pstack's model roles: the magpie routing group each role runs on (group/pstack-<role>), its thinking level, and where an unset role falls back. Read before spawning a pstack delegate.",
      args: { type: "object", properties: {} },
      async execute() {
        return rolesReport(loadState().groups);
      },
    },
    role: {
      description:
        "The model to pass for one pstack role, and a panel's seats. model is null when the role inherits the starting agent's model.",
      args: roleArg,
      async execute({ role }) {
        const r = resolveRole(role, loadState().groups);
        return { role, model: r.id, from: r.from, seats: r.members, thinking: r.thinking ?? null };
      },
    },
    check: {
      description:
        "Whether a pstack skill is in the magpie library, which agents have it, what it needs from the agent (delegation, structured-question), and whether its executables are installed.",
      args: { type: "object", properties: { skill: { type: "string", description: "A pstack skill name, such as arena" } }, required: ["skill"] },
      async execute({ skill }) {
        return checkSkill(skill, loadState());
      },
    },
  },
});
