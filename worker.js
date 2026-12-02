const FREE_DAILY_LIMIT = 15;

// Пакеты за Telegram Stars (XTR): amount — количество звёзд, credits — сообщений на баланс
const STAR_PACKS = {
  pack_50: { title: "50 сообщений ИИ", description: "Пополнение баланса чата на 50 запросов", stars: 25, credits: 50 },
  pack_200: { title: "200 сообщений ИИ", description: "Пополнение баланса чата на 200 запросов", stars: 80, credits: 200 },
};

const MODELS = {
  "gpt-oss-20b": { provider: "groq", id: "openai/gpt-oss-20b", paidOnly: false },
  "gpt-oss-120b": { provider: "groq", id: "openai/gpt-oss-120b", paidOnly: true },
  "qwen-3.8-27b": { provider: "groq", id: "qwen/qwen3.8-27b", paidOnly: false },
  "openrouter-free": { provider: "openrouter", id: "openrouter/free", paidOnly: false },
};

const SYSTEM_PROMPT =
  "Ты умный, лаконичный и полезный ИИ-ассистент внутри эксклюзивного Telegram Mini App. Отвечай чётко и по делу на языке пользователя.";
const SYSTEM_PROMPT =
  "Ты — умный, живой и дружелюбный ИИ-помощник в режиме дополненной реальности (AR) внутри приложения iField AR Space. Пиши на живом, тёплом и естественном языке без орфографических и пунктуационных ошибок, без канцелярита и сухой робототехники. Помогай пользователю легко и вдохновляюще придумывать и собирать идеи: фото-сцены, видеоролики, игры, музыку и фильмы.";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    // Вебхук Telegram Bot API (оплата Stars и команды бота)
    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      const update = await request.json();
      await handleTelegramUpdate(update, env);
      return new Response("ok", { status: 200 });
    }

    // Проверка initData пользователя из Mini App
    const initData = request.headers.get("X-Telegram-Init-Data") || "";
    const tgUser = await verifyTelegramInitData(initData, env.BOT_TOKEN);
    if (!tgUser?.id) {
      return jsonResponse({ error: "Unauthorized Telegram session" }, 401);
    }

    const userId = String(tgUser.id);

    if (url.pathname === "/api/state" && request.method === "GET") {
      const state = await getUserState(env.CHAT_KV, userId);
      return jsonResponse({
        user: { firstName: tgUser.first_name || "User", username: tgUser.username || "" },
        freeLeft: state.freeLeft,
        paidCredits: state.paidCredits,
        packs: STAR_PACKS,
      });
    }

    if (url.pathname === "/api/invoice" && request.method === "POST") {
      const { packId } = await request.json();
      const pack = STAR_PACKS[packId];
      if (!pack) return jsonResponse({ error: "Unknown pack" }, 400);

      const tgRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/createInvoiceLink`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: pack.title,
          description: pack.description,
          payload: JSON.stringify({ userId, packId, credits: pack.credits }),
          currency: "XTR",
          prices: [{ label: pack.title, amount: pack.stars }],
        }),
      });
      const tgData = await tgRes.json();
      if (!tgData.ok) {
        return jsonResponse({ error: tgData.description || "Invoice failed" }, 500);
      }
      return jsonResponse({ invoiceLink: tgData.result });
    }

    if (url.pathname === "/api/chat" && request.method === "POST") {
      const { messages, modelKey } = await request.json();
      const cfg = MODELS[modelKey] || MODELS["gpt-oss-20b"];
      if (!Array.isArray(messages) || messages.length === 0) {
        return jsonResponse({ error: "Empty messages" }, 400);
      }

      const state = await getUserState(env.CHAT_KV, userId);
      if (cfg.paidOnly && state.paidCredits <= 0) {
        return jsonResponse({ error: "Model requires paid credits (Stars)", code: "NEED_STARS" }, 402);
      }

      let usePaid = false;
      if (cfg.paidOnly) {
        usePaid = true;
      } else if (state.freeLeft > 0) {
        usePaid = false;
      } else if (state.paidCredits > 0) {
        usePaid = true;
      } else {
        return jsonResponse({ error: "Daily free limit reached", code: "NEED_STARS" }, 402);
      }

      const cleanMessages = [
        { role: "system", content: SYSTEM_PROMPT },
        ...messages.slice(-12).map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: String(m.content || "").slice(0, 4000),
        })),
      ];

      const reply = await callLLM(cfg, cleanMessages, env);

      if (usePaid) {
        state.paidCredits = Math.max(0, state.paidCredits - 1);
      } else {
        state.freeLeft = Math.max(0, state.freeLeft - 1);
      }
      await saveUserState(env.CHAT_KV, userId, state);

      return jsonResponse({
        reply,
        freeLeft: state.freeLeft,
        paidCredits: state.paidCredits,
      });
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};

async function callLLM(cfg, messages, env) {
  if (cfg.provider === "openrouter" && env.OPENROUTER_API_KEY) {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      },
      body: JSON.stringify({ model: cfg.id, messages, temperature: 0.7 }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || "OpenRouter error");
    return data.choices?.[0]?.message?.content || "";
  }

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({ model: cfg.id, messages, temperature: 0.7 }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "Groq error");
  return data.choices?.[0]?.message?.content || "";
}

async function handleTelegramUpdate(update, env) {
  if (update.pre_checkout_query) {
    await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/answerPreCheckoutQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pre_checkout_query_id: update.pre_checkout_query.id,
        ok: true,
      }),
    });
    return;
  }

  const msg = update.message;
  if (!msg) return;

  if (msg.successful_payment) {
    try {
      const payload = JSON.parse(msg.successful_payment.invoice_payload);
      const userId = String(payload.userId || msg.from.id);
      const credits = Number(payload.credits || 0);
      if (credits > 0) {
        const state = await getUserState(env.CHAT_KV, userId);
        state.paidCredits += credits;
        await saveUserState(env.CHAT_KV, userId, state);
      }
      await sendBotMessage(env.BOT_TOKEN, msg.chat.id, `Оплата прошла. Начислено сообщений: +${credits}.`);
    } catch {
      await sendBotMessage(env.BOT_TOKEN, msg.chat.id, "Оплата получена, баланс скоро обновится.");
    }
    return;
  }

  if (msg.text === "/paysupport") {
    await sendBotMessage(
      env.BOT_TOKEN,
      msg.chat.id,
      "Поддержка по оплатам Telegram Stars: напишите нам с указанием вашего Telegram ID и времени платежа."
    );
    return;
  }

  if (msg.text === "/start") {
    await sendBotMessage(
      env.BOT_TOKEN,
      msg.chat.id,
      "Добро пожаловать. Откройте мини-приложение кнопкой меню, чтобы начать чат с ИИ."
    );
  }
}

async function sendBotMessage(token, chatId, text) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

async function getUserState(kv, userId) {
  const key = `u:${userId}`;
  const raw = await kv.get(key);
  const today = todayKey();
  let state = raw ? JSON.parse(raw) : { date: today, freeLeft: FREE_DAILY_LIMIT, paidCredits: 0 };
  if (state.date !== today) {
    state.date = today;
    state.freeLeft = FREE_DAILY_LIMIT;
  }
  return state;
}

async function saveUserState(kv, userId, state) {
  await kv.put(`u:${userId}`, JSON.stringify(state));
}

async function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const pairs = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  const dataCheckString = pairs.join("\n");

  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    "raw",
    await hmacSha256(enc.encode("WebAppData"), enc.encode(botToken)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", secretKey, enc.encode(dataCheckString));
  const computedHex = bufToHex(sigBuf);

  if (computedHex !== hash) return null;
  const userJson = params.get("user");
  return userJson ? JSON.parse(userJson) : null;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return crypto.subtle.sign("HMAC", key, dataBytes);
}

function bufToHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}
