function amountMatches(transaction, order) {
  const details = transaction?.paymentDetails;
  if (!details || details.currency !== order.currency || !Number.isFinite(Number(details.amount))) return false;
  return Math.round(Number(details.amount) * 100) === order.amount;
}

export function createPaymentCallback({
  platega,
  subscriptions,
  syncSubscription,
  deliverPendingPaymentNotifications,
  now = () => Date.now() / 1000
}) {
  return async function confirmPaymentCallback(callback) {
    const transactionId = callback?.transactionId || callback?.transaction_id || callback?.id;
    if (typeof transactionId !== "string" || !transactionId) throw new Error("invalid_callback");
    const transaction = await platega.getTransaction(transactionId);
    if (transaction.id !== transactionId) throw new Error("invalid_callback");
    if (transaction.status !== "CONFIRMED") return { received: true, confirmed: false };
    const order = subscriptions.getOrderByProviderTransaction(transactionId);
    if (!order || transaction.payload !== order.id || !amountMatches(transaction, order)) {
      throw new Error("invalid_callback");
    }
    const result = subscriptions.confirmPayment({
      orderId: order.id,
      customer: order.customer,
      currency: order.currency,
      amount: order.amount,
      paymentId: transaction.id
    }, now(), order.duration_days);
    await syncSubscription(result.subscription);
    if (result.referralBonus) await syncSubscription(result.referralBonus);
    await deliverPendingPaymentNotifications();
    return { received: true, confirmed: true };
  };
}

