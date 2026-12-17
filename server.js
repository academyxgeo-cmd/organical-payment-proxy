import express from "express";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import {
  renderCheckoutPage,
  renderConfirmAmountPage,
  renderPaymentSuccess,
  renderPaymentFailed,
  renderErrorPage,
} from "./pages.js";
import {
  PAYMENT_CARD,
  PAYMENT_CASH,
  buildTakeOrder,
  buildStatusUpdate,
  invoiceNumber,
  readProductMap,
  rrmPhone,
  sendRrm,
} from "./rrm-invoice.js";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3000;

// Render sets RENDER=true and needs 0.0.0.0. On our own server the app sits
// behind nginx, so it listens only on localhost.
const IS_RENDER = Boolean(process.env.RENDER);
const HOST = process.env.HOST || (IS_RENDER ? "0.0.0.0" : "127.0.0.1");

// Which proxies may set X-Forwarded-For. "loopback" = only nginx on the same box,
// so req.ip is the real client and a client-sent X-Forwarded-For is ignored.
app.set("trust proxy", process.env.TRUST_PROXY || (IS_RENDER ? true : "loopback"));

// rawBody: Shopify signs the exact bytes of a webhook (see /api/shopify/orders-create).
app.use(
  express.json({
    limit: "1mb",
    verify: (req, res, buf) => {
      if (req.originalUrl.startsWith("/api/shopify/")) req.rawBody = Buffer.from(buf);
    },
  })
);
// Font and logo for the customer pages (copied from the storefront theme).
app.use(
  "/assets",
  express.static(path.join(APP_DIR, "public"), { maxAge: "30d", fallthrough: false })
);
app.use(express.urlencoded({ extended: true }));

// Store this bridge serves. Change via env to reuse the app for another shop.
const STORE_NAME = process.env.STORE_NAME || "Organical";
const STORE_DOMAIN = (process.env.STORE_DOMAIN || "organical.ge").toLowerCase();
const STORE_URL = `https://${STORE_DOMAIN}`;
// Look of the customer pages (see pages.js). STORE_LOGO_URL="" shows the name as text.
const STORE_PAGE = {
  name: STORE_NAME,
  domain: STORE_DOMAIN,
  url: STORE_URL,
  logoUrl: process.env.STORE_LOGO_URL ?? "/assets/organical-logo.png",
  phone: process.env.STORE_PHONE ?? "+995 596 023 023",
};
// event_id prefix the storefront theme uses for Meta Purchase events.
const META_EVENT_ID_PREFIX =
  process.env.META_EVENT_ID_PREFIX || `${STORE_DOMAIN.split(".")[0]}_purchase_`;

// Allow the store's product pages to send server-side Meta Purchase events.
const STORE_ALLOWED_ORIGINS = new Set([STORE_URL, `https://www.${STORE_DOMAIN}`]);

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && STORE_ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }

  if (req.method === "OPTIONS") {
    if (origin && !STORE_ALLOWED_ORIGINS.has(origin)) {
      return res.sendStatus(403);
    }
    return res.sendStatus(204);
  }

  next();
});

// /test-* endpoints create real BOG orders and expose config, so they are
// hidden (404) unless TEST_ENDPOINTS_TOKEN is set AND the request carries it
// as ?token=... or an X-Test-Token header.
function hasValidTestToken(req) {
  const expected = process.env.TEST_ENDPOINTS_TOKEN || "";
  if (expected.length < 16) return false;

  const given = String(req.query.token || req.headers["x-test-token"] || "");
  const a = Buffer.from(given);
  const b = Buffer.from(expected);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.use((req, res, next) => {
  if (req.path.startsWith("/test-") && !hasValidTestToken(req)) {
    return res.sendStatus(404);
  }
  next();
});

const BOG_AUTH_URL =
  "https://oauth2.bog.ge/auth/realms/bog/protocol/openid-connect/token";

const BOG_CREATE_ORDER_URL =
  "https://api.bog.ge/payments/v1/ecommerce/orders";

const BOG_RECEIPT_URL = "https://api.bog.ge/payments/v1/receipt";

function requiredEnv(name) {
  if (!process.env[name]) {
    throw new Error(`Missing environment variable: ${name}`);
  }

  return process.env[name];
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function normalizeGeorgianPhone(phone = "") {
  const cleaned = String(phone).replace(/[^\d+]/g, "");

  if (cleaned.startsWith("+")) return cleaned;
  if (cleaned.startsWith("995")) return `+${cleaned}`;
  if (cleaned.startsWith("5") && cleaned.length === 9) return `+995${cleaned}`;

  return cleaned;
}


// -----------------------------
// ORDER INPUT: cart lines + delivery fee
// -----------------------------

// Delivery fee in GEL, by city. Keep equal to the storefront theme settings
// (Theme settings -> "Organical · გადახდა"), otherwise the buyer is asked to
// confirm the amount on an extra page (see the client_total check in POST /checkout).
function envMoney(name, fallback) {
  const raw = process.env[name];
  const value = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

const SHIPPING_TBILISI = envMoney("SHIPPING_TBILISI", 7);
const SHIPPING_OTHER = envMoney("SHIPPING_OTHER", 9);
const STORE_SHIPPING = { tbilisi: SHIPPING_TBILISI, other: SHIPPING_OTHER };

// The same test runs in the browser on the checkout page (pages.js) - keep them equal.
// Accepts an optional "city" prefix as people write it: "ქ. თბილისი", "ქალაქი თბილისი",
// "q. Tbilisi", "г. Тбилиси", "city of Tbilisi".
const TBILISI_RE =
  /^(?:(?:ქ|q|г)(?:\.\s*|\s+)|(?:ქალაქი|город|city(?:\s+of)?)\s+)?(?:თბილის|tbilis|тбилис|tiflis)/;

function isTbilisi(city = "") {
  return TBILISI_RE.test(String(city).trim().toLowerCase());
}

function shippingFor(city) {
  const tbilisi = isTbilisi(city);

  return {
    zone: tbilisi ? "tbilisi" : "region",
    price: tbilisi ? SHIPPING_TBILISI : SHIPPING_OTHER,
    title: tbilisi ? "მიწოდება — თბილისი" : "მიწოდება — რეგიონი",
  };
}

const MAX_ORDER_LINES = 20;
const MAX_LINE_QUANTITY = 99;

// What is being bought. Two accepted shapes:
//   items=<variant_id>:<qty>,<variant_id>:<qty>   (whole cart, sent by the storefront)
//   variant_id=<id>&quantity=<n>                   (one product, old links)
// Only ids and quantities are read. Prices always come from Shopify.
// Returns [] when anything is malformed, so a bad request never becomes a partial order.
function parseItems(source = {}) {
  const lines = new Map();

  const add = (id, quantity) => {
    const variantId = String(id ?? "").trim();
    if (!/^\d{1,20}$/.test(variantId)) return false;

    const clean = Math.min(MAX_LINE_QUANTITY, Math.max(1, Math.floor(Number(quantity) || 1)));
    lines.set(variantId, Math.min(MAX_LINE_QUANTITY, (lines.get(variantId) || 0) + clean));
    return true;
  };

  const raw = String(source.items ?? "").trim();

  if (raw) {
    for (const part of raw.split(",")) {
      if (!part.trim()) continue;
      // exactly "<digits>:<digits>" (or just "<digits>" = 1 piece); anything else spoils the request
      const match = part.trim().match(/^(\d{1,20})(?::(\d{1,3}))?$/);
      if (!match || !add(match[1], match[2] ?? 1)) return [];
    }
  } else if (source.variant_id) {
    if (!add(source.variant_id, source.quantity)) return [];
  }

  if (lines.size > MAX_ORDER_LINES) return [];

  return [...lines].map(([variantId, quantity]) => ({ variantId, quantity }));
}

function cleanText(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

// Signs "<order id>:<source>" for the amount-confirmation page, so only a buyer who was
// shown that page can start the payment for that pending order.
function signOrder(orderId, source) {
  return crypto
    .createHmac("sha256", requiredEnv("BOG_CLIENT_SECRET"))
    .update(`pay:${orderId}:${source}`)
    .digest("hex");
}

function validOrderSignature(orderId, source, signature) {
  const expected = Buffer.from(signOrder(orderId, source));
  const given = Buffer.from(String(signature || ""));

  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// Browser details of the buyer, kept in memory until the bank confirms the payment
// (better Meta matching). Lost on restart - the Purchase event is still sent without them.
const orderClientInfo = new Map();

function rememberClientInfo(orderId, info) {
  const now = Date.now();
  for (const [id, saved] of orderClientInfo) {
    if (now - saved.time > 3 * 60 * 60 * 1000) orderClientInfo.delete(id);
  }
  orderClientInfo.set(String(orderId), { ...info, time: now });
}


// -----------------------------
// META CONVERSIONS API
// -----------------------------

function sha256(value = "") {
  const normalized = String(value).trim();

  if (!normalized) return null;

  return crypto
    .createHash("sha256")
    .update(normalized)
    .digest("hex");
}

function normalizeMetaEmail(email = "") {
  return String(email).trim().toLowerCase();
}

function normalizeMetaPhone(phone = "") {
  return normalizeGeorgianPhone(phone).replace(/\D/g, "");
}

// Meta wants names and cities lowercase, without spaces or punctuation.
function normalizeMetaName(value = "") {
  return String(value)
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .slice(0, 100);
}

const GEORGIAN_TO_LATIN = {
  ა: "a", ბ: "b", გ: "g", დ: "d", ე: "e", ვ: "v", ზ: "z", თ: "t", ი: "i", კ: "k", ლ: "l",
  მ: "m", ნ: "n", ო: "o", პ: "p", ჟ: "zh", რ: "r", ს: "s", ტ: "t", უ: "u", ფ: "p", ქ: "k",
  ღ: "gh", ყ: "q", შ: "sh", ჩ: "ch", ც: "ts", ძ: "dz", წ: "ts", ჭ: "ch", ხ: "kh", ჯ: "j", ჰ: "h",
};

function georgianToLatin(text = "") {
  return String(text).replace(/[ა-ჰ]/g, (letter) => GEORGIAN_TO_LATIN[letter] || "");
}

// A Georgian name or city can be stored at Meta in Georgian or in Latin letters,
// so both spellings are sent (Meta accepts several hashes per field).
function metaNameHashes(value = "") {
  const name = normalizeMetaName(value);
  if (!name) return [];

  return [...new Set([name, georgianToLatin(name)])].filter(Boolean).map((text) => sha256(text));
}

// "ქ. ბათუმი" -> "ბათუმი". "სხვა ქალაქი / სოფელი" is not a city name and is left out.
function metaCityHashes(city = "") {
  const text = String(city).normalize("NFC").trim();
  if (!text || /სხვა|სოფელი/.test(text)) return [];

  return metaNameHashes(text.replace(/^(ქალაქი|ქ)[.\s]+/, ""));
}

// _fbp / _fbc are set for the whole organical.ge site, so the browser also sends them to
// this server. Used when the storefront form did not pass them.
function cookieValue(req, name) {
  const header = String(req.headers.cookie || "");
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim()).slice(0, 255);
      } catch (error) {
        return "";
      }
    }
  }
  return "";
}

// Meta click / browser ids have a fixed shape. Anything else is dropped instead of being sent.
function cleanFbId(value = "") {
  const text = String(value || "").trim();
  return /^fb\.\d\.\d+\.[^\s<>"'\\]{1,470}$/.test(text) ? text : "";
}

const META_EVENT_NAMES = new Set(["Purchase", "InitiateCheckout"]);

async function sendMetaEvent({
  eventName = "Purchase",
  shopifyOrderId = "",
  eventId = "",
  value,
  currency = "GEL",
  email = "",
  phone = "",
  paymentMethod = "bog",
  contentName = "",
  contentIds = [],
  contents = [],
  eventSourceUrl = STORE_URL,
  fbp = "",
  fbc = "",
  firstName = "",
  lastName = "",
  city = "",
  externalId = "",
  clientIpAddress = "",
  clientUserAgent = "",
  testMode = false,
}) {
  if (!META_EVENT_NAMES.has(eventName)) {
    throw new Error(`Unsupported Meta event: ${eventName}`);
  }

  const isPurchase = eventName === "Purchase";
  const pixelId = requiredEnv("META_PIXEL_ID");
  const accessToken = requiredEnv("META_ACCESS_TOKEN");
  const graphVersion = process.env.META_GRAPH_VERSION || "v26.0";

  const normalizedEmail = normalizeMetaEmail(email);
  const normalizedPhone = normalizeMetaPhone(phone);

  const userData = {};

  if (normalizedEmail) {
    userData.em = [sha256(normalizedEmail)];
  }

  if (normalizedPhone) {
    userData.ph = [sha256(normalizedPhone)];
  }

  const cleanFbp = cleanFbId(fbp);
  const cleanFbc = cleanFbId(fbc);
  if (cleanFbp) userData.fbp = cleanFbp;
  if (cleanFbc) userData.fbc = cleanFbc;

  // More ways for Meta to find the buyer (all hashed): name, city, country, own visitor id.
  const firstNameHashes = metaNameHashes(firstName);
  const lastNameHashes = metaNameHashes(lastName);
  const cityHashes = metaCityHashes(city);
  if (firstNameHashes.length) userData.fn = firstNameHashes;
  if (lastNameHashes.length) userData.ln = lastNameHashes;
  if (cityHashes.length) userData.ct = cityHashes;
  // The shop sells in Georgia only.
  if (isPurchase) userData.country = [sha256("ge")];

  const externalIds = [
    String(externalId || "").trim().slice(0, 200),
    // The phone is the one id a returning buyer keeps on every device.
    isPurchase && normalizedPhone ? `ph_${normalizedPhone}` : "",
  ].filter(Boolean);
  if (externalIds.length) userData.external_id = externalIds.map((id) => sha256(id));

  if (clientIpAddress) userData.client_ip_address = String(clientIpAddress).slice(0, 100);
  if (clientUserAgent) userData.client_user_agent = String(clientUserAgent).slice(0, 1000);

  // Money is always sent as a plain number with 2 decimals and a 3-letter currency code.
  const cleanValue = Math.round(Number(value) * 100) / 100;
  const hasValue = Number.isFinite(cleanValue) && cleanValue > 0;
  if (isPurchase && !hasValue) {
    throw new Error(`Invalid Meta Purchase value: ${value}`);
  }

  const cleanCurrency = /^[A-Za-z]{3}$/.test(String(currency)) ? String(currency).toUpperCase() : "GEL";

  const finalEventId =
    eventId ||
    (shopifyOrderId ? `purchase_${shopifyOrderId}` : `purchase_${crypto.randomUUID()}`);

  const customData = {};

  if (hasValue) {
    customData.currency = cleanCurrency;
    customData.value = cleanValue;
  }

  if (isPurchase) {
    customData.payment_method = paymentMethod;
  }

  if (shopifyOrderId) {
    customData.order_id = String(shopifyOrderId);
  }

  if (contentName) {
    customData.content_name = String(contentName).slice(0, 500);
  }

  if (Array.isArray(contentIds) && contentIds.length) {
    customData.content_ids = contentIds
      .slice(0, 20)
      .map((id) => String(id).slice(0, 128));
    customData.content_type = "product";
  }

  if (Array.isArray(contents) && contents.length) {
    customData.contents = contents
      .slice(0, 20)
      .filter((item) => item && String(item.id || "").trim())
      .map((item) => {
        const line = {
          id: String(item.id).slice(0, 128),
          quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
        };
        const price = Math.round(Number(item.item_price) * 100) / 100;
        // A price of 0 is "unknown", not "free": leave it out instead of sending a wrong number.
        if (Number.isFinite(price) && price > 0) line.item_price = price;
        return line;
      });

    if (customData.contents.length) {
      customData.num_items = customData.contents.reduce((sum, line) => sum + line.quantity, 0);
      customData.content_type = "product";
    } else {
      delete customData.contents;
    }
  }

  const payload = {
    data: [
      {
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: finalEventId,
        action_source: "website",
        event_source_url: eventSourceUrl,
        user_data: userData,
        custom_data: customData,
      },
    ],
  };

  // test_event_code is attached ONLY to events explicitly marked as tests
  // (/test-meta-purchase, or a product page opened with ?meta_test=1).
  // Real customer events always go to the live dataset, even if
  // META_TEST_EVENT_CODE stays configured on the server.
  if (testMode && process.env.META_TEST_EVENT_CODE) {
    payload.test_event_code = process.env.META_TEST_EVENT_CODE;
  }

  const response = await fetch(
    `https://graph.facebook.com/${graphVersion}/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );

  const responseText = await response.text();

  if (!response.ok) {
    throw new Error(`Meta CAPI failed: ${responseText}`);
  }

  // Which matching fields went out (names only, never the values).
  console.log(
    `META ${eventName.toUpperCase()} SENT | event_id=${finalEventId} | ${hasValue ? cleanValue : "-"} ${cleanCurrency} | ${isPurchase ? paymentMethod : "-"} | keys=${Object.keys(userData).join(",")} | ${payload.test_event_code ? "TEST EVENTS ONLY" : "LIVE"}`
  );
  console.log("META CAPI RESPONSE:", responseText);

  return JSON.parse(responseText);
}

function sendMetaPurchase(details) {
  return sendMetaEvent({ ...details, eventName: "Purchase" });
}

async function getBogToken() {
  const clientId = requiredEnv("BOG_CLIENT_ID");
  const clientSecret = requiredEnv("BOG_CLIENT_SECRET");
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const response = await fetch(BOG_AUTH_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "client_credentials" }),
  });

  const text = await response.text();

  if (!response.ok) throw new Error(`BOG auth failed: ${text}`);

  return JSON.parse(text);
}

// Fetch the authoritative payment status straight from BOG.
// The callback body itself is never trusted: anyone can POST to the callback URL.
async function getBogPaymentDetails(bogOrderId) {
  const tokenData = await getBogToken();

  const response = await fetch(
    `${BOG_RECEIPT_URL}/${encodeURIComponent(bogOrderId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: "application/json",
      },
    }
  );

  const text = await response.text();

  if (!response.ok) throw new Error(`BOG receipt failed (${response.status}): ${text}`);

  return JSON.parse(text);
}

async function getShopifyToken() {
  const shop = requiredEnv("SHOPIFY_SHOP");
  const clientId = requiredEnv("SHOPIFY_CLIENT_ID");
  const clientSecret = requiredEnv("SHOPIFY_CLIENT_SECRET");

  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });

  const text = await response.text();

  if (!response.ok) throw new Error(`Shopify token failed: ${text}`);

  return JSON.parse(text).access_token;
}

