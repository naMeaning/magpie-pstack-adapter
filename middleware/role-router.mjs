// pstack role router: magpie gateway middleware (runs in moejs: no imports, no fetch, no Node APIs).
//
// A pstack delegate's brief carries a header marker on line 1, or on line 2 right after
// `Read <path>/worker.md before anything else.` (pi-subagents' leading `Task: ` prefix is allowed):
//
//   pstack:role=feature
//   pstack:role=arena-runners seat=2
//
// Rules enforced here:
//   - Only a delegate header triggers routing (never code blocks, examples or later turns).
//   - An invalid or disabled seat/role is rejected explicitly (never wrapped or swapped).
//   - Thinking level is a ceiling: lower levels and off/none are preserved, absent levels stay
//     absent (never raised or injected).

const MARKER_LINE = /^(?:<!--\s*)?pstack:role=([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+seat=(-?\d+))?(?:\s*-->)?$/;
const WORKER_LINE = /^Read\s+\S+\/worker\.md\s+before\s+anything\s+else\.?$/i;
const TASK_PREFIX = /^Task:\s*/;
const PANEL_FALLBACK = ["judgment", "general"];

// Ascending reasoning ladder. Anthropic adaptive effort and Gemini budgets map onto this ladder.
const LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const CHAT_EFFORT = { none: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };
const ANTHROPIC_EFFORT = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
const ANTHROPIC_BUDGET = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768, max: 65536 };
const GEMINI_BUDGET = { none: 0, minimal: 512, low: 1024, medium: 4096, high: 8192, xhigh: 16384, max: 24576 };

function normLevel(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = String(raw).toLowerCase();
  if (s === "off" || s === "disabled") return "none";
  return LADDER.includes(s) ? s : null;
}

function levelIndex(level) {
  const n = normLevel(level);
  return n ? LADDER.indexOf(n) : -1;
}

function textParts(content) {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") out.push(part);
    else if (typeof part.text === "string") out.push(part.text);
  }
  return out;
}

// Extract the opening user text blocks (before any assistant/model turn).
function openingBlocks(body, protocol) {
  let items, roleOf, contentOf;
  if (protocol === "gemini") {
    items = body.contents || [];
    roleOf = (c) => c.role;
    contentOf = (c) => c.parts;
  } else if (protocol === "responses") {
    if (typeof body.input === "string") return [body.input];
    items = body.input || [];
    roleOf = (c) => c.role || (c.type && c.type !== "message" ? "assistant" : "");
    contentOf = (c) => c.content;
  } else {
    items = body.messages || [];
    roleOf = (c) => c.role;
    contentOf = (c) => c.content;
  }
  const blocks = [];
  for (const item of items) {
    if (!item) continue;
    const role = roleOf(item);
    if (role === "assistant" || role === "model") break;
    if (role === "user") {
      for (const t of textParts(contentOf(item))) blocks.push(t);
    }
  }
  return blocks;
}

// Match a delegate header inside a single text block:
//   - line 1 is `pstack:role=...` (optionally prefixed with `Task: ` from pi-subagents)
//   - OR line 1 is `Read <path>/worker.md before anything else.` (optionally prefixed with `Task: `)
//     and line 2 is `pstack:role=...`
// Code fences or arbitrary mid-message lines never match.
function parseHeaderFromBlock(block) {
  if (typeof block !== "string") return null;
  const rawLines = block.replace(/^\uFEFF/, "").split(/\r?\n/);
  // Skip leading blank lines only.
  let i = 0;
  while (i < rawLines.length && rawLines[i].trim() === "") i++;
  if (i >= rawLines.length) return null;

  const first = rawLines[i].trim().replace(TASK_PREFIX, "");
  let m = MARKER_LINE.exec(first);
  if (m) return { role: m[1], seat: m[2] === undefined ? undefined : Number(m[2]) };

  if (WORKER_LINE.test(first)) {
    let j = i + 1;
    while (j < rawLines.length && rawLines[j].trim() === "") j++;
    if (j < rawLines.length) {
      const second = rawLines[j].trim();
      m = MARKER_LINE.exec(second);
      if (m) return { role: m[1], seat: m[2] === undefined ? undefined : Number(m[2]) };
    }
  }
  return null;
}

