import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

