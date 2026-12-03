// Unit tests for the RRM invoice body and send rules (rrm-invoice.js). No network. Run: npm test
import assert from "node:assert/strict";
import {
  PAYMENT_CARD,
  PAYMENT_CASH,
  escapeHashes,
  georgiaLocalTime,
  rrmPhone,
  splitName,
  rrmCity,
  readProductMap,
  buildTakeOrder,
  buildStatusUpdate,
  invoiceNumber,
  sendRrm,
  packageUnits,
} from "../rrm-invoice.js";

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

const isTbilisi = (city) => /^(?:ქ\.\s*)?(?:თბილის|tbilis)/i.test(String(city).trim());
const LAT = { ბ: "b", ა: "a", თ: "t", უ: "u", მ: "m", ი: "i", ქ: "k", ს: "s", ხ: "kh", ვ: "v", ლ: "l", ო: "o", ფ: "p", ე: "e", ზ: "z", გ: "g", დ: "d", რ: "r", ნ: "n" };
const toLatin = (text) => String(text).replace(/[ა-ჰ]/g, (l) => LAT[l] || "");
const productMap = readProductMap({
  variants: {
    "100": { key: "garcinia-60", units: 1 },
    "200": { key: "collagen-90", units: 1 },
    "300": { key: "garcinia-60", units: 3 }, // 3-bottle pack sold as 3 x the 1-bottle key
    "400": { key: "", units: 1 }, // not filled in yet
  },
});

const baseOrder = {
  id: 7000000000001,
  name: "#1045",
  order_number: 1045,
  created_at: "2026-12-02T13:45:00Z",
  email: "",
  phone: "+995555123456",
  current_total_price: "98.00",
  total_shipping_price_set: { shop_money: { amount: "7.00" } },
  shipping_address: { first_name: "ნინო", last_name: "ბერიძე", address1: "ჭავჭავაძის 12, ბინა 4", city: "თბილისი", phone: "+995555123456" },
  line_items: [{ variant_id: 100, quantity: 2, price: "45.50", name: "Garcinia - 1", discount_allocations: [] }],
};
const opts = (paymentMethod = PAYMENT_CASH) => ({ paymentMethod, productMap, isTbilisi, toLatin });

await test("contract example: body shape, field order, Georgia time, tbilisi", () => {
  const built = buildTakeOrder(baseOrder, opts());
  assert.equal(built.ok, true);
  assert.equal(built.uId, "ORG-1045");
  assert.equal(
    built.body,
    'Order:TakeOrganicOrder:#{"order":{"uId":"ORG-1045","createDate":"2026-12-02T17:45:00","endDate":"2026-12-02T17:45:00","paymentMethod":1,"firstName":"ნინო","lastName":"ბერიძე","email":"","phone":"555123456","address1":"ჭავჭავაძის 12, ბინა 4","city":"თბილისი","total":98,"deliveryPrice":7},"items":[{"productKey":"garcinia-60","qty":2,"orderPrice":45.5}]}##tbilisi#'
  );
});

await test("only the allowed fields are sent, none null", () => {
  const { payload } = buildTakeOrder(baseOrder, opts(PAYMENT_CARD));
  assert.deepEqual(Object.keys(payload.order), [
    "uId", "createDate", "endDate", "paymentMethod", "firstName", "lastName", "email", "phone", "address1", "city", "total", "deliveryPrice",
  ]);
  assert.equal(payload.order.paymentMethod, 0);
  for (const value of Object.values(payload.order)) assert.notEqual(value, null);
  assert.deepEqual(Object.keys(payload.items[0]), ["productKey", "qty", "orderPrice"]);
});

