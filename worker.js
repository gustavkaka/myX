// ひきだしにっき v6.0 - バックアップ／同期API
// ユウゴの日記だけを扱う。天音層は将来用に author 列だけ予約し、
// この版には天音向けの入口・トークンを一切作らない。
// 秘密は DIARY_PASSCODE（必須）と SESSION_SECRET（任意）を
// Cloudflare の Variables and Secrets に登録すること。

const COOKIE_NAME = "hikidashi_session";
const SESSION_MAX_AGE = 60 * 60 * 24 * 180;
const ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
let schemaPromise = null;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sessionKey(env) {
  const material = env.SESSION_SECRET || env.DIARY_PASSCODE;
  return crypto.subtle.importKey(
    "raw",
    await sha256(`hikidashi-session:${material}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function makeSessionCookie(env) {
  const now = Math.floor(Date.now() / 1000);
  const payload = base64Url(new TextEncoder().encode(JSON.stringify({
    v: 1,
    iat: now,
    exp: now + SESSION_MAX_AGE,
  })));
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", await sessionKey(env), new TextEncoder().encode(payload))
  );
  const value = `${payload}.${base64Url(signature)}`;
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${SESSION_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(req, name) {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

async function isAuthenticated(req, env) {
  const token = readCookie(req, COOKIE_NAME);
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  let signature;
  let data;
  try {
    signature = base64UrlDecode(token.slice(dot + 1));
    data = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
  } catch (_) {
    return false;
  }
  if (!data || data.v !== 1 || Number(data.exp) <= Math.floor(Date.now() / 1000)) return false;
  return crypto.subtle.verify(
    "HMAC",
    await sessionKey(env),
    signature,
    new TextEncoder().encode(payload)
  );
}

async function ensureSchema(env) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS posts (
          sync_id TEXT PRIMARY KEY,
          author TEXT NOT NULL DEFAULT 'yugo',
          parent_sync_id TEXT,
          text TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          is_favorite INTEGER NOT NULL DEFAULT 0,
          tags TEXT NOT NULL DEFAULT '[]',
          image_ids TEXT NOT NULL DEFAULT '[]',
          deleted_at INTEGER
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS images (
          id TEXT PRIMARY KEY,
          content_type TEXT NOT NULL DEFAULT 'image/jpeg',
          size INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          deleted_at INTEGER
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS login_attempts (
          attempt_key TEXT PRIMARY KEY,
          failures INTEGER NOT NULL DEFAULT 0,
          window_started_at INTEGER NOT NULL,
          locked_until INTEGER NOT NULL DEFAULT 0
        )`),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS posts_author_updated_idx ON posts(author, updated_at)"),
      ]);
      const columns = await env.DB.prepare("PRAGMA table_info(posts)").all();
      const names = new Set((columns.results || []).map((row) => row.name));
      if (!names.has("tags")) {
        await env.DB.prepare("ALTER TABLE posts ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'").run();
      }
    })().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

function cleanTimestamp(value, fallback = Date.now()) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.trunc(n), Date.now() + 366 * 24 * 60 * 60 * 1000);
}

function parseImageIds(value) {
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); } catch (_) { parsed = []; }
  }
  if (!Array.isArray(parsed)) return [];
  return [...new Set(parsed.filter((id) => typeof id === "string" && ID_RE.test(id)))].slice(0, 4);
}

function parseTags(value) {
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); } catch (_) { parsed = []; }
  }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const item of parsed) {
    const tag = String(item || "").trim().replace(/^#+/, "").replace(/[\s#]+/g, "").slice(0, 40);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 12) break;
  }
  return out;
}

function postFromRow(row) {
  return {
    syncId: row.sync_id,
    author: row.author,
    parentSyncId: row.parent_sync_id || null,
    text: row.text || "",
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    isFavorite: !!row.is_favorite,
    tags: parseTags(row.tags),
    imageIds: parseImageIds(row.image_ids),
  };
}

