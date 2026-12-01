import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSubscriptions } from "../source/subscriptions.mjs";

function newDatabase(t) {
  const directory = mkdtempSync(join(tmpdir(), "aivel-subscriptions-"));
  const filename = join(directory, "orders.sqlite");
  const db = openSubscriptions(filename);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { db, filename };
}

test("trial is one-time per Telegram customer and lasts two days", (t) => {
  const { db } = newDatabase(t);
  const now = 1_800_000_000;
  const first = db.startTrial("1944225789", now);
  assert.equal(first.created, true);
  assert.equal(first.row.access_kind, "trial");
  assert.equal(first.row.expires_at, now + 2 * 24 * 60 * 60);
  assert.equal(db.canStartTrial("1944225789", now), false);
  assert.equal(db.startTrial("1944225789", now + 1).created, false);
  assert.throws(() => db.startTrial("1944225789", now + 2 * 24 * 60 * 60 + 1), /Trial already used/);
  db.close();
});

test("a trial that could not be provisioned can be retried, but a cached trial cannot be cancelled", (t) => {
  const { db } = newDatabase(t);
  const now = 1_800_000_000;
  const first = db.startTrial("888", now);
  assert.equal(db.cancelUnprovisionedTrial("888", first.row.expires_at - 2 * 24 * 60 * 60), true);
  assert.equal(db.canStartTrial("888", now), true);
  const retried = db.startTrial("888", now + 1);
  db.saveSubscriptionUrl("888", "https://vpn.example/subscription/key");
  assert.equal(db.cancelUnprovisionedTrial("888", retried.row.expires_at - 2 * 24 * 60 * 60), false);
  assert.equal(db.canStartTrial("888", now + 1), false);
  db.close();
});

test("paid access cannot also claim a trial", (t) => {
  const { db } = newDatabase(t);
  const now = 1_800_000_000;
  const orderId = db.createOrder("12345", "RUB", 8000, 30, 2);
  db.bindProviderTransaction(orderId, "tx-paid");
  db.confirmPayment({ orderId, customer: "12345", currency: "RUB", amount: 8000, paymentId: "tx-paid" }, now, 30);
  assert.throws(() => db.startTrial("12345", now + 1), /Trial unavailable/);
  db.close();
});

test("confirmed payment is idempotent and queues a key notice", (t) => {
  const { db } = newDatabase(t);
  const now = 1_800_000_000;
  const orderId = db.createOrder("54321", "RUB", 8000, 30, 2);
  db.bindProviderTransaction(orderId, "tx-once");
  const payment = { orderId, customer: "54321", currency: "RUB", amount: 8000, paymentId: "tx-once" };
  const expiry = now + 30 * 24 * 60 * 60;
  assert.equal(db.confirmPayment(payment, now, 30).subscription.expires_at, expiry);
  assert.equal(db.getPendingPaymentNotifications(now).length, 1);
  assert.equal(db.confirmPayment(payment, now + 10, 30).subscription.expires_at, expiry);
  assert.equal(db.getPendingPaymentNotifications(now + 10).length, 1);
  assert.equal(db.markPaymentNotificationSent("tx-once", now + 11), true);
  assert.equal(db.getPendingPaymentNotifications(now + 12).length, 0);
  db.close();
});

test("cached key persists across API restarts", (t) => {
  const { db, filename } = newDatabase(t);
  db.startTrial("777", 1_800_000_000);
  const key = "https://vpn.example/subscription/abc";
  assert.equal(db.saveSubscriptionUrl("777", key), true);
  db.close();
  const reopened = openSubscriptions(filename);
  assert.equal(reopened.getCachedSubscriptionUrl("777"), key);
  reopened.close();
});

test("legacy bonus days remain in the database during the payout migration", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "aivel-referral-migration-"));
  const filename = join(directory, "orders.sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec("CREATE TABLE referrals (invited_customer TEXT PRIMARY KEY, referrer_customer TEXT NOT NULL, created_at INTEGER NOT NULL, paid_at INTEGER, bonus_applied INTEGER NOT NULL DEFAULT 0);");
  legacy.prepare("INSERT INTO referrals (invited_customer, referrer_customer, created_at, paid_at, bonus_applied) VALUES (?, ?, ?, ?, ?)").run("222", "111", 100, 200, 1);
  legacy.close();
  const db = openSubscriptions(filename, { payoutEncryptionKey: "a".repeat(64) });
  assert.equal(db.getReferralStats("111").invited_count, 1);
  db.close();
  const migrated = new DatabaseSync(filename);
  assert.equal(Number(migrated.prepare("SELECT bonus_days FROM referrals WHERE invited_customer = ?").get("222").bonus_days), 3);
  migrated.close();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
});