async function shopifyGraphQL(query, variables = {}) {
  const shop = requiredEnv("SHOPIFY_SHOP");
  const token = await getShopifyToken();

  const response = await fetch(`https://${shop}/admin/api/2026-04/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": token,
    },
    body: JSON.stringify({ query, variables }),
  });

  const json = await response.json();

  if (!response.ok || json.errors) {
    throw new Error(`Shopify GraphQL failed: ${JSON.stringify(json)}`);
  }

  return json.data;
}

async function getShopifyOrder(orderId) {
  const gid = `gid://shopify/Order/${orderId}`;

  const query = `
    query GetOrder($id: ID!) {
      node(id: $id) {
        ... on Order {
          id
          name
          email
          phone
          shippingAddress {
            phone
          }
          displayFinancialStatus
          totalOutstandingSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          currentTotalPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
        }
      }
    }
  `;

  const data = await shopifyGraphQL(query, { id: gid });

  if (!data.node) throw new Error("Shopify order not found");

  return data.node;
}

// Nice-to-have order details: what was bought and the values saved at checkout. Used for the
// amount-confirmation page and for Meta. NOT part of the payment path: getShopifyOrder() above keeps
// exactly the fields that are known to work with this app's access (orders only, no read_products),
// and anything that fails here returns {} instead of stopping a payment.
// Do not ask for lineItems.variant / product here - that needs the read_products scope.
async function getShopifyOrderExtras(orderId) {
  const query = `
    query GetOrderExtras($id: ID!) {
      node(id: $id) {
        ... on Order {
          customAttributes {
            key
            value
          }
          totalShippingPriceSet {
            shopMoney {
              amount
            }
          }
          lineItems(first: 50) {
            nodes {
              title
              quantity
              originalUnitPriceSet {
                shopMoney {
                  amount
                }
              }
            }
          }
        }
      }
    }
  `;

  try {
    const data = await shopifyGraphQL(query, { id: `gid://shopify/Order/${orderId}` });

    return data.node || {};
  } catch (error) {
    console.error("Order extras unavailable (payment continues):", error.message);
    return {};
  }
}

async function markShopifyOrderAsPaid(shopifyOrderGid) {
  const mutation = `
    mutation orderMarkAsPaid($input: OrderMarkAsPaidInput!) {
      orderMarkAsPaid(input: $input) {
        userErrors {
          field
          message
        }
        order {
          id
          name
          displayFinancialStatus
        }
      }
    }
  `;

  const data = await shopifyGraphQL(mutation, {
    input: { id: shopifyOrderGid },
  });

  const errors = data.orderMarkAsPaid?.userErrors || [];

  if (errors.length) {
    throw new Error(`Shopify mark paid failed: ${JSON.stringify(errors)}`);
  }

  return data.orderMarkAsPaid.order;
}

// Amount still to be paid for an order (GEL), as Shopify reports it.
// Buyer name and city for Meta matching, used when the server was restarted between the checkout
// and the bank's answer (the copy in memory is gone). Optional like the extras above.
async function getShopifyOrderPerson(orderId) {
  const query = `
    query GetOrderPerson($id: ID!) {
      node(id: $id) {
        ... on Order {
          shippingAddress {
            firstName
            lastName
            city
            address1
          }
        }
      }
    }
  `;

  try {
    const data = await shopifyGraphQL(query, { id: `gid://shopify/Order/${orderId}` });
    const address = data.node?.shippingAddress || {};

    return {
      firstName: address.firstName || "",
      lastName: address.lastName || "",
      city: address.city || "",
      address1: address.address1 || "",
    };
  } catch (error) {
    console.error("Order buyer details unavailable (Meta event still sent):", error.message);
    return {};
  }
}

// Order lines as the CRM operator needs them: "product - package" x quantity. A query of its own,
// so that if Shopify ever refuses a field here, only this text is lost (never the payment or Meta).
async function getShopifyOrderLineNames(orderId) {
  const query = `
    query GetOrderLineNames($id: ID!) {
      node(id: $id) {
        ... on Order {
          lineItems(first: 50) {
            nodes {
              name
              quantity
              originalUnitPriceSet {
                shopMoney {
                  amount
                }
              }
            }
          }
        }
      }
    }
  `;

  try {
    const data = await shopifyGraphQL(query, { id: `gid://shopify/Order/${orderId}` });

    return (data.node?.lineItems?.nodes || []).map((line) => ({
      title: line.name || "",
      quantity: Number(line.quantity || 1),
      price: Number(line.originalUnitPriceSet?.shopMoney?.amount || 0),
    }));
  } catch (error) {
    console.error("Order line names unavailable (CRM lead uses the plain titles):", error.message);
    return null;
  }
}


// -----------------------------
// RRM (CRM): a card order that the bank confirmed is sent as a lead
// -----------------------------
// Courier orders reach RRM from the storefront theme (snippets/rrm-contact-forwarder.liquid). Card orders never
// pass a storefront form, so this server sends them itself, in the same shape and with the same field names.
// RRM keeps one lead per "id" and answers "#1#" for a new one, "#0#" for one it already has.
const RRM_SOURCE_ID = String(
  process.env.RRM_SOURCE_ID ?? (STORE_DOMAIN === "organical.ge" ? "17" : "")
).trim();
const RRM_API_BASE = (process.env.RRM_API_BASE || "https://vitvli.com/api/shopify").replace(/\/+$/, "");
const RRM_RETRY_MS = Number(process.env.RRM_RETRY_MS || 3000);

function gelText(amount) {
  return `${(Math.round(Number(amount || 0) * 100) / 100).toFixed(2)} ₾`;
}

// Bought items [{ variantId, quantity }] -> [{ name, handle, key, bottles, variant }] from rrm-products.json (the same
// table the invoice uses). name: the one product name used in RRM's inventory and on every site (rrm-products.json
// "names", by handle, 2026-12-17: "რეპროველი", not "ReproWell"); otherwise the title before " — ". variant: the
// package, the title after " — " ("1 ფლაკონი · 30 დღე"). Unknown variants are left out.
function rrmBoughtProducts(items) {
  let variants = {};
  let names = {};
  try {
    const table = JSON.parse(fs.readFileSync(RRM_PRODUCTS_FILE, "utf8"));
    variants = table.variants || {};
    names = table.names || {};
  } catch {
    return [];
  }
  const out = [];
  for (const item of items || []) {
    const entry = variants[String(item.variantId)];
    if (!entry) continue;
    const quantity = Math.max(1, Math.floor(Number(item.quantity) || 1));
    const [titleName, ...rest] = String(entry.title || entry.handle || "").split(" — ");
    const name = String(names[entry.handle] || titleName || "").trim();
    const perItem = Math.max(1, Math.floor(Number(entry.bottles ?? entry.units ?? 1)) || 1);
    out.push({
      name,
      variant: rest.join(" — ").trim(),
      handle: String(entry.handle || ""),
      key: String(entry.key || ""),
      variantId: String(item.variantId),
      packages: quantity,
      bottles: perItem * quantity,
    });
  }
  return out;
}

function buildRrmOrderLead({
  orderId,
  orderName = "",
  firstName = "",
  lastName = "",
  phone = "",
  email = "",
  city = "",
  address1 = "",
  lines = [],
  shippingAmount = 0,
  total = 0,
  source = "",
  pageUrl = "",
  items = [],
  prices = {},
  payment = "online payment",
}) {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  // Product and quantity for RRM (v1.2.6, same as the theme's og-rrm-product for courier leads): RRM gives a lead
  // its product by the lead's FORM, so the form name is per product ("organical-<handle>" of the first product,
  // RRM -> Forms -> assign product once), and the comment says what was bought.
  const bought = rrmBoughtProducts(items);
  const boughtText = bought.length
    ? bought.map((p) => `${p.name} — ${p.bottles} ფლაკონი`).join(" | ")
    : lines.map((line) => `${line.title} × ${line.quantity}`).join(" | ");
  // One name per product, the same as RRM's inventory and the brand sites (2026-12-17); the package goes apart.
  const boughtNames = [...new Set(bought.map((p) => p.name))].join(" | ");
  const boughtPackages = bought
    .filter((p) => p.variant)
    .map((p) => `${p.name}: ${p.variant}${p.packages > 1 ? ` × ${p.packages}` : ""}`)
    .join(" | ");
  const sourceText =
    source === "cart" ? "კალათა" : source === "buy_now" ? "პროდუქტის გვერდი" : "გადახდის გვერდი";

  // Same keys as the storefront's cart form, so both kinds of order look alike in RRM.
  const fields = [
    ["შეკვეთის ნომერი", orderName],
    [
      "შეკვეთა",
      lines
        .map((line) => `${line.title} × ${line.quantity} — ${gelText(line.price * line.quantity)}`)
        .join(" | "),
    ],
    ["ჯამი", lines.length ? gelText(subtotal) : ""],
    // RRM reads the payment type from "payment": "online payment" (paid card) / "cash" (everything unpaid).
    ["payment", payment],
    ["წყარო", sourceText],
    ["ქალაქი", city],
    ["მისამართი", address1],
    ["მიწოდება", gelText(shippingAmount)],
    ["სულ მიწოდებით", gelText(total)],
    ["product", boughtNames],
    ["package", boughtPackages],
    ["quantity", bought.length ? String(bought.reduce((sum, p) => sum + p.bottles, 0)) : ""],
    ["productKey", bought[0]?.key || ""],
    ["page", pageUrl || STORE_URL],
  ]
    .filter(([, value]) => String(value || "").trim())
    .map(([key, value]) => ({ key, value: String(value).slice(0, 1000) }));

  // Full order data at the top level (v1.2.8, same names as the theme's courier leads), asked by the RRM developer.
  const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  const leadItems = bought.map((p) => {
    const unitPrice = prices[p.variantId] == null ? null : r2(prices[p.variantId]);
    return {
      productKey: p.key,
      productId: p.key,
      variantId: p.variantId,
      handle: p.handle,
      name: p.name,
      // "package", not "variant": RRM glues a line's name and variant into one product name (2026-12-17)
      package: p.variant,
      packages: p.packages,
      bottles: p.bottles,
      unitPrice,
      lineTotal: unitPrice == null ? null : r2(unitPrice * p.packages),
    };
  });

  return {
    sourceId: Number(RRM_SOURCE_ID) || RRM_SOURCE_ID,
    // Always the same for one order: a repeated bank callback can never create a second lead.
    id: crypto.createHash("md5").update(`${STORE_DOMAIN}:order:${orderId}`).digest("hex"),
    formName: bought[0]?.handle ? `organical-${bought[0].handle}` : payment === "cash" ? "cash-order" : "card-payment",
    createdAt: new Date().toISOString(),
    firstName: [firstName, lastName].filter(Boolean).join(" "),
    email: email || "",
    phone: phone || "",
    message: boughtText.slice(0, 1000),
    fields,
    productKey: bought[0]?.key || "",
    productName: bought[0]?.name || "",
    package: bought[0]?.variant || "",
    quantity: bought.reduce((sum, p) => sum + p.bottles, 0),
    amount: r2(total),
    subtotal: r2(subtotal),
    deliveryFee: r2(shippingAmount),
    city: city || "",
    currency: "GEL",
    items: leadItems,
  };
}

const rrmSentOrders = new Set();

// Never throws and is never waited for by the payment: a CRM that is down cannot delay or fail a paid order.
async function sendRrmOrderLead(details) {
  const orderKey = String(details.orderId);
  if (!RRM_SOURCE_ID || rrmSentOrders.has(orderKey)) return false;
  rrmSentOrders.add(orderKey);
  if (rrmSentOrders.size > 5000) rrmSentOrders.delete(rrmSentOrders.values().next().value);

  let lastError = "";

  try {
    const lead = buildRrmOrderLead(details);
    const url = `${RRM_API_BASE}/${encodeURIComponent(RRM_SOURCE_ID)}/contact`;

    for (let attempt = 1; attempt <= 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);

      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "organical-payment-proxy",
            Origin: STORE_URL,
            Referer: `${STORE_URL}/`,
          },
          body: JSON.stringify(lead),
          signal: controller.signal,
        });
        const answer = (await response.text()).slice(0, 200);

        if (response.ok) {
          console.log(`RRM LEAD SENT | ${details.orderName} | ${details.payment || "online payment"} | id=${lead.id} | answer=${answer}`);
          return true;
        }

        lastError = `HTTP ${response.status}: ${answer}`;
      } catch (error) {
        lastError = error.message;
      } finally {
        clearTimeout(timer);
      }

      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, RRM_RETRY_MS * attempt));
    }
  } catch (error) {
    lastError = error.message;
  }

  // Let a later callback for the same order try again.
  rrmSentOrders.delete(orderKey);
  console.error(`RRM LEAD FAILED (payment not affected) | ${details.orderName} | ${lastError}`);
  return false;
}

