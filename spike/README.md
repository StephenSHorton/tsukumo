# Slack spike

A throwaway Socket Mode client that checks the facts Tsukumo v2's Slack adapter depends on (see [docs/design/v2.md](../docs/design/v2.md), step M0.2). It uses Bun's WebSocket and no SDK. It prints one JSON line per normalized event on stdout, with a `wake` field: `dm`, `mention_me`, `thread`, or `null` (feed only). (`mention_bot` only appears with a bot, which v2 does not have.) Logs go to stderr.

It type-checks but has not yet run against Slack. It is not part of `bun run typecheck` (that covers `src/` only).

## 5 steps

1. **Create the app from the manifest.** Open https://api.slack.com/apps?new_app=1, choose "From a manifest", pick the workspace and paste [`slack/manifest.json`](../slack/manifest.json). Change the app name to your own first ("<Your name>'s AI"). It sets up "me" mode only: user scopes, user events, Socket Mode, no bot user (v2 decision U5; a bot is a possible later addition, and JSON can't carry that note as a comment). Your workspace may need an admin to approve an app that asks for user scopes.

2. **Make the app-level token.** Basic Information, then App-Level Tokens, then Generate, with the scope `connections:write`. Copy the `xapp-...` token. A manifest cannot create this token.

3. **Install the app to the workspace.** Install App, then Install. Copy the **User OAuth Token** (`xoxp-...`). Keep both tokens out of the repo.

4. **Run the spike** from the repo root:
   ```sh
   export SLACK_APP_TOKEN=xapp-... SLACK_USER_TOKEN=xoxp-...
   mkdir -p .watch
   bun spike/slack-socket.ts --debug-reconnects --draft-demo | tee .watch/slack-events.jsonl
   ```
   The output holds real message text: keep it under `.watch/` (git-ignored) and never commit it.
   - `--debug-reconnects` makes Slack refresh the socket every 360 s.
   - `--draft-demo` posts drafts **only to your own self-DM**, never to anyone else.
   - `--catchup-minutes 10` (separate run) reads history from every conversation you are in before connecting: slow, and dumps their text.
   - `--bot-demo` needs a bot token and a bot user; the v2 manifest has none, so skip it.

5. **Ask a colleague to do these, and check the output:**
   - DM you. Expect `wake:"dm"`. This confirms user events arrive over Socket Mode (the main open question).
   - @mention you in a channel. Expect `mention_me`.
   - Reply in a thread you posted in. Expect `thread`.
   - Post a plain message in a channel. Expect `wake:null` (feed only).
   - React ✅ on a draft in your self-DM. Expect `kind:"approval"`.
   - Reply in a thread yourself. Expect `author:"person"`.
   - Edit a message and delete one. Expect `kind:"edit"` and `kind:"delete"`.
   - Wait for `disconnect reason=refresh_requested` and check no events were lost or repeated.
   - Note whether `draft_posted` shows `app_id_on_post` (whether user-token posts carry the app id).
   - Check `hello` for `num_connections`, and how Slack labels the draft post (the app attribution wording).
   - Check whether the draft in your self-DM made your phone notify you.

   Optional: run a second copy on another machine and watch events split between the two. That split is why each person (and each listening machine) needs its own app.
