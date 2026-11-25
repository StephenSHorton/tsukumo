// Tsukumo v2 Slack spike: raw Socket Mode client, no SDK. "Me" mode first.
// Prints one JSON line per normalized event on stdout; logs go to stderr.
//
//   SLACK_APP_TOKEN=xapp-...   required (app-level token, scope connections:write)
//   SLACK_USER_TOKEN=xoxp-...  primary: who "me" is, catch-up, self-DM drafts
//   SLACK_BOT_TOKEN=xoxb-...   optional: bot @mention mode, bot "working" status
//   bun spike/slack-socket.ts [--debug-reconnects] [--catchup-minutes 60] [--draft-demo] [--bot-demo]
//
// --draft-demo: for every wake, post a DRAFT to your own self-DM (never to the
//   sender). React ✅/❌ on it yourself; that reaction is printed
//   as kind:"approval". Nothing is ever posted as you anywhere else.
// --bot-demo: on a bot @mention, bot reacts :eyes:, sets agents.sessions.setStatus,
//   replies in thread. Tests the bot "working" UX (may need features.agent_view; unverified).

type Json = Record<string, any>;

const APP_TOKEN = process.env.SLACK_APP_TOKEN ?? "";
const USER_TOKEN = process.env.SLACK_USER_TOKEN ?? "";
const BOT_TOKEN = process.env.SLACK_BOT_TOKEN ?? "";
const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const opt = (f: string) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : undefined);
const DEBUG_RECONNECTS = flag("--debug-reconnects");
const DRAFT_DEMO = flag("--draft-demo");
const BOT_DEMO = flag("--bot-demo");
const CATCHUP_MIN = Number(opt("--catchup-minutes") ?? "0");

if (!APP_TOKEN.startsWith("xapp-")) {
  console.error("SLACK_APP_TOKEN (xapp-...) is required");
  process.exit(2);
}

const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);
const emit = (o: Json) => console.log(JSON.stringify(o));

// ---------- Web API ----------
async function api(method: string, token: string, body: Json = {}): Promise<Json> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 3) {
      const wait = Number(res.headers.get("retry-after") ?? "5");
      log(`${method} rate limited, retry in ${wait}s`);
      await Bun.sleep(wait * 1000);
      continue;
    }
    const json = (await res.json()) as Json;
    if (!json.ok) log(`${method} error`, json.error, json.response_metadata ?? "");
    return json;
  }
}

// ---------- identity ----------
const me = { userId: "", botUserId: "", botId: "", teamId: "", appId: "", selfDm: "" };

async function whoami() {
  if (USER_TOKEN) {
    const u = await api("auth.test", USER_TOKEN);
    me.userId = u.user_id ?? "";
    me.teamId = u.team_id ?? "";
    // self-DM channel id (where drafts go). conversations.open with only yourself.
    const o = await api("conversations.open", USER_TOKEN, { users: me.userId });
    me.selfDm = o.channel?.id ?? "";
  }
  if (BOT_TOKEN) {
    const a = await api("auth.test", BOT_TOKEN);
    me.botUserId = a.user_id ?? "";
    me.botId = a.bot_id ?? "";
    me.teamId ||= a.team_id ?? "";
  }
  log("identity", me);
}

// ---------- ledgers ----------
class Seen {
  private m = new Map<string, number>();
  constructor(private ttlMs: number) {}
  add(key: string): boolean {
    const now = Date.now();
    if (this.m.size > 5000) for (const [k, t] of this.m) if (now - t > this.ttlMs) this.m.delete(k);
    if (this.m.has(key)) return false;
    this.m.set(key, now);
    return true;
  }
  has(key: string) {
    return this.m.has(key);
  }
}
const seenEvents = new Seen(60 * 60 * 1000); // event_id (retries, overlapping sockets)
const seenMessages = new Seen(60 * 60 * 1000); // channel:ts (app_mention + message.* for one post)
const agentPosted = new Set<string>(); // channel:ts the agent posted AS ME: never a wake (decision 2)
const myThreads = new Set<string>(); // channel:thread_ts I have posted in (thread-wake rule)
const drafts = new Map<string, Json>(); // selfDm draft ts -> original wake

