// Runs in claude.ai's MAIN world. Wraps fetch to watch reply streams:
//  - legacy REST: POST .../chat_conversations/<id>/(retry_)completion (SSE, JSON events)
//  - current:     POST /claudeai-rpc/...ConversationService/StreamTimeline (Connect, protobuf)
// When a reply stream the user started finishes, it tells the extension which user message the
// reply belongs to, so the extension can read /usage and show what that message cost. It also
// reads the Free plan's usage data from the stream: the `message_limit` SSE event (legacy) or the
// limits frame of the Connect stream (map of "5h" / "7d" windows).
// The page reads its own stream untouched.
(() => {
  if (window.__claudeUsageHook) return;
  window.__claudeUsageHook = true;

  const TAG = 'claude-usage-ext:message_limit';
  const LEGACY = /\/chat_conversations\/([0-9a-f-]{36})\/(retry_)?completion(\?|$)/i;
  const RPC_STREAM = /\/claudeai-rpc\/[^?]*ConversationService\/Stream[A-Za-z]*(\?|$)/;
  const RPC_SEND = /\/claudeai-rpc\/[^?]*ConversationService\/PerformAction(\?|$)/;
  const SEND_WINDOW_MS = 20 * 60 * 1000;
  const MAX_PLAIN_FRAME = 4 << 20;
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const USER_MESSAGE = '[data-testid="user-message"]';
  // A reply stream counts as the user's only if they sent/retried/edited shortly before it.
  // Opening a chat also starts a timeline stream; that one must not be billed to a message.
  const ACTION_WINDOW_MS = 20000;
  const origFetch = window.fetch;

  // ---------- what the user just did ----------

  let lastActionAt = 0;
  const ACTION_BUTTON = /send|submit|retry|regenerate|try again|save|edit/i;
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      if (e.target instanceof Element && e.target.closest('[contenteditable="true"], textarea')) lastActionAt = Date.now();
    },
    true,
  );
  document.addEventListener(
    'click',
    (e) => {
      const b = e.target instanceof Element ? e.target.closest('button') : null;
      if (!b) return;
      const name = `${b.getAttribute('aria-label') ?? ''} ${b.type === 'submit' ? 'submit' : ''} ${b.textContent ?? ''}`;
      if (ACTION_BUTTON.test(name)) lastActionAt = Date.now();
    },
    true,
  );

  // ---------- which message / conversation ----------

  const urlOf = (input) => (typeof input === 'string' ? input : input instanceof Request ? input.url : String(input));
  const methodOf = (input, init) => (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();

  /** Request body as text (protobuf bodies decode lossily, which is fine for finding ids). */
  async function bodyText(input, init) {
    try {
      const b = init?.body ?? (input instanceof Request ? await input.clone().arrayBuffer() : null);
      if (b == null) return '';
      if (typeof b === 'string') return b;
      if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return new TextDecoder().decode(b);
      if (b instanceof Blob) return await b.text();
    } catch {
      // ignore
    }
    return '';
  }

  /** Legacy JSON body: turn_message_uuids.human_message_uuid. */
  function humanUuidFromJson(text) {
    try {
      const id = JSON.parse(text)?.turn_message_uuids?.human_message_uuid;
      return typeof id === 'string' && UUID.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  /** The newest user message on the page (the one this reply answers). */
  function lastUserMessageId(conv) {
    if (conv && !location.pathname.includes(conv)) return null; // user switched chats meanwhile
    const all = document.querySelectorAll(USER_MESSAGE);
    const id = all[all.length - 1]?.closest('[data-turn-key]')?.getAttribute('data-turn-key');
    return id && UUID.test(id) ? id : null;
  }

  /** Prefer the request's id if that message is on the page; otherwise the newest user message. */
  function resolveKey(fromBody, conv) {
    if (fromBody && document.querySelector(`[data-turn-key="${fromBody}"] ${USER_MESSAGE}`)) return fromBody;
    return lastUserMessageId(conv) ?? fromBody;
  }

  const convFromPath = () => location.pathname.match(UUID)?.[0] ?? null;

  let lastSendAt = 0;
  let limitsAcceptedAt = 0;
  const sendSignalAt = () => Math.max(lastSendAt, lastActionAt);

  // ---------- fetch wrapper ----------

  window.fetch = async function (...args) {
    const [input, init] = args;
    let kind = null; // 'legacy' | 'rpc'
    let legacy = null;
    let started = 0;
    let textP = null;
    try {
      const url = urlOf(input);
      legacy = url.match(LEGACY);
      if (legacy) kind = 'legacy';
      else if (methodOf(input, init) === 'POST' && RPC_STREAM.test(url)) kind = 'rpc';
      else if (methodOf(input, init) === 'POST' && RPC_SEND.test(url)) lastSendAt = Date.now();
      if (kind) {
        started = Date.now();
        textP = bodyText(input, init);
      }
    } catch {
      kind = null;
    }

    const res = await origFetch.apply(this, args);
    try {
      if (kind && res.ok && res.body) {
        const userStarted = kind === 'legacy' || started - lastActionAt < ACTION_WINDOW_MS;
        const metaFor = async () => {
          const text = (await textP) || '';
          const conv = legacy?.[1] ?? text.match(UUID)?.[0] ?? convFromPath();
          const key = resolveKey(kind === 'legacy' ? humanUuidFromJson(text) : null, conv);
          return { conv, retry: !!legacy?.[2], key };
        };
        const post = (payload, meta) => window.postMessage({ source: TAG, payload, meta }, location.origin);
        const done =
          kind === 'rpc' && isConnectProto(res)
            ? scanConnect(res.clone().body, async (windows) => post({ type: 'message_limit', windows }, await metaFor())).then(
                () => null,
              )
            : scan(res.clone().body);
        done.then(async (ml) => {
          // Free plan data is useful either way; a cost is only recorded for user-started replies.
          if (!userStarted && !ml) return;
          post(ml, userStarted ? await metaFor() : null);
        });
      }
    } catch {
      // Never break the page.
    }
    return res;
  };

  const isConnectProto = (res) => /application\/connect\+proto/i.test(res.headers.get('content-type') ?? '');

  async function scanConnect(body, onLimits) {
    const reader = body.getReader();
    let buf = new Uint8Array(0);
    let skip = 0;
    let replySeenAt = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        let chunk = value;
        if (skip) {
          const n = Math.min(skip, chunk.length);
          skip -= n;
          chunk = chunk.subarray(n);
        }
        buf = concat(buf, chunk);
        while (!skip && buf.length >= 5) {
          const flags = buf[0];
          const len = ((buf[1] << 24) >>> 0) + (buf[2] << 16) + (buf[3] << 8) + buf[4];
          if (flags !== 0) {
            if (flags & 1) replySeenAt = Date.now();
            const avail = buf.length - 5;
            skip = Math.max(0, len - avail);
            buf = buf.subarray(Math.min(buf.length, 5 + len));
            continue;
          }
          if (len > MAX_PLAIN_FRAME) return;
          if (buf.length < 5 + len) break;
          const frame = buf.subarray(5, 5 + len);
          buf = buf.subarray(5 + len);
          const windows = limitWindows(frame);
          if (!windows) continue;
          const signal = sendSignalAt();
          const fresh = signal > limitsAcceptedAt && Date.now() - signal < SEND_WINDOW_MS && replySeenAt >= signal;
          if (!fresh) continue;
          limitsAcceptedAt = Date.now();
          onLimits(windows);
        }
      }
    } catch {
      return;
    }
  }

  function concat(a, b) {
    if (!a.length) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }

  function readVarint(b, p) {
    let x = 0;
    let shift = 0;
    for (;;) {
      if (p >= b.length || shift > 63) return null;
      const byte = b[p++];
      x += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(byte & 0x80)) return [x, p];
    }
  }

  function protoFields(b) {
    const out = [];
    let p = 0;
    while (p < b.length) {
      const k = readVarint(b, p);
      if (!k) return null;
      const n = Math.floor(k[0] / 8);
      const t = k[0] % 8;
      p = k[1];
      if (n === 0) return null;
      if (t === 0) {
        const r = readVarint(b, p);
        if (!r) return null;
        out.push({ n, t, v: r[0] });
        p = r[1];
      } else if (t === 1 || t === 5) {
        const size = t === 1 ? 8 : 4;
        if (p + size > b.length) return null;
        out.push({ n, t, v: b.subarray(p, p + size) });
        p += size;
      } else if (t === 2) {
        const r = readVarint(b, p);
        if (!r || r[1] + r[0] > b.length) return null;
        out.push({ n, t, v: b.subarray(r[1], r[1] + r[0]) });
        p = r[1] + r[0];
      } else {
        return null;
      }
    }
    return out;
  }

  function hasWindowLabel(b) {
    for (let i = 0; i + 3 < b.length; i++) {
      if (b[i] !== 0x0a || b[i + 1] !== 0x02) continue;
      if ((b[i + 2] === 0x35 && b[i + 3] === 0x68) || (b[i + 2] === 0x37 && b[i + 3] === 0x64)) return true;
    }
    return false;
  }

  function windowEntry(fields) {
    const label = fields.find((f) => f.n === 1 && f.t === 2);
    const value = fields.find((f) => f.n === 2 && f.t === 2);
    if (!label || !value || label.v.length !== 2) return null;
    const name = String.fromCharCode(label.v[0], label.v[1]);
    if (name !== '5h' && name !== '7d') return null;
    const w = protoFields(value.v);
    if (!w) return null;
    const util = w.find((f) => f.n === 3 && f.t === 1);
    const utilization = util ? new DataView(util.v.buffer, util.v.byteOffset, 8).getFloat64(0, true) : 0;
    if (!(utilization >= 0 && utilization <= 1.5)) return null;
    const ts = w.find((f) => f.n === 2 && f.t === 2);
    const secs = (ts && protoFields(ts.v))?.find((f) => f.n === 1 && f.t === 0)?.v;
    const nowSec = Date.now() / 1000;
    const plausible = typeof secs === 'number' && secs > nowSec - 3600 && secs < nowSec + 8 * 86400;
    return { name, window: { utilization, ...(plausible ? { resets_at: secs } : {}) } };
  }

  function collectWindows(b, out, depth) {
    const fields = protoFields(b);
    if (!fields) return;
    const entry = windowEntry(fields);
    if (entry) {
      out[entry.name] ??= entry.window;
      return;
    }
    if (depth >= 8) return;
    for (const f of fields) if (f.t === 2 && hasWindowLabel(f.v)) collectWindows(f.v, out, depth + 1);
  }

  function limitWindows(frame) {
    if (!hasWindowLabel(frame)) return null;
    const windows = {};
    collectWindows(frame, windows, 0);
    return windows['5h'] || windows['7d'] ? windows : null;
  }

  /** Resolves after the stream ends with its message_limit payload (null if there was none). */
  async function scan(body) {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    let found = null;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:') || !line.includes('"message_limit"')) continue;
          try {
            const evt = JSON.parse(line.slice(5));
            if (evt?.type === 'message_limit' && evt.message_limit) found = evt.message_limit;
          } catch {
            // Partial or non-JSON line: ignore.
          }
        }
        if (buf.length > 1 << 20) buf = buf.slice(-4096); // binary streams have few newlines
      }
    } catch {
      // Stream aborted (Stop button, navigation): report what we have.
    }
    return found;
  }
})();
