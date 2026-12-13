# tsukumo (Claude Code plugin)

The Claude Code side of Tsukumo. It loads in every session. In your **assistant** session, the front desk, it receives wakes from the router (Slack and Discord), submits them as turns, and lists the inbox and Slack drafts in a pane. In every other session it adds the read and post tools, which go through the same speak-for-me gate.

```
Slack ───Socket Mode──►
Discord ──gateway─────► router (one per machine) ──ndjson──► attach.ts ──► plugin in the assistant ──► a new turn
                         gate · inbox · drafts                            pane · card · tools
                         ▲
              call.ts ───┘  one op per tool call, from any session
```

## Install

Run `bun run setup` (Slack) or `bun run setup discord` (Discord), and `bun run deploy`, in the checkout (see the [main README](../README.md)), then, once:

```sh
claude plugin marketplace add ~/.tsukumo/app/current
claude plugin install tsukumo@tsukumo
claude plugin install tsukumo-look@tsukumo
```

On Windows the marketplace is `"$env:USERPROFILE\.tsukumo\app\current"` (PowerShell); deploy prints the three lines with your path. `tsukumo-look` draws wakes and Tsukumo's tool calls compactly; Claude Code never lets the plugin that submitted a prompt draw it.

Claude Code loads the plugin in place through the `current` link, so the plugin, the tools and the router all come from one deployed commit. After a deploy, new sessions load the new version; run `/reload-plugins` in open ones or restart them. No `claude plugin update` is needed. If a marketplace named `tsukumo` is already there from another source, run `claude plugin marketplace remove tsukumo` first. Without a deploy (no launchd or Task Scheduler service), add the checkout as the marketplace instead.

