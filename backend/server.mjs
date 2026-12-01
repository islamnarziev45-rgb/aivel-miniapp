import { createServer } from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { openSubscriptions, planAmounts } from "./source/subscriptions.mjs";
import { createMarzbanClient } from "./source/marzban.mjs";
import { createPlategaClient } from "./source/platega.mjs";
import { createPaymentCallback } from "./source/payment-callback.mjs";

const env = process.env;
const port = Number(env.AIVEL_API_PORT || 8080);
const host = env.AIVEL_API_HOST || "127.0.0.1";
const miniAppOrigin = env.AIVEL_MINIAPP_ORIGIN;
const botToken = env.AIVEL_BOT_TOKEN;
const databasePath = env.AIVEL_DB || "/data/aivel.sqlite";
const callbackPath = env.AIVEL_PLATEGA_CALLBACK_PATH || "/platega/callback";
const authMaxAgeSeconds = Number(env.AIVEL_TELEGRAM_AUTH_MAX_AGE || 86400);
const adminTelegramIds = new Set(String(env.AIVEL_ADMIN_TELEGRAM_IDS || "")
  .split(",").map(value => value.trim()).filter(value => /^[1-9]\d{0,15}$/.test(value)));

if (!miniAppOrigin || !botToken) throw new Error("Set AIVEL_MINIAPP_ORIGIN and AIVEL_BOT_TOKEN");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid AIVEL_API_PORT");
const allowedOrigin = new URL(miniAppOrigin);
const connectPagePath = env.AIVEL_MINIAPP_CONNECT_PATH || "/aivel-miniapp/connect.html";
if (!connectPagePath.startsWith("/") || connectPagePath.startsWith("//") || connectPagePath.includes("..")) {
  throw new Error("Invalid AIVEL_MINIAPP_CONNECT_PATH");
}
if (allowedOrigin.protocol !== "https:" || allowedOrigin.pathname !== "/" || allowedOrigin.search || allowedOrigin.hash) {
  throw new Error("AIVEL_MINIAPP_ORIGIN must be an HTTPS origin without a path");
}

const subscriptions = openSubscriptions(databasePath);
const connectHandoffs = new Map();
const paymentNoticesInProgress = new Set();
const payoutNoticesInProgress = new Set();
const keyRotationsInProgress = new Set();
const connectHandoffTtlMs = 30 * 60 * 1000;
const marzban = createMarzbanClient({
  apiOrigin: env.AIVEL_MARZBAN_API || env.AIVEL_MARZBAN_API_ORIGIN || "http://127.0.0.1:8000",
  username: env.AIVEL_MARZBAN_USER || env.AIVEL_MARZBAN_USERNAME,
  password: env.AIVEL_MARZBAN_PASSWORD,
  inbound: env.AIVEL_MARZBAN_INBOUND,
  subscriptionOrigin: env.AIVEL_SUBSCRIPTION_ORIGIN
});
const platega = createPlategaClient({
  merchantId: env.AIVEL_PLATEGA_MERCHANT_ID,
  secret: env.AIVEL_PLATEGA_SECRET
});

function safeEqualHex(left, right) {
  if (!/^[a-f\d]{64}$/i.test(left) || !/^[a-f\d]{64}$/i.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function validateTelegramInitData(raw) {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 8192) throw new Error("invalid_telegram_data");
  const params = new URLSearchParams(raw);
  const hashes = params.getAll("hash");
  if (hashes.length !== 1) throw new Error("invalid_telegram_data");
  const hash = hashes[0];
  const entries = [...params.entries()].filter(([key]) => key !== "hash");
  if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("invalid_telegram_data");
  const checkString = entries.map(([key, value]) => `${key}=${value}`).sort().join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const calculated = createHmac("sha256", secretKey).update(checkString).digest("hex");
  if (!safeEqualHex(hash, calculated)) throw new Error("invalid_telegram_data");
  const authDates = params.getAll("auth_date");
  if (authDates.length !== 1 || !/^\d+$/.test(authDates[0])) throw new Error("invalid_telegram_data");
  const authDate = Number(authDates[0]);
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (age < -60 || age > authMaxAgeSeconds) throw new Error("invalid_telegram_data");
  let user;
  try { user = JSON.parse(params.get("user") || ""); } catch { throw new Error("invalid_telegram_data"); }
  if (!user || !Number.isSafeInteger(user.id) || user.id < 1) throw new Error("invalid_telegram_data");
  return { id: String(user.id), startParam: params.get("start_param") || "" };
}

function json(response, status, body, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(body));
}