test("first confirmed referred payment earns 30 percent only once and holds it for 72 hours", (t) => {
  const { db, filename } = newDatabase(t);
  const now = Math.floor(Date.now() / 1000);
  assert.equal(db.registerReferral("222", "111", now), true);
  const firstOrder = db.createOrder("222", "RUB", 8000, 30, 2);
  db.bindProviderTransaction(firstOrder, "ref-first");
  db.confirmPayment({ orderId: firstOrder, customer: "222", currency: "RUB", amount: 8000, paymentId: "ref-first" }, now, 30);
  const secondOrder = db.createOrder("222", "RUB", 19000, 90, 2);
  db.bindProviderTransaction(secondOrder, "ref-second");
  db.confirmPayment({ orderId: secondOrder, customer: "222", currency: "RUB", amount: 19000, paymentId: "ref-second" }, now + 1, 90);
  const inspect = new DatabaseSync(filename);
  const rows = inspect.prepare("SELECT payment_id, commission_amount, created_at, available_at FROM referral_commissions").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payment_id, "ref-first");
  assert.equal(Number(rows[0].commission_amount), 2400);
  assert.equal(Number(rows[0].available_at) - Number(rows[0].created_at), 3 * 24 * 60 * 60);
  assert.equal(db.getReferralStats("111").pending_kopecks, 2400);
  inspect.close();
  db.close();
});

test("SBP details are encrypted and a paid request updates the balance", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "aivel-payout-"));
  const filename = join(directory, "orders.sqlite");
  const db = openSubscriptions(filename, { payoutEncryptionKey: "b".repeat(64) });
  const now = Math.floor(Date.now() / 1000);
  db.saveReferralPayoutMethod("111", "+79001234567", "Сбербанк", now);
  for (let i = 0; i < 6; i++) {
    const customer = String(222 + i), paymentId = `ref-payout-${i}`;
    db.registerReferral(customer, "111", now);
    const orderId = db.createOrder(customer, "RUB", 39000, 180, 2);
    db.bindProviderTransaction(orderId, paymentId);
    db.confirmPayment({ orderId, customer, currency: "RUB", amount: 39000, paymentId }, now, 180);
  }
  assert.throws(() => db.requestReferralPayout("111", now + 2 * 24 * 60 * 60), /payout_minimum_not_reached/);
  const inspect = new DatabaseSync(filename);
  const encrypted = inspect.prepare("SELECT phone, bank FROM referral_payout_methods WHERE customer = ?").get("111");
  assert.match(encrypted.phone, /^enc:v1:/);
  assert.match(encrypted.bank, /^enc:v1:/);
  assert.equal(encrypted.phone.includes("9001234567"), false);
  inspect.close();
  const requestedAt = now + 3 * 24 * 60 * 60;
  const request = db.requestReferralPayout("111", requestedAt, ["1944225789"]);
  assert.equal(request.created, true);
  assert.equal(request.withdrawal.amount, 70200);
  assert.equal(db.listPendingReferralPayouts()[0].payout_phone, "+79001234567");
  assert.equal(db.listPendingReferralPayouts()[0].payout_bank, "Сбербанк");
  const [notice] = db.getPendingReferralPayoutNotifications(requestedAt);
  assert.equal(notice.admin_customer, "1944225789");
  assert.equal(notice.customer, "111");
  assert.equal(notice.withdrawal_id, request.withdrawal.id);
  assert.equal(Object.hasOwn(notice, "payout_phone"), false);
  assert.equal(Object.hasOwn(notice, "payout_bank"), false);
  assert.equal(db.deferReferralPayoutNotification(notice.id, "timeout", requestedAt), true);
  assert.equal(db.getPendingReferralPayoutNotifications(requestedAt + 14).length, 0);
  assert.equal(db.getPendingReferralPayoutNotifications(requestedAt + 15).length, 1);
  assert.equal(db.markReferralPayoutNotificationSent(notice.id), true);
  assert.equal(db.getPendingReferralPayoutNotifications(requestedAt + 15).length, 0);
  db.markReferralPayoutPaid(request.withdrawal.id, "SBP-TEST-1", now + 3 * 24 * 60 * 60 + 1);
  assert.equal(db.getReferralStats("111").paid_kopecks, 70200);
  db.close();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
});

test("rejecting an SBP request releases reserved commission", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "aivel-payout-reject-"));
  const filename = join(directory, "orders.sqlite");
  const db = openSubscriptions(filename, { payoutEncryptionKey: "c".repeat(64) });
  const now = Math.floor(Date.now() / 1000) - 4 * 24 * 60 * 60;
  db.saveReferralPayoutMethod("111", "+79001234567", "Т-Банк", now);
  for (let i = 0; i < 6; i++) {
    const customer = String(322 + i), paymentId = `ref-reject-${i}`;
    db.registerReferral(customer, "111", now);
    const orderId = db.createOrder(customer, "RUB", 39000, 180, 2);
    db.bindProviderTransaction(orderId, paymentId);
    db.confirmPayment({ orderId, customer, currency: "RUB", amount: 39000, paymentId }, now, 180);
  }
  const request = db.requestReferralPayout("111", now + 3 * 24 * 60 * 60);
  db.rejectReferralPayout(request.withdrawal.id, now + 3 * 24 * 60 * 60 + 1);
  assert.equal(db.getReferralStats("111").available_kopecks, 70200);
  assert.equal(db.requestReferralPayout("111", now + 3 * 24 * 60 * 60 + 2).created, true);
  db.close();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
});