// ---------- normalize ----------
function normalize(envelope: Json): Json | null {
  const p = envelope.payload ?? {};
  const e = p.event ?? {};
  const auth = (p.authorizations ?? [])[0] ?? {};
  const base = {
    platform: "slack",
    event_id: p.event_id,
    event_time: p.event_time,
    retry_attempt: envelope.retry_attempt ?? 0,
    retry_reason: envelope.retry_reason ?? "",
    team: p.team_id,
    // Which install's view delivered it. Slack lists ONE authorization even if both
    // the user and bot installs can see the event (decision 4).
    via_user: auth.user_id,
    via_is_bot: auth.is_bot,
    event_type: e.type,
  };

  if (e.type === "reaction_added") {
    const isApproval = e.user === me.userId && e.item?.channel === me.selfDm;
    return {
      ...base,
      kind: isApproval ? "approval" : "reaction",
      user: e.user,
      reaction: e.reaction,
      channel: e.item?.channel,
      ts: e.item?.ts,
      item_user: e.item_user,
      draft_for: isApproval ? (drafts.get(e.item?.ts)?.ts ?? null) : undefined,
    };
  }
  if (e.type !== "message" && e.type !== "app_mention") return { ...base, kind: "other", raw: e };

  const sub: string | undefined = e.subtype;
  if (sub === "message_changed") {
    const m = e.message ?? {};
    return { ...base, kind: "edit", channel: e.channel, ts: m.ts, thread_ts: m.thread_ts ?? null, user: m.user, text: m.text, edited_by: m.edited?.user, author: author(e.channel, m) };
  }
  if (sub === "message_deleted") {
    return { ...base, kind: "delete", channel: e.channel, ts: e.deleted_ts, thread_ts: e.previous_message?.thread_ts ?? null };
  }
  if (sub === "message_replied" || sub === "channel_join" || sub === "channel_leave") {
    return { ...base, kind: "other", subtype: sub };
  }
  if (!seenMessages.add(`${e.channel}:${e.ts}`)) return null;

  const text: string = e.text ?? "";
  const thread = e.thread_ts ?? null;
  const who = author(e.channel, e);
  const isDm = e.channel_type === "im";
  if (who === "person" && thread) myThreads.add(`${e.channel}:${thread}`);
  if (who === "person" && !thread) myThreads.add(`${e.channel}:${e.ts}`); // replies to my top-level post

  // Wake rules (decision 1). Self-DM is the approval surface, never a wake.
  let wake: string | null = null;
  if (who === "other") {
    if (isDm && e.channel !== me.selfDm) wake = "dm";
    else if (me.userId && text.includes(`<@${me.userId}>`)) wake = "mention_me";
    else if (e.type === "app_mention" || (me.botUserId && text.includes(`<@${me.botUserId}>`))) wake = "mention_bot";
    else if (thread && (myThreads.has(`${e.channel}:${thread}`) || e.parent_user_id === me.userId)) wake = "thread";
  }
  return {
    ...base,
    kind: "message",
    subtype: sub ?? null,
    channel: e.channel,
    channel_type: e.channel_type ?? null, // im | mpim | channel | group
    ts: e.ts,
    thread_ts: thread, // null = top-level; reply with thread_ts = ts
    parent_user_id: e.parent_user_id ?? null,
    user: e.user,
    bot_id: e.bot_id ?? null,
    app_id: e.app_id ?? null,
    text,
    files: (e.files ?? []).map((f: Json) => ({ id: f.id, name: f.name, mimetype: f.mimetype })),
    author: who, // person | agent_as_me | bot | other
    wake, // null = feed only
  };
}

// "person" = typed by me (real signal: withdraws drafts); "agent_as_me" = posted by the
// agent with my token (ledger hit, never a wake); "bot" = our bot.
function author(channel: string, m: Json): "person" | "agent_as_me" | "bot" | "other" {
  if (me.botId && m.bot_id === me.botId) return "bot";
  if (me.botUserId && m.user === me.botUserId) return "bot";
  if (me.userId && m.user === me.userId) {
    if (agentPosted.has(`${channel}:${m.ts}`)) return "agent_as_me";
    // Secondary hint (verify in the spike): user-token posts may carry our app_id.
    if (m.app_id && me.appId && m.app_id === me.appId) return "agent_as_me";
    return "person";
  }
  return "other";
}

// ---------- demos ----------
async function draftDemo(ev: Json) {
  if (!USER_TOKEN || !me.selfDm || ev.kind !== "message" || !ev.wake) return;
  const text = `Draft reply (${ev.wake}) to <@${ev.user}> in <#${ev.channel}>:\n> ${String(ev.text).slice(0, 300)}\n\n_spike draft text here_ - react ✅ to send, ❌ to discard`;
  const r = await api("chat.postMessage", USER_TOKEN, { channel: me.selfDm, text });
  if (r.ok) {
    agentPosted.add(`${r.channel}:${r.ts}`); // record BEFORE the echo arrives (it may race; see notes)
    drafts.set(r.ts, ev);
    emit({ kind: "draft_posted", self_dm: r.channel, draft_ts: r.ts, for_ts: ev.ts, app_id_on_post: r.message?.app_id ?? null, bot_id_on_post: r.message?.bot_id ?? null });
  }
}

async function botDemo(ev: Json) {
  if (!BOT_TOKEN || ev.kind !== "message" || ev.wake !== "mention_bot") return;
  const channel = ev.channel;
  const thread_ts = ev.thread_ts ?? ev.ts;
  await api("reactions.add", BOT_TOKEN, { channel, timestamp: ev.ts, name: "eyes" });
  const st = await api("agents.sessions.setStatus", BOT_TOKEN, { channel_id: channel, thread_ts, status: "processing" });
  emit({ kind: "bot_demo", step: "setStatus", ok: st.ok, error: st.error ?? null });
  await Bun.sleep(4000);
  await api("chat.postMessage", BOT_TOKEN, { channel, thread_ts, text: `spike saw: ${String(ev.text).slice(0, 200)}` });
  await api("agents.sessions.setStatus", BOT_TOKEN, { channel_id: channel, thread_ts, status: "active" });
  await api("reactions.remove", BOT_TOKEN, { channel, timestamp: ev.ts, name: "eyes" });
}

