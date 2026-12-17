// Offline test of v1.2.8 (default): unpaid / cash orders go to RRM as LEADS (payment "cash"), never as RRM orders
// (no Order:TakeOrganicOrder). Paid orders: RRM invoice + confirmation only, no lead (v1.2.9). Everything outside is a fake.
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
      "44207858778230": { key: "collagen-90", units: 1, bottles: 1, handle: "collagen", title: "კოლაგენი — 1 ფლაკონი" },
      "44208420847734": { key: "omega-150", units: 1, bottles: 1, handle: "omega-3", title: "ომეგა-3 — 1 ფლაკონი" },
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
process.env.RRM_SOURCE_ID = "17";
process.env.RRM_API_BASE = "https://leads.test/api/shopify";
process.env.RRM_RETRY_MS = "5";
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
  invoices: [], statuses: [], nextInvoice: 500, rrmMode: "ok", rrmCalls: 0, meta: [], sweepQueries: [], sms: [], smsMode: "ok", leads: [],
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

  if (url === "https://leads.test/api/shopify/17/contact") {
    const lead = JSON.parse(init.body);
    const known = db.leads.some((l) => l.id === lead.id);
    if (!known) db.leads.push(lead);
    return new Response(known ? "#0#" : "#1#", { status: 200 });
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
const leadOf = (order) => db.leads.find((l) => l.id === crypto.createHash("md5").update(`organical.ge:order:${order.id}`).digest("hex"));
const field = (lead, key) => (lead.fields.find((f) => f.key === key) || {}).value;

// ---- tests -----------------------------------------------------------------
await test("courier: Shopify order is made, but NO RRM order (no TakeOrganicOrder) and no server lead (the storefront form sends it)", async () => {
  const calls = db.rrmCalls, leads = db.leads.length;
  const res = await postJson("/api/order/courier", { ...buyer, items: "44207858778230:2", city: "თბილისი", request_id: "cash-1" }, store);
  assert.equal(res.status, 200);
  const order = lastOrder();
  assert.ok(order.tags.includes("Courier (cash)"));
  assert.ok(await settle(() => order.tags.includes("SMS-SENT")));
  await quiet();
  assert.equal(db.rrmCalls, calls);
  assert.equal(db.leads.length, leads);
  assert.ok(!order.tags.some((t) => t.startsWith("RRM-")));
});

await test("Shopify checkout webhook, unpaid: one RRM LEAD with payment cash and full product data, no RRM order (webhook repeated)", async () => {
  const calls = db.rrmCalls;
  const order = addCheckoutOrder();
  await hook(orderRest(order));
  await hook(orderRest(order));
  assert.ok(await settle(() => order.tags.includes("RRM-LEAD")));
  await quiet();
  assert.equal(db.rrmCalls, calls);
  const mine = db.leads.filter((l) => l === leadOf(order));
  assert.equal(mine.length, 1);
  const lead = mine[0];
  assert.equal(lead.sourceId, 17);
  assert.equal(lead.formName, "organical-omega-3");
  assert.equal(lead.firstName, "ნინო ბერიძე");
  assert.equal(lead.phone, "555123456");
  assert.equal(field(lead, "payment"), "cash");
  assert.equal(field(lead, "შეკვეთის ნომერი"), order.name);
  assert.equal(lead.message, "ომეგა-3 — 1 ფლაკონი");
  assert.equal(lead.productKey, "omega-150");
  assert.equal(lead.quantity, 1);
  assert.equal(lead.amount, 78.99);
  assert.equal(lead.subtotal, 69.99);
  assert.equal(lead.deliveryFee, 9);
  assert.equal(lead.city, "ქუთაისი");
  assert.deepEqual(lead.items, [{
    productKey: "omega-150", productId: "omega-150", variantId: "44208420847734", handle: "omega-3", name: "ომეგა-3", variant: "1 ფლაკონი",
    packages: 1, bottles: 1, unitPrice: 69.99, lineTotal: 69.99,
  }]);
});

await test("card abandoned: unpaid 3+ minutes -> one cash LEAD (tag RRM-LEAD), no RRM order; paid later -> card invoice + confirmation", async () => {
  const calls = db.rrmCalls;
  await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const old = lastOrder();
  await form("/checkout", { ...buyer, v: "1", source: "cart", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const fresh = lastOrder();
  fresh.createdAt = new Date(Date.now() - 60 * 1000).toISOString();

  const result = await sweep();
  assert.ok(result.sent.includes(old.name));
  assert.ok(!result.sent.includes(fresh.name));
  assert.ok(await settle(() => old.tags.includes("RRM-LEAD")));
  assert.equal(db.rrmCalls, calls);
  const lead = leadOf(old);
  assert.equal(field(lead, "payment"), "cash");
  assert.equal(lead.formName, "organical-collagen");
  assert.equal(lead.items[0].variantId, "44207858778230");
  assert.equal(lead.amount, 65);

  // looked at again: nothing more
  const leads = db.leads.length;
  const again = await sweep();
  assert.ok(!again.sent.includes(old.name));
  await quiet();
  assert.equal(db.leads.length, leads);
  fresh.cancelled = true;

  // the buyer still pays: now (and only now) an RRM order is made, as card, and confirmed; no second lead
  const bogId = [...db.bog.entries()].find(([, r]) => r.payload.external_order_id === `s${old.id}`)[0];
  await callback(bogId);
  assert.ok(await settle(() => old.tags.includes("RRM-PAID")));
  assert.equal(db.invoices.at(-1).data.order.uId, `ORG-${old.number}`);
  assert.equal(db.invoices.at(-1).data.order.paymentMethod, 0);
  await quiet();
  assert.equal(db.leads.length, leads);
});

await test("card paid at once: RRM INVOICE only (confirmed), no lead (v1.2.9)", async () => {
  const leads = db.leads.length;
  await form("/checkout", { ...buyer, v: "1", source: "buy_now", items: "44207858778230:1", city: "თბილისი", client_total: "65.00" });
  const order = lastOrder();
  const [bogId] = lastBog();
  await callback(bogId);
  await callback(bogId);
  assert.ok(await settle(() => order.tags.includes("RRM-PAID")));
  await quiet();
  assert.equal(db.invoices.at(-1).data.order.uId, `ORG-${order.number}`);
  assert.equal(db.invoices.at(-1).data.order.paymentMethod, 0);
  assert.equal(db.leads.length, leads);
  assert.equal(leadOf(order), undefined);
  assert.ok(!order.tags.includes("RRM-LEAD"));
});

await test("Shopify checkout webhook, paid: card invoice + confirmation, no cash lead", async () => {
  const order = addCheckoutOrder({ paid: true });
  await hook(orderRest(order));
  assert.ok(await settle(() => order.tags.includes("RRM-PAID")));
  await quiet();
  assert.ok(!order.tags.includes("RRM-LEAD"));
  assert.equal(leadOf(order), undefined);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
process.exit(process.exitCode || 0);