// -----------------------------
// RRM (CRM): every order is also created as an INVOICE in RRM (contract and rules: rrm-invoice.js)
// -----------------------------
// ON by default for organical.ge (production addresses below): every call creates a real invoice couriers see.
//   RRM_ORDER_URL   step 1, Order:TakeOrganicOrder          (production: https://vitvli.com/process)
//   RRM_STATUS_URL  step 2, IOOrder:UpdateStatusFromOrganic (production: https://vitvli.com/api/process)
// What is sent for one order is written on the Shopify order as tags, so nothing is sent twice,
// not even after a restart:  RRM-<invoice number>, RRM-PAID, RRM-UNKNOWN (sent, answer lost: check in RRM
// by hand, never repeated automatically), RRM-NO-KEY (a product has no RRM key: nothing sent).
// Default for organical.ge: RRM's production addresses (owner, 2026-12-02: no test address).
// RRM_ORDER_URL= (empty) switches invoices off.
const RRM_ORDER_URL = String(
  process.env.RRM_ORDER_URL ?? (STORE_DOMAIN === "organical.ge" ? "https://vitvli.com/process" : "")
).trim();
const RRM_STATUS_URL = String(
  process.env.RRM_STATUS_URL ?? (STORE_DOMAIN === "organical.ge" ? "https://vitvli.com/api/process" : "")
).trim();
const RRM_INVOICE_RETRY_MS = Number(process.env.RRM_INVOICE_RETRY_MS || 3000);
const RRM_PRODUCTS_FILE = process.env.RRM_PRODUCTS_FILE || path.join(APP_DIR, "rrm-products.json");
// Card orders (v1.2.4, owner 2026-12-07: "online payment" only for orders that were paid):
// nothing goes to RRM at checkout. A paid order goes from the bank callback (paymentMethod 0, then confirmed).
// An order still unpaid this long after checkout counts as abandoned and goes to RRM as a cash order
// (paymentMethod 1), so an operator can call the buyer at once (owner 2026-12-07: 3 minutes).
// A buyer who still pays later (the bank page lives 30 minutes) keeps that invoice: the bank callback then
// confirms it as paid (UpdateStatusFromOrganic), no second invoice.
const RRM_UNPAID_AFTER_MS = Number(process.env.RRM_UNPAID_AFTER_MIN || 3) * 60 * 1000;
// How often the server looks for such orders (0 = never; /test-rrm-unpaid runs one look by hand).
const RRM_UNPAID_SWEEP_MS = Number(process.env.RRM_UNPAID_SWEEP_MIN ?? 1) * 60 * 1000;
// Unpaid (cash) orders as RRM LEADS, not orders (v1.2.8, owner 2026-12-14: "create organic order must not be made"
// for cash orders, RRM must see them as leads). Off by default: no Order:TakeOrganicOrder for a courier order, an
// unpaid Shopify checkout order or an abandoned card order. Courier orders already reach RRM as a lead from the
// storefront form (full product data, theme og-rrm-product); the other two get a lead from here (payment "cash",
// tag RRM-LEAD). A paid card order gets its invoice + payment confirmation (no lead since v1.2.9, RRM_PAID_LEADS).
// RRM_CASH_INVOICES=1 brings back the old behaviour (cash invoices).
const RRM_CASH_INVOICES = /^(1|true|yes|on)$/i.test(String(process.env.RRM_CASH_INVOICES || "").trim());
// Paid orders -> RRM INVOICE only (v1.2.9, owner 2026-12-14: "abandoned checkouts only as leads, paid orders only as
// invoices"). The lead a paid card order used to get as well (v1.1.3-v1.2.8) is off by default; RRM_PAID_LEADS=1 = on.
const RRM_PAID_LEADS = /^(1|true|yes|on)$/i.test(String(process.env.RRM_PAID_LEADS || "").trim());

const ORDER_TAG_CARD = "BOG Direct Checkout";
// Courier forms on product pages and landings ask for one name field; when it is one word the Shopify address
// still gets a last name (Shopify asks for one). RRM gets "" for it (rrm-invoice.js).
const NO_LAST_NAME = "-";
const ORDER_TAG_COURIER = "Courier (cash)";

