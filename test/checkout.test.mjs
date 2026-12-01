// Offline test of the whole flow: Shopify, the bank and Meta are replaced by fakes,
// so nothing real is created or charged. Run: npm test
import assert from "node:assert/strict";

process.env.PORT = "39471";
process.env.HOST = "127.0.0.1";
process.env.APP_URL = "https://pay.test";
process.env.STORE_DOMAIN = "organical.ge";
process.env.BOG_CLIENT_ID = "bog-id";
process.env.BOG_CLIENT_SECRET = "bog-secret-for-tests";
process.env.SHOPIFY_SHOP = "shop.test";
process.env.SHOPIFY_CLIENT_ID = "sid";
process.env.SHOPIFY_CLIENT_SECRET = "ssecret";
process.env.META_PIXEL_ID = "111";
process.env.META_ACCESS_TOKEN = "meta-token";

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const realFetch = globalThis.fetch;

// ---- fakes -----------------------------------------------------------------
const PRICES = { 44207858778230: 58, 44208420847734: 69.99, 49519546400886: 67 };
const db = { orders: new Map(), nextOrder: 7000000000001, bog: new Map(), nextBog: 1, meta: [], shopifyCreates: [], failExtras: false };

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function orderNode(order) {
  const subtotal = order.lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  const total = subtotal + order.shipping;
  return {
    id: `gid://shopify/Order/${order.id}`,
    name: order.name,
    email: order.email || null,
    phone: order.phone || null,
    tags: order.tags,
    shippingAddress: { phone: order.phone || null },
    displayFinancialStatus: order.paid ? "PAID" : "PENDING",
    customAttributes: order.attributes,
    currentSubtotalPriceSet: { shopMoney: { amount: subtotal.toFixed(2) } },
    totalShippingPriceSet: { shopMoney: { amount: order.shipping.toFixed(2) } },
    lineItems: {
      nodes: order.lines.map((line) => ({
        title: `Product ${line.variantId}`,
        quantity: line.quantity,
        originalUnitPriceSet: { shopMoney: { amount: line.price.toFixed(2) } },
      })),
    },
    totalOutstandingSet: { shopMoney: { amount: (order.paid ? 0 : total).toFixed(2), currencyCode: "GEL" } },
    currentTotalPriceSet: { shopMoney: { amount: total.toFixed(2), currencyCode: "GEL" } },
  };
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith(BASE)) return realFetch(input, init);

  if (url === "https://shop.test/admin/oauth/access_token") return json({ access_token: "shop-token" });

  if (url.endsWith("/orders.json")) {
    const payload = JSON.parse(init.body).order;
    db.shopifyCreates.push(payload);
    for (const line of payload.line_items) {
      if (!PRICES[line.variant_id]) return json({ errors: { line_items: ["variant not found"] } }, 422);
    }
    const id = db.nextOrder++;
    db.orders.set(String(id), {
      id,
      name: `#${1100 + db.orders.size}`,
      email: payload.email,
      phone: payload.phone,
      tags: payload.tags.split(", "),
      paid: false,
      shipping: Number(payload.shipping_lines[0].price),
      attributes: (payload.note_attributes || []).map((a) => ({ key: a.name, value: a.value })),
      lines: payload.line_items.map((l) => ({ variantId: l.variant_id, quantity: l.quantity, price: PRICES[l.variant_id] })),
    });
    return json({ order: { id } }, 201);
  }

  if (url.endsWith("/graphql.json")) {
    const { query, variables } = JSON.parse(init.body);
    // The real app has order scopes only (no read_products): asking for a line's variant or
    // product makes Shopify answer with an error. v1.1.0 did that and every payment failed.
    if (/\b(variant|product)\s*\{/.test(query)) {
      return json({ errors: [{ message: "Access denied for variant field. Required access: `read_products` access scope." }] });
    }
    if (query.includes("GetOrderExtras") && db.failExtras) return json({ errors: [{ message: "extras down" }] });
    if (query.includes("orderMarkAsPaid")) {
      const order = db.orders.get(variables.input.id.split("/").pop());
      order.paid = true;
      return json({ data: { orderMarkAsPaid: { userErrors: [], order: { id: variables.input.id, name: order.name, displayFinancialStatus: "PAID" } } } });
    }
    const order = db.orders.get(variables.id.split("/").pop());
    return json({ data: { node: order ? orderNode(order) : null } });
  }

  if (url.startsWith("https://oauth2.bog.ge/")) return json({ access_token: "bog-token", token_type: "Bearer", expires_in: 3600 });

  if (url === "https://api.bog.ge/payments/v1/ecommerce/orders") {
    const payload = JSON.parse(init.body);
    const id = `bog-${db.nextBog++}`;
    db.bog.set(id, { payload, paidAmount: payload.purchase_units.total_amount, status: "completed" });
    return json({ id, _links: { redirect: { href: `https://bank.test/pay/${id}` } } });
  }

  if (url.startsWith("https://api.bog.ge/payments/v1/receipt/")) {
    const record = db.bog.get(url.split("/").pop());
    if (!record) return json({ error: "not found" }, 404);
    return json({
      order_status: { key: record.status },
      external_order_id: record.payload.external_order_id,
      purchase_units: { currency_code: "GEL", transfer_amount: String(record.paidAmount) },
    });
  }

  if (url.startsWith("https://graph.facebook.com/")) {
    db.meta.push(JSON.parse(init.body));
    return json({ events_received: 1 });
  }

  throw new Error(`unexpected outbound request in test: ${url}`);
};