await test("# anywhere is sent as \\H (JSON and city)", () => {
  const order = structuredClone(baseOrder);
  order.shipping_address.address1 = "Building #5, apt #2";
  order.shipping_address.city = "Bat#umi";
  const built = buildTakeOrder(order, opts());
  assert.match(built.body, /"address1":"Building \\H5, apt \\H2"/);
  assert.ok(built.body.endsWith("##bat umi#")); // "#" is not kept in the city argument
  const inner = built.body.slice("Order:TakeOrganicOrder:#".length, -1);
  assert.equal((inner.match(/#/g) || []).length, 2); // only the separator "##" between the two arguments
  assert.equal(escapeHashes("a#b##c"), "a\\Hb\\H\\Hc");
  assert.equal(buildStatusUpdate("ORG-#7"), "IOOrder:UpdateStatusFromOrganic:#ORG-\\H7#");
});

await test("Georgia time: UTC+4, no offset, same value in both dates", () => {
  assert.equal(georgiaLocalTime("2026-12-02T22:30:15Z"), "2026-12-03T02:30:15");
  assert.equal(georgiaLocalTime("2026-12-02T17:45:00+04:00"), "2026-12-02T17:45:00");
  assert.match(georgiaLocalTime(undefined), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
});

await test("phone: digits only, +995 / 995 removed", () => {
  assert.equal(rrmPhone("+995 555-12-34-56"), "555123456");
  assert.equal(rrmPhone("995555123456"), "555123456");
  assert.equal(rrmPhone("555 12 34 56"), "555123456");
  assert.equal(rrmPhone(""), "");
});

await test("name: split at the first space; one word -> empty last name", () => {
  assert.deepEqual(splitName("ნინო ბერიძე"), { firstName: "ნინო", lastName: "ბერიძე" });
  assert.deepEqual(splitName("ანა მარია  ბერიძე"), { firstName: "ანა", lastName: "მარია ბერიძე" });
  assert.deepEqual(splitName("ნინო"), { firstName: "ნინო", lastName: "" });
  const order = structuredClone(baseOrder);
  order.shipping_address.last_name = "";
  assert.equal(buildTakeOrder(order, opts()).payload.order.lastName, "");
  order.shipping_address.last_name = "-"; // one-word name: the server puts "-" on the Shopify address
  assert.deepEqual([buildTakeOrder(order, opts()).payload.order.firstName, buildTakeOrder(order, opts()).payload.order.lastName], ["ნინო", ""]);
});

await test("city argument: exactly tbilisi, otherwise Latin letters", () => {
  assert.equal(rrmCity("ქ. თბილისი", { isTbilisi, toLatin }), "tbilisi");
  assert.equal(rrmCity("Tbilisi", { isTbilisi, toLatin }), "tbilisi");
  assert.equal(rrmCity("ბათუმი", { isTbilisi, toLatin }), "batumi");
  assert.equal(rrmCity("ქ. ქუთაისი", { isTbilisi, toLatin }), "kutaisi");
  assert.equal(rrmCity("", { isTbilisi, toLatin }), "region");
  const order = structuredClone(baseOrder);
  order.shipping_address.city = "ბათუმი";
  const built = buildTakeOrder(order, opts());
  assert.ok(built.body.endsWith("##batumi#"));
  assert.equal(built.payload.order.city, "ბათუმი"); // as the customer saw it
});

await test("money: total with delivery, whole-GEL delivery, unit price after discount", () => {
  const order = structuredClone(baseOrder);
  order.current_total_price = "206.98";
  order.total_shipping_price_set.shop_money.amount = "9.00";
  order.line_items = [
    { variant_id: 100, quantity: 2, price: "57.00", discount_allocations: [{ amount: "11.40" }] },
    { variant_id: 200, quantity: 1, price: "69.99", discount_allocations: [] },
  ];
  const { payload } = buildTakeOrder(order, opts());
  assert.equal(payload.order.total, 206.98);
  assert.equal(payload.order.deliveryPrice, 9);
  assert.deepEqual(payload.items, [
    { productKey: "garcinia-60", qty: 2, orderPrice: 51.3 },
    { productKey: "collagen-90", qty: 1, orderPrice: 69.99 },
  ]);
});

await test("a pack sold as several units of one key: qty multiplied, unit price divided", () => {
  const order = structuredClone(baseOrder);
  order.line_items = [{ variant_id: 300, quantity: 2, price: "139.00", discount_allocations: [] }];
  assert.deepEqual(buildTakeOrder(order, opts()).payload.items, [{ productKey: "garcinia-60", qty: 6, orderPrice: 46.33 }]);
});

await test("a product without an RRM key stops the whole invoice", () => {
  const order = structuredClone(baseOrder);
  order.line_items.push({ variant_id: 400, quantity: 1, price: "10", name: "New product" });
  order.line_items.push({ variant_id: 999, quantity: 1, price: "10", name: "Unknown" });
  const built = buildTakeOrder(order, opts());
  assert.equal(built.ok, false);
  assert.deepEqual(built.missing, ["400 (New product)", "999 (Unknown)"]);
  assert.equal(buildTakeOrder({ ...baseOrder, line_items: [] }, opts()).ok, false);
});

await test("a variant not in the table: Shopify product id as the key, bottles from the package name", () => {
  const order = structuredClone(baseOrder);
  order.line_items = [
    { variant_id: 777, product_id: 9162192683126, variant_title: "3 ფლაკონი · 60 დღე", quantity: 1, price: "164.00" },
    { variant_id: 778, product_id: 9087668682870, variant_title: "Default Title", quantity: 2, price: "75.00" },
  ];
  const built = buildTakeOrder(order, opts());
  assert.equal(built.ok, true);
  assert.deepEqual(built.payload.items, [
    { productKey: "9162192683126", qty: 3, orderPrice: 54.67 },
    { productKey: "9087668682870", qty: 2, orderPrice: 75 },
  ]);
  assert.equal(packageUnits("6 ფლაკონი · 6-თვიანი კურსი"), 6);
  assert.equal(packageUnits("2 bottles"), 2);
  assert.equal(packageUnits(""), 1);
});

await test("technical order email is not sent; webhook shape without shipping set works", () => {
  const order = structuredClone(baseOrder);
  order.email = "555123456@orders.organical.ge";
  delete order.total_shipping_price_set;
  order.shipping_lines = [{ price: "9.00" }];
  delete order.current_total_price;
  order.total_price = "100.00";
  const { payload } = buildTakeOrder(order, opts());
  assert.equal(payload.order.email, "");
  assert.equal(payload.order.deliveryPrice, 9);
  assert.equal(payload.order.total, 100);
});

await test("answers: #12345# is an invoice number, anything else is not", () => {
  assert.equal(invoiceNumber("#12345#"), "12345");
  assert.equal(invoiceNumber(" #7#\n"), "7");
  assert.equal(invoiceNumber("error:bad"), "");
  assert.equal(invoiceNumber("#0#x"), "");
});

// ---- send rules ----
const answers = (list) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init);
    const next = list[Math.min(calls.length - 1, list.length - 1)];
    if (next instanceof Error) throw next;
    return new Response(next[1], { status: next[0] });
  };
  return { calls, fetchImpl };
};
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
const reset = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
const send = (fetchImpl, extra = {}) =>
  sendRrm({ url: "https://rrm.test/process", body: "B", fetchImpl, isGood: (a) => Boolean(invoiceNumber(a)), retryMs: 1, ...extra });

await test("send: plain text POST, success on the first answer", async () => {
  const { calls, fetchImpl } = answers([[200, "#12345#"]]);
  const result = await send(fetchImpl);
  assert.equal(result.status, "ok");
  assert.equal(result.answer, "#12345#");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers["Content-Type"], "text/plain; charset=utf-8");
  assert.equal(calls[0].body, "B");
});