async function readJson(request, maxBytes = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("invalid_json"); }
}

function createConnectHandoff(subscriptionUrl) {
  for (const [token, item] of connectHandoffs) {
    if (item.expiresAt <= Date.now()) connectHandoffs.delete(token);
  }
  while (connectHandoffs.size >= 5000) {
    connectHandoffs.delete(connectHandoffs.keys().next().value);
  }
  const url = new URL(subscriptionUrl);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("invalid_subscription_link");
  const token = randomBytes(32).toString("base64url");
  connectHandoffs.set(token, { subscriptionUrl: url.href, expiresAt: Date.now() + connectHandoffTtlMs });
  return token;
}

function redeemConnectHandoff(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const item = connectHandoffs.get(token);
  connectHandoffs.delete(token);
  if (!item || item.expiresAt <= Date.now()) return null;
  return {
    links: {
      Happ: "happ://add/" + item.subscriptionUrl,
      INCY: "incy://add/" + item.subscriptionUrl,
      v2RayTun: "v2raytun://import/" + item.subscriptionUrl
    }
  };
}

function corsHeaders(origin) {
  if (origin !== allowedOrigin.origin) return {};
  return {
    "Access-Control-Allow-Origin": allowedOrigin.origin,
    "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "600",
    Vary: "Origin"
  };
}

function verifyOrigin(request) {
  const origin = request.headers.origin;
  if (origin !== allowedOrigin.origin) throw new Error("miniapp_origin_denied");
  return origin;
}

function authenticate(request) {
  return validateTelegramInitData(request.headers["x-telegram-init-data"]);
}

function isBotAuthorized(request) {
  const supplied = request.headers["x-aivel-bot-token"];
  if (typeof supplied !== "string") return false;
  const expected = Buffer.from(botToken);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function hideTrialButton(customer) {
  const saved = subscriptions.getBotMenu(customer);
  if (!saved) return false;
  let markup;
  try { markup = JSON.parse(saved.markup); } catch { return false; }
  if (!Array.isArray(markup?.inline_keyboard)) return false;
  const filtered = markup.inline_keyboard.filter(row => !row.some(button => {
    const text = String(button?.text || "");
    const url = String(button?.web_app?.url || "");
    return /бесплатный старт/i.test(text) || /[?&]startapp=trial(?:&|$)/i.test(url);
  }));
  if (filtered.length === markup.inline_keyboard.length) return true;
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/editMessageReplyMarkup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: saved.chat_id,
        message_id: saved.message_id,
        reply_markup: { inline_keyboard: filtered }
      }),
      signal: AbortSignal.timeout(8000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) return false;
    subscriptions.updateBotMenuMarkup(customer, { inline_keyboard: filtered });
    return true;
  } catch (error) {
    console.warn(JSON.stringify({ event: "trial_menu_update_failed", category: error?.name || "error" }));
    return false;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"
  })[character]);
}

async function sendPaymentSuccessMessage(customer, durationDays, subscriptionUrl) {
  const encodedKey = Buffer.from(subscriptionUrl, "utf8").toString("base64url");
  const connectUrl = new URL(connectPagePath, allowedOrigin.origin);
  connectUrl.hash = "key=" + encodedKey;
  const safeUrl = escapeHtml(connectUrl.href);
  const safeKey = escapeHtml(subscriptionUrl);
  const text = [
    "✅ <b>Оплата прошла успешно!</b>",
    "",
    `Подписка активирована на ${durationDays} дней.`,
    "",
    "🔑 Ключ подключения — нажмите на ссылку, чтобы импортировать его в Happ или INCY:",
    `<a href="${safeUrl}">${safeKey}</a>`,
    "",
    "Если приложение не установлено, на странице импорта можно открыть официальный сайт и скопировать ключ вручную."
  ].join("\n");
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: String(customer),
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: "📲 Импортировать в Happ / INCY", url: connectUrl.href }]]
      }
    }),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) throw new Error("telegram_send_message_failed");
}