// ---------- catch-up (user token) ----------
// Socket Mode has no replay: events while no socket is open are retried for a short
// window only. Real router: store last seen ts per conversation, then on start
// conversations.history(oldest=last) + conversations.replies for threads with new replies.
async function catchup(minutes: number) {
  if (!USER_TOKEN) return log("--catchup-minutes needs SLACK_USER_TOKEN");
  const oldest = String(Date.now() / 1000 - minutes * 60);
  let cursor: string | undefined;
  const convs: Json[] = [];
  do {
    const r = await api("users.conversations", USER_TOKEN, { types: "public_channel,private_channel,mpim,im", exclude_archived: true, limit: 200, cursor });
    convs.push(...(r.channels ?? []));
    cursor = r.response_metadata?.next_cursor || undefined;
  } while (cursor);
  log(`catch-up over ${convs.length} conversations since ${minutes}m`);
  for (const c of convs) {
    const r = await api("conversations.history", USER_TOKEN, { channel: c.id, oldest, limit: 200 });
    for (const m of r.messages ?? []) {
      emit({ platform: "slack", kind: "catchup", channel: c.id, ts: m.ts, thread_ts: m.thread_ts ?? null, reply_count: m.reply_count ?? 0, latest_reply: m.latest_reply ?? null, user: m.user, text: m.text });
    }
  }
}

// ---------- Socket Mode ----------
let connSeq = 0;
let backoff = 1000;

async function openUrl(): Promise<string> {
  const res = await fetch("https://slack.com/api/apps.connections.open", {
    method: "POST",
    headers: { Authorization: `Bearer ${APP_TOKEN}`, "Content-Type": "application/x-www-form-urlencoded" },
  });
  const j = (await res.json()) as Json;
  if (!j.ok && ["invalid_auth", "not_authed", "token_revoked"].includes(j.error)) {
    console.error(`apps.connections.open: ${j.error} (check SLACK_APP_TOKEN)`);
    process.exit(2);
  }
  if (!j.ok) throw new Error(`apps.connections.open: ${j.error}`);
  return DEBUG_RECONNECTS ? `${j.url}&debug_reconnects=true` : j.url;
}

async function connect(reason: string): Promise<void> {
  const id = ++connSeq;
  let url: string;
  try {
    url = await openUrl();
  } catch (err) {
    log(`conn#${id} open failed (${reason}):`, String(err), `retry in ${backoff}ms`);
    setTimeout(() => connect("retry"), backoff);
    backoff = Math.min(backoff * 2, 60_000);
    return;
  }
  const ws = new WebSocket(url);
  let replaced = false;
  // bring up the successor before this socket goes; events may land on either
  const replace = (why: string) => {
    if (replaced) return;
    replaced = true;
    connect(why);
  };

  ws.onopen = () => log(`conn#${id} open (${reason})`);
  ws.onmessage = (msg) => {
    let env: Json;
    try {
      env = JSON.parse(String(msg.data));
    } catch {
      return log(`conn#${id} non-JSON frame`);
    }
    if (env.type === "hello") {
      backoff = 1000;
      me.appId = env.connection_info?.app_id ?? me.appId;
      log(`conn#${id} hello num_connections=${env.num_connections} ttl~${env.debug_info?.approximate_connection_time}s`);
      return;
    }
    if (env.type === "disconnect") {
      log(`conn#${id} disconnect reason=${env.reason}`);
      if (env.reason === "link_disabled") {
        log("Socket Mode was turned off for this app; exiting");
        process.exit(1);
      }
      replace(env.reason); // warning or refresh_requested
      if (env.reason === "refresh_requested") setTimeout(() => ws.close(1000), 2000);
      return;
    }
    // ack every envelope immediately, duplicates included
    if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
    if (env.type !== "events_api") {
      emit({ platform: "slack", kind: "envelope", type: env.type });
      return;
    }
    const eventId = env.payload?.event_id;
    if (eventId && !seenEvents.add(eventId)) {
      log(`conn#${id} dup event_id ${eventId} (retry_attempt=${env.retry_attempt ?? 0})`);
      return;
    }
    const ev = normalize(env);
    if (!ev) return;
    emit({ ...ev, conn: id });
    if (DRAFT_DEMO) draftDemo(ev).catch((e) => log("draft demo failed", String(e)));
    if (BOT_DEMO) botDemo(ev).catch((e) => log("bot demo failed", String(e)));
  };
  ws.onclose = (e) => {
    log(`conn#${id} closed code=${e.code}`);
    if (!replaced) {
      setTimeout(() => replace("closed"), backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
  };
  ws.onerror = () => log(`conn#${id} socket error`);
}

await whoami();
if (CATCHUP_MIN > 0) await catchup(CATCHUP_MIN);
await connect("start");
export {};