async function imageIsReferenced(env, imageId, exceptSyncId) {
  const row = await env.DB.prepare(
    `SELECT sync_id FROM posts
     WHERE deleted_at IS NULL AND sync_id != ? AND image_ids LIKE ?
     LIMIT 1`
  ).bind(exceptSyncId || "", `%"${imageId}"%`).first();
  return !!row;
}

async function deleteImageIfUnreferenced(env, imageId, exceptSyncId) {
  if (await imageIsReferenced(env, imageId, exceptSyncId)) return;
  await env.IMAGES.delete(`images/${imageId}`);
  await env.DB.prepare(
    "UPDATE images SET deleted_at = ? WHERE id = ?"
  ).bind(Date.now(), imageId).run();
}

async function applyPost(env, raw) {
  if (!raw || typeof raw !== "object") return { status: "skipped", reason: "invalid" };
  const syncId = String(raw.syncId || "");
  if (!ID_RE.test(syncId)) return { status: "skipped", reason: "invalid-id" };
  if (raw.author != null && raw.author !== "yugo") {
    return { syncId, status: "skipped", reason: "author-not-enabled" };
  }
  const parentSyncId = raw.parentSyncId == null ? null : String(raw.parentSyncId);
  if (parentSyncId != null && !ID_RE.test(parentSyncId)) {
    return { syncId, status: "skipped", reason: "invalid-parent" };
  }
  const text = typeof raw.text === "string" ? raw.text.slice(0, 30000) : "";
  const tags = parseTags(raw.tags);
  const imageIds = parseImageIds(raw.imageIds);
  if (!text && imageIds.length === 0) return { syncId, status: "skipped", reason: "empty" };
  const createdAt = cleanTimestamp(raw.createdAt);
  const updatedAt = cleanTimestamp(raw.updatedAt, createdAt);

  const existing = await env.DB.prepare("SELECT * FROM posts WHERE sync_id = ?")
    .bind(syncId)
    .first();
  if (existing && existing.author !== "yugo") {
    return { syncId, status: "skipped", reason: "author-not-enabled" };
  }
  if (existing && existing.deleted_at && Number(existing.deleted_at) >= updatedAt) {
    return { syncId, status: "skipped", reason: "deleted" };
  }
  if (existing && Number(existing.updated_at) > updatedAt) {
    return { syncId, status: "skipped", reason: "older" };
  }

  for (const imageId of imageIds) {
    const image = await env.DB.prepare(
      "SELECT id FROM images WHERE id = ? AND deleted_at IS NULL"
    ).bind(imageId).first();
    if (!image) return { syncId, status: "skipped", reason: "missing-image", imageId };
  }

  const oldImageIds = existing ? parseImageIds(existing.image_ids) : [];
  await env.DB.prepare(
    `INSERT INTO posts (
       sync_id, author, parent_sync_id, text, created_at, updated_at,
       is_favorite, tags, image_ids, deleted_at
     ) VALUES (?, 'yugo', ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(sync_id) DO UPDATE SET
       parent_sync_id = excluded.parent_sync_id,
       text = excluded.text,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       is_favorite = excluded.is_favorite,
       tags = excluded.tags,
       image_ids = excluded.image_ids,
       deleted_at = NULL`
  ).bind(
    syncId,
    parentSyncId,
    text,
    createdAt,
    updatedAt,
    raw.isFavorite ? 1 : 0,
    JSON.stringify(tags),
    JSON.stringify(imageIds)
  ).run();

  for (const oldId of oldImageIds) {
    if (!imageIds.includes(oldId)) await deleteImageIfUnreferenced(env, oldId, syncId);
  }
  return { syncId, status: "applied" };
}