async function deliverPendingPaymentNotifications() {
  for (const item of subscriptions.getPendingPaymentNotifications()) {
    if (paymentNoticesInProgress.has(item.payment_id)) continue;
    paymentNoticesInProgress.add(item.payment_id);
    try {
      if (subscriptions.paymentNotificationSent(item.payment_id)) {
        subscriptions.markPaymentNotificationSent(item.payment_id);
        continue;
      }
      const account = subscriptions.get(item.customer);
      if (!account || account.expires_at <= Math.floor(Date.now() / 1000)) {
        throw new Error("subscription_unavailable_for_notification");
      }
      const subscriptionUrl = await syncMarzbanSubscription(account);
      await sendPaymentSuccessMessage(item.customer, item.duration_days, subscriptionUrl);
      subscriptions.markPaymentNotificationSent(item.payment_id);
      console.info(JSON.stringify({ event: "payment_success_message_sent", payment_id: item.payment_id }));
    } catch (error) {
      try {
        subscriptions.deferPaymentNotification(item.payment_id, error?.message || "delivery_failed");
      } catch (queueError) {
        console.error(JSON.stringify({ event: "payment_notification_retry_schedule_failed", category: queueError?.message || "error" }));
      }
      console.warn(JSON.stringify({ event: "payment_success_message_retry_scheduled", payment_id: item.payment_id, category: error?.message || "error" }));
    } finally {
      paymentNoticesInProgress.delete(item.payment_id);
    }
  }
}

async function sendReferralPayoutNotification(item) {
  const amount = new Intl.NumberFormat("ru-RU").format(Math.round(Number(item.amount) / 100));
  const text = [
    "💸 <b>Новая заявка на выплату</b>",
    "",
    `Сумма: <b>${amount} ₽</b>`,
    `Заявка: <code>${escapeHtml(String(item.withdrawal_id).slice(0, 8))}</code>`,
    `Telegram ID партнёра: <code>${escapeHtml(item.customer)}</code>`,
    "",
    "Реквизиты СБП доступны только в админ-разделе Mini App → «Рефералка»."
  ].join("\n");
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: item.admin_customer,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{
          text: "Открыть заявки в Mini App",
          web_app: { url: allowedOrigin.origin + "/" }
        }]]
      }
    }),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) throw new Error("telegram_send_message_failed");
}

async function deliverPendingReferralPayoutNotifications() {
  for (const item of subscriptions.getPendingReferralPayoutNotifications()) {
    if (payoutNoticesInProgress.has(item.id)) continue;
    payoutNoticesInProgress.add(item.id);
    try {
      await sendReferralPayoutNotification(item);
      subscriptions.markReferralPayoutNotificationSent(item.id);
      console.info(JSON.stringify({ event: "referral_payout_admin_notice_sent", withdrawal_id: item.withdrawal_id }));
    } catch (error) {
      try {
        subscriptions.deferReferralPayoutNotification(item.id, error?.name || "delivery_failed");
      } catch {
        console.error(JSON.stringify({ event: "referral_payout_notice_retry_schedule_failed" }));
      }
      console.warn(JSON.stringify({ event: "referral_payout_admin_notice_retry_scheduled", withdrawal_id: item.withdrawal_id }));
    } finally {
      payoutNoticesInProgress.delete(item.id);
    }
  }
}

function runNotificationWorkers() {
  void deliverPendingPaymentNotifications().catch(error => {
    console.error(JSON.stringify({ event: "payment_notification_worker_failed", category: error?.name || "error" }));
  });
  void deliverPendingReferralPayoutNotifications().catch(error => {
    console.error(JSON.stringify({ event: "referral_payout_notification_worker_failed", category: error?.name || "error" }));
  });
}

function bindReferral(customer, startParam) {
  const match = /^ref_([1-9]\d{0,15})$/.exec(startParam);
  if (match) subscriptions.registerReferral(customer, match[1]);
}

function statsFor(customer) {
  return subscriptions.getReferralStats(customer);
}

async function syncMarzbanSubscription(row) {
  const link = await marzban.sync(row);
  if (link) subscriptions.saveSubscriptionUrl(row.customer, link);
  return link;
}

function canUseCachedSubscription(error) {
  const message = String(error?.message || "");
  return !/suspended|different subscription|unexpected subscription address|did not return an active subscription|Invalid subscription|Invalid key expiry/i.test(message);
}