// Read on every order, so a new key in the file works without a restart.
function rrmProductMap() {
  try {
    return readProductMap(JSON.parse(fs.readFileSync(RRM_PRODUCTS_FILE, "utf8")));
  } catch (error) {
    console.error(`RRM PRODUCTS FILE UNREADABLE | ${RRM_PRODUCTS_FILE} | ${error.message}`);
    return new Map();
  }
}

// The order as Shopify's REST API (and the orders/create webhook) shows it: line_items carry variant_id
// without the read_products scope, which GraphQL would need.
async function getOrderRest(orderId) {
  const shop = requiredEnv("SHOPIFY_SHOP");
  const token = await getShopifyToken();
  const fields = [
    "id", "name", "order_number", "created_at", "tags", "email", "phone", "shipping_address",
    "billing_address", "current_total_price", "total_price", "total_shipping_price_set",
    "shipping_lines", "line_items", "financial_status", "source_name", "note_attributes",
  ].join(",");

  const response = await fetch(
    `https://${shop}/admin/api/2026-04/orders/${encodeURIComponent(orderId)}.json?fields=${fields}`,
    { headers: { "X-Shopify-Access-Token": token, Accept: "application/json" } }
  );
  const text = await response.text();

  if (!response.ok) throw new Error(`Shopify order read failed (${response.status}): ${text.slice(0, 300)}`);

  return JSON.parse(text).order;
}

function orderTagList(order) {
  return String(order?.tags || "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

async function addOrderTags(orderId, tags) {
  try {
    const data = await shopifyGraphQL(
      `mutation AddOrderTags($id: ID!, $tags: [String!]!) {
        tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
      }`,
      { id: `gid://shopify/Order/${orderId}`, tags }
    );
    const errors = data.tagsAdd?.userErrors || [];
    if (errors.length) throw new Error(JSON.stringify(errors));
  } catch (error) {
    console.error(`RRM TAG NOT SAVED | order ${orderId} | ${tags.join(",")} | ${error.message}`);
  }
}

const rrmInvoiceJobs = new Map();
const rrmStatusJobs = new Map();

// One job per order at a time: a second caller (callback twice, webhook twice) waits for the first.
function once(jobs, key, run) {
  if (jobs.has(key)) return jobs.get(key);
  const job = run().finally(() => jobs.delete(key));
  jobs.set(key, job);
  return job;
}

// Step 1. Never throws. Returns { status: "ok" | "off" | "no-key" | "failed" | "unknown", invoice, uId, paid }
function ensureRrmInvoice(orderId, paymentMethod, knownOrder = null) {
  return once(rrmInvoiceJobs, String(orderId), () => createRrmInvoice(String(orderId), paymentMethod, knownOrder));
}

async function createRrmInvoice(orderId, paymentMethod, knownOrder) {
  if (!RRM_ORDER_URL) return { status: "off" };
  let label = `order ${orderId}`;

  try {
    // Webhook data can be older than the tags written meanwhile: read the order again when possible.
    const order = await getOrderRest(orderId).catch((error) => {
      if (!knownOrder) throw error;
      console.warn(`RRM | ${label} | order re-read failed, using the webhook data | ${error.message}`);
      return knownOrder;
    });
    label = order.name || label;
    const tags = orderTagList(order);
    const paid = tags.includes("RRM-PAID");
    const existing = tags.map((tag) => tag.match(/^RRM-(\d+)$/)).find(Boolean);
    const uIdOf = () => `ORG-${order.order_number || String(order.name || "").replace(/\D/g, "")}`;

    if (existing) return { status: "ok", invoice: existing[1], uId: uIdOf(), paid };

    // A paid order is never sent as cash ("online payment" = paid).
    if (paymentMethod === PAYMENT_CASH && order.financial_status === "paid") paymentMethod = PAYMENT_CARD;

    if (tags.includes("RRM-UNKNOWN")) {
      console.warn(`RRM INVOICE SKIPPED | ${label} | an earlier send got no answer: check RRM by hand`);
      return { status: "unknown", uId: uIdOf(), paid };
    }

    const built = buildTakeOrder(order, {
      paymentMethod,
      productMap: rrmProductMap(),
      isTbilisi,
      toLatin: georgianToLatin,
    });

    if (!built.ok) {
      console.error(
        `RRM INVOICE NOT SENT | ${label} | ${built.uId} | no RRM productKey for: ${built.missing.join("; ")} | add it to rrm-products.json and enter this order in RRM by hand`
      );
      await addOrderTags(orderId, ["RRM-NO-KEY"]);
      return { status: "no-key", uId: built.uId, paid };
    }

    const result = await sendRrm({
      url: RRM_ORDER_URL,
      body: built.body,
      fetchImpl: fetch,
      isGood: (answer) => Boolean(invoiceNumber(answer)),
      retryMs: RRM_INVOICE_RETRY_MS,
    });

    if (result.status === "ok") {
      const invoice = invoiceNumber(result.answer);
      console.log(
        `RRM INVOICE CREATED | ${label} | ${built.uId} | invoice=${invoice} | payment=${paymentMethod === PAYMENT_CARD ? "card" : "cash"} | city=${built.city} | lines=${built.payload.items.length} | total=${built.payload.order.total}`
      );
      await addOrderTags(orderId, [`RRM-${invoice}`]);
      return { status: "ok", invoice, uId: built.uId, paid };
    }

    if (result.status === "unknown") {
      await addOrderTags(orderId, ["RRM-UNKNOWN"]);
      console.error(
        `RRM INVOICE UNKNOWN - check RRM by hand, not repeated | ${label} | ${built.uId} | ${result.log.join(" | ")} | body=${built.body}`
      );
      return { status: "unknown", uId: built.uId, paid };
    }

    console.error(`RRM INVOICE FAILED | ${label} | ${built.uId} | ${result.log.join(" | ")} | body=${built.body}`);
    return { status: "failed", uId: built.uId, paid };
  } catch (error) {
    console.error(`RRM INVOICE FAILED | ${label} | ${error.message}`);
    return { status: "failed" };
  }
}

// Step 2, card orders only, after the bank confirmed the payment. Never throws.
function confirmRrmPayment(orderId, knownOrder = null) {
  return once(rrmStatusJobs, String(orderId), async () => {
    if (!RRM_ORDER_URL || !RRM_STATUS_URL) return { status: "off" };

    const invoice = await ensureRrmInvoice(orderId, PAYMENT_CARD, knownOrder);
    if (invoice.paid) return { status: "ok" };

    if (invoice.status !== "ok") {
      console.error(
        `RRM PAYMENT NOT CONFIRMED | order ${orderId} | ${invoice.uId || ""} | the invoice is ${invoice.status}: mark it paid in RRM by hand`
      );
      return { status: invoice.status };
    }

    const result = await sendRrm({
      url: RRM_STATUS_URL,
      body: buildStatusUpdate(invoice.uId),
      fetchImpl: fetch,
      isGood: (answer) => answer === "#0#",
      retryMs: RRM_INVOICE_RETRY_MS,
    });

    if (result.status === "ok") {
      console.log(`RRM PAYMENT CONFIRMED | ${invoice.uId} | invoice=${invoice.invoice}`);
      await addOrderTags(orderId, ["RRM-PAID"]);
      return { status: "ok" };
    }

    console.error(
      `RRM PAYMENT NOT CONFIRMED | ${invoice.uId} | invoice=${invoice.invoice} | ${result.log.join(" | ")}${/not found/i.test(result.answer) ? " | RRM has no invoice with this uId" : ""}`
    );
    return { status: result.status };
  });
}

// An unpaid order -> one RRM lead with payment "cash" (v1.2.8, see RRM_CASH_INVOICES). Tag RRM-LEAD on the order,
// so it is sent once, even after a restart. Never throws. Returns { status: "ok" | "already" | "off" | "failed" }.
async function sendCashOrderLead(orderId, knownOrder = null) {
  if (!RRM_SOURCE_ID) return { status: "off" };
  let label = `order ${orderId}`;
  try {
    const order = await getOrderRest(orderId).catch((error) => {
      if (!knownOrder) throw error;
      return knownOrder;
    });
    label = order.name || label;
    const tags = orderTagList(order);
    if (tags.includes("RRM-LEAD") || tags.some((tag) => /^RRM-\d+$/.test(tag))) return { status: "already" };

    const address = order.shipping_address || order.billing_address || {};
    const lineItems = Array.isArray(order.line_items) ? order.line_items : [];
    const attribute = (name) =>
      String((order.note_attributes || []).find((a) => a && a.name === name)?.value || "");
    const lastName = String(address.last_name || "").trim();
    const sent = await sendRrmOrderLead({
      orderId: order.id || orderId,
      orderName: order.name || "",
      firstName: String(address.first_name || "").trim(),
      lastName: lastName === NO_LAST_NAME ? "" : lastName,
      phone: String(order.phone || address.phone || "").replace(/\D/g, "").replace(/^995(?=5\d{8}$)/, ""),
      email: /@orders\./i.test(String(order.email || "")) ? "" : String(order.email || ""),
      city: String(address.city || ""),
      address1: String(address.address1 || ""),
      lines: lineItems.map((line) => ({
        title: String(line.name || line.title || ""),
        quantity: Number(line.quantity || 1),
        price: Number(line.price || 0),
      })),
      shippingAmount: Number(order.total_shipping_price_set?.shop_money?.amount || 0),
      total: Number(order.current_total_price ?? order.total_price ?? 0),
      source: attribute("og_source"),
      pageUrl: attribute("og_url"),
      items: lineItems
        .filter((line) => line.variant_id)
        .map((line) => ({ variantId: String(line.variant_id), quantity: Number(line.quantity || 1) })),
      prices: Object.fromEntries(lineItems.map((line) => [String(line.variant_id), Number(line.price || 0)])),
      payment: "cash",
    });
    if (!sent) return { status: "failed" };
    await addOrderTags(order.id || orderId, ["RRM-LEAD"]);
    return { status: "ok" };
  } catch (error) {
    console.error(`RRM CASH LEAD FAILED | ${label} | ${error.message}`);
    return { status: "failed" };
  }
}

// Abandoned card orders -> RRM as cash orders (see RRM_UNPAID_AFTER_MS). Looks at card orders of the last 3 days
// that are still unpaid, not cancelled and not yet in RRM (no RRM-* tag). Never throws. Returns the order names sent.
let unpaidSweepRunning = false;
async function sendAbandonedCardOrders(now = Date.now()) {
  if ((RRM_CASH_INVOICES ? !RRM_ORDER_URL : !RRM_SOURCE_ID) || unpaidSweepRunning) return [];
  unpaidSweepRunning = true;
  const sent = [];

  try {
    const since = new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString();
    const data = await shopifyGraphQL(
      `query AbandonedCardOrders($query: String!) {
        orders(first: 100, query: $query, sortKey: CREATED_AT, reverse: true) {
          nodes { id name createdAt cancelledAt tags displayFinancialStatus }
        }
      }`,
      { query: `tag:'${ORDER_TAG_CARD}' AND financial_status:pending AND created_at:>='${since}'` }
    );

    for (const node of data.orders?.nodes || []) {
      const tags = Array.isArray(node.tags) ? node.tags : orderTagList(node);
      if (!tags.includes(ORDER_TAG_CARD) || node.cancelledAt || node.displayFinancialStatus !== "PENDING") continue;
      if (tags.some((tag) => tag.startsWith("RRM-"))) continue;
      if (!(now - Date.parse(node.createdAt) >= RRM_UNPAID_AFTER_MS)) continue;

      const orderId = String(node.id).split("/").pop();
      if (!RRM_CASH_INVOICES) {
        const lead = await sendCashOrderLead(orderId);
        console.log(`RRM UNPAID CARD ORDER -> cash lead | ${node.name} | ${lead.status}`);
        sent.push(node.name);
        continue;
      }
      const result = await ensureRrmInvoice(orderId, PAYMENT_CASH);
      console.log(`RRM UNPAID CARD ORDER -> cash | ${node.name} | ${result.status}${result.invoice ? ` | invoice=${result.invoice}` : ""}`);
      sent.push(node.name);
    }
  } catch (error) {
    console.error(`RRM UNPAID CARD ORDERS NOT CHECKED | ${error.message}`);
  } finally {
    unpaidSweepRunning = false;
  }

  return sent;
}

// ---- SMS to the buyer (v1.2.7, smsoffice.ge, same provider and sender as the old site) ----
// Off until SMSOFFICE_API_KEY is set on the server (never in the repository). One SMS per order: the order gets
// the tag SMS-SENT, so a repeated bank callback or webhook sends nothing more. Never throws, never waited for:
// an SMS service that is down cannot delay or fail an order.
const SMSOFFICE_API_KEY = String(process.env.SMSOFFICE_API_KEY || "").trim();
const SMS_SENDER = String(process.env.SMS_SENDER || "ORGANICAL").trim();
const SMSOFFICE_URL = String(process.env.SMSOFFICE_URL || "https://smsoffice.ge/api/v2/send/").trim();
const SMS_TEXTS = {
  // courier (cash) order or an unpaid Shopify checkout order
  received: (name) => `Organical: შეკვეთა ${name} მიღებულია. ოპერატორი მალე დაგიკავშირდებათ.`,
  // card payment confirmed by the bank
  paid: (name) => `Organical: გადახდა მიღებულია, შეკვეთა ${name}. მიწოდება 1-3 დღეში.`,
};
const smsJobs = new Map();

// "+995 555 12-34-56" / "555123456" -> "995555123456"; anything that is not a Georgian mobile -> "".
function smsPhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("995")) digits = digits.slice(3);
  return /^5\d{8}$/.test(digits) ? `995${digits}` : "";
}