function findHeader(body, protocol) {
  for (const block of openingBlocks(body, protocol)) {
    const hit = parseHeaderFromBlock(block);
    if (hit) return hit;
  }
  return null;
}

function isDisabledSeat(entry) {
  return entry === null || (typeof entry === "object" && entry !== null && entry.disabled === true);
}

function resolve(role, seat, options) {
  const roles = options.roles || {};
  const panels = options.panels || {};
  const unavailable = options.unavailable || {};

  if (unavailable[role]) {
    return { error: { status: 409, message: `pstack role "${role}" is unavailable: ${unavailable[role]}` } };
  }

  const isPanelRole = Object.prototype.hasOwnProperty.call(panels, role) || /-(runners|reviewers|pool)$/.test(role);

  if (seat !== undefined) {
    const members = panels[role];
    if (!Array.isArray(members) || !members.length) {
      return {
        error: {
          status: 400,
          message: `pstack panel "${role}" has no configured seats (requested seat=${seat}); configure group/pstack-${role} and run \`pstack-magpie sync\``,
        },
      };
    }
    if (!Number.isInteger(seat) || seat < 1 || seat > members.length) {
      return {
        error: {
          status: 400,
          message: `pstack panel "${role}" has ${members.length} seat(s) (1..${members.length}), got invalid seat=${seat}; refusing to wrap around`,
        },
      };
    }
    const entry = members[seat - 1];
    if (isDisabledSeat(entry)) {
      const who = entry && entry.member ? ` (${entry.member}: ${entry.reason || "disabled"})` : "";
      return {
        error: {
          status: 409,
          message: `pstack panel "${role}" seat ${seat} is disabled or unavailable${who}; re-enable it or update the panel before running`,
        },
      };
    }
    return { model: entry, from: role, isSeat: true };
  }

  if (roles[role]) {
    // If calling a panel group without seat=, block when any seat is disabled so callers notice.
    if (Array.isArray(panels[role])) {
      const bad = [];
      for (let i = 0; i < panels[role].length; i++) {
        if (isDisabledSeat(panels[role][i])) bad.push(i + 1);
      }
      if (bad.length) {
        return {
          error: {
            status: 409,
            message: `pstack panel "${role}" has disabled seat(s) [${bad.join(", ")}]; re-enable them or update the panel`,
          },
        };
      }
    }
    return { model: roles[role], from: role };
  }

  // Fallback only when the role itself was never configured.
  const chain = isPanelRole ? PANEL_FALLBACK : ["general"];
  for (const r of chain) {
    if (unavailable[r]) {
      return { error: { status: 409, message: `pstack fallback role "${r}" (for "${role}") is unavailable: ${unavailable[r]}` } };
    }
    if (roles[r]) return { model: roles[r], from: r };
  }
  return null;
}