async function describe(customer, startParam = "") {
  bindReferral(customer, startParam);
  let row = subscriptions.get(customer);
  const now = Math.floor(Date.now() / 1000);
  let active = Boolean(row && row.expires_at > now);
  let panelAccess = null;
  let marzbanDegraded = false;
  try {
    if (active && row.access_kind === "trial") {
      panelAccess = await marzban.getAccess(row);
      if (!panelAccess.status) {
        const link = await syncMarzbanSubscription(row);
        panelAccess = await marzban.getAccess(row);
        panelAccess.link = link;
      }
      const limitReached = Number(row.data_limit || 0) > 0 &&
        Number(panelAccess.usedTraffic || 0) >= Number(row.data_limit);
      if (panelAccess.status !== "active" || limitReached) {
        await marzban.expireTrial(row).catch(() => null);
        row = subscriptions.expireTrial(customer, now);
        active = false;
        panelAccess = null;
      } else {
        const link = await syncMarzbanSubscription(row);
        panelAccess = await marzban.getAccess(row);
        const usedLimitAfterSync = Number(row.data_limit || 0) > 0 &&
          Number(panelAccess.usedTraffic || 0) >= Number(row.data_limit);
        if (panelAccess.status !== "active" || usedLimitAfterSync) {
          await marzban.expireTrial(row).catch(() => null);
          row = subscriptions.expireTrial(customer, now);
          active = false;
          panelAccess = null;
        } else {
          panelAccess.link = link;
        }
      }
    } else if (active) {
      const link = await syncMarzbanSubscription(row);
      panelAccess = await marzban.getAccess(row);
      panelAccess.link = link;
    }
  } catch (error) {
    if (!canUseCachedSubscription(error)) throw error;
    marzbanDegraded = true;
    panelAccess = null;
    console.warn(JSON.stringify({
      event: "marzban_subscription_cache_used",
      customer: String(customer),
      category: error?.message || "error"
    }));
  }
  const trialAvailable = subscriptions.canStartTrial(customer, now);
  if (!trialAvailable) await hideTrialButton(customer);
  const referrals = statsFor(customer);
  const cachedUrl = active ? subscriptions.getCachedSubscriptionUrl(customer) : null;
  return {
    status: active ? "active" : "expired",
    access_type: row?.access_kind || null,
    trial_available: trialAvailable,
    remaining_seconds: active ? row.expires_at - now : 0,
    subscription_url: active ? (panelAccess?.link || cachedUrl || null) : null,
    marzban_status: marzbanDegraded ? "degraded" : "ok",
    data_limit: row?.data_limit ?? 0,
    used_traffic: panelAccess?.usedTraffic ?? 0,
    referral: referrals
  };
}

const confirmCallback = createPaymentCallback({
  platega,
  subscriptions,
  syncSubscription: syncMarzbanSubscription,
  deliverPendingPaymentNotifications
});

