// Offline test of the RRM invoice flow with RRM switched ON: card checkout -> invoice (on hold) ->
// bank callback -> payment confirmed; courier order; Shopify checkout webhook. Everything outside is a fake.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const productsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rrm-")), "rrm-products.json");
fs.writeFileSync(
  productsFile,
  JSON.stringify({
    variants: {
      "44207858778230": { key: "collagen-90", units: 1 },
      "44208420847734": { key: "omega-150", units: 1 },
      "49078691725430": { key: "collagen-90", units: 3 },
      "49519546400886": { key: "", units: 1 },
    },
  })
);

process.env.PORT = "39472";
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
process.env.RRM_SOURCE_ID = ""; // leads off: this file is about invoices
process.env.RRM_CASH_INVOICES = "1"; // the old behaviour (cash orders as RRM invoices); v1.2.8 default: test/rrm-cash-lead.test.mjs
process.env.RRM_ORDER_URL = "https://rrm.test/process";
process.env.RRM_STATUS_URL = "https://rrm.test/api/process";
process.env.RRM_INVOICE_RETRY_MS = "5";
process.env.RRM_PRODUCTS_FILE = productsFile;
process.env.RRM_UNPAID_SWEEP_MIN = "0"; // the tests run the look for abandoned card orders themselves
process.env.TEST_ENDPOINTS_TOKEN = "test-token-0123456789";
process.env.SMSOFFICE_API_KEY = "sms-key-for-tests";
process.env.SMSOFFICE_URL = "https://sms.test/api/v2/send/";

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const realFetch = globalThis.fetch;

