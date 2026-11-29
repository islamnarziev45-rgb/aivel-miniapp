import assert from "node:assert/strict";
import test from "node:test";
import { createMarzbanClient } from "../source/marzban.mjs";

function client(fetchPanel) {
  return createMarzbanClient({
    apiOrigin: "http://127.0.0.1:18000",
    username: "test-user",
    password: "test-password",
    inbound: "VLESS_INBOUND",
    subscriptionOrigin: "https://vpn.example",
    fetchPanel
  });
}

test("readiness requires a successful authenticated Marzban request", async () => {
  const requests = [];
  const marzban = client(async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith("/api/admin/token")) {
      return Response.json({ access_token: "test-token" });
    }
    return Response.json({ version: "test" });
  });

  assert.equal(await marzban.check(), true);
  assert.equal(requests.length, 2);
  assert.match(requests[1].options.headers.Authorization, /^Bearer /);
});

test("readiness fails closed when Marzban authentication is rejected", async () => {
  const marzban = client(async () => new Response("Unauthorized", { status: 401 }));
  await assert.rejects(marzban.check(), /Marzban login returned HTTP 401/);
});