**Moving from the old env lines.** Remove `CLAUDE_CODE_PLUGIN_DIRS` (or this plugin's folder from it) and `CLAUDE_CODE_PLUGIN_DIR_WATCH` from `env` in `~/.claude/settings.json`, move the `options` under `pluginConfigs["tsukumo"]` or `pluginConfigs["tsukumo@inline"]` (whichever is there) to `pluginConfigs["tsukumo@tsukumo"].options`, run the install commands, and restart your sessions. If the env line stays, its copy replaces the installed one without saying so; Claude Code loads only one plugin of a name, so nothing runs twice.

**Working on the plugin.** `claude --plugin-dir <checkout>/claude-mod` loads the checkout's plugin in that one session in place of the installed one. Its tools still run from the deployed copy, and its options are those of `tsukumo` or `tsukumo@inline`, not `tsukumo@tsukumo`.

**Options** (only if your paths differ):

| Option | Default | Meaning |
| --- | --- | --- |
| `tsukumoDir` | the deployed copy, `~/.tsukumo/app/current`; without one the checkout the plugin is in, else `~/projects/tsukumo` | `call.ts` and `attach.ts` run from here |
| `bunPath` | `~/.bun/bin/bun` (Windows: `~\.bun\bin\bun.exe`) | Bun executable (the desktop app's PATH often lacks `~/.bun/bin`) |
| `assistantDir` | `~/.tsukumo/assistant` | A session started in this folder is the assistant |

## The assistant

The assistant session is the front desk. Start it with `cd ~/.tsukumo/assistant && claude`, or a desktop Code tab in that folder. Any other session can become the assistant with `/tsukumo assistant here` (add `--take-over` if one is already attached). There is one assistant per machine; every wake goes to it.

Wakes queue behind a running turn and never interrupt a turn you typed. Up to 5 messages from one conversation come in one wake. Each wake says its tier, and chat text arrives fenced as untrusted.

## Replies to a working session

The assistant session is the front desk: every message is its to handle. A session that is not the front desk can also be woken, by a reply it waits for. When it sends with `send_as_me`, or calls `await_reply`, the router keeps a **reply marker** for it (3 days by default, 14 at most). A later message in that thread, or from that person in that DM, then starts a turn in that session, with the session's own note of what it was waiting for. The front desk gets the message only if that session does not take it: it is closed (after 2 minutes), it does not start on the reply within 10 minutes, or the prompt could not be submitted there. The wake is then labelled with the session and its note, so the front desk can pass it on or handle it. For 7 days after a reply marker has run out, a message there that wakes the front desk anyway (a DM, a mention, a thread you are in) carries the same label; one that only the reply marker would have made a wake stays in the feed.

Such a session runs one extra `attach.ts --role listener` child while it has reply markers, and none otherwise. It is not an assistant: it gets no wakes, no role instructions and no card. A turn started by a reply is never a wake turn: on Slack what it sends becomes a draft, on Discord it is posted as the bot. Which session a message goes to is decided from stored ids only, never from what the message says. In that turn the session may answer, skip or flag that one message, nothing else of the inbox.

Limits: 1 to 14 days per reply marker, 50 per session, a whole conversation only in a DM, and none for the front desk session (it receives everything already). A draft of a new top-level channel post gets a hint only: replies under the post you then send reach the front desk, marked as possibly for that session.

**Every session posts as you only through `send_as_me`**, never through another Slack or Discord connector: Tsukumo cannot see such a post, so no reply to it comes back. This is an instruction (the tool descriptions and one line in the system prompt); nothing enforces it.

## Commands

Only from a prompt you typed (another plugin or agent can't run them).

| Command | Does |
| --- | --- |
| `/tsukumo` | Open the pane |
| `/tsukumo status` | Router, accounts, connections, inbox, drafts, warnings |
| `/tsukumo assistant here [--take-over]` / `off` | Make this session the assistant / stop |
| `/tsukumo pause` / `resume` | Stop / restart wakes (messages keep queueing) |
| `/tsukumo policy` | List your rules, and each platform's built-in default (Slack draft, Discord auto) |
| `/tsukumo policy <sender\|conversation\|kind\|default> <target> <auto\|draft\|notify\|ignore\|clear>` | Set or clear a rule. A sender is a Slack user id (`U0789XYZ`, or `T0123ABCD/U0789XYZ`) or a Discord user id (digits; it holds in every server and in DMs). A conversation is a ref (`slack:T…/C…`, `discord:<server>/<channel>`) or a name. A kind is `dm`, `group_dm`, `private` or `channel`, after `slack` or `discord` when you have both. A default is `slack` or `discord` |
| `/tsukumo drafts` | Slack: drafts not in your message box yet, and why |
| `/tsukumo drafts dismiss <id>` | Slack: take a draft Slack refused off the list |
| `/tsukumo markers` | The replies sessions are waiting for (reply markers), as ids; names and notes are in the pane |
| `/tsukumo markers clear <id>` | Stop one: later replies there go to the front desk only |
| `/tsukumo set <key> <value>` | `catchupHours`, `draftStaleHours`, `slack.workingReaction`, `notifyToSelfDm`, `sdkPostsAsPerson` (headless `claude -p` turns may post as you; off by default, their posts become drafts) |
| `/tsukumo setup` | Print the setup steps for Slack (`bun run setup`) and Discord (`bun run setup discord`); tokens are never pasted into a chat |

## Tools (`mcp__tsukumo__…`)

| Tool | Who | Does |
| --- | --- | --- |
| `list_conversations` | any session | Conversations you're in, with refs and kinds |
| `get_messages`, `get_message` | any | History or one message, text fenced |
| `send_as_me` | any | Post through the gate: `posted`, `queued_draft` (Slack only) or `refused`, with a plain `why`. From a session that is not the front desk it also makes a reply marker (`wait_days`, 1 to 14, default 3) |
| `await_reply` | any but the front desk | Wait for a reply to something not sent with `send_as_me`: a thread, a person, or a whole DM, with a note |
| `list_markers`, `clear_marker` | any | A session's own reply markers (the front desk: every session's), and stopping one of its own |
| `skip_message`, `defer_message` | assistant, or a turn you typed; `skip_message` also in a turn a reply started, for that reply | No reply needed / answer later (up to 12 h) |
| `notify_person` | same | A one-line summary for you, no reply: a notification, and its inbox row stays until you dismiss it (on Discord nothing is sent to Discord) |
| `list_drafts` | any | Slack: see drafts, history included (read only: no tool sends, changes, withdraws or dismisses one) |
| `list_sessions` | any | The sessions on this machine, whether each is listening for replies and how many reply markers it has (the assistant messages them with Claude Code's own session messaging) |
| `tsukumo_status` | any | Router, accounts, counts, warnings; reply markers as ids, times and flags only |

Every tool takes `platform` `slack` or `discord`, and refs of either (`slack:T0123ABCD/C0456EFGH/1700000000.000100`, `discord:300000000000000001/300000000000000002/300000000000000003`; Discord DMs are under `discord:@me`). `thread` is Slack only: a Discord thread is a conversation of its own.

No tool can send a draft, change a rule or setting, or pick the assistant. Those are yours. A draft goes into your own Slack message box; you send it there. Once it is there it is yours and Tsukumo forgets it. Slack keeps one draft per conversation and thread, so a new draft where one already sits waits until you next send there.

**When a post goes out directly, on Slack.** Only in a turn a wake started, to that wake's conversation, in `auto` tier, with nothing that commits you; or in a turn you typed. Anything else (another plugin's turn, a peer session's answer, a subagent) becomes a draft.

**On Discord nothing is held.** Discord has no drafts, so what would be one on Slack is posted, as the bot. A wake at `notify` or `ignore` still refuses a reply (use `notify_person`), and a second answer to the same message is still refused. The assistant is told to send nothing that commits you there, and to flag it to you instead.

## Card and pane

The card above the prompt is quiet. The **assistant** session shows each platform you have an account on, by its mark and name (`❖ Slack`, `◈ Discord`; their logos where the surface draws them), then only what is pending: `· draft for Alex` (press it to open Slack there; macOS only), `· 3 drafts` (opens the pane), `· 2 waiting`, `· 1 draft blocked`, `· paused`, `· handling ✻`, `· 1 warning`. The draft parts are Slack's: with only Discord they never show. A grey mark and name with a short red message means that platform is not connected. Every **other** session shows nothing, unless something needs you, said in the platform's own name: `◈ Discord disconnected`, `❖ Slack disconnected` or `❖ Slack: router not reachable`. It appears after two failed checks and goes with the first good one. No session holding the assistant role is never shown: it may be on another computer, and messages wait until one takes it.

The session with the assistant role, whichever it is, gets the instructions in `<assistantDir>/CLAUDE.md` as a `CLAUDE.md` of its own for as long as it has the role. If the role moves while it works on a wake, that turn ends there and the new session gets the messages.

The pane (`/tsukumo` or ☰) has a header with each account and its state, then (with a Slack account) **In your Slack message box** (each draft just placed: press it to open Slack there, ✕ to take the notice off; it also goes when you post there; nothing happens to the draft), **Drafts** (drafts not in Slack yet, one collapsed row each: "Draft in #channel · blocked: you have a draft open there", "not in Slack yet: retrying" or "not placed: <Slack's reason>"; stale ones marked; opening a row shows the text and why it was held; a failed one has Dismiss; placed drafts are yours and leave the list), **Waiting for replies** (in every session: one row per reply marker with the session, where, its note and when it runs out, and Clear; reply markers never show in the card), **Inbox** (Wake again, Dismiss), **Ignored** (Deliver, at the platform's built-in default; Tier ▸), **Policy**, and a **Feed** of recent messages. Every row carries its platform's badge (`❖` Slack, `◈` Discord), and its text is read by that platform's markup rules (mentions, channels, emoji, links). Buttons count as you; the assistant's pane updates live.

On your phone, drafts are in Slack itself, in each conversation's message box. Slack does not notify you about them.

## Develop

```sh
claude plugin validate claude-mod
claude plugin test claude-mod
```

Every function that receives `$` is a top-level function declaration (the validator checks it). Tool results are JSON strings.