// ---- fakes -----------------------------------------------------------------
const PRICES = { 44207858778230: 58, 44208420847734: 69.99, 49078691725430: 147, 49519546400886: 67 };
const db = {
  orders: new Map(), nextOrder: 8000000000001, bog: new Map(), nextBog: 1,
  invoices: [], statuses: [], nextInvoice: 500, rrmMode: "ok", rrmCalls: 0, meta: [], sweepQueries: [], sms: [], smsMode: "ok",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function total(order) {
  return order.lines.reduce((sum, line) => sum + line.price * line.quantity, 0) + order.shipping;
}

function orderNode(order) {
  return {
    id: `gid://shopify/Order/${order.id}`,
    name: order.name,
    email: order.email || null,
    phone: order.phone || null,
    tags: order.tags,
    shippingAddress: { phone: order.phone, firstName: order.firstName, lastName: order.lastName, city: order.city, address1: order.address1 },
    displayFinancialStatus: order.paid ? "PAID" : "PENDING",
    customAttributes: order.attributes,
    currentSubtotalPriceSet: { shopMoney: { amount: (total(order) - order.shipping).toFixed(2) } },
    totalShippingPriceSet: { shopMoney: { amount: order.shipping.toFixed(2) } },
    lineItems: {
      nodes: order.lines.map((line) => ({
        title: `Product ${line.variantId}`,
        name: `Product ${line.variantId}`,
        quantity: line.quantity,
        originalUnitPriceSet: { shopMoney: { amount: line.price.toFixed(2) } },
      })),
    },
    totalOutstandingSet: { shopMoney: { amount: (order.paid ? 0 : total(order)).toFixed(2), currencyCode: "GEL" } },
    currentTotalPriceSet: { shopMoney: { amount: total(order).toFixed(2), currencyCode: "GEL" } },
  };
}

// Shopify REST / webhook shape
function orderRest(order) {
  return {
    id: order.id,
    name: order.name,
    order_number: order.number,
    created_at: "2026-12-02T13:45:00Z",
    tags: order.tags.join(", "),
    email: order.email || "",
    phone: order.phone,
    financial_status: order.paid ? "paid" : "pending",
    source_name: order.source || "1234567",
    current_total_price: total(order).toFixed(2),
    total_shipping_price_set: { shop_money: { amount: order.shipping.toFixed(2) } },
    shipping_address: { first_name: order.firstName, last_name: order.lastName, phone: order.phone, address1: order.address1, city: order.city },
    line_items: order.lines.map((line) => ({
      variant_id: line.variantId, quantity: line.quantity, price: line.price.toFixed(2), name: `Product ${line.variantId}`, discount_allocations: [],
    })),
  };
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith(BASE)) return realFetch(input, init);

  if (url === "https://shop.test/admin/oauth/access_token") return json({ access_token: "shop-token" });

  if (url.endsWith("/orders.json") && init.method === "POST") {
    const payload = JSON.parse(init.body).order;
    for (const line of payload.line_items) {
      if (!PRICES[line.variant_id]) return json({ errors: { line_items: ["variant not found"] } }, 422);
    }
    const id = db.nextOrder++;
    const number = 1200 + db.orders.size;
    db.orders.set(String(id), {
      id, number, name: `#${number}`, email: payload.email, phone: payload.phone,
      firstName: payload.shipping_address.first_name, lastName: payload.shipping_address.last_name,
      city: payload.shipping_address.city, address1: payload.shipping_address.address1,
      tags: payload.tags.split(", "), note: payload.note, financial: payload.financial_status, paid: false,
      shipping: Number(payload.shipping_lines[0].price),
      attributes: (payload.note_attributes || []).map((a) => ({ key: a.name, value: a.value })),
      lines: payload.line_items.map((l) => ({ variantId: l.variant_id, quantity: l.quantity, price: PRICES[l.variant_id] })),
    });
    return json({ order: { id } }, 201);
  }

  const rest = url.match(/\/admin\/api\/[\d-]+\/orders\/(\d+)\.json/);
  if (rest) {
    const order = db.orders.get(rest[1]);
    return order ? json({ order: orderRest(order) }) : json({ errors: "Not Found" }, 404);
  }

  if (url.endsWith("/graphql.json")) {
    const { query, variables } = JSON.parse(init.body);
    if (/\b(variant|product)\s*\{/.test(query)) return json({ errors: [{ message: "read_products needed" }] });
    if (query.includes("AbandonedCardOrders")) {
      db.sweepQueries.push(variables.query);
      const nodes = [...db.orders.values()].reverse().map((order) => ({
        id: `gid://shopify/Order/${order.id}`, name: order.name, createdAt: order.createdAt || "2026-12-02T13:45:00Z",
        cancelledAt: order.cancelled ? "2026-12-02T14:00:00Z" : null, tags: [...order.tags],
        displayFinancialStatus: order.paid ? "PAID" : "PENDING",
      }));
      return json({ data: { orders: { nodes } } });
    }
    if (query.includes("tagsAdd")) {
      const order = db.orders.get(variables.id.split("/").pop());
      for (const tag of variables.tags) if (!order.tags.includes(tag)) order.tags.push(tag);
      return json({ data: { tagsAdd: { userErrors: [] } } });
    }
    if (query.includes("orderMarkAsPaid")) {
      const order = db.orders.get(variables.input.id.split("/").pop());
      order.paid = true;
      return json({ data: { orderMarkAsPaid: { userErrors: [], order: { id: variables.input.id, name: order.name, displayFinancialStatus: "PAID" } } } });
    }
    const order = db.orders.get(variables.id.split("/").pop());
    return json({ data: { node: order ? orderNode(order) : null } });
  }

  if (url.startsWith("https://oauth2.bog.ge/")) return json({ access_token: "bog-token", expires_in: 3600 });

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

  if (url === "https://rrm.test/process") {
    db.rrmCalls++;
    assert.equal(init.headers["Content-Type"], "text/plain; charset=utf-8");
    if (db.rrmMode === "down") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    if (db.rrmMode === "timeout") throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const match = init.body.match(/^Order:TakeOrganicOrder:#(.*)##([^#]*)#$/s);
    assert.ok(match, `bad body: ${init.body}`);
    const invoice = db.nextInvoice++;
    db.invoices.push({ invoice, data: JSON.parse(match[1].replace(/\\H/g, "#")), city: match[2], paid: false });
    return new Response(`#${invoice}#`, { status: 200 });
  }

  if (url === "https://rrm.test/api/process") {
    const match = init.body.match(/^IOOrder:UpdateStatusFromOrganic:#(.*)#$/);
    db.statuses.push(match[1]);
    const invoice = db.invoices.find((entry) => entry.data.order.uId === match[1]);
    if (!invoice) return new Response("error:not found", { status: 200 });
    invoice.paid = true;
    return new Response("#0#", { status: 200 });
  }

  if (url === "https://sms.test/api/v2/send/") {
    assert.equal(init.method, "POST");
    db.sms.push(Object.fromEntries(new URLSearchParams(init.body)));
    if (db.smsMode === "nobalance") return json({ Success: false, Message: "no balance", Output: null, ErrorCode: 20 });
    return json({ Success: true, Message: "", Output: null, ErrorCode: 0 });
  }

  if (url.startsWith("https://graph.facebook.com/")) {
    db.meta.push(JSON.parse(init.body).data[0]);
    return json({ events_received: 1 });
  }

  throw new Error(`unexpected outbound request in test: ${url}`);
};

await import("../server.js");
await new Promise((resolve) => setTimeout(resolve, 300));

// ---- helpers ---------------------------------------------------------------
const form = (pathName, fields, headers = {}) =>
  realFetch(BASE + pathName, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields),
  });
const postJson = (pathName, data, headers = {}) =>
  realFetch(BASE + pathName, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) });
