(() => {
  const apiBase = "https://195.64.106.182:8443";
  const tg = window.Telegram?.WebApp;
  const $ = (id) => document.getElementById(id);
  const toast = (message) => window.showToast?.(message);
  const rubles = (kopecks) => `${(Math.max(0, Number(kopecks) || 0) / 100).toLocaleString("ru-RU", {maximumFractionDigits:2})} ₽`;
  async function post(path, payload = {}) {
    if (!tg?.initData) throw new Error("Открой Mini App из Telegram.");
    const response = await fetch(apiBase + path, {method:"POST",headers:{"Content-Type":"application/json","X-Telegram-Init-Data":tg.initData},body:JSON.stringify(payload),cache:"no-store"});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error(data.error || "Ошибка сервера (" + response.status + ")"); error.status = response.status; throw error; }
    return data;
  }
  function personalLink() {
    const id = tg?.initDataUnsafe?.user?.id;
    const link = id ? `https://t.me/aivelvpn_bot?start=ref_${id}` : "";
    if ($("refUrlValue")) $("refUrlValue").textContent = link || "Открой Mini App из Telegram, чтобы получить личную ссылку";
    return link;
  }
  function render(referral = {}) {
    const available = Number(referral.available_kopecks) || 0;
    const minimum = Number(referral.minimum_payout_kopecks) || 60000;
    if ($("refAvailable")) $("refAvailable").textContent = rubles(available);
    if ($("refPending")) $("refPending").textContent = rubles(referral.pending_kopecks);
    if ($("refRequested")) $("refRequested").textContent = rubles(referral.requested_kopecks);
    if ($("refPaid")) $("refPaid").textContent = rubles(referral.paid_kopecks);
    if ($("refPayoutProgress")) $("refPayoutProgress").textContent = available >= minimum
      ? "Минимум набран — можно отправить заявку."
      : `До минимального вывода осталось ${rubles(minimum - available)}.`;
    if ($("refPayoutMethodStatus")) $("refPayoutMethodStatus").textContent = referral.payout_method
      ? `СБП · ${referral.payout_method.bank} ·•••• ${referral.payout_method.phone_last4}`
      : "Реквизиты ещё не сохранены.";
    const button = $("refRequestPayout");
    if (button) {
      button.disabled = available < minimum || !referral.payout_method || Boolean(referral.payout_requested);
      button.textContent = referral.payout_requested ? "Заявка уже отправлена" : `Вывести от ${rubles(minimum)}`;
    }
    personalLink();
  }
  async function refreshAdmin() {
    const panel = $("refAdminPayouts"), list = $("refAdminPayoutList");
    if (!panel || !list) return;
    try {
      const data = await post("/miniapp/admin/referral-payouts");
      panel.hidden = false;
      list.replaceChildren();
      if (!data.payouts?.length) { list.textContent = "Открытых заявок пока нет."; return; }
      for (const payout of data.payouts) {
        const row = document.createElement("article");
        row.className = "rounded-xl bg-black/30 border border-white/10 p-3 space-y-2";
        const details = document.createElement("div");
        details.className = "text-slate-200 leading-5";
        details.textContent = `ID ${payout.customer} · ${rubles(payout.amount)} · ${payout.payout_bank} · ${payout.payout_phone}`;
        const controls = document.createElement("div");
        controls.className = "flex gap-2";
        const paid = document.createElement("button");
        paid.type = "button"; paid.className = "rounded-lg bg-emerald-700 px-3 py-2 font-semibold text-white";
        paid.textContent = "Отметить выплаченным";
        paid.addEventListener("click", async () => {
          const reference = window.prompt("Номер или пометка перевода в Platega:");
          if (!reference?.trim()) return;
          paid.disabled = true;
          try { await post("/miniapp/admin/referral-payout-paid", {withdrawal_id:payout.id,payment_reference:reference.trim()}); toast("Выплата отмечена"); await refreshAdmin(); await refreshStats(); }
          catch (error) { toast(error.message || "Не удалось отметить выплату"); paid.disabled = false; }
        });
        const reject = document.createElement("button");
        reject.type = "button"; reject.className = "rounded-lg bg-white/10 px-3 py-2 font-semibold text-slate-200";
        reject.textContent = "Отклонить";
        reject.addEventListener("click", async () => {
          if (!window.confirm("Отклонить заявку и вернуть сумму в доступный баланс?")) return;
          reject.disabled = true;
          try { await post("/miniapp/admin/referral-payout-reject", {withdrawal_id:payout.id}); toast("Заявка отклонена"); await refreshAdmin(); await refreshStats(); }
          catch (error) { toast(error.message || "Не удалось отклонить заявку"); reject.disabled = false; }
        });
        controls.append(paid,reject); row.append(details,controls); list.append(row);
      }
    } catch (error) {
      if (error.status === 403 || error.status === 401) { panel.hidden = true; return; }
      list.textContent = "Не удалось загрузить заявки. Открой раздел позже.";
    }
  }
  async function refreshStats() {
    try { const data = await post("/miniapp/subscription"); render(data.referral || {}); await refreshAdmin(); }
    catch (error) { if (error.status !== 403) console.warn("Referral payout status unavailable:", error.message); }
  }
  window.saveReferralPayoutMethod = async function () {
    const input = $("refPayoutPhone"), button = $("refSavePayoutMethod");
    let digits = String(input?.value || "").replace(/\D/g,"");
    if (digits.length === 11 && /^[78]/.test(digits)) digits = digits.slice(1);
    if (digits.length !== 10) { toast("Введи 10 цифр номера после +7"); input?.focus(); return; }
    if (button) { button.disabled = true; button.textContent = "Сохраняем…"; }
    try { const data = await post("/miniapp/referral/payout-method", {phone:"+7"+digits,bank:$("refPayoutBank")?.value || ""}); render(data.referral || {}); toast("Реквизиты СБП сохранены"); }
    catch (error) { toast(error.message === "invalid_payout_method" ? "Проверь номер и название банка" : (error.message || "Не удалось сохранить реквизиты")); }
    finally { if (button) { button.disabled = false; button.textContent = "Сохранить реквизиты СБП"; } }
  };
  window.requestReferralPayout = async function () {
    const button = $("refRequestPayout");
    if (button) button.disabled = true;
    try { const data = await post("/miniapp/referral/request-payout"); render(data.referral || {}); toast("Заявка отправлена. Выплата обрабатывается вручную."); await refreshAdmin(); }
    catch (error) { toast(error.message === "payout_method_required" ? "Сначала сохрани реквизиты СБП" : (error.message === "payout_minimum_not_reached" ? "Для вывода нужно накопить 600 ₽" : (error.message || "Не удалось отправить заявку"))); await refreshStats(); }
  };
  window.copyReferralLink = async function () {
    const link = personalLink();
    if (!link) { toast("Открой Mini App из Telegram, чтобы получить личную ссылку"); return; }
    try { if (tg?.copyToClipboard) tg.copyToClipboard(link); else await navigator.clipboard.writeText(link); toast("Ссылка скопирована"); }
    catch { toast("Не удалось скопировать ссылку"); }
  };
  window.shareReferralLink = function () {
    const link = personalLink();
    if (!link) { toast("Открой Mini App из Telegram, чтобы получить личную ссылку"); return; }
    const url = "https://t.me/share/url?url=" + encodeURIComponent(link) + "&text=" + encodeURIComponent("Попробуй AIVEL VPN — получи надёжное подключение.");
    if (tg?.openTelegramLink) tg.openTelegramLink(url); else window.open(url,"_blank","noopener,noreferrer");
  };
  $("refPayoutPhone")?.addEventListener("input", (event) => {
    const input = event.currentTarget;
    let digits = String(input.value || "").replace(/\D/g,"");
    if (digits.length === 11 && /^[78]/.test(digits)) digits = digits.slice(1);
    input.value = digits.slice(0,10);
  });
  window.addEventListener("aivel:subscription-loaded", (event) => render(event.detail?.referral || {}));
  window.refreshReferralPayouts = refreshStats;
  document.addEventListener("DOMContentLoaded", () => { personalLink(); void refreshStats(); }, {once:true});
})();