function sendOrderSms(orderId, kind, knownOrder = null) {
  if (!SMSOFFICE_API_KEY || !SMS_TEXTS[kind]) return Promise.resolve({ status: "off" });
  return once(smsJobs, String(orderId), async () => {
    let label = `order ${orderId}`;
    try {
      const order = await getOrderRest(orderId).catch((error) => {
        if (!knownOrder) throw error;
        return knownOrder;
      });
      label = order.name || label;
      if (orderTagList(order).includes("SMS-SENT")) return { status: "already" };

      const address = order.shipping_address || order.billing_address || {};
      const destination = smsPhone(order.phone || address.phone || order.customer?.phone);
      if (!destination) {
        console.warn(`SMS NOT SENT | ${label} | no Georgian mobile number on the order`);
        return { status: "no-phone" };
      }

      const content = SMS_TEXTS[kind](order.name || `#${order.order_number || ""}`);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      let answer;
      try {
        const response = await fetch(SMSOFFICE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
          body: new URLSearchParams({
            key: SMSOFFICE_API_KEY,
            destination,
            sender: SMS_SENDER,
            content,
            // smsoffice: max 20 characters; lets the delivery status be checked later
            reference: `ORG-${order.order_number || String(order.name || "").replace(/\D/g, "")}`.slice(0, 20),
          }).toString(),
          signal: controller.signal,
        });
        answer = await response.json().catch(() => ({}));
      } finally {
        clearTimeout(timer);
      }

      const masked = `${destination.slice(0, 6)}***${destination.slice(-2)}`;
      if (answer?.Success === true || answer?.ErrorCode === 0) {
        console.log(`SMS SENT | ${label} | ${kind} | ${masked}`);
        await addOrderTags(order.id || orderId, ["SMS-SENT"]);
        return { status: "ok" };
      }
      // smsoffice codes: 20 no balance, 75 number on the STOP list, 80 wrong key, 120 API not enabled, 150 unknown sender
      console.error(`SMS FAILED | ${label} | ${kind} | ${masked} | code=${answer?.ErrorCode ?? "?"} ${String(answer?.Message || "").slice(0, 120)}`);
      return { status: "failed", code: answer?.ErrorCode };
    } catch (error) {
      console.error(`SMS FAILED | ${label} | ${kind} | ${error?.name === "AbortError" ? "timeout" : error.message}`);
      return { status: "failed" };
    }
  });
}

// Runs one look for abandoned card orders by hand. Hidden without TEST_ENDPOINTS_TOKEN.
app.get("/test-rrm-unpaid", async (req, res) => {
  if (!hasValidTestToken(req)) return res.sendStatus(404);
  res.json({ sent: await sendAbandonedCardOrders() });
});

function orderAmount(order) {
  const outstanding = Number(order.totalOutstandingSet?.shopMoney?.amount || 0);

  return outstanding > 0
    ? outstanding
    : Number(order.currentTotalPriceSet?.shopMoney?.amount || 0);
}

function orderAttribute(order, key) {
  const found = (order.customAttributes || []).find((attribute) => attribute.key === key);

  return found?.value || "";
}