const callback = (bogId) => postJson("/api/bog/callback", { body: { order_id: bogId } });
const lastOrder = () => [...db.orders.values()].at(-1);
const lastBog = () => [...db.bog.entries()].at(-1);
const settle = async (check, ms = 2000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return check();
};
const quiet = () => new Promise((r) => setTimeout(r, 150));
const buyer = { first_name: "ნინო", last_name: "ბერიძე", phone: "555123456", email: "", address1: "ჭავჭავაძის 12 #4" };
const store = { Origin: "https://organical.ge" };
const sweep = async () => (await realFetch(`${BASE}/test-rrm-unpaid?token=${process.env.TEST_ENDPOINTS_TOKEN}`)).json();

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
await test("card: nothing sent to RRM at checkout; after the bank -> card invoice, confirmed once, tags on the order", async () => {
  const before = db.invoices.length;
  const res = await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:2,44208420847734:1", city: "ბათუმი", client_total: "194.99" });
  assert.equal(res.status, 302);
  const order = lastOrder();
  await quiet();
  assert.equal(db.invoices.length, before); // not paid yet: nothing in RRM
  assert.ok(!order.tags.some((t) => t.startsWith("RRM-")));

  const [bogId] = lastBog();
  assert.equal((await callback(bogId)).status, 200);
  assert.ok(await settle(() => order.tags.includes("RRM-PAID")));
  assert.equal(db.invoices.length, before + 1);
  const { data, city, paid } = db.invoices.at(-1);
  assert.equal(city, "batumi");
  assert.equal(paid, true);
  assert.deepEqual(data.order, {
    uId: `ORG-${order.number}`, createDate: "2026-12-02T17:45:00", endDate: "2026-12-02T17:45:00", paymentMethod: 0,
    firstName: "ნინო", lastName: "ბერიძე", email: "", phone: "555123456", address1: "ჭავჭავაძის 12 #4", city: "ბათუმი",
    total: 194.99, deliveryPrice: 9,
  });
  assert.deepEqual(data.items, [
    { productKey: "collagen-90", qty: 2, orderPrice: 58 },
    { productKey: "omega-150", qty: 1, orderPrice: 69.99 },
  ]);
  assert.ok(order.tags.some((t) => /^RRM-\d+$/.test(t)));
  assert.deepEqual(db.statuses.slice(-1), [`ORG-${order.number}`]);

  // the bank repeats its callback: nothing more is sent
  const calls = db.rrmCalls;
  const statuses = db.statuses.length;
  assert.equal((await callback(bogId)).status, 200);
  await quiet();
  assert.equal(db.rrmCalls, calls);
  assert.equal(db.statuses.length, statuses);
  assert.equal(db.invoices.length, before + 1);

  // a paid order is never picked up as abandoned
  await sweep();
  await quiet();
  assert.equal(db.invoices.length, before + 1);
});

