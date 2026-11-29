import assert from "node:assert/strict";
import test from "node:test";
import { createPaymentCallback } from "../source/payment-callback.mjs";
import { openSubscriptions } from "../source/subscriptions.mjs";

test("confirmed Platega callback activates access once and drains key notification", async (t) => {
  const subscriptions = openSubscriptions(":memory:");
  t.after(() => subscriptions.close());
  const now = 1_800_000_000;
  const orderId = subscriptions.createOrder("1944225789", "RUB", 8000, 30, 2);
  subscriptions.bindProviderTransaction(orderId, "transaction-1");
  const transaction = {
    id: "transaction-1",
    status: "CONFIRMED",
    payload: orderId,
    paymentDetails: { currency: "RUB", amount: 80 }
  };
  let notificationsSent = 0;
  const callback = createPaymentCallback({
    platega: { async getTransaction() { return transaction; } },
    subscriptions,
    now: () => now,
    async syncSubscription(row) {
      subscriptions.saveSubscriptionUrl(row.customer, "https://vpn.example/subscription/key");
    },
    async deliverPendingPaymentNotifications() {
      for (const item of subscriptions.getPendingPaymentNotifications(now)) {
        notificationsSent += 1;
        subscriptions.markPaymentNotificationSent(item.payment_id, now);
      }
    }
  });

  assert.deepEqual(await callback({ transactionId: "transaction-1" }), { received: true, confirmed: true });
  const firstExpiry = subscriptions.get("1944225789").expires_at;
  assert.equal(firstExpiry, now + 30 * 24 * 60 * 60);
  assert.equal(subscriptions.getCachedSubscriptionUrl("1944225789"), "https://vpn.example/subscription/key");
  assert.equal(notificationsSent, 1);

  await callback({ transactionId: "transaction-1" });
  assert.equal(subscriptions.get("1944225789").expires_at, firstExpiry);
  assert.equal(notificationsSent, 1);
});

test("unconfirmed payments and mismatched totals never grant access", async (t) => {
  const subscriptions = openSubscriptions(":memory:");
  t.after(() => subscriptions.close());
  const orderId = subscriptions.createOrder("22", "RUB", 8000, 30, 2);
  subscriptions.bindProviderTransaction(orderId, "transaction-2");
  let transaction = { id: "transaction-2", status: "PENDING", payload: orderId, paymentDetails: { currency: "RUB", amount: 80 } };
  const callback = createPaymentCallback({
    platega: { async getTransaction() { return transaction; } },
    subscriptions,
    async syncSubscription() { throw new Error("must not sync unpaid access"); },
    async deliverPendingPaymentNotifications() { throw new Error("must not notify unpaid access"); }
  });
  assert.deepEqual(await callback({ transactionId: "transaction-2" }), { received: true, confirmed: false });
  assert.equal(subscriptions.get("22"), undefined);
  transaction = { ...transaction, status: "CONFIRMED", paymentDetails: { currency: "RUB", amount: 1 } };
  await assert.rejects(callback({ transactionId: "transaction-2" }), /invalid_callback/);
  assert.equal(subscriptions.get("22"), undefined);
});