async function handle(request, response) {
  const origin = request.headers.origin;
  if (request.method === "POST" && ["/bot/trial-status", "/bot/register-menu", "/bot/key"].includes(request.url)) {
    if (!isBotAuthorized(request)) return json(response, 401, { error: "unauthorized" });
    try {
      const body = await readJson(request, 8192);
      const customer = String(body.telegram_id || "");
      if (!/^[1-9]\d{0,15}$/.test(customer)) return json(response, 400, { error: "invalid_telegram_id" });
      if (request.url === "/bot/trial-status") {
        const data = await describe(customer);
        return json(response, 200, { trial_available: data.trial_available });
      }
      if (request.url === "/bot/key") {
        const data = await describe(customer);
        if (data.status !== "active" || !data.subscription_url) {
          return json(response, 409, { error: "key_unavailable" });
        }
        const connectUrl = new URL(connectPagePath, allowedOrigin.origin);
        connectUrl.hash = "key=" + Buffer.from(data.subscription_url, "utf8").toString("base64url");
        return json(response, 200, {
          subscription_url: data.subscription_url,
          connect_url: connectUrl.href
        });
      }
      const chatId = String(body.chat_id || "");
      const messageId = Number(body.message_id);
      const markup = body.reply_markup;
      if (chatId !== customer || !Number.isSafeInteger(messageId) || messageId < 1 ||
          !Array.isArray(markup?.inline_keyboard)) {
        return json(response, 400, { error: "invalid_menu" });
      }
      subscriptions.saveBotMenu(customer, chatId, messageId, markup);
      if (!subscriptions.canStartTrial(customer)) await hideTrialButton(customer);
      return json(response, 200, { ok: true });
    } catch (error) {
      console.warn(JSON.stringify({ event: "bot_internal_request_failed", category: error?.message || "error" }));
      return json(response, 400, { error: "invalid_request" });
    }
  }
  if (request.method === "OPTIONS") {
    if (origin !== allowedOrigin.origin) return json(response, 403, { error: "miniapp_origin_denied" });
    response.writeHead(204, corsHeaders(origin));
    response.end();
    return;
  }
  if (request.method === "GET" && request.url === "/health") return json(response, 200, { status: "ok" });
  if (request.method === "GET" && request.url === "/ready") {
    try {
      await marzban.check();
      return json(response, 200, { status: "ready", dependencies: { marzban: "ok" } });
    } catch (error) {
      console.warn(JSON.stringify({ event: "readiness_check_failed", dependency: "marzban", category: error?.message || "error" }));
      return json(response, 503, { status: "not_ready", dependencies: { marzban: "unavailable" } });
    }
  }
  if (request.method === "POST" && request.url === callbackPath) {
    if (!platega.isCallbackAuthorized(request.headers)) return json(response, 401, { error: "unauthorized" });
    try { return json(response, 200, await confirmCallback(await readJson(request))); }
    catch (error) {
      console.error(JSON.stringify({ event: "payment_callback_failed", category: error.message || "error" }));
      return json(response, 503, { error: "callback_failed" });
    }
  }
  let cors;
  try { cors = corsHeaders(verifyOrigin(request)); }
  catch { return json(response, 403, { error: "miniapp_origin_denied" }); }
  if (request.method !== "POST") return json(response, 404, { error: "not_found" }, cors);

  try {
    if (request.url === "/miniapp/subscription") {
      const body = await readJson(request);
      if (typeof body.handoff_token === "string") {
        const handoff = redeemConnectHandoff(body.handoff_token);
        return handoff
          ? json(response, 200, handoff, cors)
          : json(response, 410, { error: "handoff_expired" }, cors);
      }
      const telegram = authenticate(request);
      const data = await describe(telegram.id, telegram.startParam);
      if (data.status === "active" && data.subscription_url) {
        data.connect_handoff_token = createConnectHandoff(data.subscription_url);
      }
      return json(response, 200, data, cors);
    }

    let telegram;
    try { telegram = authenticate(request); }
    catch { return json(response, 401, { error: "invalid_telegram_data" }, cors); }
    if (request.url === "/miniapp/subscription/rotate-key") {
      const customer = String(telegram.id);
      if (keyRotationsInProgress.has(customer)) {
        return json(response, 409, { error: "rotation_in_progress" }, cors);
      }
      keyRotationsInProgress.add(customer);
      try {
        const now = Math.floor(Date.now() / 1000);
        const rotation = subscriptions.prepareKeyRotation(customer, now);
        if (rotation.error) return json(response, 409, { error: rotation.error }, cors);
        const { row, credential } = rotation;
        const updated = await marzban.rotateCredential(row, credential);
        if (!updated?.link) return json(response, 409, { error: "rotation_unavailable" }, cors);
        subscriptions.finishKeyRotation(row, credential, updated.link, now);
        return json(response, 200, { ok: true }, cors);
      } finally {
        keyRotationsInProgress.delete(customer);
      }
    }
    if (request.url === "/miniapp/referral/payout-method") {
      const body = await readJson(request);
      try {
        subscriptions.saveReferralPayoutMethod(telegram.id, body.phone, body.bank);
        return json(response, 200, { ok: true, referral: statsFor(telegram.id) }, cors);
      } catch (error) {
        if (error.message === "invalid_payout_method") return json(response, 400, { error: error.message }, cors);
        throw error;
      }
    }
    if (request.url === "/miniapp/referral/request-payout") {
      try {
        const result = subscriptions.requestReferralPayout(telegram.id, Date.now() / 1000, [...adminTelegramIds]);
        if (result.created) runNotificationWorkers();
        return json(response, result.created ? 201 : 200, {
          ok: true,
          withdrawal: {
            id: result.withdrawal.id,
            amount_kopecks: result.withdrawal.amount,
            status: result.withdrawal.status
          },
          referral: statsFor(telegram.id)
        }, cors);
      } catch (error) {
        if (["payout_method_required", "payout_minimum_not_reached"].includes(error.message)) {
          return json(response, 409, { error: error.message, referral: statsFor(telegram.id) }, cors);
        }
        throw error;
      }
    }
    if (request.url.startsWith("/miniapp/admin/referral-payout")) {
      if (!adminTelegramIds.has(telegram.id)) return json(response, 403, { error: "admin_only" }, cors);
      if (request.url === "/miniapp/admin/referral-payouts") {
        return json(response, 200, { payouts: subscriptions.listPendingReferralPayouts() }, cors);
      }
      const body = await readJson(request);
      try {
        if (request.url === "/miniapp/admin/referral-payout-paid") {
          const payout = subscriptions.markReferralPayoutPaid(body.withdrawal_id, body.payment_reference);
          return json(response, 200, { ok: true, payout }, cors);
        }
        if (request.url === "/miniapp/admin/referral-payout-reject") {
          const payout = subscriptions.rejectReferralPayout(body.withdrawal_id);
          return json(response, 200, { ok: true, payout }, cors);
        }
      } catch (error) {
        if (["invalid_payment_reference", "withdrawal_not_pending"].includes(error.message)) {
          return json(response, 409, { error: error.message }, cors);
        }
        throw error;
      }
    }
    if (request.url === "/miniapp/referral") {
      bindReferral(telegram.id, telegram.startParam);
      return json(response, 200, await describe(telegram.id, telegram.startParam), cors);
    }
    if (request.url === "/miniapp/trial") {
      bindReferral(telegram.id, telegram.startParam);
      const trial = subscriptions.startTrial(telegram.id);
      const trialStartedAt = trial.row.expires_at - 2 * 24 * 60 * 60;
      try {
        const link = await syncMarzbanSubscription(trial.row);
        const data = await describe(telegram.id);
        if (data.status !== "active" || data.access_type !== "trial" || !data.subscription_url) {
          if (trial.created) subscriptions.cancelUnprovisionedTrial(telegram.id, trialStartedAt);
          return json(response, 409, { error: "trial_not_available" }, cors);
        }
        data.subscription_url = link || data.subscription_url;
        return json(response, 200, data, cors);
      } catch (error) {
        if (trial.created) subscriptions.cancelUnprovisionedTrial(telegram.id, trialStartedAt);
        throw error;
      }
    }
    if (request.url === "/miniapp/create-payment") {
      const body = await readJson(request);
      const durationDays = Number(body.duration_days);
      const paymentMethod = Number(body.payment_method ?? 2);
      const amountKopecks = planAmounts[durationDays];
      if (!Number.isInteger(durationDays) || !amountKopecks || ![2, 11].includes(paymentMethod)) {
        return json(response, 400, { error: "invalid_plan_or_payment_method" }, cors);
      }
      bindReferral(telegram.id, telegram.startParam);
      const orderId = subscriptions.createOrder(telegram.id, "RUB", amountKopecks, durationDays, paymentMethod);
      try {
        const payment = await platega.createPayment({
          orderId, telegramId: telegram.id, amountKopecks, durationDays, paymentMethod
        });
        subscriptions.bindProviderTransaction(orderId, payment.transactionId);
        return json(response, 200, {
          order_id: orderId,
          transaction_id: payment.transactionId,
          payment_url: payment.paymentUrl,
          expires_in: payment.expiresIn
        }, cors);
      } catch (error) {
        subscriptions.abandonOrder(orderId);
        throw error;
      }
    }
    return json(response, 404, { error: "not_found" }, cors);
  } catch (error) {
    const message = String(error?.message || "error");
    console.error(JSON.stringify({ event: "api_request_failed", route: request.url, category: message }));
    if (request.url === "/miniapp/trial" && /Trial already used|Trial unavailable for an existing subscription/.test(message)) {
      return json(response, 409, { error: "trial_not_available" }, cors);
    }
    if (message === "body_too_large") return json(response, 413, { error: message }, cors);
    if (message === "invalid_json") return json(response, 400, { error: message }, cors);
    return json(response, 502, { error: "service_unavailable" }, cors);
  }
}

const server = createServer((request, response) => {
  handle(request, response).catch(error => {
    console.error(JSON.stringify({ event: "unhandled_api_error", category: error?.message || "error" }));
    if (!response.headersSent) json(response, 500, { error: "internal_error" });
    else response.destroy();
  });
});

const notificationTimer = setInterval(runNotificationWorkers, 15_000);
notificationTimer.unref?.();

server.listen(port, host, () => {
  console.info(JSON.stringify({ event: "aivel_api_started", host, port }));
  runNotificationWorkers();
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    clearInterval(notificationTimer);
    server.close(() => { subscriptions.close(); process.exit(0); });
  });
}