await import("../server.js");
await new Promise((resolve) => setTimeout(resolve, 300));

// ---- helpers ---------------------------------------------------------------
const post = (path, fields, headers = {}) =>
  realFetch(BASE + path, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields),
  });
const get = (path) => realFetch(BASE + path, { redirect: "manual" });
const lastOrder = () => [...db.orders.values()].at(-1);
const lastBog = () => [...db.bog.entries()].at(-1);
const buyer = { first_name: "ტესტი", last_name: "ტესტაძე", phone: "555123456", email: "", address1: "ტესტის ქ. 1" };

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n     ${error.message}`);
    process.exitCode = 1;
  }
}

// ---- tests -----------------------------------------------------------------
await test("GET page: one product, delivery shown, items posted back", async () => {
  const res = await get("/checkout?variant_id=44207858778230&quantity=2&price=58&product_title=Collagen");
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /name="items" value="44207858778230:2"/);
  assert.match(html, /თბილისი 7\.00₾ · სხვა 9\.00₾/);
  assert.doesNotMatch(html, /უფასო/);
  assert.match(html, /var SUBTOTAL = 116;/);
});

await test("GET page: whole cart link is accepted", async () => {
  const res = await get("/checkout?source=cart&items=44207858778230:1,44208420847734:2");
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /name="items" value="44207858778230:1,44208420847734:2"/);
  assert.match(html, /2 პროდუქტი/);
});

await test("GET page: bad links are refused", async () => {
  for (const q of ["", "?variant_id=abc", "?items=1:1,xx:2", "?items=44207858778230:1;drop"]) {
    assert.equal((await get("/checkout" + q)).status, 400, q);
  }
});

await test("old form post (one product): order with delivery, bank amount = Shopify total", async () => {
  const res = await post("/checkout", { ...buyer, variant_id: "44207858778230", quantity: "1", city: "თბილისი" });
  assert.equal(res.status, 302);
  const [bogId, bog] = lastBog();
  assert.equal(res.headers.get("location"), `https://bank.test/pay/${bogId}`);
  const order = lastOrder();
  assert.equal(order.shipping, 7);
  assert.equal(bog.payload.purchase_units.total_amount, 65);
  assert.equal(bog.payload.external_order_id, `s${order.id}`);
  assert.equal(bog.payload.redirect_urls.success, `https://pay.test/payment-success?order=${encodeURIComponent(order.name)}`);
  assert.equal(db.shopifyCreates.at(-1).shipping_lines[0].title, "მიწოდება — თბილისი");
});

