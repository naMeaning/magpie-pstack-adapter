# magpie-pstack-adapter

Run Cursor's [pstack](https://github.com/cursor/plugins/tree/main/pstack) skills in every agent
[magpie](https://usemagpie.ai) manages (Claude Code, Codex, Pi, OpenCode, Gemini CLI, Copilot CLI
and the rest), on every computer magpie syncs.

[pi-pstack-adapter](https://github.com/elderfo/pi-pstack-adapter) does this for Pi alone. It
downloads pstack, generates a wrapper for each skill, and keeps model roles in a Pi config file.
magpie already does the downloading and syncing: its Library holds skill folders, links them
into each agent, updates them from GitHub, and syncs them through WebDAV, S3 or GitHub. This
adapter adds only what magpie lacks:

| Part | What it does |
| --- | --- |
| `pstack-magpie` skill | One host mapping for every agent: Cursor's `Task`, `AskQuestion`, `subagent_type`, model slugs, rule files and paths, mapped for Claude Code, Codex, Pi, OpenCode and others. It replaces upstream `setup-pstack`'s `.mdc` rule with magpie groups. |
| Model roles as magpie groups | Each pstack role (`feature`, `judgment`, `arena-runners`, …) is a routing group `group/pstack-<role>`. Groups live in magpie's providers, so they sync to every computer and every agent sees them as a model. There is no per-agent config file. |
| Role router (gateway middleware) | A pstack delegate's brief starts with `pstack:role=<role>` (and `seat=<n>` for a panel). The middleware sends that conversation's requests to the role's group, or to the seat's model. This makes roles work in agents whose subagent tool can't name a magpie model, such as Claude Code's `Agent`. |
| MCP tools | `magpie-pstack-adapter_roles`, `_role` and `_check`, served to every agent at magpie's `/mcp/magpie/tools`. |
| `pstack-magpie` CLI | `status`, `roles`, `set`, `unset`, `import-rule`, `check`, `sync`. |

pstack itself is not copied or changed. Its skills stay byte-for-byte as magpie fetched them.

## Install

1. **pstack skills in the library**, once on any computer (sync carries them to the others):
   in magpie, Library › Claude plugins › import `cursor/plugins` and pick `pstack`, or

   ```bash
   magpie library plugin import cursor/plugins pstack
   ```

   This also gives `poteto-agent` and `comment-sicko` as library subagents. Skills you already
   added one by one from `cursor/plugins` work too.

2. **This adapter's skill in the library**, so every agent gets the host mapping:

   ```bash
   magpie library plugin import naMeaning/magpie-pstack-adapter
   ```

3. **The magpie plugin** (the role router and MCP tools), on each computer that runs the gateway:

   ```bash
   magpie plugin add github:naMeaning/magpie-pstack-adapter
   ```

   magpie sync installs plugins added from git on your other computers too.

## Set model roles

Ask any agent to "set up pstack" (it follows `setup-pstack` with this adapter's changes), or use
the CLI in the skill folder:

```bash
S=~/.config/magpie/library/skills/pstack-magpie/scripts
node $S/pstack-magpie.mjs set general deepseek/deepseek-v4-flash thinking=low
node $S/pstack-magpie.mjs set feature sub2-spark-claude/claude-opus-5-5 thinking=high
node $S/pstack-magpie.mjs set arena-runners sub2-spark-claude/claude-opus-5-5,sub2spark-gemini/gemini-4-neon,sub2api/gpt-6.2-sol
node $S/pstack-magpie.mjs import-rule ~/.claude/rules/pstack-models.md   # bring over an existing rule
node $S/pstack-magpie.mjs status
```

`set` runs `magpie group add pstack-<role> models=… routing=order` and writes the role table into
the router's options. When you edit a `pstack-*` group in magpie's window instead, run
`pstack-magpie sync` once.

`ui-ux` is this adapter's own role, for delegates doing UI or UX work; upstream has none.

An unset role uses `general`, an unset panel uses `judgment` then `general`, and an unset
`general` inherits the model of the agent that starts the delegate, as upstream pstack does.

## How a role reaches a subagent

```text
agent spawns a delegate          brief: "pstack:role=feature\n…"
   │  (any model, e.g. Claude Code's "opus")
   ▼
magpie gateway ── role router ──► group/pstack-feature ──► first member that is up
```

The router looks for the marker only in the user text before the model's first reply: the brief.
A later message that quotes the marker changes nothing. Where the agent's tool takes a magpie
model (Codex `spawn_agent`, Pi's `subagent`), the skill also tells it to pass the group id, so
the role holds even with the plugin off.

The router only changes requests that carry a marker. Turn it off with
`magpie plugin off magpie-pstack-adapter`, or set `"enabled": false` in its options.

## Develop

```bash
npm test                                   # unit tests, Node 18+
sb=$(mktemp -d)                            # a sandboxed magpie, as magpie's plugin docs show
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add ./                            # lists: gateway middleware onRequest, tools …_check, …_role, …_roles
```

`skills/pstack-magpie/scripts/skills.json` lists each pstack 0.15.51 skill's needs (delegation,
a question tool) and executables, taken from pi-pstack-adapter's compatibility registry.

## License

MIT. pstack is MIT-licensed and copyright its authors.