// Enforce ceiling strictly: only lower an explicit reasoning request that exceeds `ceiling`.
// Never raise a lower level, never enable reasoning when off/none, never inject when absent.
function capThinking(body, protocol, ceiling) {
  const capNorm = normLevel(ceiling);
  const capIdx = levelIndex(capNorm);
  if (capIdx < 0) return false;

  if (protocol === "chat") {
    const cur = normLevel(body.reasoning_effort);
    if (!cur || cur === "none") return false;
    if (levelIndex(cur) <= capIdx) return false;
    body.reasoning_effort = CHAT_EFFORT[capNorm];
    return true;
  }

  if (protocol === "responses") {
    const cur = normLevel(body.reasoning && body.reasoning.effort);
    if (!cur || cur === "none") return false;
    if (levelIndex(cur) <= capIdx) return false;
    body.reasoning = Object.assign({}, body.reasoning, { effort: CHAT_EFFORT[capNorm] });
    return true;
  }

  if (protocol === "anthropic") {
    let changed = false;
    // 1. output_config.effort (Claude adaptive/effort API)
    if (body.output_config && body.output_config.effort !== undefined) {
      const cur = normLevel(body.output_config.effort);
      if (cur && cur !== "none" && levelIndex(cur) > capIdx) {
        if (capNorm === "none") {
          const nextCfg = Object.assign({}, body.output_config);
          delete nextCfg.effort;
          body.output_config = nextCfg;
          body.thinking = { type: "disabled" };
        } else {
          body.output_config = Object.assign({}, body.output_config, { effort: ANTHROPIC_EFFORT[capNorm] || "low" });
        }
        changed = true;
      }
    }
    // 2. thinking.budget_tokens (legacy extended thinking API)
    if (body.thinking && body.thinking.type === "enabled") {
      if (capNorm === "none") {
        body.thinking = { type: "disabled" };
        changed = true;
      } else if (typeof body.thinking.budget_tokens === "number") {
        const maxBudget = ANTHROPIC_BUDGET[capNorm];
        if (maxBudget !== undefined && body.thinking.budget_tokens > maxBudget) {
          body.thinking = Object.assign({}, body.thinking, { budget_tokens: maxBudget });
          changed = true;
        }
      }
    }
    return changed;
  }

  if (protocol === "gemini") {
    const tc = body.generationConfig && body.generationConfig.thinkingConfig;
    if (!tc) return false;
    let changed = false;
    if (typeof tc.thinkingBudget === "number" && tc.thinkingBudget > 0) {
      const maxBudget = GEMINI_BUDGET[capNorm];
      if (maxBudget !== undefined && tc.thinkingBudget > maxBudget) {
        tc.thinkingBudget = maxBudget;
        changed = true;
      }
    }
    if (tc.thinkingLevel !== undefined) {
      const cur = normLevel(tc.thinkingLevel);
      if (cur && cur !== "none" && levelIndex(cur) > capIdx) {
        tc.thinkingLevel = capNorm === "none" ? "NONE" : capNorm.toUpperCase();
        changed = true;
      }
    }
    return changed;
  }

  return false;
}

// Check if the request already explicitly pins a pstack group or the resolved seat model.
function alreadyPinned(askedModel, hit) {
  if (!askedModel) return false;
  if (askedModel === hit.model) return true;
  if (!hit.isSeat && askedModel.startsWith("group/pstack-")) return true;
  return false;
}

export function onRequest(body, ctx) {
  const options = ctx.options || {};
  if (options.enabled === false) return;

  const header = findHeader(body, ctx.protocol);
  if (!header) return;

  const hit = resolve(header.role, header.seat, options);
  if (hit && hit.error) {
    if (options.log) console.log(`pstack reject ${header.role}${header.seat !== undefined ? ` seat=${header.seat}` : ""}: ${hit.error.message}`);
    if (typeof ctx.reject === "function") return ctx.reject(hit.error.status, hit.error.message);
    throw new Error(hit.error.message);
  }
  if (!hit) {
    ctx.state.pstack = { role: header.role, inherit: true };
    return;
  }

  const asked = body.model;
  let mutated = false;
  if (!alreadyPinned(asked, hit)) {
    body.model = hit.model;
    mutated = true;
  }

  const ceiling = (options.thinking || {})[header.role] || (options.thinking || {})[hit.from];
  if (ceiling && options.applyThinking !== false) {
    if (capThinking(body, ctx.protocol, ceiling)) mutated = true;
  }

  ctx.state.pstack = { role: header.role, from: hit.from, asked, model: body.model, ceiling: ceiling || null };
  if (options.log) {
    console.log(`pstack ${header.role}${header.seat !== undefined ? ` seat=${header.seat}` : ""} → ${body.model} (asked ${asked})`);
  }
  return mutated ? body : undefined;
}

export const _internal = { openingBlocks, parseHeaderFromBlock, findHeader, resolve, capThinking, MARKER_LINE, WORKER_LINE };