await test("storefront post: whole cart in ONE order, region fee, back to the store", async () => {
  const res = await post("/checkout", {
    ...buyer, v: "1", source: "cart", items: "44208420847734:2,44207858778230:1", city: "ბათუმი",
    client_subtotal: "197.98", client_delivery: "9.00", client_total: "206.98",
    fbp: "fb.1.123", fbc: "", event_id: "x", page_url: "https://organical.ge/cart",
  });
  assert.equal(res.status, 302);
  const order = lastOrder();
  assert.deepEqual(order.lines.map((l) => [l.variantId, l.quantity]), [[44208420847734, 2], [44207858778230, 1]]);
  assert.equal(order.shipping, 9);
  const [, bog] = lastBog();
  assert.equal(bog.payload.purchase_units.total_amount, 206.98);
  assert.equal(bog.payload.redirect_urls.success, `https://organical.ge/cart?og_paid=1&order=${encodeURIComponent(order.name)}`);
  assert.equal(bog.payload.redirect_urls.fail, "https://organical.ge/cart?og_pay=fail");
  assert.deepEqual(order.attributes.map((a) => a.key).sort(), ["og_fbp", "og_items", "og_source", "og_url"]);
  assert.equal(order.attributes.find((a) => a.key === "og_items").value, "44208420847734:2,44207858778230:1");
});

await test("prices in the request are ignored; a different shown total asks to confirm", async () => {
  const before = db.bog.size;
  const res = await post("/checkout", {
    ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი",
    price: "1", client_total: "8.00",
  });
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.equal(db.bog.size, before, "no bank order before the buyer confirms");
  assert.match(html, /გადაამოწმეთ თანხა/);
  assert.match(html, /65\.00₾/);
  const order = lastOrder();
  const signature = html.match(/name="signature" value="([0-9a-f]+)"/)[1];

  const bad = await post("/checkout/pay", { order: String(order.id), source: "cart", signature: "0".repeat(64) });
  assert.equal(bad.status, 400);
  const other = await post("/checkout/pay", { order: String(order.id + 1), source: "cart", signature });
  assert.equal(other.status, 400);

  const ok = await post("/checkout/pay", { order: String(order.id), source: "cart", signature });
  assert.equal(ok.status, 302);
  assert.equal(lastBog()[1].payload.purchase_units.total_amount, 65);
});

await test("buy_now: one product from a product page keeps the cart", async () => {
  const res = await post("/checkout", {
    ...buyer, v: "1", source: "buy_now", items: "49519546400886:1", variant_id: "49519546400886", quantity: "1",
    city: "სხვა ქალაქი / სოფელი", client_total: "76.00",
  });
  assert.equal(res.status, 302);
  const order = lastOrder();
  const [, bog] = lastBog();
  assert.equal(bog.payload.purchase_units.total_amount, 76);
  assert.equal(bog.payload.redirect_urls.success, `https://organical.ge/cart?og_paid=1&keep=1&order=${encodeURIComponent(order.name)}`);
});

await test("city spelling: Tbilisi variants get the Tbilisi fee", async () => {
  for (const [city, fee] of [
    ["Tbilisi", 7], [" თბილისი, საბურთალო", 7], ["ქუთაისი", 9], ["Batumi", 9],
    ["ქ. თბილისი", 7], ["ქ.თბილისი", 7], ["ქ თბილისი", 7], ["ქალაქი თბილისი", 7],
    ["q. Tbilisi", 7], ["г. Тбилиси", 7], ["City of Tbilisi", 7],
    ["ქ. ქუთაისი", 9], ["ქობულეთი", 9], ["ქალაქი ბათუმი", 9],
  ]) {
    await post("/checkout", { ...buyer, variant_id: "44207858778230", quantity: "1", city });
    assert.equal(lastOrder().shipping, fee, city);
  }
});