// items: [{ variantId, quantity }] - one Shopify order with every line.
// shipping: { title, price } from shippingFor(city).
// attributes: { name: value } saved on the order ("Additional details" in Shopify admin).
async function createPendingShopifyOrder({
  items,
  firstName,
  lastName,
  phone,
  email,
  city,
  address1,
  shipping,
  attributes = {},
  tags = `${ORDER_TAG_CARD}, ${STORE_NAME}`,
  note = `Created from ${STORE_NAME} custom BOG direct checkout`,
}) {
  const shop = requiredEnv("SHOPIFY_SHOP");
  const token = await getShopifyToken();
  const normalizedPhone = normalizeGeorgianPhone(phone);

  const noteAttributes = Object.entries(attributes)
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== "")
    .map(([name, value]) => ({ name, value: String(value).slice(0, 500) }));

  const payload = {
    order: {
      // variant_id + quantity only: Shopify fills in the titles and the prices itself.
      line_items: items.map((item) => ({
        variant_id: Number(item.variantId),
        quantity: item.quantity,
      })),
      financial_status: "pending",
      email: email || undefined,
      phone: normalizedPhone || undefined,
      tags,
      note,
      note_attributes: noteAttributes.length ? noteAttributes : undefined,
      shipping_address: {
        first_name: firstName,
        last_name: lastName || NO_LAST_NAME,
        phone: normalizedPhone,
        address1,
        city,
        country: "Georgia",
        country_code: "GE",
      },
      billing_address: {
        first_name: firstName,
        last_name: lastName || NO_LAST_NAME,
        phone: normalizedPhone,
        address1,
        city,
        country: "Georgia",
        country_code: "GE",
      },
      shipping_lines: [
        {
          title: shipping.title,
          price: Number(shipping.price).toFixed(2),
          code: `delivery-${shipping.zone}`,
        },
      ],
      send_receipt: false,
      send_fulfillment_receipt: false,
    },
  };

  const response = await fetch(`https://${shop}/admin/api/2026-04/orders.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": token,
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();

  if (!response.ok) throw new Error(`Shopify order create failed: ${text}`);

  return JSON.parse(text).order;
}

// Where the bank sends the buyer afterwards.
//   cart    - posted by the storefront checkout form for a whole cart: back to the store, which
//             empties the cart and shows the thanks (theme handles /cart?og_paid=1 and ?og_pay=fail)
//   buy_now - same form, one product from a product page: the Shopify cart is left alone
//   page    - this server's own checkout page (old product links): this server's result pages
function bankRedirectUrls(source, orderName) {
  const appUrl = requiredEnv("APP_URL");
  const order = encodeURIComponent(orderName);
  const ownFail = `${appUrl}/payment-failed?order=${order}`;

  if (source === "cart") {
    return {
      success: `${STORE_URL}/cart?og_paid=1&order=${order}`,
      fail: `${STORE_URL}/cart?og_pay=fail`,
    };
  }

  if (source === "buy_now") {
    return {
      success: `${STORE_URL}/cart?og_paid=1&keep=1&order=${order}`,
      fail: ownFail,
    };
  }

  return {
    success: `${appUrl}/payment-success?order=${order}`,
    fail: ownFail,
  };
}

async function createBogOrderForShopifyOrder(orderId, order, source = "page") {
  const tokenData = await getBogToken();
  const token = tokenData.access_token;
  const appUrl = requiredEnv("APP_URL");

  const outstanding = order.totalOutstandingSet?.shopMoney;
  const currentTotal = order.currentTotalPriceSet?.shopMoney;

  const amount =
    outstanding?.amount && Number(outstanding.amount) > 0
      ? outstanding.amount
      : currentTotal.amount;

  const currency = outstanding?.currencyCode || currentTotal.currencyCode || "GEL";

  if (currency !== "GEL") {
    throw new Error(`Unsupported currency: ${currency}. BOG needs GEL.`);
  }

  const payload = {
    callback_url: `${appUrl}/api/bog/callback`,
    external_order_id: `s${orderId}`.slice(0, 25),
    purchase_units: {
      currency: "GEL",
      total_amount: Number(amount),
      basket: [
        {
          product_id: `shopify-${orderId}`,
          description: `${STORE_NAME} order ${order.name}`,
          quantity: 1,
          unit_price: Number(amount),
        },
      ],
    },
    redirect_urls: bankRedirectUrls(source, order.name),
    ttl: 30,
  };

  const response = await fetch(BOG_CREATE_ORDER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Accept-Language": "ka",
      Theme: "light",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();

  if (!response.ok) throw new Error(`BOG create order failed: ${text}`);

  return JSON.parse(text);
}

async function createTestBogOrder({ amount }) {
  const tokenData = await getBogToken();
  const token = tokenData.access_token;
  const appUrl = requiredEnv("APP_URL");

  const payload = {
    callback_url: `${appUrl}/api/bog/callback`,
    external_order_id: `test-${Date.now()}`.slice(0, 25),
    purchase_units: {
      currency: "GEL",
      total_amount: Number(amount),
      basket: [
        {
          product_id: "test-product",
          description: `${STORE_NAME} BOG test payment`,
          quantity: 1,
          unit_price: Number(amount),
        },
      ],
    },
    redirect_urls: {
      success: `${appUrl}/payment-success`,
      fail: `${appUrl}/payment-failed`,
    },
    ttl: 30,
  };

  const response = await fetch(BOG_CREATE_ORDER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Accept-Language": "ka",
      Theme: "light",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();

  if (!response.ok) throw new Error(`BOG create order failed: ${text}`);

  return JSON.parse(text);
}

app.get("/", (req, res) => {
  res.send(`
    <h1>${escapeHtml(STORE_NAME)} BOG Payment Server</h1>
    <p>Server is running.</p>
  `);
});

app.get("/test-bog-auth", async (req, res) => {
  try {
    const tokenData = await getBogToken();

    res.json({
      ok: true,
      message: "BOG auth OK",
      token_type: tokenData.token_type,
      expires_in: tokenData.expires_in,
      access_token_preview: tokenData.access_token
        ? `${tokenData.access_token.slice(0, 15)}...`
        : null,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/test-shopify-auth", async (req, res) => {
  try {
    const data = await shopifyGraphQL(`
      query {
        shop {
          name
          myshopifyDomain
        }
      }
    `);

    res.json({
      ok: true,
      message: "Shopify auth OK",
      shop: data.shop,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/test-payment", async (req, res) => {
  try {
    const bogOrder = await createTestBogOrder({ amount: 1 });
    const redirectUrl = bogOrder._links?.redirect?.href;

    if (!redirectUrl) {
      return res.status(500).json({
        ok: false,
        error: "BOG did not return redirect URL",
        bogOrder,
      });
    }

    return res.redirect(302, redirectUrl);
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }
});

// This server's own checkout page: old product links and single-line carts.
// (The storefront's Custom Checkout form skips this page and POSTs straight to /checkout.)
app.get("/checkout", (req, res) => {
  const items = parseItems(req.query);

  if (!items.length) {
    return res.status(400).send(
      renderErrorPage(STORE_PAGE, {
        title: "პროდუქტი ვერ მოიძებნა",
        message: "ბმული არასწორია. დაბრუნდით მაღაზიაში და სცადეთ თავიდან.",
      })
    );
  }

  const single = items.length === 1;
  const pieces = items.reduce((sum, item) => sum + item.quantity, 0);

  // Product info is only for display. The real amount comes from the Shopify order.
  // A cart link carries no titles or prices, so the summary stays generic for it.
  res.send(
    renderCheckoutPage(STORE_PAGE, {
      items,
      quantity: single ? items[0].quantity : pieces,
      productTitle: single
        ? String(req.query.product_title || "არჩეული პროდუქტი").slice(0, 200)
        : "თქვენი კალათა",
      variantTitle: single
        ? String(req.query.variant_title || "").replace(/^Default Title$/i, "").slice(0, 200)
        : `${items.length} პროდუქტი`,
      price: single ? Math.max(0, Number(req.query.price) || 0) : 0,
      imageUrl:
        single && /^https:\/\//.test(String(req.query.image_url || ""))
          ? String(req.query.image_url)
          : "",
      shipping: STORE_SHIPPING,
    })
  );
});

// Each POST /checkout creates a Shopify order and a bank order, so it is rate limited per IP.
// Generous on purpose: many mobile buyers share one address.
const checkoutRate = new Map();

function allowCheckoutRequest(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const maxRequests = 30;

  for (const [key, times] of checkoutRate) {
    if (!times.some((time) => now - time < windowMs)) checkoutRate.delete(key);
  }

  const fresh = (checkoutRate.get(ip) || []).filter((time) => now - time < windowMs);

  if (fresh.length >= maxRequests) {
    checkoutRate.set(ip, fresh);
    return false;
  }

  fresh.push(now);
  checkoutRate.set(ip, fresh);
  return true;
}

// Creates the bank order for a pending Shopify order and sends the buyer to the bank page.
async function sendToBank(res, numericOrderId, order, source) {
  const bogOrder = await createBogOrderForShopifyOrder(numericOrderId, order, source);
  const redirectUrl = bogOrder._links?.redirect?.href;

  if (!redirectUrl) {
    throw new Error(`BOG did not return redirect URL for ${order.name}`);
  }

  return res.redirect(302, redirectUrl);
}

function checkoutFailed(res, error) {
  console.error("Custom checkout error:", error);

  return res.status(500).send(
    renderErrorPage(STORE_PAGE, {
      title: "შეკვეთა ვერ შეიქმნა",
      message: "ტექნიკური შეფერხების გამო შეკვეთა ვერ შეიქმნა. სცადეთ თავიდან ან დაგვიკავშირდით.",
    })
  );
}

// One order for the whole request: every cart line + the delivery fee for the city.
// Sent by (a) this server's own page above, (b) the storefront's Custom Checkout form (v=1).
// Nothing about money is taken from the request - Shopify prices the lines, shippingFor() the delivery.
app.post("/checkout", async (req, res) => {
  try {
    const body = req.body || {};
    const items = parseItems(body);

    const firstName = cleanText(body.first_name, 80);
    const lastName = cleanText(body.last_name, 80);
    const phone = cleanText(body.phone, 30);
    const email = cleanText(body.email, 200);
    const city = cleanText(body.city, 80);
    const address1 = cleanText(body.address1, 200);

    if (!items.length) {
      return res.status(400).send(
        renderErrorPage(STORE_PAGE, {
          title: "პროდუქტი ვერ მოიძებნა",
          message: "შეკვეთის მონაცემები არასწორია. დაბრუნდით მაღაზიაში და სცადეთ თავიდან.",
        })
      );
    }

    if (!firstName || !lastName || !phone || !city || !address1) {
      return res.status(400).send(
        renderErrorPage(STORE_PAGE, {
          title: "შეავსეთ ყველა ველი",
          message: "სახელი, გვარი, ტელეფონი, ქალაქი და მისამართი სავალდებულოა.",
        })
      );
    }

    const ip = getRequestIp(req);

    if (!allowCheckoutRequest(ip || "unknown")) {
      console.warn("CHECKOUT REJECTED | rate limit | ip=", ip);
      return res.status(429).send(
        renderErrorPage(STORE_PAGE, {
          title: "ძალიან ბევრი მცდელობა",
          message: "სცადეთ რამდენიმე წუთში ან დაგვიკავშირდით და დაგეხმარებით.",
        })
      );
    }

    // v=1 marks the storefront's own checkout form.
    const fromStore = String(body.v || "") === "1";
    const source = fromStore ? (body.source === "buy_now" ? "buy_now" : "cart") : "page";
    const shipping = shippingFor(city);

    // Only pass a page address on to Meta if it really is a store page.
    let pageUrl = "";
    try {
      const parsed = new URL(String(body.page_url || ""));
      if (STORE_ALLOWED_ORIGINS.has(parsed.origin)) pageUrl = parsed.href.slice(0, 500);
    } catch (error) {
      pageUrl = "";
    }

    const createdOrder = await createPendingShopifyOrder({
      items,
      firstName,
      lastName,
      phone,
      email,
      city,
      address1,
      shipping,
      attributes: {
        og_source: source,
        og_items: items.map((item) => `${item.variantId}:${item.quantity}`).join(","),
        og_fbp: cleanFbId(body.fbp) || cleanFbId(cookieValue(req, "_fbp")),
        og_fbc: cleanFbId(body.fbc) || cleanFbId(cookieValue(req, "_fbc")),
        og_xid: cleanText(body.external_id, 100).replace(/[^\w.-]/g, ""),
        og_url: pageUrl,
      },
    });

    const numericOrderId = createdOrder.id;

    // RRM: nothing yet. Paid -> the bank callback sends it as a card order; still unpaid after RRM_UNPAID_AFTER_MS ->
    // sendAbandonedCardOrders() sends it as a cash order.

    const order = await getShopifyOrder(numericOrderId);
    const total = orderAmount(order);

    rememberClientInfo(numericOrderId, {
      ip,
      userAgent: String(req.headers["user-agent"] || ""),
      firstName,
      lastName,
      city,
      address1,
    });

    console.log(
      `CHECKOUT | ${order.name} | ${source} | lines=${items.length} | ${shipping.zone} +${shipping.price} | total=${total} GEL`
    );

    // The buyer was shown client_total. If Shopify's total is different (price changed since the
    // cart was loaded, delivery fee set differently in the theme, edited link), nobody is sent to
    // the bank silently: the real amount is shown first and the buyer confirms it.
    const clientTotal = Number(body.client_total);

    if (
      body.client_total !== undefined &&
      body.client_total !== "" &&
      Number.isFinite(clientTotal) &&
      Math.abs(clientTotal - total) > 0.01
    ) {
      console.warn(
        `CHECKOUT AMOUNT DIFFERS | ${order.name} | shown=${clientTotal} | shopify=${total} | asking the buyer to confirm`
      );

      const extras = await getShopifyOrderExtras(numericOrderId);

      return res.send(
        renderConfirmAmountPage(STORE_PAGE, {
          orderId: String(numericOrderId),
          orderName: order.name,
          source,
          signature: signOrder(numericOrderId, source),
          lines: (extras.lineItems?.nodes || []).map((line) => ({
            title: line.title,
            quantity: line.quantity,
            price: Number(line.originalUnitPriceSet?.shopMoney?.amount || 0),
          })),
          shippingTitle: shipping.title,
          shippingPrice: shipping.price,
          total,
          shownTotal: clientTotal,
        })
      );
    }

    return await sendToBank(res, numericOrderId, order, source);
  } catch (error) {
    return checkoutFailed(res, error);
  }
});

// "გადახდა" on the amount-confirmation page: pay the pending order that POST /checkout created.
app.post("/checkout/pay", async (req, res) => {
  try {
    const body = req.body || {};
    const orderId = String(body.order || "");
    const source = ["cart", "buy_now", "page"].includes(body.source) ? body.source : "page";

    if (!/^\d{1,20}$/.test(orderId) || !validOrderSignature(orderId, source, body.signature)) {
      return res.status(400).send(
        renderErrorPage(STORE_PAGE, {
          title: "შეკვეთა ვერ მოიძებნა",
          message: "ბმული არასწორია ან ვადაგასულია. დაბრუნდით მაღაზიაში და სცადეთ თავიდან.",
        })
      );
    }

    const order = await getShopifyOrder(orderId);

    if (order.displayFinancialStatus === "PAID") {
      return res.redirect(302, bankRedirectUrls(source, order.name).success);
    }

    return await sendToBank(res, orderId, order, source);
  } catch (error) {
    return checkoutFailed(res, error);
  }
});


// Lightweight protection for the public storefront -> server Purchase endpoint.
const metaPurchaseRate = new Map();

// Uses Express's "trust proxy" setting, so a client cannot fake its IP
// by sending its own X-Forwarded-For header.
function getRequestIp(req) {
  return req.ip || req.socket?.remoteAddress || "";
}

function allowMetaPurchaseRequest(ip, maxRequests = 20) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;

  const previous = metaPurchaseRate.get(ip) || [];
  const fresh = previous.filter((time) => now - time < windowMs);

  if (fresh.length >= maxRequests) {
    metaPurchaseRate.set(ip, fresh);
    return false;
  }

  fresh.push(now);
  metaPurchaseRate.set(ip, fresh);
  return true;
}


app.get("/test-meta-config", (req, res) => {
  res.json({
    ok: true,
    pixel_id: process.env.META_PIXEL_ID || null,
    access_token_configured: Boolean(process.env.META_ACCESS_TOKEN),
    graph_version: process.env.META_GRAPH_VERSION || "v26.0",
    test_event_code_configured: Boolean(process.env.META_TEST_EVENT_CODE),
  });
});

app.get("/test-meta-purchase", async (req, res) => {
  try {
    if (!process.env.META_TEST_EVENT_CODE) {
      return res.status(400).json({
        ok: false,
        error: "META_TEST_EVENT_CODE is not configured on the server",
      });
    }

    const testId = `${META_EVENT_ID_PREFIX}test_${Date.now()}`;

    const result = await sendMetaPurchase({
      eventId: testId,
      value: 1,
      currency: "GEL",
      paymentMethod: "test",
      contentName: `${STORE_NAME} Meta CAPI Test`,
      contentIds: ["meta-test"],
      contents: [{ id: "meta-test", quantity: 1, item_price: 1 }],
      eventSourceUrl: STORE_URL,
      clientIpAddress: getRequestIp(req),
      clientUserAgent: req.headers["user-agent"] || "",
      testMode: true,
    });

    return res.json({
      ok: true,
      event_id: testId,
      meta: result,
    });
  } catch (error) {
    console.error("Meta test purchase error:", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

// Origin can be missing or "null" (privacy settings, sendBeacon edge cases).
// Accept the request if Origin OR Referer belongs to the store domain.
function isStoreRequest(req) {
  const origin = req.headers.origin || "";
  if (STORE_ALLOWED_ORIGINS.has(origin)) return true;

  const referer = req.headers.referer || req.headers.referrer || "";
  try {
    const refOrigin = new URL(referer).origin;
    return STORE_ALLOWED_ORIGINS.has(refOrigin);
  } catch (error) {
    return false;
  }
}

// Form / beacon bodies send arrays as JSON strings. Accept both shapes.
function parseMaybeJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      return [];
    }
  }
  return [];
}

// Remember recently processed event_ids so a double click / retry
// never sends two Purchases (Meta also dedupes by event_id).
const recentMetaEventIds = new Map();
function alreadyProcessed(eventId) {
  const now = Date.now();
  for (const [id, time] of recentMetaEventIds) {
    if (now - time > 60 * 60 * 1000) recentMetaEventIds.delete(id);
  }
  if (recentMetaEventIds.has(eventId)) return true;
  recentMetaEventIds.set(eventId, now);
  return false;
}

app.post("/api/meta/purchase", async (req, res) => {
  const body = req.body || {};

  // Log EVERY request before validation, so rejected requests are visible.
  console.log(
    "META PURCHASE REQUEST |",
    JSON.stringify({
      origin: req.headers.origin || null,
      referer: req.headers.referer || null,
      content_type: req.headers["content-type"] || null,
      event_id: body.event_id || null,
      value: body.value || null,
      payment_method: body.payment_method || null,
      has_phone: Boolean(body.phone),
      has_name: Boolean(body.first_name || body.last_name),
      has_city: Boolean(body.city),
      has_fbp: Boolean(body.fbp),
      has_fbc: Boolean(body.fbc),
      has_xid: Boolean(body.external_id),
      test: body.test || null,
    })
  );

  try {
    if (!isStoreRequest(req)) {
      console.warn("META PURCHASE REJECTED | origin/referer not allowed");
      return res.status(403).json({ ok: false, error: "Origin not allowed" });
    }

    const ip = getRequestIp(req);

    if (!allowMetaPurchaseRequest(ip || "unknown")) {
      console.warn("META PURCHASE REJECTED | rate limit | ip=", ip);
      return res.status(429).json({ ok: false, error: "Too many requests" });
    }

    const {
      event_id,
      value,
      phone = "",
      payment_method = "",
      content_name = "",
      event_source_url = STORE_URL,
      fbp = "",
      fbc = "",
      test = "",
    } = body;

    const cleanValue = Number(value);
    const cleanMethod = String(payment_method || "").normalize("NFC").trim();

    if (!event_id || !String(event_id).startsWith(META_EVENT_ID_PREFIX)) {
      console.warn("META PURCHASE REJECTED | invalid event_id:", event_id);
      return res.status(400).json({ ok: false, error: "Invalid event_id" });
    }

    if (!Number.isFinite(cleanValue) || cleanValue <= 0 || cleanValue > 1000000) {
      console.warn("META PURCHASE REJECTED | invalid value:", value);
      return res.status(400).json({ ok: false, error: "Invalid value" });
    }

    const allowedMethods = new Set([
      "ნაღდი ანგარიშსწორება",
      "განვადება",
    ]);

    if (!allowedMethods.has(cleanMethod)) {
      console.warn("META PURCHASE REJECTED | invalid payment_method:", payment_method);
      return res.status(400).json({ ok: false, error: "Invalid payment method" });
    }

    const eventId = String(event_id).slice(0, 200);

    if (alreadyProcessed(eventId)) {
      console.log("META PURCHASE SKIPPED | duplicate event_id:", eventId);
      return res.json({ ok: true, duplicate: true });
    }

    let sourceUrl = String(event_source_url || STORE_URL);
    try {
      const parsed = new URL(sourceUrl);
      if (!STORE_ALLOWED_ORIGINS.has(parsed.origin)) sourceUrl = STORE_URL;
    } catch (error) {
      sourceUrl = STORE_URL;
    }

    const result = await sendMetaPurchase({
      eventId,
      value: cleanValue,
      currency: "GEL",
      phone,
      email: cleanText(body.email, 200),
      paymentMethod: cleanMethod,
      contentName: content_name,
      contentIds: parseMaybeJsonArray(body.content_ids),
      contents: parseMaybeJsonArray(body.contents),
      eventSourceUrl: sourceUrl,
      fbp,
      fbc,
      firstName: cleanText(body.first_name, 100),
      lastName: cleanText(body.last_name, 100),
      city: cleanText(body.city, 80),
      externalId: cleanText(body.external_id, 100).replace(/[^\w.-]/g, ""),
      clientIpAddress: ip,
      clientUserAgent: req.headers["user-agent"] || "",
      testMode: String(test) === "1",
    });

    return res.json({ ok: true, meta: result });
  } catch (error) {
    // Let a retry with the same event_id go through if Meta failed.
    if (body.event_id) recentMetaEventIds.delete(String(body.event_id).slice(0, 200));
    console.error("Meta purchase endpoint error:", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

// Storefront -> server: "the buyer opened the checkout form". Meta uses it to find people who
// are close to buying. No personal data is needed here; the visitor ids improve matching.
const META_CHECKOUT_EVENT_ID_PREFIX = `${STORE_DOMAIN.split(".")[0]}_ic_`;

app.post("/api/meta/event", async (req, res) => {
  const body = req.body || {};

  try {
    if (!isStoreRequest(req)) {
      return res.status(403).json({ ok: false, error: "Origin not allowed" });
    }

    const ip = getRequestIp(req);

    // Many phones share one mobile-network address, so this limit is wider than for purchases.
    if (!allowMetaPurchaseRequest(`event:${ip || "unknown"}`, 120)) {
      return res.status(429).json({ ok: false, error: "Too many requests" });
    }

    if (body.event_name !== "InitiateCheckout") {
      return res.status(400).json({ ok: false, error: "Invalid event_name" });
    }

    const eventId = String(body.event_id || "").slice(0, 200);

    if (!eventId.startsWith(META_CHECKOUT_EVENT_ID_PREFIX) || !/^[\w.-]+$/.test(eventId)) {
      return res.status(400).json({ ok: false, error: "Invalid event_id" });
    }

    if (alreadyProcessed(eventId)) {
      return res.json({ ok: true, duplicate: true });
    }

    const value = Number(body.value);

    let sourceUrl = String(body.event_source_url || STORE_URL);
    try {
      const parsed = new URL(sourceUrl);
      if (!STORE_ALLOWED_ORIGINS.has(parsed.origin)) sourceUrl = STORE_URL;
    } catch (error) {
      sourceUrl = STORE_URL;
    }

    const result = await sendMetaEvent({
      eventName: "InitiateCheckout",
      eventId,
      value: Number.isFinite(value) && value > 0 && value <= 1000000 ? value : 0,
      currency: "GEL",
      contentName: cleanText(body.content_name, 500),
      contentIds: parseMaybeJsonArray(body.content_ids),
      contents: parseMaybeJsonArray(body.contents),
      eventSourceUrl: sourceUrl.slice(0, 500),
      fbp: body.fbp,
      fbc: body.fbc,
      externalId: cleanText(body.external_id, 100).replace(/[^\w.-]/g, ""),
      clientIpAddress: ip,
      clientUserAgent: req.headers["user-agent"] || "",
      testMode: String(body.test || "") === "1",
    });

    return res.json({ ok: true, meta: result });
  } catch (error) {
    if (body.event_id) recentMetaEventIds.delete(String(body.event_id).slice(0, 200));
    console.error("Meta event endpoint error:", error.message);
    return res.status(500).json({ ok: false, error: "Meta event failed" });
  }
});

app.post("/api/bog/callback", async (req, res) => {
  try {
    const callbackBody = req.body?.body || req.body || {};
    const bogOrderId = callbackBody.order_id;

    // Log only what is needed to trace a payment: no card, payer or auth data.
    console.log(
      "BOG CALLBACK |",
      JSON.stringify({
        event: req.body?.event || null,
        order_id: bogOrderId || null,
        external_order_id: callbackBody.external_order_id || null,
        status: callbackBody.order_status?.key || null,
        amount: callbackBody.purchase_units?.transfer_amount || null,
        currency: callbackBody.purchase_units?.currency_code || null,
        code: callbackBody.payment_detail?.code || null,
      })
    );

    if (!bogOrderId || typeof bogOrderId !== "string" || !/^[\w-]{1,100}$/.test(bogOrderId)) {
      console.warn("BOG callback ignored. Missing/invalid order_id:", bogOrderId);
      return res.sendStatus(200);
    }

    // Re-read the payment from BOG. Only BOG's own answer decides what happens next.
    const payment = await getBogPaymentDetails(bogOrderId);
    const status = payment.order_status?.key;
    const externalOrderId = payment.external_order_id;

    if (status !== "completed") {
      console.log("BOG callback ignored. Verified status:", status, "| bog order:", bogOrderId);
      return res.sendStatus(200);
    }

    if (typeof externalOrderId !== "string" || !/^s\d+$/.test(externalOrderId)) {
      console.log("BOG callback ignored. Unknown external_order_id:", externalOrderId);
      return res.sendStatus(200);
    }

    const numericOrderId = externalOrderId.slice(1);
    const shopifyOrderGid = `gid://shopify/Order/${numericOrderId}`;

    // Read the Shopify order first. This makes callback retries safer.
    let shopifyOrder = await getShopifyOrder(numericOrderId);

    // Mark paid only if Shopify does not already report PAID.
    if (shopifyOrder.displayFinancialStatus !== "PAID") {
      const paidCurrency = payment.purchase_units?.currency_code || "GEL";
      const paidAmount = Number(
        payment.purchase_units?.transfer_amount || payment.purchase_units?.request_amount
      );
      const outstanding = Number(shopifyOrder.totalOutstandingSet?.shopMoney?.amount || 0);
      const expectedAmount =
        outstanding > 0
          ? outstanding
          : Number(shopifyOrder.currentTotalPriceSet?.shopMoney?.amount || 0);

      if (
        paidCurrency !== "GEL" ||
        !Number.isFinite(paidAmount) ||
        paidAmount + 0.009 < expectedAmount
      ) {
        console.error(
          `BOG AMOUNT MISMATCH - order NOT marked paid | ${shopifyOrder.name} | paid=${paidAmount} ${paidCurrency} | expected=${expectedAmount} GEL | bog order=${bogOrderId}`
        );
        return res.sendStatus(200);
      }

      const paidOrder = await markShopifyOrderAsPaid(shopifyOrderGid);
      console.log("Shopify order marked as paid:", paidOrder);

      // Refresh order data after payment status update.
      shopifyOrder = await getShopifyOrder(numericOrderId);
    } else {
      console.log("Shopify order already paid:", shopifyOrder.name);
    }

    // RRM: release the invoice for delivery (creates it first if step 1 never got through).
    confirmRrmPayment(numericOrderId);
    sendOrderSms(numericOrderId, "paid");

    const money = shopifyOrder.currentTotalPriceSet?.shopMoney;

    const orderEmail = shopifyOrder.email || "";
    const orderPhone =
      shopifyOrder.phone ||
      shopifyOrder.shippingAddress?.phone ||
      "";

    const value = Number(money?.amount || 0);
    const currency = money?.currencyCode || "GEL";

    if (!(value > 0)) {
      throw new Error(
        `Meta Purchase not sent because Shopify order value is invalid: ${money?.amount}`
      );
    }

    // What was bought and the browser ids saved with the order at checkout. All optional:
    // an order from before v1.1 (or a failed lookup) just sends the plain Purchase as before.
    const extras = await getShopifyOrderExtras(numericOrderId);
    const boughtItems = parseItems({ items: orderAttribute(extras, "og_items") });
    const orderLines = extras.lineItems?.nodes || [];
    const sameOrder = orderLines.length === boughtItems.length;
    const clientInfo = orderClientInfo.get(String(numericOrderId)) || {};
    const person = clientInfo.firstName ? clientInfo : await getShopifyOrderPerson(numericOrderId);

    // Only with RRM_PAID_LEADS=1 (v1.2.9): the CRM gets the paid order as a lead too. Not waited for (see sendRrmOrderLead).
    if (RRM_PAID_LEADS && RRM_SOURCE_ID && !rrmSentOrders.has(String(numericOrderId))) {
      const namedLines = await getShopifyOrderLineNames(numericOrderId);

      sendRrmOrderLead({
        orderId: numericOrderId,
        orderName: shopifyOrder.name,
        firstName: person.firstName || "",
        lastName: person.lastName || "",
        phone: orderPhone,
        email: orderEmail,
        city: person.city || "",
        address1: person.address1 || "",
        lines:
          namedLines ||
          orderLines.map((line) => ({
            title: line.title || "",
            quantity: Number(line.quantity || 1),
            price: Number(line.originalUnitPriceSet?.shopMoney?.amount || 0),
          })),
        shippingAmount: Number(extras.totalShippingPriceSet?.shopMoney?.amount || 0),
        total: value,
        source: orderAttribute(extras, "og_source"),
        pageUrl: orderAttribute(extras, "og_url"),
        items: boughtItems,
      });
    }

    await sendMetaPurchase({
      shopifyOrderId: numericOrderId,
      value,
      currency,
      email: orderEmail,
      phone: orderPhone,
      paymentMethod: "bog",
      contentName: orderLines.map((line) => line.title).join(", "),
      contentIds: boughtItems.map((item) => item.variantId),
      contents: boughtItems.map((item, index) => ({
        id: item.variantId,
        quantity: item.quantity,
        item_price: sameOrder
          ? Number(orderLines[index].originalUnitPriceSet?.shopMoney?.amount || 0)
          : 0,
      })),
      eventSourceUrl: orderAttribute(extras, "og_url") || STORE_URL,
      fbp: orderAttribute(extras, "og_fbp"),
      fbc: orderAttribute(extras, "og_fbc"),
      firstName: person.firstName || "",
      lastName: person.lastName || "",
      city: person.city || "",
      externalId: orderAttribute(extras, "og_xid"),
      clientIpAddress: clientInfo.ip || "",
      clientUserAgent: clientInfo.userAgent || "",
    });

    orderClientInfo.delete(String(numericOrderId));

    return res.sendStatus(200);
  } catch (error) {
    console.error("BOG callback error:", error);
    return res.sendStatus(500);
  }
});