await test("card: two callbacks at the same moment still give one invoice and one confirmation", async () => {
  await form("/checkout", { ...buyer, v: "1", source: "buy_now", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const order = lastOrder();
  const invoices = db.invoices.length;
  const statuses = db.statuses.length;
  const [bogId] = lastBog();
  await Promise.all([callback(bogId), callback(bogId), callback(bogId)]);
  assert.ok(await settle(() => order.tags.includes("RRM-PAID")));
  await quiet();
  assert.equal(db.invoices.length, invoices + 1);
  assert.equal(db.statuses.length, statuses + 1);
  assert.equal(db.invoices.at(-1).data.order.paymentMethod, 0);
  assert.equal(db.invoices.at(-1).city, "tbilisi");
  assert.equal(db.invoices.at(-1).data.order.deliveryPrice, 7);
});

await test("card abandoned: unpaid 3+ minutes -> cash invoice once; a fresh unpaid or cancelled one is left alone", async () => {
  await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const old = lastOrder(); // created 2026-12-02 in the fake: long expired
  await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const fresh = lastOrder();
  fresh.createdAt = new Date(Date.now() - 60 * 1000).toISOString(); // 1 minute ago: buyer may still be paying
  await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const cancelled = lastOrder();
  cancelled.cancelled = true;

  const before = db.invoices.length;
  const result = await sweep();
  assert.ok(result.sent.includes(old.name));
  assert.ok(!result.sent.includes(fresh.name));
  assert.ok(!result.sent.includes(cancelled.name));
  assert.match(db.sweepQueries.at(-1), /^tag:'BOG Direct Checkout' AND financial_status:pending AND created_at:>='/);
  assert.ok(await settle(() => old.tags.some((t) => /^RRM-\d+$/.test(t))));
  const sentNow = db.invoices.slice(before);
  const mine = sentNow.find((entry) => entry.data.order.uId === `ORG-${old.number}`);
  assert.equal(mine.data.order.paymentMethod, 1); // cash: never paid
  assert.equal(mine.paid, false);
  assert.ok(!sentNow.some((entry) => entry.data.order.uId === `ORG-${fresh.number}`));
  assert.ok(!sentNow.some((entry) => entry.data.order.uId === `ORG-${cancelled.number}`));

  // looked at again: not sent twice
  const count = db.invoices.length;
  await sweep();
  await quiet();
  assert.ok(!db.invoices.slice(count).some((entry) => entry.data.order.uId === `ORG-${old.number}`));
  assert.equal(db.statuses.includes(`ORG-${old.number}`), false);
  fresh.cancelled = true; // keep it out of later tests

  // the buyer still pays later: the same invoice is confirmed, no second one
  const invoicesNow = db.invoices.length;
  const bogId = [...db.bog.entries()].find(([, r]) => r.payload.external_order_id === `s${old.id}`)[0];
  await callback(bogId);
  assert.ok(await settle(() => old.tags.includes("RRM-PAID")));
  assert.equal(db.invoices.length, invoicesNow);
  assert.ok(db.statuses.includes(`ORG-${old.number}`));
});

await test("card: RRM down at the bank callback -> three tries, no tag, payment still marked in Shopify", async () => {
  db.rrmMode = "down";
  try {
    await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
    const order = lastOrder();
    const calls = db.rrmCalls;
    const [bogId] = lastBog();
    await callback(bogId);
    assert.ok(await settle(() => order.paid));
    assert.ok(await settle(() => db.rrmCalls === calls + 3)); // three tries, then it stops
    await quiet();
    assert.ok(!order.tags.some((t) => t.startsWith("RRM-")));
  } finally {
    db.rrmMode = "ok";
  }
});

await test("timeout at the bank callback: marked RRM-UNKNOWN, never sent again, payment not confirmed automatically", async () => {
  db.rrmMode = "timeout";
  try {
    await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
    const order = lastOrder();
    const statuses = db.statuses.length;
    const [bogId] = lastBog();
    await callback(bogId);
    assert.ok(await settle(() => order.tags.includes("RRM-UNKNOWN")));
    db.rrmMode = "ok";
    const calls = db.rrmCalls;
    await callback(bogId);
    await quiet();
    assert.equal(db.rrmCalls, calls);
    assert.equal(db.statuses.length, statuses);
  } finally {
    db.rrmMode = "ok";
  }
});

await test("a product without an RRM key: nothing sent, order tagged RRM-NO-KEY, payment still works", async () => {
  const invoices = db.invoices.length;
  const res = await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1,49519546400886:1", city: "თბილისი", client_total: "132.00" });
  assert.equal(res.status, 302);
  const order = lastOrder();
  const [bogId] = lastBog();
  await callback(bogId);
  assert.ok(await settle(() => order.paid));
  assert.ok(await settle(() => order.tags.includes("RRM-NO-KEY")));
  await quiet();
  assert.equal(db.invoices.length, invoices);
});

await test("courier: Shopify order (pending, courier tag) + cash invoice; same request id -> same order", async () => {
  const before = db.orders.size;
  const body = { ...buyer, phone: "+995 555 12 34 56", items: "49078691725430:1,44208420847734:2", city: "ქ. თბილისი", request_id: "r-1", page_url: "https://organical.ge/cart", email: "555123456@orders.organical.ge" };
  const res = await postJson("/api/order/courier", body, store);
  const answer = await res.json();
  assert.equal(res.status, 200);
  const order = lastOrder();
  assert.deepEqual(answer, { ok: true, order: order.name, total: 293.98 });
  assert.equal(order.financial, "pending");
  assert.ok(order.tags.includes("Courier (cash)"));
  assert.equal(order.shipping, 7);
  assert.equal(order.email, undefined);

  assert.ok(await settle(() => order.tags.some((t) => /^RRM-\d+$/.test(t))));
  const invoice = db.invoices.at(-1);
  assert.equal(invoice.data.order.paymentMethod, 1);
  assert.equal(invoice.city, "tbilisi");
  assert.equal(invoice.data.order.phone, "555123456");
  assert.equal(invoice.data.order.email, "");
  assert.deepEqual(invoice.data.items, [
    { productKey: "collagen-90", qty: 3, orderPrice: 49 },
    { productKey: "omega-150", qty: 2, orderPrice: 69.99 },
  ]);

  const again = await (await postJson("/api/order/courier", body, store)).json();
  assert.deepEqual(again, answer);
  await quiet();
  assert.equal(db.orders.size, before + 1);
  assert.equal(db.statuses.includes(invoice.data.order.uId), false); // cash: no payment confirmation
});

await test("courier: one-word name -> Shopify address gets \"-\", RRM gets an empty last name", async () => {
  const res = await postJson("/api/order/courier", { first_name: "გიორგი", last_name: "", phone: "599111222", items: "44207858778230:1", city: "თბილისი", address1: "მისამართი დაზუსტდება ზარით" }, store);
  assert.equal(res.status, 200);
  const order = lastOrder();
  assert.equal(order.lastName, "-");
  assert.ok(await settle(() => order.tags.some((t) => /^RRM-\d+$/.test(t))));
  assert.equal(db.invoices.at(-1).data.order.firstName, "გიორგი");
  assert.equal(db.invoices.at(-1).data.order.lastName, "");
});

await test("courier: Meta Purchase from the server, same event id as the page pixel, sent once", async () => {
  const before = db.meta.length;
  const res = await postJson("/api/order/courier", {
    ...buyer, items: "44208420847734:2,44207858778230:1", city: "ბათუმი", request_id: "meta-1",
    event_id: "organical_purchase_cABC123", fbp: "fb.1.1700000000000.42", fbc: "fb.1.1700000000000.IwAR1", external_id: "og.abc_def",
    page_url: "https://organical.ge/cart",
  }, { ...store, "User-Agent": "TestBrowser/1.0" });
  assert.equal(res.status, 200);
  assert.ok(await settle(() => db.meta.length === before + 1));
  const event = db.meta.at(-1);
  const order = lastOrder();
  assert.equal(event.event_name, "Purchase");
  assert.equal(event.event_id, "organical_purchase_cABC123");
  assert.equal(event.custom_data.value, 206.98); // Shopify total with the 9 GEL delivery
  assert.equal(event.custom_data.currency, "GEL");
  assert.equal(event.custom_data.order_id, String(order.id));
  assert.deepEqual(event.custom_data.contents, [
    { id: "44208420847734", quantity: 2, item_price: 69.99 },
    { id: "44207858778230", quantity: 1, item_price: 58 },
  ]);
  assert.equal(event.custom_data.num_items, 3);
  assert.equal(event.event_source_url, "https://organical.ge/cart");
  const u = event.user_data;
  for (const key of ["ph", "fn", "ln", "ct", "country", "external_id"]) assert.ok(u[key] && u[key].length, key);
  assert.equal(u.fbp, "fb.1.1700000000000.42");
  assert.equal(u.fbc, "fb.1.1700000000000.IwAR1");
  assert.equal(u.client_user_agent, "TestBrowser/1.0");
  assert.equal(u.client_ip_address, "127.0.0.1");

  // the page reports the same order after the "thank you" page: skipped, not sent twice
  const page = await (await form("/api/meta/purchase", { event_id: "organical_purchase_cABC123", value: "206.98", payment_method: "ნაღდი ანგარიშსწორება", phone: "555123456" }, store)).json();
  assert.equal(page.duplicate, true);
  // the same form sent again (double click): same order, no second event
  await postJson("/api/order/courier", { ...buyer, items: "44208420847734:2,44207858778230:1", city: "ბათუმი", request_id: "meta-1", event_id: "organical_purchase_cABC123" }, store);
  await quiet();
  assert.equal(db.meta.length, before + 1);
});

await test("courier: no event id from the page -> the server makes one from the order; bad ids are not trusted", async () => {
  const before = db.meta.length;
  await postJson("/api/order/courier", { ...buyer, items: "44207858778230:1", city: "თბილისი", request_id: "meta-2", event_id: "evil id <script>" }, store);
  assert.ok(await settle(() => db.meta.length === before + 1));
  assert.equal(db.meta.at(-1).event_id, `organical_purchase_s${lastOrder().id}`);
  assert.equal(db.meta.at(-1).user_data.fbp, undefined); // nothing given, nothing invented
});

await test("courier: refused from other sites and with bad data", async () => {
  const good = { ...buyer, items: "44207858778230:1", city: "თბილისი" };
  assert.equal((await postJson("/api/order/courier", good, { Origin: "https://evil.test" })).status, 403);
  assert.equal((await postJson("/api/order/courier", good)).status, 403);
  for (const bad of [{ items: "" }, { items: "1:x" }, { phone: "123" }, { address1: "" }, { city: "" }, { first_name: "" }]) {
    assert.equal((await postJson("/api/order/courier", { ...good, ...bad }, store)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await postJson("/api/order/courier", { ...good, items: "123:1" }, store)).status, 500); // unknown variant
});

const hook = (order, secret = "ssecret") => {
  const raw = JSON.stringify(order);
  return realFetch(BASE + "/api/shopify/orders-create", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Hmac-Sha256": crypto.createHmac("sha256", secret).update(raw).digest("base64"),
    },
    body: raw,
  });
};

function addCheckoutOrder({ paid = false, tags = [], source = "web" } = {}) {
  const id = db.nextOrder++;
  const number = 1200 + db.orders.size;
  const order = {
    id, number, name: `#${number}`, email: "nino@example.com", phone: "+995555123456", firstName: "ნინო", lastName: "ბერიძე",
    city: "ქუთაისი", address1: "რუსთაველის 5", tags, paid, source, shipping: 9, attributes: [],
    lines: [{ variantId: 44208420847734, quantity: 1, price: 69.99 }],
  };
  db.orders.set(String(id), order);
  return order;
}

await test("Shopify checkout webhook: signed order -> cash invoice once (webhook repeated)", async () => {
  const order = addCheckoutOrder();
  const before = db.invoices.length;
  assert.equal((await hook(orderRest(order))).status, 200);
  assert.equal((await hook(orderRest(order))).status, 200);
  assert.ok(await settle(() => order.tags.some((t) => /^RRM-\d+$/.test(t))));
  await quiet();
  assert.equal(db.invoices.length, before + 1);
  const invoice = db.invoices.at(-1);
  assert.equal(invoice.data.order.paymentMethod, 1);
  assert.equal(invoice.data.order.email, "nino@example.com");
  assert.equal(invoice.city, "kutaisi");
  assert.equal(invoice.data.order.total, 78.99);
});

await test("Shopify checkout webhook: a paid order is sent as card and confirmed", async () => {
  const order = addCheckoutOrder({ paid: true });
  await hook(orderRest(order));
  assert.ok(await settle(() => order.tags.includes("RRM-PAID")));
  assert.equal(db.invoices.at(-1).data.order.paymentMethod, 0);
  assert.equal(db.invoices.at(-1).paid, true);
});

await test("Shopify webhook: bad signature refused; our own and admin-made orders skipped", async () => {
  const before = db.invoices.length;
  assert.equal((await hook(orderRest(addCheckoutOrder()), "wrong")).status, 401);
  await hook(orderRest(addCheckoutOrder({ tags: ["BOG Direct Checkout", "Organical"] })));
  await hook(orderRest(addCheckoutOrder({ tags: ["Courier (cash)", "Organical"] })));
  await hook(orderRest(addCheckoutOrder({ source: "shopify_draft_order" })));
  await quiet();
  assert.equal(db.invoices.length, before);
});

// ---- SMS (v1.2.7) --------------------------------------------------------------
await test("SMS: courier order -> one 'received' SMS to the buyer, tag SMS-SENT; repeated request sends nothing more", async () => {
  const before = db.sms.length;
  const body = { ...buyer, items: "44207858778230:1", city: "თბილისი", request_id: "sms-req-1" };
  assert.equal((await postJson("/api/order/courier", body, store)).status, 200);
  const order = lastOrder();
  assert.ok(await settle(() => order.tags.includes("SMS-SENT")));
  assert.equal(db.sms.length, before + 1);
  const sms = db.sms.at(-1);
  assert.equal(sms.key, "sms-key-for-tests");
  assert.equal(sms.destination, "995555123456");
  assert.equal(sms.sender, "ORGANICAL");
  assert.equal(sms.reference, `ORG-${order.number}`);
  assert.equal(sms.content, `Organical: შეკვეთა ${order.name} მიღებულია. ოპერატორი მალე დაგიკავშირდებათ.`);
  await postJson("/api/order/courier", body, store);
  await quiet();
  assert.equal(db.sms.length, before + 1);
});

await test("SMS: card order -> nothing at checkout, one 'paid' SMS after the bank (callback repeated)", async () => {
  const before = db.sms.length;
  await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const order = lastOrder();
  await quiet();
  assert.equal(db.sms.length, before);
  const [bogId] = lastBog();
  await Promise.all([callback(bogId), callback(bogId)]);
  assert.ok(await settle(() => order.tags.includes("SMS-SENT")));
  await callback(bogId);
  await quiet();
  assert.equal(db.sms.length, before + 1);
  assert.equal(db.sms.at(-1).content, `Organical: გადახდა მიღებულია, შეკვეთა ${order.name}. მიწოდება 1-3 დღეში.`);
});

await test("SMS: service says no balance -> logged, no tag; the order and the RRM invoice still go through", async () => {
  db.smsMode = "nobalance";
  try {
    const before = db.sms.length;
    await postJson("/api/order/courier", { ...buyer, items: "44207858778230:1", city: "თბილისი", request_id: "sms-req-2" }, store);
    const order = lastOrder();
    assert.ok(await settle(() => order.tags.some((t) => /^RRM-\d+$/.test(t))));
    assert.ok(await settle(() => db.sms.length === before + 1));
    await quiet();
    assert.ok(!order.tags.includes("SMS-SENT"));
  } finally {
    db.smsMode = "ok";
  }
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
process.exit(process.exitCode || 0);
