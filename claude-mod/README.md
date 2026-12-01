# tsukumo (Claude Code plugin)

The Claude Code side of Tsukumo. It loads in every session. In your **assistant** session it receives wakes from the router, submits them as turns, and lists drafts in a pane. In every other session it adds the read and post tools, which go through the same speak-for-me gate.

```
Slack ──Socket Mode──► router (one per machine) ──ndjson──► attach.ts ──► plugin in the assistant ──► a new turn
                         gate · inbox · drafts                            pane · card · tools
                         ▲
              call.ts ───┘  one op per tool call, from any session
```

## Install

Run `bun run setup` and `bun run deploy` in the checkout (see the [main README](../README.md)), then, once:

```sh
claude plugin marketplace add ~/.tsukumo/app/current
claude plugin install tsukumo@tsukumo
```

Claude Code loads the plugin in place through the `current` link, so the plugin, the tools and the router all come from one deployed commit. After a deploy, new sessions load the new version; run `/reload-plugins` in open ones or restart them. No `claude plugin update` is needed. If a marketplace named `tsukumo` is already there from another source, run `claude plugin marketplace remove tsukumo` first. Without a deploy (no launchd), add the checkout as the marketplace instead.

**Moving from the old env lines.** Remove `CLAUDE_CODE_PLUGIN_DIRS` (or this plugin's folder from it) and `CLAUDE_CODE_PLUGIN_DIR_WATCH` from `env` in `~/.claude/settings.json`, move the `options` under `pluginConfigs["tsukumo"]` or `pluginConfigs["tsukumo@inline"]` (whichever is there) to `pluginConfigs["tsukumo@tsukumo"].options`, run the two commands, and restart your sessions. If the env line stays, its copy replaces the installed one without saying so; Claude Code loads only one plugin of a name, so nothing runs twice.

**Working on the plugin.** `claude --plugin-dir <checkout>/claude-mod` loads the checkout's plugin in that one session in place of the installed one. Its tools still run from the deployed copy, and its options are those of `tsukumo` or `tsukumo@inline`, not `tsukumo@tsukumo`.

**Options** (only if your paths differ):

| Option | Default | Meaning |
| --- | --- | --- |
| `tsukumoDir` | the deployed copy, `~/.tsukumo/app/current`; without one the checkout the plugin is in, else `~/projects/tsukumo` | `call.ts` and `attach.ts` run from here |
| `bunPath` | `~/.bun/bin/bun` | Bun executable (the desktop app's PATH often lacks `~/.bun/bin`) |
| `assistantDir` | `~/.tsukumo/assistant` | A session started in this folder is the assistant |

## The assistant

Start it with `cd ~/.tsukumo/assistant && claude`, or a desktop Code tab in that folder. Any other session can become the assistant with `/tsukumo assistant here` (add `--take-over` if one is already attached). There is one assistant per machine; every wake goes to it.

Wakes queue behind a running turn and never interrupt a turn you typed. Up to 5 messages from one conversation come in one wake. Each wake says its tier, and chat text arrives fenced as untrusted.

## Commands

Only from a prompt you typed (another plugin or agent can't run them).

| Command | Does |
| --- | --- |
| `/tsukumo` | Open the pane |
| `/tsukumo status` | Router, accounts, connections, inbox, drafts, warnings |
| `/tsukumo assistant here [--take-over]` / `off` | Make this session the assistant / stop |
| `/tsukumo pause` / `resume` | Stop / restart wakes (messages keep queueing) |
| `/tsukumo policy` | List your rules |
| `/tsukumo policy <sender\|conversation\|kind\|default> <target> <auto\|draft\|notify\|ignore\|clear>` | Set or clear a rule |
| `/tsukumo drafts` | Drafts not in your Slack message box yet, and why |
| `/tsukumo drafts dismiss <id>` | Take a draft Slack refused off the list |
| `/tsukumo set <key> <value>` | `catchupHours`, `draftStaleHours`, `slack.workingReaction`, `notifyToSelfDm`, `sdkPostsAsPerson` (headless `claude -p` turns may post as you; off by default, their posts become drafts) |
| `/tsukumo setup` | Print the setup steps (tokens are never pasted into a chat) |

## Tools (`mcp__tsukumo__…`)

| Tool | Who | Does |
| --- | --- | --- |
| `list_conversations` | any session | Conversations you're in, with refs and kinds |
| `get_messages`, `get_message` | any | History or one message, text fenced |
| `send_as_me` | any | Post through the gate: `posted`, `queued_draft` or `refused`, with a plain `why` |
| `skip_message`, `defer_message` | assistant, or a turn you typed | No reply needed / answer later (up to 12 h) |
| `notify_person` | same | A one-line summary for you, no reply: a notification, and its inbox row stays until you dismiss it |
| `list_drafts` | any | See drafts, history included (read only: no tool sends, changes, withdraws or dismisses one) |
| `list_sessions` | any | The sessions on this machine (the assistant messages them with Claude Code's own session messaging) |
| `tsukumo_status` | any | Router, accounts, counts, warnings |

No tool can send a draft, change a rule or setting, or pick the assistant. Those are yours. A draft goes into your own Slack message box; you send it there. Once it is there it is yours and Tsukumo forgets it. Slack keeps one draft per conversation and thread, so a new draft where one already sits waits until you next send there.

**When a post goes out directly.** Only in a turn a wake started, to that wake's conversation, in `auto` tier, with nothing that commits you; or in a turn you typed. Anything else (another plugin's turn, a peer session's answer, a subagent) becomes a draft.

## Card and pane

The card above the prompt is quiet. The **assistant** session shows `❖ Slack`, then only what is pending: `· draft for Alex` (press it to open Slack there; macOS only), `· 3 drafts` (opens the pane), `· 2 waiting`, `· 1 draft blocked`, `· paused`, `· handling ✻`, `· 1 warning`. Grey with a short red message means it is not connected. Every **other** session shows nothing, unless something needs you: `❖ Slack: no session listening`, `❖ Slack disconnected` or `❖ Slack: router not reachable`. It appears after two failed checks and goes with the first good one.

The session with the assistant role, whichever it is, gets the instructions in `<assistantDir>/CLAUDE.md` as a `CLAUDE.md` of its own for as long as it has the role. If the role moves while it works on a wake, that turn ends there and the new session gets the messages.

The pane (`/tsukumo` or ☰) has: **In your Slack message box** (each draft just placed: press it to open Slack there, ✕ to take the notice off; it also goes when you post there; nothing happens to the draft), **Drafts** (drafts not in Slack yet, one collapsed row each: "Draft in #channel · blocked: you have a draft open there", "not in Slack yet: retrying" or "not placed: <Slack's reason>"; stale ones marked; opening a row shows the text and why it was held; a failed one has Dismiss; placed drafts are yours and leave the list), **Inbox** (Wake again, Dismiss), **Ignored** (Deliver, Tier ▸), **Policy**, and a **Feed** of recent messages. Buttons count as you; the assistant's pane updates live.

On your phone, drafts are in Slack itself, in each conversation's message box. Slack does not notify you about them.

## Develop

```sh
claude plugin validate claude-mod
claude plugin test claude-mod
```

Every function that receives `$` is a top-level function declaration (the validator checks it). Tool results are JSON strings.
