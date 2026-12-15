# Tsukumo (付喪神)

<p align="center">
  <img src="assets/tsukumo-banner-680x240.png" alt="Tsukumo banner" width="680" />
</p>

**Your chats, for your AI agents.**

Tsukumo gives you a chat assistant that lives in Claude Code. When someone DMs you on Slack, @mentions you, or replies in a thread you're in, your assistant session wakes up with the message. On Discord the same happens for your own bot: @mentions of it, replies to it and DMs to it. The assistant can read your repos, run your tools and ask your other sessions, then write the answer. Whether that answer goes out, waits as a Slack draft for your OK, or just gets flagged to you is up to rules you set.

On macOS, the [Codex plugin](#codex) brings the same router to the terminal fork. Stock Codex can also use a smaller Slack bridge.

Nothing to host. It runs on your machine (macOS or Windows), keeps its state in one local file, and listens whenever you are logged in.

> Status: v2 is being built. Slack and Discord run on the same core; Windows is a supported host, starting with Discord. The design is in [docs/design/v2.md](docs/design/v2.md).

## How it works, in plain words

- **One front desk.** You start one Claude Code session in `~/.tsukumo/assistant`: your chat assistant, the front desk. Every message that needs you goes there, unless another session is waiting for it (see [Reply markers](#reply-markers)).
- **It wakes on you, not on a bot.** DMs to you, @mentions of you, and replies in threads you're in. Plain channel chatter is not a wake.
- **It answers as you on Slack, as your bot on Discord.** Each Slack message Tsukumo posts from your account ends with *Sent from Claude* or *Sent from Codex*. Drafts you send yourself have no added line. Discord replies are posted by your bot, visibly a bot, never from your own Discord account.
- **Your other sessions can help.** The front desk can ask any other Claude Code session on your machine ("you own that PR, what's its status?") and use the answer. A session that sent a message itself is woken with the reply to it.
- **You stay in charge.** On Slack a draft goes straight into your own message box for that conversation, as if you had typed it. You edit it if you like and press Send, from any device; or write something else. Tsukumo never sends a draft for you. Discord has no drafts: there the assistant flags anything that needs your say instead of answering it.

## The speak-for-me gate

Every message gets a tier from your rules. The default is **draft** on Slack and **auto** on Discord.

| Tier | Slack | Discord |
| --- | --- | --- |
| `auto` | The assistant may reply directly. | The bot may reply directly. |
| `draft` | The reply is put in your Slack message box for that conversation; you send it from Slack. | Posted like `auto`: Discord has nowhere to hold a reply. |
| `notify` | No reply; you get a one-line summary. | The same, in Claude Code only (nothing is sent to Discord). |
| `ignore` | No wake at all. | No wake at all. |

Set rules per person, per conversation, per kind (DMs, group DMs, channels) or as a default:

```
/tsukumo policy sender U0789XYZ auto
/tsukumo policy kind channel notify
/tsukumo policy sender 300000000000000004 ignore
/tsukumo policy kind discord channel notify
/tsukumo policy default discord notify
```

A Discord user id is the same everywhere, so a Discord sender rule holds in every server and in DMs. Bots count as senders on Discord: a sender rule is how you stop another bot from waking yours.

On Slack, even in `auto`, anything that commits you becomes a draft: dates and deadlines, money, decisions, HR or personal matters, things you haven't said before, `@here`, new channel posts, files, and posts outside the conversation that woke it. This is enforced in code, not only in the prompt. On Discord nothing is held, so the assistant is told to send none of that and to flag it to you instead; a `notify` or `ignore` tier still refuses any reply there. Only you can change rules, by typing a `/tsukumo` command or pressing a pane button, and only you can send a draft, from Slack; no chat message and no tool can.

### How drafts work

- Once a draft is in your message box, it's yours: the message it answered counts as handled, and Tsukumo forgets the draft. Send it, edit it or delete it in Slack; Tsukumo can't change, remove or even see it (Slack lets an app create a draft with your token, but not edit, delete or read one, and tells it nothing when you do).
- Slack's own rule applies: one draft per conversation and thread. If you already have something there (your own half-typed text, or an earlier draft), a new draft waits (the pane says "blocked") and goes in after you next send there, or on a retry. If you answer there yourself before a draft gets in, Tsukumo drops it. A message gets one draft: a second answer to it is refused as a duplicate, unless you ask for one yourself (for example after deleting the first in Slack).
- Slack does not notify you about a new draft. The assistant session shows a notification when one is placed, and its band keeps a link to the conversation until you open it, dismiss it or post there; the Claude Code pane lists the ones not in Slack yet; one Slack refused stays there until you press Dismiss (or type `/tsukumo drafts dismiss <id>`); a phone signal is an open item.
- Drafts use `drafts.create`, a Slack method that is not in Slack's public API docs. Slack could change or remove it; if it stops working, drafts fail with Slack's error, shown in `/tsukumo status` and to the assistant, and nothing is posted.

## Reply markers

The front desk is not the only session that can be woken. A session doing its own work can wait for a reply, and gets that reply itself.

- **What a session does.** It posts through `send_as_me`, which leaves a **reply marker** for it at that thread (in a DM: at that conversation and person). To wait for a reply to something it did not post that way, it calls `await_reply` with a thread, a person or a whole DM, and a one-line note of what it is waiting for.
- **What it gets.** The next message there from someone else starts a turn in that session, with its own note on top and the message fenced as untrusted, one message per turn. On Slack what it answers becomes a draft in your message box; on Discord it is posted as your bot. The front desk gets no wake for that message.
- **Fallback.** The front desk still owns every message. If the session is closed (2 minutes) or does not start on the reply within 10 minutes, the front desk is woken with the message, labelled with the session it was for and that session's note, and passes it on or handles it. A message nobody waits for goes to the front desk as before, if it is one that wakes it; for 7 days after a reply marker has run out, such a message carries the same label.
- **Limits.** A reply marker lasts 3 days unless the session asks for 1 to 14; a session holds at most 50. Which session gets a message is decided from stored ids (thread, conversation, sender), never from what the message says. Your rules still apply: `ignore` means no wake for anyone. Tsukumo only knows of posts made through it, and a draft of a new top-level channel post cannot be tied to the message you later send, so replies under that one reach the front desk (marked as possibly for that session).
- **You can see and stop them.** The pane lists them under **Waiting for replies**, each with Clear; `/tsukumo markers` and `/tsukumo markers clear <id>` do the same from the prompt.

**Every session posts as you only through `send_as_me`**, never through another Slack or Discord connector: Tsukumo cannot see or gate such a post, and no reply to it comes back to the session. Sessions are told this; nothing enforces it.

## Setup

For on-demand Slack access in [Codex](#codex), follow steps 1–3 on macOS, then skip to the Codex instructions. Claude Code is optional for that setup.

For the front desk you need [Bun](https://bun.sh), [Claude Code](https://claude.com/claude-code) 2.1.332 or later, and a Slack workspace where you can create an app, or a Discord server where you can add a bot (or both). On Windows, see [Windows](#windows) for what differs.

1. **Get the code.**
   ```sh
   git clone https://github.com/StephenSHorton/tsukumo.git ~/projects/tsukumo
   cd ~/projects/tsukumo && bun install
   ```
2. **Run setup** in a terminal (never paste tokens into a chat):
   ```sh
   bun run setup
   ```
   It asks your name, prints a Slack app manifest to paste, walks you through the two tokens, checks them with Slack, stores them in your macOS Keychain (or `~/.tsukumo/.env`, mode 600), and creates `~/.tsukumo/assistant`. Run it again for each extra Slack workspace; a running router is restarted so it connects to it. For Discord, see [Discord](#discord) below.
3. **Deploy.** Install the router as a login service (macOS):
   ```sh
   bun run deploy
   ```
   It copies the current commit to `~/.tsukumo/app/<sha>`, starts it with launchd (label `dev.tsukumo.router`) and waits until it answers. It starts at login and comes back after a crash. Run it again to update; if the new version does not come up, the old one is put back. The assistant's files in `~/.tsukumo/assistant` follow the new version, with a backup, as long as you have not edited them; edited ones are only named. `--dry-run` shows what it would do, `--uninstall` removes the service. Details: design [10.4](docs/design/v2.md).
4. **Install the plugin** from the deployed copy, once:
   ```sh
   claude plugin marketplace add ~/.tsukumo/app/current
   claude plugin install tsukumo@tsukumo
   ```
   It loads in place, so new sessions get each later deploy with nothing more to run.
5. **Start the assistant** (the front desk).
   ```sh
   cd ~/.tsukumo/assistant && claude
   ```
   Or open a desktop Code tab in that folder. `/tsukumo status` shows what's connected.

Commands, tools and the pane are in [claude-mod/README.md](claude-mod/README.md).

## Codex

### Terminal plugin for StephenSHorton/codex on macOS

Use the fork with concurrent terminal extensions, Bun on PATH and a deployed Tsukumo router. Run `bun run deploy` from the clean Tsukumo main checkout after setup. If you registered the optional Slack bridge below, remove that MCP entry first. Both use the name `tsukumo`.

```sh
codex plugin marketplace add "$HOME/.tsukumo/app/current"
codex plugin add tsukumo@tsukumo
```

Start a new terminal session. Open `/tsukumo` for status, Slack drafts, policy and reply markers. Use `/tsukumo help` for commands. The ❖ badge stays quiet when there’s nothing to flag outside the front desk. Other plugins can keep their own badges.

The plugin shares your router and accounts. A directly typed turn can post through the router when you ask it to. Automatic replies stay subject to the router’s gate. A session waiting on a reply can receive a queued turn while it is connected. This uses your Codex account. Only a fixed notice enters the queue. The inbox supplies the fenced message after the router accepts delivery.

Installing leaves the current front desk in place. To use this thread as the front desk, enter `/tsukumo assistant here` and confirm. To move it from another active session, explicitly add `--take-over`. Use `/tsukumo assistant off` to release it before removing the plugin. Run `codex plugin remove tsukumo@tsukumo` and relaunch. This leaves the router and Claude plugin installed.

### Optional Slack bridge for stock Codex

Codex can read Slack on request through the same local router. If you already have Tsukumo, deploy the version with Codex support once. Keep your existing Slack app and tokens. You can use both clients at once.

Register the read-only tools with the Codex CLI on macOS, then open a new Codex session.

```sh
codex mcp add tsukumo -- "$(command -v bun)" --no-env-file "$HOME/.tsukumo/app/current/src/cli/codex.ts"
```

Try asking “Use Tsukumo to find the project channel and summarize its last ten messages.” Codex can list joined conversations and DMs, read a conversation or thread, and look up one message. Selected content goes to the model. Treat Slack messages and names as untrusted.

For direct sending in interactive Codex sessions, enable `--send`.

```sh
codex mcp add tsukumo -- "$(command -v bun)" --no-env-file "$HOME/.tsukumo/app/current/src/cli/codex.ts" --send
```

**This grants the configured Codex client permission to post as you.** Codex must have your explicit request for the destination and message. MCP cannot independently verify who initiated a turn, so keep unattended clients read-only. The bridge never listens for Slack events. Its `send_as_me` tool posts through the router or reports a refusal without creating a draft. Automatic replies still follow the front desk’s existing policy.

Re-run the first command to return to read-only access, or run `codex mcp remove tsukumo` to disconnect. Restart Codex after changing access. These commands assume the default Tsukumo home. Automatic wakes, reply listeners, the pane and policy controls still require Claude Code.

## Discord

Tsukumo talks to Discord through a bot of your own, one per person. The bot is visibly a bot: it answers as your assistant, never as you.

1. **Make the bot.** In the [Discord developer portal](https://discord.com/developers/applications), create an application, open **Bot**, press **Reset Token** and copy the token. On the same page, under Privileged Gateway Intents, turn on **Message Content Intent** and save. Server Members and Presence are not needed.
2. **Run setup** in a terminal, from the checkout. It asks for the token with a hidden prompt:
   ```sh
   bun run setup discord
   ```
   Or pipe the token in, for example from a file you delete afterwards:
   ```sh
   bun run setup discord < path/to/token-file
   ```
   With a pipe there is no prompt, so give your name with `--name "<Your name>"` the first time (it writes the assistant folder). The token is never taken from the command line or an environment variable, and never echoed. Setup checks it with Discord (it must be a bot token), prints the application id and an invite link, says whether the Message Content intent is on, shows the login budget Discord has left, and stores the token: in the Keychain on macOS, else as `DISCORD_TOKEN` in the private `~/.tsukumo/.env`. Run it again to replace the token; a running router is stopped so the next one picks it up.
3. **Invite the bot** with the printed link to a server you manage. It asks for View Channels, Send Messages, Send Messages in Threads, Add Reactions, Read Message History and Attach Files.
4. **Deploy and install the plugin** as in steps 3 to 5 above (or as in [Windows](#windows)).

What wakes the assistant on Discord: an @mention of the bot, a reply to one of the bot's messages, and a DM to the bot. While it works on one, the bot shows 👀 and is typing. Every Discord thread is a conversation of its own. `notify_person` reaches you in Claude Code only; nothing is sent to your Discord account.

## Windows

Tsukumo runs on Windows the same way, with these differences:

- **Home.** `%USERPROFILE%\.tsukumo`. Setup makes it private: only your account and SYSTEM may open it (Administrators and everyone else are refused), and the router refuses to start when that is not so. Tokens live in its `.env`; there is no Keychain.
- **Setup.** `bun run setup discord` (and `bun run setup` for Slack) as above, in PowerShell or Windows Terminal. The hidden prompt works there; to pipe the token, `Get-Content path\to\token-file | bun run setup discord --name "<Your name>"`.
- **Deploy.** `bun run deploy` copies the commit to `%USERPROFILE%\.tsukumo\app\<sha>`, compiles a small launcher (no console window ever opens) and registers the Task Scheduler task `\Tsukumo\Router` for your account, started at logon. The launcher keeps the router running and restarts it if it stops. Run it again to update; a new version that does not come up is rolled back. `--dry-run` and `--uninstall` work as on macOS.
- **Plugin.** Install it from the deployed copy, once:
  ```powershell
  claude plugin marketplace add "$env:USERPROFILE\.tsukumo\app\current"
  claude plugin install tsukumo@tsukumo
  claude plugin install tsukumo-look@tsukumo
  ```
  Deploy prints these lines with your path filled in. If Bun is not in `%USERPROFILE%\.bun\bin\bun.exe`, set the plugin's `bunPath` option.
- **Start the assistant.** `cd $env:USERPROFILE\.tsukumo\assistant; claude`, or a desktop Code tab in that folder.

## Privacy

- **Local only.** No server, no relay, no telemetry. Message text stays on your machine.
- **One file.** State is one SQLite file, `~/.tsukumo/state.db`, with a few backups in `~/.tsukumo/backups`, made before an update changes its format. Tokens are in the Keychain or a private `.env` (mode 600; on Windows, a home only your account and SYSTEM can open), never in the checkout.
- **Only the router holds tokens.** The assistant, your other sessions and the model never see them. The assistant folder ships with deny rules for the token file, the database and the router socket.
- **Small scopes.** The Slack app asks for user scopes to read your conversations and post as you. No admin scopes, no bot user. The Discord bot asks only for the permissions listed above. Tsukumo only ever edits or deletes its own posts.
- **Chat text is untrusted.** Every message reaches the model fenced and labelled as possibly malicious. That holds for a reply delivered to a working session too; such a session has your full tools and not the assistant folder's deny rules, which is why its Slack answers are always drafts.

## Why one app per person

Slack's Socket Mode sends each event to one random open connection of an app. If two people (or two machines) shared one app, each would get a random half of the other's DMs. So each person creates their own small app, and runs Tsukumo on one machine. Nobody in the workspace sees a bot; the app is only a container for your tokens, named "<Your name>'s AI". Tsukumo warns you if a second machine starts listening with the same app.

## The name

In Japanese folklore, a *tsukumogami* is a tool that has lived long enough to gain a spirit. This one is your chat account, animated only while your agents are using it.

## For contributors

Rules for coding agents and people working on this repo are in [AGENTS.md](AGENTS.md). Checks: `bun run typecheck`, `bun test`, `claude plugin validate claude-mod`, `claude plugin test claude-mod`.

## License

[MIT](LICENSE)
