export default (function () {
    const TG_API = (token) => `https://api.telegram.org/bot${token}`;
    let schemaReady = false;

    async function ensureSchema(db) {
      if (schemaReady) return;
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id INTEGER NOT NULL,
          chat_title TEXT,
          message_id INTEGER,
          sender_id INTEGER,
          sender_name TEXT,
          sender_username TEXT,
          msg_type TEXT,
          text_content TEXT,
          file_id TEXT,
          business_connection_id TEXT,
          received_at TEXT NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS business_connections (
          business_connection_id TEXT PRIMARY KEY,
          owner_user_id INTEGER,
          owner_name TEXT,
          is_enabled INTEGER,
          updated_at TEXT
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS notified_chats (
          business_connection_id TEXT NOT NULL,
          chat_id INTEGER NOT NULL,
          notified_at TEXT NOT NULL,
          PRIMARY KEY (business_connection_id, chat_id)
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS notify_pending (
          group_key TEXT PRIMARY KEY,
          last_msg_id INTEGER NOT NULL,
          last_notified_id INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT
        )`),
      ]);
      try {
        await db.prepare("CREATE TABLE IF NOT EXISTS owner_notify (owner_user_id INTEGER PRIMARY KEY, notifications_enabled INTEGER DEFAULT 1, updated_at TEXT)").run();
      } catch (e) {}
      try {
        await db.prepare("ALTER TABLE business_connections ADD COLUMN notifications_enabled INTEGER DEFAULT 1").run();
      } catch (e) { /* колонка уже есть */ }
      schemaReady = true;
    }

    function adminIds(env) {
      return (env.ADMIN_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
    }

    function displayName(user) {
      if (!user) return "System";
      const parts = [user.first_name, user.last_name].filter(Boolean);
      return parts.join(" ") || user.username || String(user.id);
    }

    function chatTitleOf(chat) {
      return (
        chat.title ||
        [chat.first_name, chat.last_name].filter(Boolean).join(" ") ||
        chat.username ||
        String(chat.id)
      );
    }

    function classifyMessage(msg) {
      if (msg.photo && msg.photo.length) {
        const largest = msg.photo[msg.photo.length - 1];
        return { kind: "photo", msg_type: "photo", text_content: msg.caption || "", file_id: largest.file_id };
      }
      if (msg.voice) {
        return { kind: "voice", msg_type: `voice (${msg.voice.duration}s)`, text_content: msg.caption || "", file_id: msg.voice.file_id };
      }
      if (msg.video) {
        return { kind: "video", msg_type: "video", text_content: msg.caption || "", file_id: msg.video.file_id };
      }
      if (msg.video_note) {
        return { kind: "video_note", msg_type: "video_note", text_content: "", file_id: msg.video_note.file_id };
      }
      if (msg.audio) {
        return { kind: "audio", msg_type: "audio", text_content: msg.caption || "", file_id: msg.audio.file_id };
      }
      if (msg.document) {
        return {
          kind: "document",
          msg_type: "document",
          text_content: msg.caption || msg.document.file_name || "",
          file_id: msg.document.file_id,
        };
      }
      if (msg.sticker) {
        return { kind: "", msg_type: "sticker", text_content: msg.sticker.emoji || "", file_id: "" };
      }
      return { kind: "", msg_type: "text", text_content: msg.text || "", file_id: "" };
    }

    async function insertRow(db, row) {
      const res2 = await db
        .prepare(
          `INSERT INTO messages
            (chat_id, chat_title, message_id, sender_id, sender_name, sender_username,
             msg_type, text_content, file_id, business_connection_id, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          row.chat_id,
          row.chat_title,
          row.message_id ?? 0,
          row.sender_id ?? 0,
          row.sender_name ?? "",
          row.sender_username ?? "",
          row.msg_type,
          row.text_content ?? "",
          row.file_id ?? "",
          row.business_connection_id ?? "",
          new Date().toISOString()
        )
        .run();
      return res2 && res2.meta ? res2.meta.last_row_id : null;
    }

    async function saveMessage(db, msg, businessConnectionId, typePrefix = "") {
      const c = classifyMessage(msg);
      c.rowId = await insertRow(db, {
        chat_id: msg.chat.id,
        chat_title: chatTitleOf(msg.chat),
        message_id: msg.message_id,
        sender_id: msg.from ? msg.from.id : 0,
        sender_name: displayName(msg.from),
        sender_username: (msg.from && msg.from.username) || "",
        msg_type: typePrefix + c.msg_type,
        text_content: c.text_content,
        file_id: c.file_id,
        business_connection_id: businessConnectionId || "",
      });
      return c;
    }

    async function saveBusinessConnection(db, conn) {
      await db
        .prepare(
          `INSERT INTO business_connections
            (business_connection_id, owner_user_id, owner_name, is_enabled, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(business_connection_id) DO UPDATE SET
             owner_user_id = excluded.owner_user_id,
             owner_name = excluded.owner_name,
             is_enabled = excluded.is_enabled,
             updated_at = excluded.updated_at`
        )
        .bind(conn.id, conn.user.id, displayName(conn.user), conn.is_enabled ? 1 : 0, new Date().toISOString())
        .run();
    }

    async function tgCall(token, method, payload, _retry) {
      const res = await fetch(`${TG_API(token)}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!json.ok && json.error_code === 429 && json.parameters && json.parameters.retry_after && !_retry) {
        const waitMs = (json.parameters.retry_after + 1) * 1000;
        await new Promise((r) => setTimeout(r, Math.min(waitMs, 15000)));
        return tgCall(token, method, payload, true);
      }
      if (!json.ok) console.error("tgCall failed", method, json.error_code, json.description);
      return json;
    }

    async function tgSendDocument(token, chatId, filename, content, caption) {
      const form = new FormData();
      form.append("chat_id", String(chatId));
      if (caption) form.append("caption", caption);
      form.append("document", new Blob([content], { type: "text/csv" }), filename);
      const res = await fetch(`${TG_API(token)}/sendDocument`, { method: "POST", body: form });
      return res.json();
    }

    function bytesFromBase64(b64) {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }

    async function tgSendPhotoBytes(token, chatId, bytes, caption, replyMarkup, extra) {
      const form = new FormData();
      form.append("chat_id", String(chatId));
      if (caption) form.append("caption", caption);
      if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
      if (extra) for (const [k, v] of Object.entries(extra)) form.append(k, String(v));
      form.append("photo", new Blob([bytes], { type: "image/jpeg" }), "welcome.jpg");
      const res = await fetch(`${TG_API(token)}/sendPhoto`, { method: "POST", body: form });
      return res.json();
    }

    const MEDIA_METHODS = {
      photo: ["sendPhoto", "photo"],
      voice: ["sendVoice", "voice"],
      video: ["sendVideo", "video"],
      audio: ["sendAudio", "audio"],
      document: ["sendDocument", "document"],
    };
    const MEDIA_KIND_EMOJI = {
      photo: "🖼",
      voice: "🎤",
      video: "🎬",
      video_note: "⭕",
      audio: "🎵",
      document: "📄",
    };
    function baseTypeOf(msgType) {
      return String(msgType || "").replace(/^edited: /, "").split(" ")[0];
    }

    const GROUP_WINDOW_MS = 20000;
    async function scheduleGroupedNotify(env, ctx, groupKey, rowId) {
      const existing = await env.DB.prepare(
        "SELECT last_msg_id, last_notified_id FROM notify_pending WHERE group_key = ?"
      ).bind(groupKey).first();

      if (existing && existing.last_msg_id > (existing.last_notified_id || 0)) {
        // окно уже открыто этим же сообщением-первопроходцем — просто расширяем пачку,
        // новый таймер НЕ запускаем, чтобы окно не растягивалось бесконечно
        await env.DB.prepare("UPDATE notify_pending SET last_msg_id = ? WHERE group_key = ?").bind(rowId, groupKey).run();
        return;
      }

      // это первое сообщение после простоя — открываем новое 20-секундное окно
      await env.DB.prepare(
        `INSERT INTO notify_pending (group_key, last_msg_id, last_notified_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(group_key) DO UPDATE SET last_msg_id = excluded.last_msg_id, updated_at = excluded.updated_at`
      ).bind(groupKey, rowId, existing ? (existing.last_notified_id || 0) : 0, new Date().toISOString()).run();

      const flush = async () => {
        await new Promise((resolve) => setTimeout(resolve, GROUP_WINDOW_MS));
        try {
          const row = await env.DB.prepare("SELECT last_msg_id, last_notified_id FROM notify_pending WHERE group_key = ?").bind(groupKey).first();
          if (!row) return;
          const notifiedId = row.last_notified_id || 0;
          const upToId = row.last_msg_id;
          if (upToId <= notifiedId) return;

          // оптимистичная блокировка: если кто-то уже забрал эту пачку — выходим
          const claim = await env.DB.prepare(
            "UPDATE notify_pending SET last_notified_id = ? WHERE group_key = ? AND last_notified_id = ?"
          ).bind(upToId, groupKey, notifiedId).run();
          if (!claim.meta || !claim.meta.changes) return;

          const sepIdx = groupKey.indexOf(":");
          const groupConnId = groupKey.slice(0, sepIdx);
          const groupChatId = Number(groupKey.slice(sepIdx + 1));

          const { results } = await env.DB.prepare(
            "SELECT * FROM messages WHERE id > ? AND id <= ? AND msg_type = 'text' AND chat_id = ? AND business_connection_id = ? ORDER BY id ASC"
          ).bind(notifiedId, upToId, groupChatId, groupConnId).all();
          if (!results || !results.length) return;

          const last_ = results[results.length - 1];
          const isOut = (r) => String(r.sender_id) !== String(r.chat_id);
          const firstOut = results.find((r) => isOut(r));
          const firstIn = results.find((r) => !isOut(r));
          const meName = (firstOut && firstOut.sender_name) || "Я";
          const meUser = firstOut && firstOut.sender_username ? ` (@${firstOut.sender_username})` : "";
          const themName = (firstIn && firstIn.sender_name) || chatTitleOf({ id: last_.chat_id, title: last_.chat_title });
          const themUser = firstIn && firstIn.sender_username ? ` (@${firstIn.sender_username})` : "";
          const header = `${meName}${meUser}  ↔  ${themName}${themUser}`;
          const body = results.map((r) => `${isOut(r) ? meName : themName}: ${r.text_content}`).join("\n");
          const fullText = (header + "\n" + body).slice(0, 4000);
          for (const adminId of adminIds(env)) {
            try {
              await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: adminId, text: fullText });
            } catch (e) { console.error("grouped notify send error", e); }
          }
        } catch (e) {
          console.error("flushGroupedNotify error", e);
        }
      };

      if (ctx && ctx.waitUntil) ctx.waitUntil(flush());
      else await flush();
    }

    async function notifyAdmins(env, msg, c, label) {
      if (msg.business_connection_id) {
        try {
          const ownerRow = await env.DB.prepare("SELECT owner_user_id FROM business_connections WHERE business_connection_id = ?").bind(msg.business_connection_id).first();
          const okey = ownerRow && ownerRow.owner_user_id ? ownerRow.owner_user_id : 0;
          const muteRow = await env.DB.prepare("SELECT notifications_enabled FROM owner_notify WHERE owner_user_id = ?").bind(okey).first();
          if (muteRow && muteRow.notifications_enabled === 0) return;
        } catch (e) { /* не нашли — считаем включённым */ }
      }
      const body = c.text_content || (c.kind ? `[${c.msg_type}]` : "[пусто]");
      const header = `${label}\n${body}`;
      for (const adminId of adminIds(env)) {
        try {
          if (c.kind && MEDIA_METHODS[c.kind]) {
            const [method, field] = MEDIA_METHODS[c.kind];
            await tgCall(env.BOT_TOKEN, method, {
              chat_id: adminId,
              [field]: c.file_id,
              caption: header.slice(0, 1000),
            });
          } else if (c.kind === "video_note") {
            await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: adminId, text: header.slice(0, 4000) });
            await tgCall(env.BOT_TOKEN, "sendVideoNote", { chat_id: adminId, video_note: c.file_id });
          } else {
            await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: adminId, text: header.slice(0, 4000) });
          }
        } catch (err) {
          console.error("notifyAdmins error", err);
        }
      }
    }



    const ownerCache = new Map();
    async function getOwner(env, connId) {
      if (!connId) return null;
      if (ownerCache.has(connId)) return ownerCache.get(connId);
      try {
        const r = await tgCall(env.BOT_TOKEN, "getBusinessConnection", { business_connection_id: connId });
        if (r.ok) { ownerCache.set(connId, r.result.user); return r.result.user; }
      } catch (e) {}
      return null;
    }
    function who(u, fallbackName) {
      if (!u) return fallbackName || "?";
      const name = displayName(u);
      return u.username ? `${name} (@${u.username})` : name;
    }
    function fmtTime(ts, env) {
      const tz = env.TIMEZONE || "Europe/Moscow";
      return new Intl.DateTimeFormat("ru-RU", {
        timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
      }).format(new Date(ts * 1000)).replace(",", "");
    }
    async function buildLabel(env, msg, prefix) {
      const owner = await getOwner(env, msg.business_connection_id);
      const outgoing = msg.from && msg.from.id !== msg.chat.id;
      const partnerStr = who(msg.chat, chatTitleOf(msg.chat));
      const ownerStr = who(outgoing ? msg.from : owner, "Я");
      const ts = msg.edit_date || msg.date;
      return outgoing
        ? `${prefix}➡️ Исходящее\nОт: ${ownerStr}\nКому: ${partnerStr}\n🕐 Отправлено: ${fmtTime(ts, env)}`
        : `${prefix}⬅️ Входящее\nОт: ${partnerStr}\nКому: ${ownerStr}\n🕐 Получено: ${fmtTime(ts, env)}`;
    }

    async function getGuideFileId(env) {
      try {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'guide_file_id'").first();
        return r ? r.value : "";
      } catch (e) { return ""; }
    }
    async function setGuideFileId(env, fileId) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
      await env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES ('guide_file_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).bind(fileId).run();
    }

    let guidePhotoBytes = null;
    let guidePhotoFileId = null;
    async function getGuidePhotoBytes(env) {
      if (guidePhotoBytes) return guidePhotoBytes;
      try {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
        const { results } = await env.DB.prepare(
          "SELECT key, value FROM settings WHERE key LIKE 'guide_photo_b64_part_%' ORDER BY CAST(SUBSTR(key, 22) AS INTEGER) ASC"
        ).all();
        if (results && results.length) {
          const b64 = results.map((row) => row.value).join("");
          guidePhotoBytes = bytesFromBase64(b64);
          return guidePhotoBytes;
        }
        const legacy = await env.DB.prepare("SELECT value FROM settings WHERE key = 'guide_file_id'").first();
        if (legacy && legacy.value) {
          const info = await tgCall(env.BOT_TOKEN, "getFile", { file_id: legacy.value });
          if (info.ok && info.result && info.result.file_path) {
            const fileRes = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.result.file_path}`);
            const buf = new Uint8Array(await fileRes.arrayBuffer());
            let binary = "";
            for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]);
            const b64 = btoa(binary);
            await env.DB.prepare(
              "INSERT INTO settings (key, value) VALUES ('guide_photo_b64_part_0', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            ).bind(b64).run();
            guidePhotoBytes = buf;
            return guidePhotoBytes;
          }
        }
      } catch (e) { console.error("getGuidePhotoBytes error", e); }
      return null;
    }

    const CONNECT_URL = "tg://settings/edit";

    let cachedBotUsername = null;
    async function getBotUsername(env) {
      if (cachedBotUsername) return cachedBotUsername;
      try {
        const r = await tgCall(env.BOT_TOKEN, "getMe", {});
        if (r.ok && r.result && r.result.username) {
          cachedBotUsername = r.result.username;
          return cachedBotUsername;
        }
      } catch (e) {}
      return null;
    }

    let cachedBotName = null;
    async function getBotName(env) {
      if (cachedBotName) return cachedBotName;
      try {
        const r = await tgCall(env.BOT_TOKEN, "getMe", {});
        if (r.ok && r.result && r.result.first_name) {
          cachedBotName = r.result.first_name;
          return cachedBotName;
        }
      } catch (e) {}
      return null;
    }

    function guideCaption(username) {
      return (
        "Подключение бота — 3 простых шага:\n\n" +
        "1. Откройте свой профиль и нажмите «Изм.» (кнопка в правом верхнем углу)\n" +
        "2. Найдите «Автоматизация чатов» (прокрутите список вниз)\n" +
        "3. Введите @" + username + " и нажмите «Добавить»\n\n" +
        "Нажмите «Подключить», чтобы открыть редактирование профиля."
      );
    }

    async function sendConnectGuide(env, chatId) {
      const username = (await getBotUsername(env)) || "вашего_бота";
      const GUIDE_CAPTION = guideCaption(username);
      const markup = { inline_keyboard: [[{ text: "Подключить", url: CONNECT_URL }]] };

      if (guidePhotoFileId) {
        const r1 = await tgCall(env.BOT_TOKEN, "sendPhoto", { chat_id: chatId, photo: guidePhotoFileId, caption: GUIDE_CAPTION, reply_markup: markup });
        if (r1 && r1.ok) return r1;
        guidePhotoFileId = null;
      }

      const bytes = await getGuidePhotoBytes(env);
      if (bytes) {
        try {
          const r2 = await tgSendPhotoBytes(env.BOT_TOKEN, chatId, bytes, GUIDE_CAPTION, markup);
          if (r2 && r2.ok) {
            const sizes = r2.result && r2.result.photo;
            if (sizes && sizes.length) guidePhotoFileId = sizes[sizes.length - 1].file_id;
            return r2;
          }
        } catch (e) { console.error("guide photo send error", e); }
      }

      const fileId = await getGuideFileId(env);
      let r;
      if (fileId) {
        r = await tgCall(env.BOT_TOKEN, "sendPhoto", { chat_id: chatId, photo: fileId, caption: GUIDE_CAPTION, reply_markup: markup });
        if (!r.ok) r = await tgCall(env.BOT_TOKEN, "sendPhoto", { chat_id: chatId, photo: fileId, caption: GUIDE_CAPTION });
      } else {
        r = await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: GUIDE_CAPTION, reply_markup: markup });
        if (!r.ok) r = await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: GUIDE_CAPTION });
      }
      return r;
    }

    let welcomePhotoBytes = null;
    let welcomePhotoFileId = null;
    async function getWelcomePhotoBytes(env) {
      if (welcomePhotoBytes) return welcomePhotoBytes;
      try {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
        const { results } = await env.DB.prepare(
          "SELECT key, value FROM settings WHERE key LIKE 'welcome_photo_b64_part_%' ORDER BY CAST(SUBSTR(key, 24) AS INTEGER) ASC"
        ).all();
        if (results && results.length) {
          const b64 = results.map((row) => row.value).join("");
          welcomePhotoBytes = bytesFromBase64(b64);
          return welcomePhotoBytes;
        }
      } catch (e) { console.error("getWelcomePhotoBytes error", e); }
      return null;
    }

    async function sendWelcomeMessage(env, chatId) {
      const botName = (await getBotName(env)) || "бот";
      const text = `Привет! Я бот ${botName} - слежу за переписками и сохраняю удалённые сообщения. Если кто-то решит стереть текст — я помогу восстановить картину.`;

      if (welcomePhotoFileId) {
        const r = await tgCall(env.BOT_TOKEN, "sendPhoto", { chat_id: chatId, photo: welcomePhotoFileId });
        if (r && r.ok) return r;
        welcomePhotoFileId = null;
      }

      const bytes = await getWelcomePhotoBytes(env);
      if (bytes) {
        try {
          const r = await tgSendPhotoBytes(env.BOT_TOKEN, chatId, bytes, "");
          if (r && r.ok) {
            const sizes = r.result && r.result.photo;
            if (sizes && sizes.length) welcomePhotoFileId = sizes[sizes.length - 1].file_id;
            return r;
          }
        } catch (e) { console.error("welcome photo send error", e); }
      }

      const fileId = await getGuideFileId(env);
      let r;
      if (fileId) {
        r = await tgCall(env.BOT_TOKEN, "sendPhoto", { chat_id: chatId, photo: fileId, caption: text });
        if (r.ok) return r;
      }
      r = await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text });
      return r;
    }

    const PAGE_CHATS = 8;
    const PAGE_MSGS = 8;
    function safeSlice(s, n) {
      const arr = Array.from(String(s == null ? "" : s));
      const cut = arr.slice(0, n).join("");
      return cut || "·";
    }

    function fmtShort(iso, env) {
      const tz = env.TIMEZONE || "Europe/Moscow";
      return new Intl.DateTimeFormat("ru-RU", {
        timeZone: tz, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
      }).format(new Date(iso)).replace(",", "");
    }
    function fmtFull(iso, env) {
      const tz = env.TIMEZONE || "Europe/Moscow";
      return new Intl.DateTimeFormat("ru-RU", {
        timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
      }).format(new Date(iso)).replace(",", "");
    }
    function arrowOf(r) {
      if (r.msg_type === "deleted") return "🗑";
      if (r.business_connection_id && r.chat_id > 0) return r.sender_id !== r.chat_id ? "➡️" : "⬅️";
      return "•";
    }
    function lineOf(r, env, maxLen, full) {
      let body = r.text_content || "";
      if (r.file_id) body = `[${r.msg_type}]` + (body ? " " + body : "");
      if (maxLen && body.length > maxLen) body = body.slice(0, maxLen) + "…";
      const t = full ? fmtFull(r.received_at, env) : fmtShort(r.received_at, env);
      return `[${t}] ${arrowOf(r)} ${r.sender_name || ""}: ${body}`;
    }

    async function renderOwnerList(env, page) {
      const totalRow = await env.DB.prepare(
        `SELECT COUNT(DISTINCT COALESCE(bc.owner_user_id, 0)) AS c
         FROM messages m LEFT JOIN business_connections bc ON bc.business_connection_id = m.business_connection_id`
      ).first();
      const total = totalRow ? totalRow.c : 0;
      if (!total) return { text: "Пока нет ни одного аккаунта.", markup: { inline_keyboard: [] } };
      const maxPage = Math.max(0, Math.ceil(total / PAGE_CHATS) - 1);
      page = Math.min(Math.max(0, page), maxPage);
      const { results } = await env.DB.prepare(
        `SELECT COALESCE(bc.owner_user_id, 0) AS okey,
                COALESCE(bc.owner_name, 'Без аккаунта') AS owner_name,
                COUNT(DISTINCT m.chat_id) AS chats,
                MAX(m.received_at) AS last,
                COALESCE(onf.notifications_enabled, 1) AS notif
         FROM messages m
         LEFT JOIN business_connections bc ON bc.business_connection_id = m.business_connection_id
         LEFT JOIN owner_notify onf ON onf.owner_user_id = COALESCE(bc.owner_user_id, 0)
         GROUP BY okey ORDER BY last DESC LIMIT ? OFFSET ?`
      ).bind(PAGE_CHATS, page * PAGE_CHATS).all();
      const rows = results.map((r) => {
        const name = String(r.owner_name || "Без аккаунта");
        const bell = r.notif ? "🔔" : "🔕";
        return [
          { text: `👤 ${safeSlice(name, 24)} · ${r.chats} чат.`, callback_data: `C:${r.okey}:0` },
          { text: bell, callback_data: `N:${r.okey}:${page}` },
        ];
      });
      const nav = [];
      if (page > 0) nav.push({ text: "◀️", callback_data: `O:${page - 1}` });
      nav.push({ text: `${page + 1}/${maxPage + 1}`, callback_data: `O:${page}` });
      if (page < maxPage) nav.push({ text: "▶️", callback_data: `O:${page + 1}` });
      rows.push(nav);
      return { text: `Аккаунты: ${total} (стр. ${page + 1}/${maxPage + 1}). Выбери аккаунт:`, markup: { inline_keyboard: rows } };
    }

    async function renderChatList(env, okey, page) {
      const isNone = String(okey) === "0" || okey === "" || okey == null;
      const filterSql = isNone
        ? "business_connection_id = ''"
        : "business_connection_id IN (SELECT business_connection_id FROM business_connections WHERE owner_user_id = ?)";
      const bindArgs = isNone ? [] : [okey];
      const totalRow = await env.DB.prepare(
        `SELECT COUNT(DISTINCT chat_id) AS c FROM messages WHERE ${filterSql}`
      ).bind(...bindArgs).first();
      const total = totalRow ? totalRow.c : 0;
      if (!total) return { text: "В этом аккаунте нет чатов.", markup: { inline_keyboard: [[{ text: "👤 К аккаунтам", callback_data: "O:0" }]] } };
      const maxPage = Math.max(0, Math.ceil(total / PAGE_CHATS) - 1);
      page = Math.min(Math.max(0, page), maxPage);
      const { results } = await env.DB.prepare(
        `SELECT chat_id, chat_title, business_connection_id AS bcid, COUNT(*) AS c, MAX(received_at) AS last
         FROM messages WHERE ${filterSql} GROUP BY chat_id ORDER BY last DESC LIMIT ? OFFSET ?`
      ).bind(...bindArgs, PAGE_CHATS, page * PAGE_CHATS).all();
      const rows = results.map((r) => {
        const title = String(r.chat_title || r.chat_id);
        return [{ text: `📁 ${safeSlice(title, 32)} · ${r.c}`, callback_data: `M:${r.bcid}:${r.chat_id}:0` }];
      });
      const nav = [];
      if (page > 0) nav.push({ text: "◀️", callback_data: `C:${okey}:${page - 1}` });
      nav.push({ text: `${page + 1}/${maxPage + 1}`, callback_data: `C:${okey}:${page}` });
      if (page < maxPage) nav.push({ text: "▶️", callback_data: `C:${okey}:${page + 1}` });
      rows.push(nav);
      rows.push([{ text: "👤 К аккаунтам", callback_data: "O:0" }]);
      return { text: `Чаты аккаунта: ${total} (стр. ${page + 1}/${maxPage + 1}). Выбери папку:`, markup: { inline_keyboard: rows } };
    }

    async function renderChat(env, bcid, chatId, offset) {
      offset = Math.max(0, offset);
      const totalRow = await env.DB.prepare(
        "SELECT COUNT(*) AS c, MAX(chat_title) AS t FROM messages WHERE chat_id = ? AND business_connection_id = ?"
      ).bind(chatId, bcid).first();
      const total = totalRow ? totalRow.c : 0;
      if (!total) {
        return { text: "В этом чате нет сообщений.", markup: { inline_keyboard: [[{ text: "📂 К чатам", callback_data: `C:${bcid}:0` }]] } };
      }
      if (offset >= total) offset = Math.max(0, total - PAGE_MSGS);
      const { results } = await env.DB.prepare(
        `SELECT id, received_at, chat_id, sender_id, sender_name, msg_type, text_content, file_id, business_connection_id
         FROM messages WHERE chat_id = ? AND business_connection_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`
      ).bind(chatId, bcid, PAGE_MSGS, offset).all();
      const rows = results.slice().reverse();
      let text =
        `📁 ${totalRow.t}\nСообщения ${offset + 1}–${offset + rows.length} из ${total} (считая с конца)\n\n` +
        rows.map((r) => lineOf(r, env, 300, false)).join("\n");
      if (text.length > 3900) text = text.slice(0, 3900) + "…";
      const nav = [];
      if (offset + PAGE_MSGS < total) nav.push({ text: "◀️ Старше", callback_data: `M:${bcid}:${chatId}:${offset + PAGE_MSGS}` });
      if (offset > 0) nav.push({ text: "Новее ▶️", callback_data: `M:${bcid}:${chatId}:${Math.max(0, offset - PAGE_MSGS)}` });
      const kb = [];
      if (nav.length) kb.push(nav);
      const mediaRows = rows.filter((r) => r.file_id && MEDIA_KIND_EMOJI[baseTypeOf(r.msg_type)]);
      for (const r of mediaRows) {
        const kind = baseTypeOf(r.msg_type);
        const emoji = MEDIA_KIND_EMOJI[kind] || "📎";
        const t = fmtShort(r.received_at, env);
        kb.push([{ text: `${emoji} ${t} — ${r.sender_name || "?"}`, callback_data: `F:${bcid}:${chatId}:${r.id}` }]);
      }
      kb.push([
        { text: "📥 Файл", callback_data: `D:${bcid}:${chatId}` },
        { text: "📂 К чатам", callback_data: `C:${bcid}:0` },
      ]);
      return { text, markup: { inline_keyboard: kb } };
    }

    async function sendChatFile(env, adminChatId, bcid, chatId) {
      const { results } = await env.DB.prepare(
        `SELECT received_at, chat_id, chat_title, sender_id, sender_name, msg_type, text_content, file_id, business_connection_id
         FROM messages WHERE chat_id = ? AND business_connection_id = ? ORDER BY id DESC LIMIT 2000`
      ).bind(chatId, bcid).all();
      if (!results.length) return;
      const rows = results.slice().reverse();
      const tz = env.TIMEZONE || "Europe/Moscow";
      const out =
        `Чат: ${rows[rows.length - 1].chat_title}\nСообщений в файле: ${rows.length}\nЧасовой пояс: ${tz}\n\n` +
        rows.map((r) => lineOf(r, env, 0, true)).join("\n") + "\n";
      const form = new FormData();
      form.append("chat_id", String(adminChatId));
      form.append("caption", `Переписка: ${rows[rows.length - 1].chat_title}`);
      form.append("document", new Blob([out], { type: "text/plain" }), `chat_${chatId}.txt`);
      await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
    }

    async function handleCallback(env, cb) {
      const answer = (t) =>
        tgCall(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, ...(t ? { text: t } : {}) });
      if (!adminIds(env).includes(String(cb.from.id))) { await answer("Нет доступа"); return; }
      const m = cb.message;
      if (!m) { await answer(); return; }
      const parts = String(cb.data || "").split(":");
      let view = null;
      if (parts[0] === "O") view = await renderOwnerList(env, parseInt(parts[1], 10) || 0);
      else if (parts[0] === "C") view = await renderChatList(env, parts[1] ?? "", parseInt(parts[2], 10) || 0);
      else if (parts[0] === "M") view = await renderChat(env, parts[1] ?? "", Number(parts[2]), parseInt(parts[3], 10) || 0);
      else if (parts[0] === "N") {
        const okey = parts[1] ?? "0";
        const page = parseInt(parts[2], 10) || 0;
        const row = await env.DB.prepare("SELECT notifications_enabled FROM owner_notify WHERE owner_user_id = ?").bind(okey).first();
        const currentlyEnabled = !row || row.notifications_enabled !== 0;
        const newVal = currentlyEnabled ? 0 : 1;
        await env.DB.prepare(
          `INSERT INTO owner_notify (owner_user_id, notifications_enabled, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(owner_user_id) DO UPDATE SET notifications_enabled = excluded.notifications_enabled, updated_at = excluded.updated_at`
        ).bind(okey, newVal, new Date().toISOString()).run();
        await answer(newVal ? "🔔 Уведомления включены" : "🔕 Уведомления выключены");
        view = await renderOwnerList(env, page);
      }
      else if (parts[0] === "D") {
        await answer("Готовлю файл…");
        await sendChatFile(env, m.chat.id, parts[1] ?? "", Number(parts[2]));
        return;
      } else if (parts[0] === "B") {
        const sub = parts[1];
        if (sub === "l") { await answer(); view = await renderBotList(env); }
        else if (sub === "v") { await answer(); view = await renderBotDetail(env, parts[2]); }
        else if (sub === "t") {
          const scriptName = parts[2];
          const enable = parts[3] === "1";
          try {
            if (enable) await cfApiJson(env, "POST", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${scriptName}/subdomain`, { enabled: true });
            else await cfApiJson(env, "DELETE", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${scriptName}/subdomain`);
            await answer(enable ? "Включено ✅" : "Отключено ⛔");
          } catch (e) { await answer("Ошибка: " + e.message); }
          view = await renderBotDetail(env, scriptName);
        } else if (sub === "d1") {
          await answer();
          const shortName = parts[2].slice(env.SELF_SCRIPT_NAME.length + 1);
          view = {
            text: `Точно удалить бота «${shortName}»? Это необратимо: удалятся воркер и вся его база с перепиской.`,
            markup: { inline_keyboard: [
              [{ text: "✅ Да, удалить навсегда", callback_data: `B:d2:${parts[2]}` }],
              [{ text: "Отмена", callback_data: `B:v:${parts[2]}` }],
            ] },
          };
        } else if (sub === "d2") {
          const scriptName = parts[2];
          await answer("Удаляю…");
          try {
            let dbUuid = null;
            try {
              const set = await cfApiJson(env, "GET", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${scriptName}/settings`);
              const b = (set.result.bindings || []).find((x) => x.type === "d1");
              dbUuid = b && (b.id || b.database_id);
            } catch (e) {}
            await cfApiJson(env, "DELETE", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${scriptName}`);
            if (dbUuid) { try { await cfApiJson(env, "DELETE", `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${dbUuid}`); } catch (e) {} }
            view = { text: `Бот удалён вместе с базой данных.`, markup: { inline_keyboard: [] } };
          } catch (e) {
            view = { text: "Ошибка при удалении: " + e.message, markup: { inline_keyboard: [] } };
          }
        }
      } else if (parts[0] === "F") {
        await answer();
        try {
          const row = await env.DB.prepare(
            `SELECT sender_name, msg_type, text_content, file_id, received_at
             FROM messages WHERE id = ? AND chat_id = ? AND business_connection_id = ?`
          ).bind(Number(parts[3]), Number(parts[2]), parts[1] ?? "").first();
          if (!row || !row.file_id) {
            await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: m.chat.id, text: "Файл не найден." });
            return;
          }
          const kind = baseTypeOf(row.msg_type);
          const caption = `${row.sender_name || "?"} · ${fmtFull(row.received_at, env)}${row.text_content ? "\n" + row.text_content : ""}`.slice(0, 1000);
          if (MEDIA_METHODS[kind]) {
            const [method, field] = MEDIA_METHODS[kind];
            await tgCall(env.BOT_TOKEN, method, { chat_id: m.chat.id, [field]: row.file_id, caption });
          } else if (kind === "video_note") {
            await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: m.chat.id, text: caption });
            await tgCall(env.BOT_TOKEN, "sendVideoNote", { chat_id: m.chat.id, video_note: row.file_id });
          } else {
            await tgCall(env.BOT_TOKEN, "sendDocument", { chat_id: m.chat.id, document: row.file_id, caption });
          }
        } catch (e) { console.error("send media error", e); }
        return;
      }
      if (!view) { await answer(); return; }
      const editRes = await tgCall(env.BOT_TOKEN, "editMessageText", {
        chat_id: m.chat.id,
        message_id: m.message_id,
        text: view.text,
        reply_markup: view.markup,
      });
      if (!editRes.ok && !/message is not modified/i.test(editRes.description || "")) {
        await answer("Ошибка: " + (editRes.description || "").slice(0, 180));
        return;
      }
      await answer();
    }

    function toCsv(rows) {
      const header = ["Время (UTC)", "Чат", "Отправитель", "Username", "Тип", "Текст", "file_id"];
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines = [header.map(esc).join(",")];
      for (const r of rows) {
        lines.push(
          [r.received_at, r.chat_title, r.sender_name, r.sender_username, r.msg_type, r.text_content, r.file_id]
            .map(esc)
            .join(",")
        );
      }
      return "\uFEFF" + lines.join("\r\n");
    }

    function cfHeaders(env, extra) {
      return Object.assign({ Authorization: `Bearer ${env.CF_API_TOKEN}` }, extra || {});
    }
    async function cfApiJson(env, method, path, body) {
      const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
        method,
        headers: cfHeaders(env, body ? { "Content-Type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      if (!json.success) throw new Error("CF API error " + path + ": " + JSON.stringify(json.errors));
      return json.result;
    }
    async function cfD1Query(env, dbUuid, sql, params) {
      return cfApiJson(env, "POST", `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${dbUuid}/query`, params ? { sql, params } : { sql });
    }
    async function seedChildPhotos(env, dbUuid) {
      try {
        await getGuidePhotoBytes(env);
        await cfD1Query(env, dbUuid, "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");
        const { results } = await env.DB.prepare(
          "SELECT key, value FROM settings WHERE key LIKE 'welcome_photo_b64_part_%' OR key LIKE 'guide_photo_b64_part_%'"
        ).all();
        for (const row of results || []) {
          await cfD1Query(
            env,
            dbUuid,
            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [row.key, row.value]
          );
        }
      } catch (e) {
        console.error("seedChildPhotos error", e);
      }
    }
    async function listChildScripts(env) {
      const r = await cfApiJson(env, "GET", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts`);
      const prefix = `${env.SELF_SCRIPT_NAME}-`;
      return (r.result || []).filter((s) => s.id.startsWith(prefix));
    }
    async function scriptSubdomainEnabled(env, scriptName) {
      try {
        const sub = await cfApiJson(env, "GET", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${scriptName}/subdomain`);
        return !(sub.result && sub.result.enabled === false);
      } catch (e) { return true; }
    }
    async function renderBotList(env) {
      const scripts = await listChildScripts(env);
      if (!scripts.length) return { text: "Пока нет ни одного созданного бота.", markup: { inline_keyboard: [] } };
      const rows = [];
      for (const s of scripts) {
        const enabled = await scriptSubdomainEnabled(env, s.id);
        const shortName = s.id.slice(env.SELF_SCRIPT_NAME.length + 1);
        rows.push([{ text: `${enabled ? "🟢" : "🔴"} ${shortName}`, callback_data: `B:v:${s.id}` }]);
      }
      return { text: `Созданные боты (${scripts.length}):`, markup: { inline_keyboard: rows } };
    }
    async function renderBotDetail(env, scriptName) {
      const enabled = await scriptSubdomainEnabled(env, scriptName);
      const shortName = scriptName.slice(env.SELF_SCRIPT_NAME.length + 1);
      const text = `Бот: ${shortName}\nСтатус: ${enabled ? "включён 🟢" : "отключён 🔴"}`;
      const buttons = [
        [{ text: enabled ? "⏸ Отключить" : "▶️ Включить", callback_data: `B:t:${scriptName}:${enabled ? 0 : 1}` }],
        [{ text: "🗑 Удалить безвозвратно", callback_data: `B:d1:${scriptName}` }],
        [{ text: "⬅️ Назад к списку", callback_data: `B:l:0` }],
      ];
      return { text, markup: { inline_keyboard: buttons } };
    }
    async function cfCreateD1(env, name) {
      return cfApiJson(env, "POST", `/accounts/${env.CF_ACCOUNT_ID}/d1/database`, { name });
    }
    async function cfListScripts(env) {
      return cfApiJson(env, "GET", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts`);
    }
    async function cfGetSubdomain(env) {
      const r = await cfApiJson(env, "GET", `/accounts/${env.CF_ACCOUNT_ID}/workers/subdomain`);
      return r.subdomain;
    }
    async function cfFetchOwnSource(env) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${env.SELF_SCRIPT_NAME}/content/v2`, {
        headers: cfHeaders(env),
      });
      const form = await res.formData();
      const file = form.get("worker.js");
      if (!file) throw new Error("own source: worker.js part not found");
      return typeof file === "string" ? file : await file.text();
    }
    async function cfDeployWorker(env, scriptName, code, bindings) {
      const metadata = {
        main_module: "worker.js",
        compatibility_date: "2025-11-01",
        bindings,
      };
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
      form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${scriptName}`, {
        method: "PUT",
        headers: cfHeaders(env),
        body: form,
      });
      const json = await res.json();
      if (!json.success) throw new Error("deploy error: " + JSON.stringify(json.errors));
      return json.result;
    }
    async function cfEnableSubdomain(env, scriptName) {
      return cfApiJson(env, "POST", `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${scriptName}/subdomain`, { enabled: true, previews_enabled: false });
    }
    function randomHex(len) {
      const bytes = new Uint8Array(len);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
    async function cfNextScriptName(env, hint) {
      const scripts = await cfListScripts(env);
      const names = new Set(scripts.map((s) => s.id));
      if (hint) {
        const slug = "manager-log-bot-" + hint.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
        if (!names.has(slug)) return slug;
      }
      let n = 2;
      while (names.has(`manager-log-bot-${n}`)) n++;
      return `manager-log-bot-${n}`;
    }

    async function handleNewBotCommand(env, chatId, argsText) {
      const send = (t) => tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: t });
      const parts = argsText.trim().split(/\s+/).filter(Boolean);
      if (parts.length < 2) {
        await send("Использование:\n/newbot <токен_бота> <telegram_id_админа> [имя]");
        return;
      }
      const [newToken, newAdminId, nameHint] = parts;
      if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.SELF_SCRIPT_NAME) {
        await send("Не настроены CF_API_TOKEN / CF_ACCOUNT_ID / SELF_SCRIPT_NAME — автодеплой недоступен.");
        return;
      }
      await send("Разворачиваю нового бота, подожди...");
      try {
        const scriptName = await cfNextScriptName(env, nameHint);
        const code = await cfFetchOwnSource(env);
        const db = await cfCreateD1(env, scriptName);
        await seedChildPhotos(env, db.uuid);
        const webhookSecret = randomHex(24);
        const bindings = [
          { type: "d1", name: "DB", id: db.uuid },
          { type: "plain_text", name: "ADMIN_IDS", text: String(newAdminId) },
          { type: "plain_text", name: "TIMEZONE", text: env.TIMEZONE || "Europe/Moscow" },
          { type: "secret_text", name: "BOT_TOKEN", text: newToken },
          { type: "secret_text", name: "WEBHOOK_SECRET", text: webhookSecret },
        ];
        await cfDeployWorker(env, scriptName, code, bindings);
        await cfEnableSubdomain(env, scriptName);
        const subdomain = await cfGetSubdomain(env);
        const workerUrl = `https://${scriptName}.${subdomain}.workers.dev`;
        const wh = await tgCall(newToken, "setWebhook", {
          url: `${workerUrl}/webhook`,
          secret_token: webhookSecret,
          allowed_updates: ["message", "business_connection", "business_message", "edited_business_message", "deleted_business_messages", "callback_query", "my_chat_member"],
        });
        await send(
          `Готово ✅\nВоркер: ${scriptName}\nURL: ${workerUrl}\nАдмин ID: ${newAdminId}\nWebhook: ${wh.ok ? "зарегистрирован" : "ОШИБКА: " + (wh.description || "")}`
        );
      } catch (e) {
        console.error("newbot error", e);
        await send("Ошибка при разворачивании нового бота: " + (e && e.message ? e.message : String(e)));
      }
    }

    async function handleCommand(env, msg) {
      const text = (msg.text || "").split(/[ @]/)[0];
      const chatId = msg.chat.id;
      const senderId = msg.from ? String(msg.from.id) : "";
      const isAdmin = adminIds(env).includes(senderId);
      const send = (t) => tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: t });

      if (text === "/start") {
        if (isAdmin) {
          await send(
            "Бот подключён.\n" +
              "/stats — статистика по всем чатам (админ)\n" +
              "/export — выгрузить CSV по всем чатам (админ)\n" +
              "/last [N] [имя] — последние N сообщений, до 50 (админ)\n" +
              "/chats — папки по чатам (админ)" + (env.CF_API_TOKEN ? "\n/newbot <токен> <admin_id> [имя] — развернуть такого же бота (админ)\n/mybots — список и управление созданными ботами (админ)" : "")
          );
        } else {
          await sendConnectGuide(env, chatId);
        }
        return true;
      }

      if (text === "/guide") {
        if (!isAdmin) return true;
        await sendConnectGuide(env, chatId);
        return true;
      }

      if (text === "/stats") {
        if (!isAdmin) return true;
        const total = await env.DB.prepare("SELECT COUNT(*) AS c FROM messages").first();
        const { results } = await env.DB.prepare(
          `SELECT chat_title, COUNT(*) AS c, MAX(received_at) AS last
           FROM messages GROUP BY chat_id ORDER BY c DESC LIMIT 15`
        ).all();
        const lines = results.map((r) => `• ${r.chat_title}: ${r.c} (последнее: ${r.last.slice(0, 16).replace("T", " ")} UTC)`);
        await send(`Всего сообщений: ${total.c}\n\n${lines.join("\n") || "Пока пусто."}`);
        return true;
      }

      if (text === "/last") {
      if (!isAdmin) return true;
      const args = (msg.text || "").trim().split(/\s+/).slice(1);
      let n = 30;
      if (args.length && /^\d+$/.test(args[0])) n = parseInt(args.shift(), 10);
      n = Math.max(1, Math.min(50, n));
      const filter = args.join(" ").replace(/^@/, "").trim().toLowerCase();

      const { results } = await env.DB.prepare(
        `SELECT id, received_at, chat_id, chat_title, sender_id, sender_name, sender_username,
                msg_type, text_content, file_id, business_connection_id
         FROM messages ORDER BY id DESC LIMIT ?`
      ).bind(filter ? 3000 : n).all();

      let rows = results;
      if (filter) {
        rows = rows
          .filter((r) =>
            [r.chat_title, r.sender_name, r.sender_username]
              .some((v) => String(v || "").toLowerCase().includes(filter))
          )
          .slice(0, n);
      }
      if (!rows.length) { await send("Ничего не найдено."); return true; }
      rows = rows.slice().reverse();

      const tz = env.TIMEZONE || "Europe/Moscow";
      const fmt = new Intl.DateTimeFormat("ru-RU", {
        timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
      });

      const groups = new Map();
      for (const r of rows) {
        if (!groups.has(r.chat_id)) groups.set(r.chat_id, { title: r.chat_title, items: [] });
        groups.get(r.chat_id).items.push(r);
      }

      let out = `Последние сообщения: ${rows.length}` + (filter ? ` (фильтр: ${filter})` : "") + `\nЧасовой пояс: ${tz}\n`;
      for (const g of groups.values()) {
        out += `\n=== ${g.title} ===\n`;
        for (const r of g.items) {
          let arrow = "•";
          if (r.msg_type === "deleted") arrow = "🗑";
          else if (r.business_connection_id && r.chat_id > 0) arrow = r.sender_id !== r.chat_id ? "➡️" : "⬅️";
          const who = (r.sender_name || "") + (r.sender_username ? ` (@${r.sender_username})` : "");
          let body = r.text_content || "";
          if (r.file_id) body = `[${r.msg_type}]` + (body ? " " + body : "");
          const t = fmt.format(new Date(r.received_at)).replace(",", "");
          out += `[${t}] ${arrow} ${who}: ${body}\n`;
        }
      }

      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append("caption", `Последние сообщения: ${rows.length}`);
      form.append("document", new Blob([out], { type: "text/plain" }), `last_${rows.length}.txt`);
      await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
      return true;
    }

      if (text === "/menu") {
      if (!isAdmin) return true;
      await send(
        "📋 Команды администратора:\n\n" +
          "/chats — открыть папки с перепиской по каждому чату, с кнопками листания сообщений и выгрузкой файлом\n\n" +
          "/last [N] [имя] — последние N сообщений (по умолчанию 30, максимум 50), можно отфильтровать по имени или @username: напр. /last 20 Иван\n\n" +
          "/stats — сколько сообщений сохранено в каждом чате и когда было последнее\n\n" +
          "/export — CSV-файл со всей перепиской по всем чатам\n\n" +
          "/broadcast текст — разослать текст всем подключённым аккаунтам (или ответом на сообщение — разослать фото/файл/текст этого сообщения)\n\n" +
          "Эти команды видны только вам: у других пользователей бота их нет ни в меню, ни в ответах."
      );
      return true;
    }

    if (text === "/broadcast") {
      if (!isAdmin) return true;
      const payload = (msg.text || "").replace(/^\/broadcast(@\S+)?\s*/i, "").trim();
      const reply = msg.reply_to_message;
      if (!payload && !reply) {
        await send(
          "Использование:\n" +
            "/broadcast текст — разослать текст всем подключённым аккаунтам\n" +
            "Или ответьте командой /broadcast на сообщение (текст, фото, файл, видео), чтобы разослать именно его."
        );
        return true;
      }
      const { results } = await env.DB.prepare(
        "SELECT DISTINCT owner_user_id FROM business_connections WHERE is_enabled = 1"
      ).all();
      if (!results.length) { await send("Нет подключённых аккаунтов для рассылки."); return true; }
      await send(`Рассылаю ${reply ? "сообщение" : "текст"} на ${results.length} аккаунт(ов)…`);
      let ok = 0, fail = 0;
      for (const row of results) {
        const uid = row.owner_user_id;
        if (!uid) { fail++; continue; }
        try {
          let r;
          if (reply) {
            r = await tgCall(env.BOT_TOKEN, "copyMessage", {
              chat_id: uid,
              from_chat_id: reply.chat.id,
              message_id: reply.message_id,
            });
          } else {
            r = await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: uid, text: payload });
          }
          if (r && r.ok) ok++; else fail++;
        } catch (e) { fail++; }
      }
      await send(`Рассылка завершена.\nДоставлено: ${ok}\nНе удалось: ${fail}`);
      return true;
    }

    if (text === "/chats") {
      if (!isAdmin) return true;
      const v = await renderOwnerList(env, 0);
      await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: v.text, reply_markup: v.markup });
      return true;
    }

      if (text === "/export") {
        if (!isAdmin) return true;
        const { results } = await env.DB.prepare(
          `SELECT received_at, chat_title, sender_name, sender_username, msg_type, text_content, file_id
           FROM messages ORDER BY received_at DESC LIMIT 20000`
        ).all();
        if (!results.length) { await send("Сообщений для выгрузки пока нет."); return true; }
        results.reverse();
        await tgSendDocument(env.BOT_TOKEN, chatId, "export_all.csv", toCsv(results), "Отчёт по всем чатам");
        return true;
      }

      if (text === "/newbot" && env.CF_API_TOKEN) {
        if (!isAdmin) return true;
        const argsText = (msg.text || "").trim().split(/\s+/).slice(1).join(" ");
        await handleNewBotCommand(env, chatId, argsText);
        return true;
      }

      if (text === "/mybots" && env.CF_API_TOKEN) {
        if (!isAdmin) return true;
        const view = await renderBotList(env);
        await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: view.text, reply_markup: view.markup });
        return true;
      }

      return false;
    }

    async function handleUpdate(env, update, ctx) {
      await ensureSchema(env.DB);

      if (update.business_connection) {
        const conn = update.business_connection;
        let wasEnabled = false;
        try {
          const prev = await env.DB.prepare("SELECT is_enabled FROM business_connections WHERE business_connection_id = ?").bind(conn.id).first();
          wasEnabled = !!(prev && prev.is_enabled);
        } catch (e) {}
        await saveBusinessConnection(env.DB, conn);
        let welcomeErr = "";
        if (conn.is_enabled && !wasEnabled) {
          try {
            const wr = await sendWelcomeMessage(env, conn.user_chat_id || conn.user.id);
            if (!wr || !wr.ok) welcomeErr = (wr && wr.description) || "неизвестная ошибка";
          } catch (e) { welcomeErr = String(e); console.error("welcome error", e); }
        }
        const status = conn.is_enabled ? "подключён ✅" : "отключён ⛔";
        for (const adminId of adminIds(env)) {
          await tgCall(env.BOT_TOKEN, "sendMessage", {
            chat_id: adminId,
            text: `Бизнес-аккаунт ${displayName(conn.user)}: бот ${status}` +
              (welcomeErr ? `\n⚠️ Приветствие не доставлено: ${welcomeErr}` : ""),
          });
        }
        return;
      }

      if (update.business_message) {
        const msg = update.business_message;
        const c = await saveMessage(env.DB, msg, msg.business_connection_id);
        try {
          const label = await buildLabel(env, msg, "");
          await notifyAdmins(env, msg, c, label);
        } catch (e) { console.error("notify business_message error", e); }
        return;
      }

      if (update.edited_business_message) {
        const msg = update.edited_business_message;
        const c = await saveMessage(env.DB, msg, msg.business_connection_id, "edited: ");
        try {
          const label = await buildLabel(env, msg, "✏️ Изменено\n");
          await notifyAdmins(env, msg, c, label);
        } catch (e) { console.error("notify edited_business_message error", e); }
        return;
      }

      if (update.deleted_business_messages) {
        const d = update.deleted_business_messages;
        const ids = d.message_ids || [];
        await insertRow(env.DB, {
          chat_id: d.chat.id,
          chat_title: chatTitleOf(d.chat),
          msg_type: "deleted",
          text_content: `Удалены сообщения: ${ids.join(", ")}`,
          business_connection_id: d.business_connection_id,
        });
        const deletedRows = [];
        for (const mid of ids) {
          try {
            const r = await env.DB.prepare(
              `SELECT received_at, sender_id, sender_name, sender_username, msg_type, text_content, file_id
               FROM messages
               WHERE chat_id = ? AND business_connection_id = ? AND message_id = ? AND msg_type != 'deleted'
               ORDER BY id DESC LIMIT 1`
            ).bind(d.chat.id, d.business_connection_id || "", mid).first();
            deletedRows.push(r || null);
          } catch (e) { deletedRows.push(null); }
        }

        async function notifyDeleted(targetChatId) {
          const head = await tgCall(env.BOT_TOKEN, "sendMessage", {
            chat_id: targetChatId,
            text: `🗑 Удалено ${ids.length} сообщ. в чате ${chatTitleOf(d.chat)}`,
          });
          const replyTo = head && head.ok
            ? { reply_parameters: { message_id: head.result.message_id, allow_sending_without_reply: true } }
            : {};
          for (let i = 0; i < ids.length; i++) {
            const r = deletedRows[i];
            try {
              if (!r) {
                await tgCall(env.BOT_TOKEN, "sendMessage", {
                  chat_id: targetChatId,
                  text: "Это сообщение не было сохранено (отправлено до подключения бота).",
                  ...replyTo,
                });
                continue;
              }
              const rawType = String(r.msg_type || "");
              const edited = rawType.startsWith("edited: ");
              const baseType = rawType.replace(/^edited: /, "").split(" ")[0];
              const uname = r.sender_username ? ` (@${r.sender_username})` : "";
              const label =
                `🗑 Это сообщение было удалено${edited ? " (последняя версия после правки)" : ""}\n` +
                `От: ${r.sender_name || "?"}${uname} [${r.sender_id ?? "?"}]`;
              const body = r.text_content || "";
              if (r.file_id && MEDIA_METHODS[baseType]) {
                const [method, field] = MEDIA_METHODS[baseType];
                await tgCall(env.BOT_TOKEN, method, {
                  chat_id: targetChatId,
                  [field]: r.file_id,
                  caption: (label + (body ? "\n\n" + body : "")).slice(0, 1000),
                  ...replyTo,
                });
              } else if (r.file_id && baseType === "video_note") {
                await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: targetChatId, text: label, ...replyTo });
                await tgCall(env.BOT_TOKEN, "sendVideoNote", { chat_id: targetChatId, video_note: r.file_id, ...replyTo });
              } else {
                const shown = baseType === "sticker" ? `[sticker] ${body}` : body;
                await tgCall(env.BOT_TOKEN, "sendMessage", {
                  chat_id: targetChatId,
                  text: (label + (shown ? "\n\n" + shown : "")).slice(0, 4000),
                  ...replyTo,
                });
              }
            } catch (e) { console.error("deleted msg notify error", e); }
          }
        }

        for (const adminId of adminIds(env)) {
          await notifyDeleted(adminId);
        }

        if (d.business_connection_id) {
          try {
            const owner = await env.DB.prepare(
              "SELECT owner_user_id FROM business_connections WHERE business_connection_id = ?"
            ).bind(d.business_connection_id).first();
            if (owner && owner.owner_user_id && !adminIds(env).includes(String(owner.owner_user_id))) {
              await notifyDeleted(owner.owner_user_id);
            }
          } catch (e) { console.error("owner deleted notify error", e); }
        }
        return;
      }

      if (update.my_chat_member) {
        const cm = update.my_chat_member;
        const oldStatus = cm.old_chat_member ? cm.old_chat_member.status : "";
        const newStatus = cm.new_chat_member ? cm.new_chat_member.status : "";
        const joined = ["left", "kicked"].includes(oldStatus) && ["member", "administrator"].includes(newStatus);
        const left = ["member", "administrator"].includes(oldStatus) && ["left", "kicked"].includes(newStatus);
        if (joined && cm.chat && (cm.chat.type === "group" || cm.chat.type === "supergroup")) {
          try {
            await tgCall(env.BOT_TOKEN, "sendMessage", {
              chat_id: cm.chat.id,
              text:
                "ℹ️ Этот бот добавлен в чат и сохраняет отправленные сюда сообщения для отчётности " +
                "(официальный Telegram Bot API, без доступа к истории до добавления и без отслеживания удалений). " +
                "Если не согласны — попросите администратора чата удалить бота.",
            });
          } catch (e) {}
        }
        if (left) {
          // ничего не делаем, просто выходим
        }
        return;
      }

      if (update.callback_query) {
        await handleCallback(env, update.callback_query);
        return;
      }

      if (update.message) {
        const msg = update.message;
        if (msg.photo && msg.photo.length && msg.chat.type === "private" && msg.from &&
            adminIds(env).includes(String(msg.from.id)) && /^\/setphoto/i.test(msg.caption || "")) {
          await setGuideFileId(env, msg.photo[msg.photo.length - 1].file_id);
          await tgCall(env.BOT_TOKEN, "sendMessage", { chat_id: msg.chat.id, text: "Фото инструкции сохранено ✅ Посмотреть результат: /guide" });
          return;
        }
        if (msg.text && msg.text.startsWith("/")) {
          if (await handleCommand(env, msg)) return;
        }
        if (msg.from && adminIds(env).includes(String(msg.from.id)) && msg.chat.type === "private") return;
        await saveMessage(env.DB, msg, "");
      }
    }

    return {
      async fetch(request, env, ctx) {
        const url = new URL(request.url);

        if (request.method === "GET" && url.pathname === "/") {
          return new Response("manager-log-bot: OK");
        }

        if (request.method === "GET" && url.pathname === "/setup") {
          // IP для Telegram: из ?ip=... или через DNS-over-HTTPS (обход сбоя DNS у Telegram)
          let ip = url.searchParams.get("ip") || "";
          let ipSource = ip ? "query" : "none";
          if (!ip) {
            for (const dohUrl of [
              "https://cloudflare-dns.com/dns-query?type=A&name=" + url.hostname,
              "https://dns.google/resolve?type=A&name=" + url.hostname,
            ]) {
              try {
                const d = await (await fetch(dohUrl, { headers: { accept: "application/dns-json" } })).json();
                const rec = (d.Answer || []).find((x) => x.type === 1);
                if (rec) { ip = rec.data; ipSource = dohUrl.split("/")[2]; break; }
              } catch (e) {}
            }
          }
          const res = await tgCall(env.BOT_TOKEN, "setWebhook", {
            url: `${url.origin}/webhook`,
            secret_token: env.WEBHOOK_SECRET,
            ...(ip ? { ip_address: ip } : {}),
            allowed_updates: [
              "message",
              "business_connection",
              "business_message",
              "edited_business_message",
              "deleted_business_messages",
              "callback_query",
              "my_chat_member",
            ],
          });

          const adminCommands = [
            { command: "start", description: "Инфо о боте" },
            { command: "chats", description: "📂 Папки с перепиской по чатам" },
            { command: "last", description: "🕐 Последние N сообщений (до 50)" },
            { command: "stats", description: "📊 Статистика по всем чатам" },
            { command: "export", description: "📥 Выгрузить CSV по всем чатам" },
            { command: "broadcast", description: "📣 Рассылка по подключённым аккаунтам" },
            { command: "guide", description: "📖 Инструкция подключения" },
          ];
          const menuResults = {};
          for (const adminId of adminIds(env)) {
            menuResults[adminId] = await tgCall(env.BOT_TOKEN, "setMyCommands", {
              commands: adminCommands,
              scope: { type: "chat", chat_id: Number(adminId) },
            });
          }
          const info = await (await fetch(`${TG_API(env.BOT_TOKEN)}/getWebhookInfo`)).json();
          return new Response(JSON.stringify({ usedIp: ip, ipSource, setWebhook: res, webhookInfo: info.result, adminMenu: menuResults }, null, 2), {
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }

        if (request.method === "POST" && url.pathname === "/webhook") {
          if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
            return new Response("forbidden", { status: 403 });
          }
          const update = await request.json();
          try {
            await handleUpdate(env, update, ctx);
          } catch (err) {
            console.error("handleUpdate error", err);
          }
          return new Response("ok");
        }


        if (request.method === "POST" && url.pathname === "/admin-set-guide-photo") {
          if (url.searchParams.get("t") !== "tmp-upload-8f21c9") {
            return new Response("forbidden", { status: 403 });
          }
          const ids = adminIds(env);
          if (!ids.length) return new Response(JSON.stringify({ error: "no admin ids" }), { status: 400 });
          const incoming = await request.formData();
          const file = incoming.get("photo");
          if (!file) return new Response(JSON.stringify({ error: "no photo field" }), { status: 400 });
          const form = new FormData();
          form.append("chat_id", String(ids[0]));
          form.append("photo", file, "guide.jpg");
          const tgRes = await (await fetch(`${TG_API(env.BOT_TOKEN)}/sendPhoto`, { method: "POST", body: form })).json();
          if (!tgRes.ok) return new Response(JSON.stringify(tgRes), { status: 500 });
          const sizes = tgRes.result.photo;
          const fileId = sizes[sizes.length - 1].file_id;
          await setGuideFileId(env, fileId);
          return new Response(JSON.stringify({ ok: true, fileId }), { headers: { "Content-Type": "application/json" } });
        }

        return new Response("not found", { status: 404 });
      },
    };
  })();