// -----------------------------
// Courier (cash) order from the storefront: a real Shopify order + the RRM invoice
// -----------------------------
// The storefront's courier form calls this before it sends its contact form (which stays as a backup).
// JSON or form body: items, first_name, last_name, phone, city, address1, [email], [discount_codes],
// [page_url], [request_id]. Answer: { ok, order, total }. Prices come from Shopify only.
const courierRequests = new Map();

app.post("/api/order/courier", async (req, res) => {
  if (!isStoreRequest(req)) return res.status(403).json({ ok: false, error: "forbidden" });

  try {
    const body = req.body || {};
    const items = parseItems(body);
    const firstName = cleanText(body.first_name, 80);
    const lastName = cleanText(body.last_name, 80);
    const phone = rrmPhone(body.phone);
    const city = cleanText(body.city, 80);
    const address1 = cleanText(body.address1, 200);
    const email = cleanText(body.email, 200);
    const requestId = cleanText(body.request_id, 64).replace(/[^\w-]/g, "");

    if (!items.length || !firstName || !city || !address1 || !/^5\d{8}$/.test(phone)) {
      return res.status(400).json({ ok: false, error: "invalid" });
    }

    // The same form sent twice (double click, network repeat) gives the same order.
    const now = Date.now();
    for (const [id, saved] of courierRequests) if (now - saved.time > 30 * 60 * 1000) courierRequests.delete(id);
    if (requestId && courierRequests.has(requestId)) return res.json(await courierRequests.get(requestId).result);

    const ip = getRequestIp(req);
    if (!allowCheckoutRequest(ip || "unknown")) {
      console.warn("COURIER ORDER REJECTED | rate limit | ip=", ip);
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }

    let pageUrl = "";
    try {
      const parsed = new URL(String(body.page_url || ""));
      if (STORE_ALLOWED_ORIGINS.has(parsed.origin)) pageUrl = parsed.href.slice(0, 500);
    } catch (error) {
      pageUrl = "";
    }

    const clientUserAgent = String(req.headers["user-agent"] || "");
    const metaIds = {
      eventId: courierPurchaseEventId(body.event_id),
      fbp: cleanFbId(body.fbp) || cleanFbId(cookieValue(req, "_fbp")),
      fbc: cleanFbId(body.fbc) || cleanFbId(cookieValue(req, "_fbc")),
      externalId: cleanText(body.external_id, 100).replace(/[^\w.-]/g, ""),
    };

    const run = (async () => {
      const shipping = shippingFor(city);
      const created = await createPendingShopifyOrder({
        items,
        firstName,
        lastName,
        phone,
        email: /@orders\./i.test(email) ? "" : email,
        city,
        address1,
        shipping,
        tags: `${ORDER_TAG_COURIER}, ${STORE_NAME}`,
        note: `Created from ${STORE_NAME} storefront courier form - payment on delivery (cash or card)`,
        attributes: {
          og_source: "courier",
          og_items: items.map((item) => `${item.variantId}:${item.quantity}`).join(","),
          og_discount_codes: cleanText(body.discount_codes, 100),
          og_url: pageUrl,
        },
      });
      const order = await getOrderRest(created.id);
      const total = Number(order.current_total_price ?? order.total_price ?? 0);

      console.log(
        `COURIER ORDER | ${order.name} | lines=${items.length} | ${shipping.zone} +${shipping.price} | total=${total} GEL`
      );

      // v1.2.8: no RRM order for a courier order; RRM gets it as a lead from the storefront form.
      if (RRM_CASH_INVOICES) ensureRrmInvoice(created.id, PAYMENT_CASH, order);
      sendOrderSms(created.id, "received", order);
      sendCourierPurchase({
        order,
        eventId: metaIds.eventId || `${META_EVENT_ID_PREFIX}s${created.id}`,
        firstName,
        lastName,
        phone,
        city,
        fbp: metaIds.fbp,
        fbc: metaIds.fbc,
        externalId: metaIds.externalId,
        pageUrl,
        clientIpAddress: ip,
        clientUserAgent,
      });
      return { ok: true, order: order.name, total };
    })();

    if (requestId) courierRequests.set(requestId, { time: now, result: run });

    try {
      return res.json(await run);
    } catch (error) {
      if (requestId) courierRequests.delete(requestId);
      throw error;
    }
  } catch (error) {
    console.error("COURIER ORDER FAILED:", error.message);
    return res.status(500).json({ ok: false, error: "failed" });
  }
});

