import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const daySeconds = 24 * 60 * 60;
export const referralCommissionRateBps = 3000;
export const referralPayoutMinimum = 60000;
export const referralHoldSeconds = 3 * daySeconds;
export const planAmounts = { 30: 8000, 90: 19000, 180: 39000 };
export const legacyPlanAmounts = { 30: 19900, 90: 54900, 180: 109900 };

export function openSubscriptions(filename, { payoutEncryptionKey = process.env.AIVEL_PAYOUT_ENCRYPTION_KEY } = {}) {
  const db = new DatabaseSync(filename);
  const encryptionKey = typeof payoutEncryptionKey === "string" && /^[a-f\d]{64}$/i.test(payoutEncryptionKey)
    ? Buffer.from(payoutEncryptionKey, "hex") : null;
  const encryptPrivateValue = (value) => {
    if (!encryptionKey) throw new Error("payout_storage_unavailable");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
    return `enc:v1:${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
  };
  const decryptPrivateValue = (value) => {
    if (!encryptionKey || typeof value !== "string" || !value.startsWith("enc:v1:")) {
      throw new Error("payout_storage_unavailable");
    }
    const packed = Buffer.from(value.slice(7), "base64url");
    if (packed.length < 29) throw new Error("payout_storage_unavailable");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8");
  };
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS subscriptions (
      customer TEXT PRIMARY KEY,
      credential TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      paid_until INTEGER,
      paid_plan_days INTEGER NOT NULL DEFAULT 30,
      access_kind TEXT NOT NULL DEFAULT 'paid',
      data_limit INTEGER NOT NULL DEFAULT 0,
      trial_used INTEGER NOT NULL DEFAULT 0,
      subscription_url TEXT
    );
    CREATE TABLE IF NOT EXISTS key_rotations (
      customer TEXT PRIMARY KEY,
      credential TEXT NOT NULL,
      completed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS trials (
      customer TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_menus (
      customer TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      markup TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS referrals (
      invited_customer TEXT PRIMARY KEY,
      referrer_customer TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      paid_at INTEGER,
      bonus_applied INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS referral_commissions (
      id TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL UNIQUE,
      referrer_customer TEXT NOT NULL,
      invited_customer TEXT NOT NULL UNIQUE,
      gross_amount INTEGER NOT NULL CHECK (gross_amount > 0),
      commission_amount INTEGER NOT NULL CHECK (commission_amount > 0),
      created_at INTEGER NOT NULL,
      available_at INTEGER NOT NULL,
      withdrawal_id TEXT,
      reversed_at INTEGER,
      reverse_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS referral_payout_methods (
      customer TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      bank TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS referral_withdrawals (
      id TEXT PRIMARY KEY,
      customer TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK (amount >= 60000),
      status TEXT NOT NULL CHECK (status IN ('requested', 'paid', 'rejected')),
      payout_phone TEXT NOT NULL,
      payout_bank TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      processed_at INTEGER,
      payment_reference TEXT
    );
    CREATE TABLE IF NOT EXISTS referral_payout_notification_outbox (
      id TEXT PRIMARY KEY,
      withdrawal_id TEXT NOT NULL,
      customer TEXT NOT NULL,
      admin_customer TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK (amount >= 60000),
      created_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      UNIQUE (withdrawal_id, admin_customer)
    );
    CREATE TABLE IF NOT EXISTS payment_notifications (
      payment_id TEXT PRIMARY KEY,
      sent_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payment_notification_outbox (
      payment_id TEXT PRIMARY KEY,
      customer TEXT NOT NULL,
      duration_days INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer TEXT NOT NULL,
      currency TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK (amount > 0),
      payment_id TEXT UNIQUE,
      duration_days INTEGER NOT NULL DEFAULT 30,
      provider_transaction_id TEXT UNIQUE,
      payment_method INTEGER NOT NULL DEFAULT 2
    );
  `);
  try {
    const subscriptionColumns = db.prepare("PRAGMA table_info(subscriptions)").all().map(column => column.name);
    if (!subscriptionColumns.includes("paid_until")) {
      db.exec("ALTER TABLE subscriptions ADD COLUMN paid_until INTEGER");
    }
    if (!subscriptionColumns.includes("paid_plan_days")) {
      db.exec("ALTER TABLE subscriptions ADD COLUMN paid_plan_days INTEGER NOT NULL DEFAULT 30");
    }
    if (!subscriptionColumns.includes("access_kind")) {
      db.exec("ALTER TABLE subscriptions ADD COLUMN access_kind TEXT NOT NULL DEFAULT 'paid'");
    }
    if (!subscriptionColumns.includes("data_limit")) {
      db.exec("ALTER TABLE subscriptions ADD COLUMN data_limit INTEGER NOT NULL DEFAULT 0");
    }
    if (!subscriptionColumns.includes("trial_used")) {
      db.exec("ALTER TABLE subscriptions ADD COLUMN trial_used INTEGER NOT NULL DEFAULT 0");
    }
    if (!subscriptionColumns.includes("subscription_url")) {
      db.exec("ALTER TABLE subscriptions ADD COLUMN subscription_url TEXT");
    }
    const orderColumns = db.prepare("PRAGMA table_info(orders)").all().map(column => column.name);
    if (!orderColumns.includes("duration_days")) {
      db.exec("ALTER TABLE orders ADD COLUMN duration_days INTEGER NOT NULL DEFAULT 30");
    }
    if (!orderColumns.includes("provider_transaction_id")) {
      db.exec("ALTER TABLE orders ADD COLUMN provider_transaction_id TEXT");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS orders_provider_transaction_id ON orders(provider_transaction_id)");
    }
    if (!orderColumns.includes("payment_method")) {
      db.exec("ALTER TABLE orders ADD COLUMN payment_method INTEGER NOT NULL DEFAULT 2");
    }
    db.exec(`UPDATE subscriptions SET access_kind = 'trial', data_limit = 5368709120, trial_used = 1
      WHERE paid_plan_days = 2 AND paid_until IS NULL
      AND customer IN (SELECT customer FROM trials)`);
    const referralColumns = db.prepare("PRAGMA table_info(referrals)").all().map(column => column.name);
    if (!referralColumns.includes("bonus_days")) {
      db.exec("ALTER TABLE referrals ADD COLUMN bonus_days INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE referrals SET bonus_days = 3 WHERE bonus_applied = 1 AND bonus_days = 0");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    db.close();
    throw error;
  }
  const lookup = db.prepare("SELECT * FROM subscriptions WHERE customer = ?");
  const saveSubscriptionUrl = db.prepare("UPDATE subscriptions SET subscription_url = ? WHERE customer = ?");
  const activeAt = db.prepare(
    "SELECT customer, credential, expires_at FROM subscriptions WHERE expires_at > ? ORDER BY expires_at"
  );
  const lookupOrder = db.prepare("SELECT * FROM orders WHERE id = ?");
  const lookupLatestOrder = db.prepare("SELECT * FROM orders WHERE customer = ? ORDER BY rowid DESC LIMIT 1");
  const lookupTrial = db.prepare("SELECT started_at FROM trials WHERE customer = ?");
  const lookupBotMenu = db.prepare("SELECT * FROM bot_menus WHERE customer = ?");
  const saveBotMenu = db.prepare(`
    INSERT INTO bot_menus (customer, chat_id, message_id, markup, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(customer) DO UPDATE SET chat_id=excluded.chat_id, message_id=excluded.message_id,
      markup=excluded.markup, updated_at=excluded.updated_at
  `);
  const lookupReferral = db.prepare("SELECT * FROM referrals WHERE invited_customer = ?");
  const referralInvitedCount = db.prepare("SELECT COUNT(*) AS invited_count FROM referrals WHERE referrer_customer = ?");
  const referralCommissionTotals = db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN reversed_at IS NULL AND withdrawal_id IS NULL AND available_at > ? THEN commission_amount ELSE 0 END), 0) AS pending_amount,
      COALESCE(SUM(CASE WHEN reversed_at IS NULL AND withdrawal_id IS NULL AND available_at <= ? THEN commission_amount ELSE 0 END), 0) AS available_amount,
      COALESCE(SUM(CASE WHEN reversed_at IS NULL AND withdrawal_id IS NOT NULL AND withdrawal_id IN (SELECT id FROM referral_withdrawals WHERE status = 'requested') THEN commission_amount ELSE 0 END), 0) AS requested_amount,
      COALESCE(SUM(CASE WHEN reversed_at IS NULL AND withdrawal_id IS NOT NULL AND withdrawal_id IN (SELECT id FROM referral_withdrawals WHERE status = 'paid') THEN commission_amount ELSE 0 END), 0) AS paid_amount,
      COALESCE(SUM(CASE WHEN reversed_at IS NULL THEN commission_amount ELSE 0 END), 0) AS total_amount
    FROM referral_commissions WHERE referrer_customer = ?
  `);
  const lookupPayoutMethod = db.prepare("SELECT phone, bank FROM referral_payout_methods WHERE customer = ?");
  const savePayoutMethod = db.prepare(`
    INSERT INTO referral_payout_methods (customer, phone, bank, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(customer) DO UPDATE SET phone=excluded.phone, bank=excluded.bank, updated_at=excluded.updated_at
  `);
  const existingRequestedWithdrawal = db.prepare("SELECT * FROM referral_withdrawals WHERE customer = ? AND status = 'requested' ORDER BY requested_at LIMIT 1");
  const eligibleCommissions = db.prepare("SELECT id, commission_amount FROM referral_commissions WHERE referrer_customer = ? AND reversed_at IS NULL AND withdrawal_id IS NULL AND available_at <= ? ORDER BY created_at, id");
  const reserveCommission = db.prepare("UPDATE referral_commissions SET withdrawal_id = ? WHERE id = ? AND withdrawal_id IS NULL AND reversed_at IS NULL");
  const insertWithdrawal = db.prepare("INSERT INTO referral_withdrawals (id, customer, amount, status, payout_phone, payout_bank, requested_at) VALUES (?, ?, ?, 'requested', ?, ?, ?)");
  const getWithdrawal = db.prepare("SELECT id, customer, amount, status, payout_phone, payout_bank, requested_at, processed_at, payment_reference FROM referral_withdrawals WHERE id = ?");
  const pendingWithdrawals = db.prepare("SELECT id, customer, amount, status, payout_phone, payout_bank, requested_at FROM referral_withdrawals WHERE status = 'requested' ORDER BY requested_at");
  const updateWithdrawalStatus = db.prepare("UPDATE referral_withdrawals SET status = ?, processed_at = ?, payment_reference = ? WHERE id = ? AND status = 'requested'");
  const releaseWithdrawalCommissions = db.prepare("UPDATE referral_commissions SET withdrawal_id = NULL WHERE withdrawal_id = ? AND reversed_at IS NULL");
  const commissionForPayment = db.prepare("SELECT id FROM referral_commissions WHERE payment_id = ?");
  const insertCommission = db.prepare(`
    INSERT OR IGNORE INTO referral_commissions
      (id, payment_id, referrer_customer, invited_customer, gross_amount, commission_amount, created_at, available_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertReferral = db.prepare("INSERT OR IGNORE INTO referrals (invited_customer, referrer_customer, created_at) VALUES (?, ?, ?)");
  const markReferralRewarded = db.prepare("UPDATE referrals SET paid_at = ?, bonus_applied = 1 WHERE invited_customer = ? AND bonus_applied = 0");
  const insertTrial = db.prepare("INSERT INTO trials (customer, started_at) VALUES (?, ?)");
  const deleteTrial = db.prepare("DELETE FROM trials WHERE customer = ? AND started_at = ?");
  const deleteUnprovisionedTrial = db.prepare("DELETE FROM subscriptions WHERE customer = ? AND access_kind = 'trial' AND expires_at = ? AND subscription_url IS NULL");
  const lookupProviderOrder = db.prepare("SELECT * FROM orders WHERE provider_transaction_id = ?");
  const lookupPaymentNotification = db.prepare("SELECT payment_id FROM payment_notifications WHERE payment_id = ?");
  const markPaymentNotification = db.prepare("INSERT OR IGNORE INTO payment_notifications (payment_id, sent_at) VALUES (?, ?)");
  const pendingPaymentNotifications = db.prepare(
    "SELECT payment_id, customer, duration_days, attempts FROM payment_notification_outbox WHERE next_attempt_at <= ? ORDER BY created_at LIMIT 20"
  );
  const lookupPaymentNotificationOutbox = db.prepare(
    "SELECT attempts FROM payment_notification_outbox WHERE payment_id = ?"
  );
  const enqueuePaymentNotification = db.prepare(
    "INSERT OR IGNORE INTO payment_notification_outbox (payment_id, customer, duration_days, created_at, next_attempt_at) VALUES (?, ?, ?, ?, ?)"
  );
  const deferPaymentNotification = db.prepare(
    "UPDATE payment_notification_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE payment_id = ?"
  );
  const deletePaymentNotificationOutbox = db.prepare(
    "DELETE FROM payment_notification_outbox WHERE payment_id = ?"
  );
  const enqueueReferralPayoutNotification = db.prepare(`
    INSERT OR IGNORE INTO referral_payout_notification_outbox
      (id, withdrawal_id, customer, admin_customer, amount, created_at, next_attempt_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const pendingReferralPayoutNotifications = db.prepare(`
    SELECT id, withdrawal_id, customer, admin_customer, amount, attempts
    FROM referral_payout_notification_outbox
    WHERE next_attempt_at <= ?
    ORDER BY created_at, id
    LIMIT 20
  `);
  const lookupReferralPayoutNotification = db.prepare(
    "SELECT attempts FROM referral_payout_notification_outbox WHERE id = ?"
  );
  const deferReferralPayoutNotification = db.prepare(`
    UPDATE referral_payout_notification_outbox
    SET attempts = ?, next_attempt_at = ?, last_error = ?
    WHERE id = ?
  `);
  const deleteReferralPayoutNotification = db.prepare(
    "DELETE FROM referral_payout_notification_outbox WHERE id = ?"
  );
  const bindProvider = db.prepare("UPDATE orders SET provider_transaction_id = ? WHERE id = ? AND provider_transaction_id IS NULL");
  const deleteOrder = db.prepare("DELETE FROM orders WHERE id = ? AND provider_transaction_id IS NULL AND payment_id IS NULL");
  const insertOrder = db.prepare(
    "INSERT INTO orders (id, customer, currency, amount, duration_days, payment_method) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const markPaid = db.prepare("UPDATE orders SET payment_id = ? WHERE id = ?");
  const upsert = db.prepare(`
    INSERT INTO subscriptions (customer, credential, expires_at, paid_until, paid_plan_days, access_kind, data_limit, trial_used)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(customer) DO UPDATE SET
      expires_at = excluded.expires_at, paid_until = excluded.paid_until,
      paid_plan_days = excluded.paid_plan_days, access_kind = excluded.access_kind,
      data_limit = excluded.data_limit, trial_used = MAX(subscriptions.trial_used, excluded.trial_used)
  `);

  return {
    createOrder(customer, currency, amount, durationDays = 30, paymentMethod = 2) {
      if (!Number.isInteger(durationDays) || !Object.hasOwn(planAmounts, durationDays) ||
          (currency !== "RUB" || amount !== planAmounts[durationDays]) || ![2, 11].includes(Number(paymentMethod))) {
        throw new Error("Invalid plan or amount");
      }
      const id = randomUUID();
      insertOrder.run(id, String(customer), currency, amount, durationDays, Number(paymentMethod));
      return id;
    },
    bindProviderTransaction(orderId, transactionId) {
      if (!transactionId) throw new Error("Missing provider transaction ID");
      const result = bindProvider.run(transactionId, orderId);
      if (Number(result.changes) !== 1) {
        const existing = lookupOrder.get(orderId);
        if (existing?.provider_transaction_id !== transactionId) throw new Error("Order already bound to another transaction");
      }
    },
    getOrder(orderId) {
      return lookupOrder.get(orderId);
    },
    getLatestOrder(customer) {
      return lookupLatestOrder.get(String(customer));
    },
    getOrderByProviderTransaction(transactionId) {
      return lookupProviderOrder.get(transactionId);
    },
    paymentNotificationSent(paymentId) {
      return Boolean(lookupPaymentNotification.get(String(paymentId)));
    },
    markPaymentNotificationSent(paymentId, now = Date.now() / 1000) {
      const id = String(paymentId);
      db.exec("BEGIN IMMEDIATE");
      try {
        const changed = Number(markPaymentNotification.run(id, Math.floor(now)).changes) === 1;
        deletePaymentNotificationOutbox.run(id);
        db.exec("COMMIT");
        return changed;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    getPendingPaymentNotifications(now = Date.now() / 1000) {
      return pendingPaymentNotifications.all(Math.floor(now));
    },
    deferPaymentNotification(paymentId, error, now = Date.now() / 1000) {
      const id = String(paymentId);
      const row = lookupPaymentNotificationOutbox.get(id);
      if (!row) return false;
      const attempts = Number(row.attempts) + 1;
      const delaySeconds = Math.min(3600, 15 * 2 ** Math.min(attempts - 1, 8));
      const safeError = String(error || "delivery_failed").slice(0, 160);
      return Number(deferPaymentNotification.run(
        attempts, Math.floor(now) + delaySeconds, safeError, id
      ).changes) === 1;
    },
    abandonOrder(orderId) {
      deleteOrder.run(orderId);
    },
    registerReferral(invitedCustomer, referrerCustomer, now = Date.now() / 1000) {
      const invited = String(invitedCustomer);
      const referrer = String(referrerCustomer);
      if (!/^[1-9]\d{0,15}$/.test(invited) || !/^[1-9]\d{0,15}$/.test(referrer) || invited === referrer) return false;
      db.exec("BEGIN IMMEDIATE");
      try {
        const previous = lookup.get(invited);
        if (previous?.paid_until || (previous?.access_kind === "paid" && previous.expires_at > now)) {
          db.exec("COMMIT");
          return false;
        }
        const result = insertReferral.run(invited, referrer, Math.floor(now));
        db.exec("COMMIT");
        return Number(result.changes) === 1;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    getReferralStats(customer) {
      const account = String(customer);
      const invited = referralInvitedCount.get(account);
      const totals = referralCommissionTotals.get(Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), account);
      const storedPayoutMethod = lookupPayoutMethod.get(account);
      const payoutMethod = storedPayoutMethod ? {
        phone: decryptPrivateValue(storedPayoutMethod.phone),
        bank: decryptPrivateValue(storedPayoutMethod.bank)
      } : null;
      return {
        invited_count: Number(invited?.invited_count ?? 0),
        earned_days: 0,
        commission_rate_percent: referralCommissionRateBps / 100,
        minimum_payout_kopecks: referralPayoutMinimum,
        pending_kopecks: Number(totals?.pending_amount ?? 0),
        available_kopecks: Number(totals?.available_amount ?? 0),
        requested_kopecks: Number(totals?.requested_amount ?? 0),
        paid_kopecks: Number(totals?.paid_amount ?? 0),
        total_earned_kopecks: Number(totals?.total_amount ?? 0),
        payout_method: payoutMethod ? {
          phone_last4: payoutMethod.phone.slice(-4),
          bank: payoutMethod.bank
        } : null,
        payout_requested: Boolean(existingRequestedWithdrawal.get(account))
      };
    },
    saveReferralPayoutMethod(customer, phoneInput, bankInput, now = Date.now() / 1000) {
      const account = String(customer);
      const digits = String(phoneInput || "").replace(/\D/g, "");
      const phone = digits.length === 11 && digits[0] === "8" ? `7${digits.slice(1)}` : digits;
      const bank = String(bankInput || "").trim().replace(/\s+/g, " ");
      if (!/^[1-9]\d{0,15}$/.test(account) || !/^7\d{10}$/.test(phone) ||
          !/^[\p{L}\p{N}][\p{L}\p{N}\s().,'’\-]{1,59}$/u.test(bank)) {
        throw new Error("invalid_payout_method");
      }
      savePayoutMethod.run(account, encryptPrivateValue(`+${phone}`), encryptPrivateValue(bank), Math.floor(now));
      return { phone_last4: phone.slice(-4), bank };
    },
    requestReferralPayout(customer, now = Date.now() / 1000, adminCustomers = []) {
      const account = String(customer);
      const requestedAt = Math.floor(now);
      const admins = [...new Set(adminCustomers.map(value => String(value)))]
        .filter(value => /^[1-9]\d{0,15}$/.test(value));
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = existingRequestedWithdrawal.get(account);
        if (existing) {
          db.exec("COMMIT");
          return { withdrawal: existing, created: false };
        }
        const method = lookupPayoutMethod.get(account);
        if (!method) throw new Error("payout_method_required");
        const rows = eligibleCommissions.all(account, requestedAt);
        const amount = rows.reduce((sum, row) => sum + Number(row.commission_amount), 0);
        if (amount < referralPayoutMinimum) throw new Error("payout_minimum_not_reached");
        const id = randomUUID();
        insertWithdrawal.run(id, account, amount,
          encryptPrivateValue(decryptPrivateValue(method.phone)),
          encryptPrivateValue(decryptPrivateValue(method.bank)), requestedAt);
        for (const row of rows) reserveCommission.run(id, row.id);
        const withdrawal = getWithdrawal.get(id);
        for (const adminCustomer of admins) {
          enqueueReferralPayoutNotification.run(
            randomUUID(), id, account, adminCustomer, amount, requestedAt, requestedAt
          );
        }
        db.exec("COMMIT");
        return { withdrawal, created: true };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    getPendingReferralPayoutNotifications(now = Date.now() / 1000) {
      return pendingReferralPayoutNotifications.all(Math.floor(now));
    },
    markReferralPayoutNotificationSent(notificationId) {
      return Number(deleteReferralPayoutNotification.run(String(notificationId)).changes) === 1;
    },
    deferReferralPayoutNotification(notificationId, error, now = Date.now() / 1000) {
      const id = String(notificationId);
      const row = lookupReferralPayoutNotification.get(id);
      if (!row) return false;
      const attempts = Number(row.attempts) + 1;
      const delaySeconds = Math.min(3600, 15 * 2 ** Math.min(attempts - 1, 8));
      const safeError = String(error || "delivery_failed").slice(0, 80);
      return Number(deferReferralPayoutNotification.run(
        attempts, Math.floor(now) + delaySeconds, safeError, id
      ).changes) === 1;
    },
    listPendingReferralPayouts() {
      return pendingWithdrawals.all().map(row => ({
        ...row,
        payout_phone: decryptPrivateValue(row.payout_phone),
        payout_bank: decryptPrivateValue(row.payout_bank)
      }));
    },
    markReferralPayoutPaid(withdrawalId, paymentReference, now = Date.now() / 1000) {
      const reference = String(paymentReference || "").trim();
      if (!reference || reference.length > 120) throw new Error("invalid_payment_reference");
      const result = updateWithdrawalStatus.run("paid", Math.floor(now), reference, String(withdrawalId));
      if (Number(result.changes) !== 1) throw new Error("withdrawal_not_pending");
      const row = getWithdrawal.get(String(withdrawalId));
      return { id: row.id, customer: row.customer, amount: row.amount, status: row.status, processed_at: row.processed_at };
    },
    rejectReferralPayout(withdrawalId, now = Date.now() / 1000) {
      const id = String(withdrawalId);
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = updateWithdrawalStatus.run("rejected", Math.floor(now), null, id);
        if (Number(result.changes) !== 1) throw new Error("withdrawal_not_pending");
        releaseWithdrawalCommissions.run(id);
        const row = getWithdrawal.get(id);
        db.exec("COMMIT");
        return { id: row.id, customer: row.customer, amount: row.amount, status: row.status, processed_at: row.processed_at };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    // Only call this after the payment provider's confirmation has been authenticated.
    confirmPayment({ orderId, customer, currency, amount, paymentId }, now = Date.now() / 1000, expectedDuration) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const account = String(customer);
        const order = lookupOrder.get(orderId);
        if (!paymentId || !order || order.customer !== account ||
            order.currency !== currency || order.amount !== amount ||
            (expectedDuration !== undefined && order.duration_days !== expectedDuration)) {
          throw new Error("Payment does not match the order");
        }
        const previous = lookup.get(account);
        if (order.payment_id !== null) {
          if (order.payment_id !== paymentId) throw new Error("Order is already paid");
        } else {
          const paidUntil = Math.max(Math.floor(now), previous?.paid_until ?? previous?.expires_at ?? 0)
            + order.duration_days * daySeconds;
          const expires = paidUntil;
          markPaid.run(paymentId, orderId);
          upsert.run(account, previous?.credential ?? randomUUID(), Math.min(expires, paidUntil), paidUntil,
            order.duration_days, "paid", 0, previous?.trial_used ?? 0);
          const referral = lookupReferral.get(account);
          if (referral && !referral.bonus_applied) {
            const commissionAmount = Math.floor((order.amount * referralCommissionRateBps + 5000) / 10000);
            const createdAt = Math.floor(now);
            const commissionId = randomUUID();
            insertCommission.run(commissionId, String(paymentId), referral.referrer_customer, account,
              order.amount, commissionAmount, createdAt, createdAt + referralHoldSeconds);
            markReferralRewarded.run(createdAt, account);
          }
        }
        const subscription = lookup.get(account);
        const referralCommission = commissionForPayment.get(String(paymentId)) || null;
        if (!lookupPaymentNotification.get(String(paymentId))) {
          enqueuePaymentNotification.run(
            String(paymentId), account, order.duration_days, Math.floor(now), Math.floor(now)
          );
        }
        db.exec("COMMIT");
        return { subscription, referralBonus: null, referralCommission };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    canStartTrial(customer, now = Date.now() / 1000) {
      const account = String(customer);
      const row = lookup.get(account);
      return !lookupTrial.get(account) && !row?.trial_used && !row?.paid_until &&
        !(row?.expires_at > Math.floor(now));
    },
    expireTrial(customer, now = Date.now() / 1000) {
      const account = String(customer);
      const expiry = Math.floor(now);
      db.prepare("UPDATE subscriptions SET expires_at = MIN(expires_at, ?) WHERE customer = ? AND access_kind = 'trial'")
        .run(expiry, account);
      return lookup.get(account);
    },
    getBotMenu(customer) {
      return lookupBotMenu.get(String(customer));
    },
    saveBotMenu(customer, chatId, messageId, markup, now = Date.now() / 1000) {
      saveBotMenu.run(String(customer), String(chatId), Number(messageId), JSON.stringify(markup), Math.floor(now));
    },
    updateBotMenuMarkup(customer, markup, now = Date.now() / 1000) {
      db.prepare("UPDATE bot_menus SET markup = ?, updated_at = ? WHERE customer = ?")
        .run(JSON.stringify(markup), Math.floor(now), String(customer));
    },
    startTrial(customer, now = Date.now() / 1000) {
      const account = String(customer);
      const startedAt = Math.floor(now);
      db.exec("BEGIN IMMEDIATE");
      try {
        const previous = lookup.get(account);
        const priorTrial = lookupTrial.get(account);
        if (priorTrial) {
          if (previous && previous.expires_at > startedAt) {
            db.exec("COMMIT");
            return { row: previous, created: false };
          }
          throw new Error("Trial already used");
        }
        if (previous && (previous.paid_until || previous.expires_at > startedAt)) {
          throw new Error("Trial unavailable for an existing subscription");
        }
        const expiry = startedAt + 2 * daySeconds;
        insertTrial.run(account, startedAt);
        upsert.run(account, previous?.credential ?? randomUUID(), expiry, null, 2,
          "trial", 5 * 1024 ** 3, 1);
        const row = lookup.get(account);
        db.exec("COMMIT");
        return { row, created: true };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    cancelUnprovisionedTrial(customer, startedAt) {
      const account = String(customer);
      db.exec("BEGIN IMMEDIATE");
      try {
        const trial = lookupTrial.get(account);
        if (!trial || Number(trial.started_at) !== Number(startedAt)) {
          db.exec("COMMIT");
          return false;
        }
        const expiry = Number(startedAt) + 2 * daySeconds;
        const deleted = Number(deleteUnprovisionedTrial.run(account, expiry).changes) === 1;
        if (!deleted) {
          db.exec("COMMIT");
          return false;
        }
        deleteTrial.run(account, Number(startedAt));
        db.exec("COMMIT");
        return true;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    get(customer) {
      return lookup.get(String(customer));
    },
    prepareKeyRotation(customer, now) {
      const account = String(customer);
      const timestamp = Math.floor(now);
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = lookup.get(account);
        const previous = db.prepare("SELECT * FROM key_rotations WHERE customer = ?").get(account);
        let result;
        if (!row || row.expires_at <= timestamp) result = { error: "rotation_unavailable" };
        else if (previous?.completed_at !== null && previous?.completed_at !== undefined &&
                 previous.completed_at > timestamp - 60) result = { error: "rotation_cooldown" };
        else {
          const credential = previous && previous.completed_at === null ? previous.credential : randomUUID();
          db.prepare(`INSERT INTO key_rotations VALUES (?, ?, NULL)
            ON CONFLICT(customer) DO UPDATE SET credential = excluded.credential, completed_at = NULL`)
            .run(account, credential);
          result = { row, credential };
        }
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    finishKeyRotation(row, credential, link, now) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const changed = db.prepare(`UPDATE subscriptions SET credential = ?, subscription_url = ?
          WHERE customer = ? AND credential = ?`).run(credential, link, row.customer, row.credential);
        if (!changed.changes) throw new Error("Key rotation state changed");
        db.prepare("UPDATE key_rotations SET completed_at = ? WHERE customer = ? AND credential = ?")
          .run(Math.floor(now), row.customer, credential);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    saveSubscriptionUrl(customer, url) {
      if (typeof url !== "string" || !url) return false;
      return Number(saveSubscriptionUrl.run(url, String(customer)).changes) === 1;
    },
    getCachedSubscriptionUrl(customer) {
      return lookup.get(String(customer))?.subscription_url || null;
    },
    listActive(now = Date.now() / 1000) {
      return activeAt.all(Math.floor(now));
    },
    close() {
      db.close();
    }
  };
}