async function applyTombstone(env, raw) {
  if (!raw || typeof raw !== "object") return { status: "skipped", reason: "invalid" };
  const syncId = String(raw.syncId || "");
  if (!ID_RE.test(syncId)) return { status: "skipped", reason: "invalid-id" };
  const deletedAt = cleanTimestamp(raw.deletedAt || raw.updatedAt);
  const existing = await env.DB.prepare("SELECT * FROM posts WHERE sync_id = ?")
    .bind(syncId)
    .first();
  if (existing && existing.author !== "yugo") {
    return { syncId, status: "skipped", reason: "author-not-enabled" };
  }
  if (existing && Number(existing.updated_at) > deletedAt && !existing.deleted_at) {
    return { syncId, status: "skipped", reason: "newer-post-exists" };
  }

  const oldImageIds = existing ? parseImageIds(existing.image_ids) : [];
  const createdAt = existing ? Number(existing.created_at) : deletedAt;
  await env.DB.prepare(
    `INSERT INTO posts (
       sync_id, author, parent_sync_id, text, created_at, updated_at,
       is_favorite, tags, image_ids, deleted_at
     ) VALUES (?, 'yugo', NULL, '', ?, ?, 0, '[]', '[]', ?)
     ON CONFLICT(sync_id) DO UPDATE SET
       parent_sync_id = NULL,
       text = '',
       updated_at = MAX(posts.updated_at, excluded.updated_at),
       is_favorite = 0,
       tags = '[]',
       image_ids = '[]',
       deleted_at = excluded.deleted_at`
  ).bind(syncId, createdAt, deletedAt, deletedAt).run();

  for (const imageId of oldImageIds) {
    await deleteImageIfUnreferenced(env, imageId, syncId);
  }
  return { syncId, status: "applied" };
}

async function loginAttemptKey(req) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const digest = await sha256(`hikidashi-login:${ip}`);
  return base64Url(digest);
}

async function handleLogin(req, env) {
  await ensureSchema(env);
  const key = await loginAttemptKey(req);
  const now = Date.now();
  const attempt = await env.DB.prepare(
    "SELECT failures, window_started_at, locked_until FROM login_attempts WHERE attempt_key = ?"
  ).bind(key).first();
  if (attempt && Number(attempt.locked_until) > now) {
    return json({ error: "少し待ってからもう一度試してね" }, 429);
  }

  let body = {};
  try { body = await req.json(); } catch (_) {}
  const supplied = await sha256(String(body.passcode || ""));
  const expected = await sha256(String(env.DIARY_PASSCODE));
  if (!equalBytes(supplied, expected)) {
    const windowStartedAt = attempt && now - Number(attempt.window_started_at) < 15 * 60 * 1000
      ? Number(attempt.window_started_at)
      : now;
    const failures = windowStartedAt === now ? 1 : Number(attempt.failures || 0) + 1;
    const lockedUntil = failures >= 10 ? now + 15 * 60 * 1000 : 0;
    await env.DB.prepare(
      `INSERT INTO login_attempts (attempt_key, failures, window_started_at, locked_until)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(attempt_key) DO UPDATE SET
         failures = excluded.failures,
         window_started_at = excluded.window_started_at,
         locked_until = excluded.locked_until`
    ).bind(key, failures, windowStartedAt, lockedUntil).run();
    return json({ error: "合言葉が違うよ" }, 401);
  }

  await env.DB.prepare("DELETE FROM login_attempts WHERE attempt_key = ?").bind(key).run();
  return json(
    { ok: true, authenticated: true },
    200,
    { "set-cookie": await makeSessionCookie(env) }
  );
}

