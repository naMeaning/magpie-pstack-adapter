// pstack role router: magpie gateway middleware (runs in moejs: no imports, no fetch, no Node APIs).
//
// A pstack delegate's brief carries a marker line in its first user message:
//
//   pstack:role=feature
//   pstack:role=arena-runners seat=2
//
// Every request of that delegate's conversation repeats the first message, so each one is routed
// to the role's magpie routing group (group/pstack-<role>), whatever model the spawning agent put
// on it. That makes per-role models work in agents whose subagent tool cannot name a magpie model,
// such as Claude Code's Agent tool. `pstack-magpie sync` writes the options from the groups:
//
//   { roles: { feature: "group/pstack-feature", … }, panels: { "arena-runners": ["a/x", "b/y"] },
//     thinking: { feature: "high" } }

const MARKER = /(?:^|\n)\s*(?:<!--\s*)?pstack:role=([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+seat=(\d+))?/;
const PANEL_FALLBACK = ["judgment", "general"];
const EFFORTS = { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") out += part + "\n";
    else if (typeof part.text === "string") out += part.text + "\n";
  }
  return out;
}

// The user text before the model's first turn, in each of the gateway's agent APIs. Agents such
// as Codex send their instructions and environment as user messages ahead of the brief.
function openingText(body, protocol) {
  let items, roleOf, contentOf;
  if (protocol === "gemini") {
    items = body.contents || [];
    roleOf = (c) => c.role;
    contentOf = (c) => c.parts;
  } else if (protocol === "responses") {
    if (typeof body.input === "string") return body.input;
    items = body.input || [];
    roleOf = (c) => c.role || (c.type && c.type !== "message" ? "assistant" : "");
    contentOf = (c) => c.content;
  } else {
    items = body.messages || [];
    roleOf = (c) => c.role;
    contentOf = (c) => c.content;
  }
  let out = "";
  for (const item of items) {
    if (!item) continue;
    const role = roleOf(item);
    if (role === "assistant" || role === "model") break;
    if (role === "user") out += textOf(contentOf(item)) + "\n";
  }
  return out;
}

function resolve(role, seat, options) {
  const roles = options.roles || {};
  const panels = options.panels || {};
  if (seat !== undefined && panels[role]) {
    const members = panels[role];
    if (!members.length) return null;
    return { model: members[(seat - 1 + members.length) % members.length], from: role };
  }
  if (roles[role]) return { model: roles[role], from: role };
  const chain = panels[role] !== undefined || /-(runners|reviewers|pool)$/.test(role) ? PANEL_FALLBACK : ["general"];
  for (const r of chain) if (roles[r]) return { model: roles[r], from: r };
  return null;
}

function applyThinking(body, protocol, level) {
  const effort = EFFORTS[level];
  if (!effort) return;
  if (protocol === "chat") body.reasoning_effort = effort;
  else if (protocol === "responses") body.reasoning = Object.assign({}, body.reasoning, { effort });
}

export function onRequest(body, ctx) {
  const options = ctx.options || {};
  if (options.enabled === false) return;
  const m = MARKER.exec(openingText(body, ctx.protocol));
  if (!m) return;
  const role = m[1];
  const seat = m[2] === undefined ? undefined : Number(m[2]);
  const hit = resolve(role, seat, options);
  if (!hit) {
    // An unset role inherits: the request goes on with the model the agent picked.
    ctx.state.pstack = { role, inherit: true };
    return;
  }
  ctx.state.pstack = { role, from: hit.from, asked: body.model, model: hit.model };
  if (options.log) console.log(`pstack ${role}${seat ? ` seat ${seat}` : ""} → ${hit.model} (asked ${body.model})`);
  body.model = hit.model;
  const level = (options.thinking || {})[hit.from];
  if (level && options.applyThinking !== false) applyThinking(body, ctx.protocol, level);
  return body;
}

export const _internal = { openingText, resolve, MARKER };