await test("send: connection refused / 5xx / error: are repeated, at most 3 times", async () => {
  let t = answers([refused(), [502, "bad gateway"], [200, "#9#"]]);
  assert.equal((await send(t.fetchImpl)).status, "ok");
  assert.equal(t.calls.length, 3);

  t = answers([[200, "error:db"]]);
  const result = await send(t.fetchImpl);
  assert.equal(result.status, "failed");
  assert.equal(result.answer, "error:db");
  assert.equal(t.calls.length, 3);
});

await test("send: a timeout or a dropped connection is never repeated (RRM may have the invoice)", async () => {
  let t = answers([reset()]);
  assert.equal((await send(t.fetchImpl)).status, "unknown");
  assert.equal(t.calls.length, 1);

  const slow = { calls: 0 };
  const fetchImpl = (url, init) =>
    new Promise((resolve, reject) => {
      slow.calls++;
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  const result = await send(fetchImpl, { timeoutMs: 30 });
  assert.equal(result.status, "unknown");
  assert.equal(slow.calls, 1);
});

await test("send: a 4xx or an answer we do not understand is not repeated", async () => {
  let t = answers([[400, "bad"]]);
  assert.equal((await send(t.fetchImpl)).status, "failed");
  assert.equal(t.calls.length, 1);
  t = answers([[200, "OK"]]);
  assert.equal((await send(t.fetchImpl)).status, "failed");
  assert.equal(t.calls.length, 1);
});

await test("the product table in the repo is valid JSON with every live variant listed", async () => {
  const fs = await import("node:fs");
  const file = JSON.parse(fs.readFileSync(new URL("../rrm-products.json", import.meta.url), "utf8"));
  assert.equal(Object.keys(file.variants).length, 28);
  for (const [id, entry] of Object.entries(file.variants)) {
    assert.match(id, /^\d+$/);
    assert.ok(Number.isInteger(entry.units) && entry.units >= 1, id);
    assert.match(entry.key, /^\d{10,}$/, id); // the Shopify product id
    assert.equal(entry.units, entry.bottles, id);
  }
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