function requestIsSameOrigin(req, url) {
  const origin = req.headers.get("origin");
  return !origin || origin === url.origin;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (!url.pathname.startsWith("/api/")) {
      if (env.ASSETS) return env.ASSETS.fetch(req);
      return new Response("not found", { status: 404 });
    }

    if (!env.DIARY_PASSCODE) {
      return json({ error: "DIARY_PASSCODE が未設定だよ" }, 500);
    }
    if (!env.DB || !env.IMAGES) {
      return json({ error: "D1(hikidashi-db) / R2(hikidashi-images) のバインディングが未設定だよ" }, 500);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (!requestIsSameOrigin(req, url) || req.headers.get("x-hikidashi-request") !== "1") {
        return json({ error: "bad request" }, 400);
      }
    }

    try {
      if (url.pathname === "/api/login" && req.method === "POST") {
        return await handleLogin(req, env);
      }

      if (url.pathname === "/api/logout" && req.method === "POST") {
        return json(
          { ok: true, authenticated: false },
          200,
          { "set-cookie": `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` }
        );
      }

      const authenticated = await isAuthenticated(req, env);
      if (url.pathname === "/api/session" && req.method === "GET") {
        return json({ authenticated });
      }
      if (!authenticated) return json({ error: "unauthorized" }, 401);

      await ensureSchema(env);

      if (url.pathname === "/api/posts" && req.method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT * FROM posts
           WHERE author = 'yugo'
           ORDER BY created_at ASC, sync_id ASC`
        ).all();
        const posts = [];
        const tombstones = [];
        for (const row of results || []) {
          if (row.deleted_at) {
            tombstones.push({
              syncId: row.sync_id,
              deletedAt: Number(row.deleted_at),
              updatedAt: Number(row.updated_at),
            });
          } else {
            posts.push(postFromRow(row));
          }
        }
        return json({ posts, tombstones, serverTime: Date.now() });
      }

      if (url.pathname === "/api/sync" && req.method === "POST") {
        let body = {};
        try { body = await req.json(); } catch (_) {
          return json({ error: "JSONとして読めなかったよ" }, 400);
        }
        const posts = Array.isArray(body.posts) ? body.posts.slice(0, 100) : [];
        const tombstones = Array.isArray(body.tombstones) ? body.tombstones.slice(0, 200) : [];
        const results = [];
        for (const post of posts) results.push(await applyPost(env, post));
        for (const tombstone of tombstones) results.push(await applyTombstone(env, tombstone));
        return json({ ok: true, results, serverTime: Date.now() });
      }

      const imageMatch = url.pathname.match(/^\/api\/images\/([^/]+)$/);
      if (imageMatch) {
        const imageId = decodeURIComponent(imageMatch[1]);
        if (!ID_RE.test(imageId)) return json({ error: "bad image id" }, 400);
        const key = `images/${imageId}`;

        if (req.method === "PUT") {
          const contentType = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
          if (!contentType.startsWith("image/")) {
            return json({ error: "画像ファイルだけ受け付けるよ" }, 400);
          }
          const bytes = await req.arrayBuffer();
          if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
            return json({ error: "画像の大きさが範囲外だよ" }, 413);
          }
          await env.IMAGES.put(key, bytes, { httpMetadata: { contentType } });
          await env.DB.prepare(
            `INSERT INTO images (id, content_type, size, created_at, deleted_at)
             VALUES (?, ?, ?, ?, NULL)
             ON CONFLICT(id) DO UPDATE SET
               content_type = excluded.content_type,
               size = excluded.size,
               deleted_at = NULL`
          ).bind(imageId, contentType, bytes.byteLength, Date.now()).run();
          return json({ ok: true, imageId, size: bytes.byteLength });
        }

        if (req.method === "GET") {
          const meta = await env.DB.prepare(
            "SELECT content_type, size FROM images WHERE id = ? AND deleted_at IS NULL"
          ).bind(imageId).first();
          if (!meta) return json({ error: "not found" }, 404);
          const object = await env.IMAGES.get(key);
          if (!object) return json({ error: "not found" }, 404);
          const headers = new Headers({
            "cache-control": "private, no-store",
            "content-type": meta.content_type || "image/jpeg",
            "x-content-type-options": "nosniff",
          });
          if (object.size != null) headers.set("content-length", String(object.size));
          return new Response(object.body, { headers });
        }

        return json({ error: "method not allowed" }, 405);
      }

      return json({ error: "not found" }, 404);
    } catch (error) {
      console.error("hikidashi api error", error && error.message ? error.message : error);
      return json({ error: "サーバー側でつまずいたよ" }, 500);
    }
  },
};