await test("missing fields / unknown product / bad items never reach the bank", async () => {
  const before = db.bog.size;
  assert.equal((await post("/checkout", { ...buyer, items: "44207858778230:1" })).status, 400); // no city
  assert.equal((await post("/checkout", { ...buyer, city: "თბილისი" })).status, 400); // nothing to buy
  assert.equal((await post("/checkout", { ...buyer, items: "44207858778230:1,bad", city: "თბილისი" })).status, 400);
  assert.equal((await post("/checkout", { ...buyer, items: "999:1", city: "თბილისი" })).status, 500); // Shopify refuses
  assert.equal(db.bog.size, before);
});

await test("bank callback: paid, marked once, Meta gets lines + browser ids", async () => {
  await post("/checkout", {
    ...buyer, v: "1", source: "cart", items: "44208420847734:2,44207858778230:1", city: "თბილისი",
    client_total: "204.98", fbp: "fb.1.777", page_url: "https://organical.ge/cart",
  }, { "User-Agent": "TestBrowser/1.0" });
  const order = lastOrder();
  const [bogId] = lastBog();
  const metaBefore = db.meta.length;

  const callback = () =>
    realFetch(BASE + "/api/bog/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "order_payment", body: { order_id: bogId } }),
    });

  assert.equal((await callback()).status, 200);
  assert.equal(order.paid, true);
  const event = db.meta.at(-1).data[0];
  assert.equal(db.meta.length, metaBefore + 1);
  assert.equal(event.event_id, `purchase_${order.id}`);
  assert.equal(event.custom_data.value, 204.98);
  assert.deepEqual(event.custom_data.content_ids, ["44208420847734", "44207858778230"]);
  assert.deepEqual(event.custom_data.contents[0], { id: "44208420847734", quantity: 2, item_price: 69.99 });
  assert.equal(event.user_data.fbp, "fb.1.777");
  assert.equal(event.user_data.client_user_agent, "TestBrowser/1.0");
  assert.equal(event.event_source_url, "https://organical.ge/cart");

  assert.equal((await callback()).status, 200); // bank retry: still fine, same event id
  assert.equal(db.meta.at(-1).data[0].event_id, `purchase_${order.id}`);
});

await test("bank callback: underpaid or not completed -> order stays unpaid", async () => {
  await post("/checkout", { ...buyer, variant_id: "44207858778230", quantity: "1", city: "თბილისი" });
  const order = lastOrder();
  const [bogId, bog] = lastBog();
  const call = () =>
    realFetch(BASE + "/api/bog/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: { order_id: bogId } }),
    });

  bog.paidAmount = 58; // delivery not covered
  await call();
  assert.equal(order.paid, false);

  bog.paidAmount = 65;
  bog.status = "rejected";
  await call();
  assert.equal(order.paid, false);

  bog.status = "completed";
  await call();
  assert.equal(order.paid, true);
});

await test("order details unavailable: the payment and the paid mark still go through", async () => {
  db.failExtras = true;
  try {
    const res = await post("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
    assert.equal(res.status, 302);
    const order = lastOrder();
    const [bogId] = lastBog();
    const cb = await realFetch(BASE + "/api/bog/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: { order_id: bogId } }),
    });
    assert.equal(cb.status, 200);
    assert.equal(order.paid, true);
    const event = db.meta.at(-1).data[0];
    assert.equal(event.event_id, `purchase_${order.id}`);
    assert.equal(event.custom_data.value, 65);
    assert.equal(event.custom_data.content_ids, undefined);

    // a different shown total: the confirm page still appears, just without the line list
    const confirm = await post("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "1.00" });
    const html = await confirm.text();
    assert.equal(confirm.status, 200);
    assert.match(html, /გადაამოწმეთ თანხა/);
    assert.match(html, /65\.00₾/);
  } finally {
    db.failExtras = false;
  }
});

await test("a forged callback for an unknown bank order does nothing", async () => {
  const res = await realFetch(BASE + "/api/bog/callback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body: { order_id: "does-not-exist", order_status: { key: "completed" } } }),
  });
  assert.equal(res.status, 500); // receipt lookup fails -> nothing marked paid
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
process.exit(process.exitCode || 0);