// -----------------------------
// Meta Purchase for a courier order (v1.2.3)
// -----------------------------
// Sent as soon as the Shopify order exists, so it no longer depends on the buyer reaching the "thank you" page
// (Shopify's robot check or a closed tab lost those). The theme passes the event_id the page pixel will use for
// the same order (og-meta), so Meta counts it once; a later POST /api/meta/purchase with that id is skipped here.
// Money and products come from the Shopify order; ip / user agent are the buyer's own (the request comes from
// the buyer's browser). Never waits, never throws: the order is already made.
function courierPurchaseEventId(raw) {
  const id = String(raw || "").trim().slice(0, 200);
  return id.startsWith(META_EVENT_ID_PREFIX) && /^[\w.-]+$/.test(id) ? id : "";
}

function sendCourierPurchase({ order, eventId, ...person }) {
  if (alreadyProcessed(eventId)) {
    console.log(`META COURIER PURCHASE SKIPPED | ${order.name} | duplicate event_id=${eventId}`);
    return;
  }

  const lines = (order.line_items || []).map((line) => {
    const quantity = Math.max(1, Math.floor(Number(line.quantity || 1)));
    const discount = (line.discount_allocations || []).reduce((sum, d) => sum + Number(d.amount || 0), 0);
    return {
      id: String(line.variant_id || ""),
      quantity,
      item_price: (Number(line.price || 0) * quantity - discount) / quantity,
      title: String(line.title || line.name || ""),
    };
  });

  sendMetaPurchase({
    eventId,
    shopifyOrderId: order.id,
    value: Number(order.current_total_price ?? order.total_price ?? 0),
    currency: "GEL",
    phone: person.phone,
    paymentMethod: "ნაღდი ანგარიშსწორება",
    contentName: lines.map((line) => line.title).join(", "),
    contentIds: lines.map((line) => line.id).filter(Boolean),
    contents: lines,
    eventSourceUrl: person.pageUrl || STORE_URL,
    fbp: person.fbp,
    fbc: person.fbc,
    firstName: person.firstName,
    lastName: person.lastName,
    city: person.city,
    externalId: person.externalId,
    clientIpAddress: person.clientIpAddress,
    clientUserAgent: person.clientUserAgent,
  }).catch((error) => {
    // A later /api/meta/purchase from the page may still deliver it.
    recentMetaEventIds.delete(eventId);
    console.error(`META COURIER PURCHASE FAILED | ${order.name} | ${error.message}`);
  });
}

// -----------------------------
// Orders from Shopify's own checkout (organical.ge/checkout, the backup way to buy) -> RRM invoice
// -----------------------------
// Shopify webhook orders/create, signed with the app's client secret. Register it once with
// GET /test-shopify-webhook?token=... Orders this server created itself are skipped (handled above).
function validShopifySignature(req) {
  const secret = process.env.SHOPIFY_CLIENT_SECRET || "";
  const given = String(req.headers["x-shopify-hmac-sha256"] || "");
  if (!secret || !given || !req.rawBody) return false;

  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("base64");
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post("/api/shopify/orders-create", (req, res) => {
  if (!validShopifySignature(req)) {
    console.warn("SHOPIFY WEBHOOK REJECTED | bad signature");
    return res.sendStatus(401);
  }

  // Answer at once: Shopify repeats a webhook that is not answered within 5 seconds.
  res.sendStatus(200);

  const order = req.body || {};
  const tags = orderTagList(order);

  if (tags.includes(ORDER_TAG_CARD) || tags.includes(ORDER_TAG_COURIER)) return;

  if (order.source_name !== "web") {
    console.log(`SHOPIFY ORDER NOT SENT TO RRM | ${order.name} | source=${order.source_name} (only online store checkout orders)`);
    return;
  }

  const paid = order.financial_status === "paid";
  console.log(`SHOPIFY CHECKOUT ORDER | ${order.name} | ${order.financial_status} | total=${order.current_total_price}`);

  if (paid) confirmRrmPayment(order.id, order);
  else if (RRM_CASH_INVOICES) ensureRrmInvoice(order.id, PAYMENT_CASH, order);
  else sendCashOrderLead(order.id, order);
  sendOrderSms(order.id, paid ? "paid" : "received", order);
});

// Shows (and creates when missing) the orders/create webhook of this app. Hidden without TEST_ENDPOINTS_TOKEN.
app.get("/test-shopify-webhook", async (req, res) => {
  try {
    const uri = `${requiredEnv("APP_URL")}/api/shopify/orders-create`;
    const list = await shopifyGraphQL(
      `query { webhookSubscriptions(first: 50, topics: [ORDERS_CREATE]) { nodes { id topic uri } } }`
    );
    const nodes = list.webhookSubscriptions?.nodes || [];
    const found = nodes.find((node) => node.uri === uri);

    if (found || req.query.create !== "1") {
      return res.json({ uri, registered: Boolean(found), subscriptions: nodes, create: "add &create=1 to register" });
    }

    const made = await shopifyGraphQL(
      `mutation Hook($uri: String!) {
        webhookSubscriptionCreate(topic: ORDERS_CREATE, webhookSubscription: { uri: $uri, format: JSON }) {
          webhookSubscription { id topic uri }
          userErrors { field message }
        }
      }`,
      { uri }
    );
    return res.json({ uri, created: made.webhookSubscriptionCreate });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.get("/payment-success", (req, res) => {
  res.send(renderPaymentSuccess(STORE_PAGE, { orderName: String(req.query.order || "").slice(0, 40) }));
});

app.get("/payment-failed", (req, res) => {
  res.send(renderPaymentFailed(STORE_PAGE, { orderName: String(req.query.order || "").slice(0, 40) }));
});

app.listen(PORT, HOST, () => {
  console.log(`Server running on ${HOST}:${PORT}`);

  if ((RRM_CASH_INVOICES ? RRM_ORDER_URL : RRM_SOURCE_ID) && RRM_UNPAID_SWEEP_MS > 0) {
    const look = () => sendAbandonedCardOrders();
    setTimeout(look, 60 * 1000).unref();
    setInterval(look, RRM_UNPAID_SWEEP_MS).unref();
  }
});