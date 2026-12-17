# organical-bog-payment

Node.js/Express bridge for Organical.ge BOG direct checkout (Shopify order → BOG payment → mark paid + Meta CAPI Purchase).
The store is configurable (`STORE_NAME`, `STORE_DOMAIN`), so the same code can serve another Shopify shop.

## Flow (v1.1 — whole cart + delivery fee)

```
organical.ge cart / product page
   └─ storefront Custom Checkout form (name, phone, city, address)      theme: snippets/og-cart-checkout.liquid
        └─ POST /checkout   v=1, items=<variant>:<qty>,…, buyer fields, client_total
             ├─ ONE pending Shopify order: every line (Shopify prices) + shipping line 7 / 9 GEL by city
             ├─ total differs from client_total → "გადაამოწმეთ თანხა" page → POST /checkout/pay
             └─ BOG order for the Shopify total → bank page
                  └─ POST /api/bog/callback → receipt re-read from BOG → order marked paid → Meta Purchase
                       └─ buyer returns to organical.ge/cart?og_paid=1 (cart emptied) or ?og_pay=fail
```

- `GET /checkout?variant_id=…&quantity=…` (this server's own page) still works for old product links; it now shows
  and charges the delivery fee too. `GET /checkout?items=…` is accepted as well.
- Money never comes from the request: lines are priced by Shopify, delivery by `SHIPPING_TBILISI` / `SHIPPING_OTHER`.
- Discount codes are not applied (the shop has none). If they are introduced, add them here before offering them in the cart.
- Every POST /checkout leaves a pending Shopify order; unpaid ones stay "Payment pending" in the admin.

`npm test` runs the whole flow offline (Shopify, the bank and Meta are faked — nothing real is created).

## Meta Conversions API (v1.1.2)

Every order has to reach Meta as ONE server-side `Purchase`, with as much (hashed) buyer data as possible —
that is what Meta's "Event Match Quality" score measures.

| Order | Who sends `Purchase` | When |
|---|---|---|
| Card (BOG) | this server, from `/api/bog/callback` | after the bank confirms the payment |
| Courier / pay on delivery (v1.2.3) | this server, from `POST /api/order/courier`, as soon as the Shopify order exists (same `event_id` as the page pixel; Shopify total, contents, fn/ln/ph/ct/country/external_id, fbp/fbc, buyer ip + user agent) | at the order |
| Courier, older themes | storefront theme → `POST /api/meta/purchase` (theme: `snippets/og-meta.liquid`) | after Shopify confirms the order form was sent |

- `POST /api/meta/purchase` — `event_id` (`organical_purchase_…`), `value`, `payment_method`, plus `phone`, `first_name`,
  `last_name`, `city`, `external_id`, `fbp`, `fbc`, `content_ids`, `contents`, `event_source_url`.
- `POST /api/meta/event` — `event_name: "InitiateCheckout"`, `event_id` (`organical_ic_…`), optional `value`, contents, `fbp`, `fbc`,
  `external_id`. Sent by the theme when the checkout form opens.
- `user_data` sent to Meta: `ph`, `em` (if given), `fn`, `ln`, `ct` (Georgian + Latin spelling), `country` (ge), `external_id`,
  `fbp`, `fbc`, `client_ip_address`, `client_user_agent`. Names, phone, city are SHA-256 hashed; nothing personal is logged.
- `fbp` / `fbc` come from the form, or from the `_fbp` / `_fbc` cookies of organical.ge when the form has none.
- Money: `value` is a number with 2 decimals, `currency` is always `GEL`; `contents[].item_price` is left out when unknown.
- Both addresses accept requests from the store's own pages only (Origin / Referer) and are rate limited.

## RRM / CRM leads (v1.1.3)

> v1.2.11: lead items carry the package as `items[].package`, not `variant` (RRM glued name + variant into one product name).

> v1.2.10: RRM leads carry ONE product name per product, the same as RRM's inventory and the brand sites (`rrm-products.json` → `names`, e.g. "რეპროველი", not "ReproWell"); the package goes apart (field `package`, `items[].variant`, top-level `productName` / `package`).

> v1.2.9: a paid card order no longer gets a lead (RRM invoice only); `RRM_PAID_LEADS=1` turns the card-order lead below back on. Unpaid orders: see "Cash orders as RRM leads".

| Order | Who tells RRM | When |
|---|---|---|
| Courier / contact forms | storefront theme (`snippets/rrm-contact-forwarder.liquid`) | when the form is sent |
| Card (BOG) | this server, from `/api/bog/callback` | after the bank confirms and the order is marked paid |

- `POST {RRM_API_BASE}/{RRM_SOURCE_ID}/contact` (default `https://vitvli.com/api/shopify/17/contact` for organical.ge), same JSON
  as the theme: `sourceId, id, formName ("card-payment"), createdAt, firstName, email, phone, message, fields[{key,value}]`.
  Fields: `შეკვეთის ნომერი`, `შეკვეთა`, `ჯამი`, `payment` (`online payment`; courier leads from the theme carry `cash`), `წყარო`, `ქალაქი`, `მისამართი`, `მიწოდება`, `სულ მიწოდებით`, `page`.
- `id` is fixed per Shopify order, RRM keeps one lead per id (answers `#1#` new / `#0#` already there), so repeated bank
  callbacks never duplicate a lead.
- It runs in the background with 3 tries; a CRM that is down cannot delay or fail a payment. Log lines: `RRM LEAD SENT` / `RRM LEAD FAILED`.
- Unpaid attempts (buyer left the bank page) are NOT sent.
- v1.2.6: the lead carries what was bought, like the theme's courier leads: `formName` `organical-<handle>` of the first product (RRM gives a lead its product by its form: RRM -> Forms -> assign product once), `message` "აშვაგანდა — 2 ფლაკონი | …", fields `product`, `quantity` (bottles), `productKey` (Shopify product id). From the order's `og_items` + `rrm-products.json`; unknown -> `card-payment` as before.

## SMS to the buyer (v1.2.7, smsoffice.ge)

Off until `SMSOFFICE_API_KEY` is set (smsoffice.ge -> profile -> Integration; enable API use there). Sender `SMS_SENDER` (default `ORGANICAL`, the old site's sender).

| When | Text |
|---|---|
| Courier order created, or an unpaid Shopify checkout order | `Organical: შეკვეთა #1080 მიღებულია. ოპერატორი მალე დაგიკავშირდებათ.` |
| Card payment confirmed by the bank (or a paid Shopify checkout order) | `Organical: გადახდა მიღებულია, შეკვეთა #1080. მიწოდება 1-3 დღეში.` |
| Abandoned card order | nothing |

`POST https://smsoffice.ge/api/v2/send/` (form: key, destination `995XXXXXXXXX`, sender, content, reference `ORG-<n>`). One SMS per order (order tag `SMS-SENT`); never delays or fails an order. Log lines: `SMS SENT | #1080 | received | 995555***56`, `SMS FAILED | … | code=20` (20 no balance, 75 STOP list, 80 wrong key, 120 API not enabled, 150 unknown sender).

## Cash orders as RRM leads (v1.2.8)

Owner, 2026-12-14: RRM must see unpaid (cash) orders as **leads**, not orders. By default (`RRM_CASH_INVOICES` empty):

| Order | RRM gets |
|---|---|
| Courier (cash) order from a storefront form | lead from the storefront form only (theme `og-rrm-product`: product, variant, quantity, amount); the Shopify order is still made, no `Order:TakeOrganicOrder` |
| Unpaid Shopify checkout order (webhook) | one lead from this server, payment `cash`, order tag `RRM-LEAD` |
| Card order still unpaid after `RRM_UNPAID_AFTER_MIN` | one lead from this server, payment `cash`, tag `RRM-LEAD`; if the buyer pays later: card invoice + confirmation |
| Paid card order | **invoice + confirmation only** (v1.2.9: no lead; `RRM_PAID_LEADS=1` brings the lead back) |

Server leads also carry at the top level: `productKey`, `quantity` (bottles), `amount`, `subtotal`, `deliveryFee`, `city`, `currency`, `items[]` (`productKey`, `productId`, `variantId`, `handle`, `name`, `packages`, `bottles`, `unitPrice`, `lineTotal`). `RRM_CASH_INVOICES=1` brings back cash invoices. Log lines: `RRM LEAD SENT | #1080 | cash | …`, `RRM UNPAID CARD ORDER -> cash lead | …`.

## RRM invoices (v1.2)

Every order is also created as an **invoice** in RRM (contract from RRM, do not change it; code: `rrm-invoice.js`).
On by default for organical.ge (`https://vitvli.com/process`, `https://vitvli.com/api/process`); `RRM_ORDER_URL=` (empty) = off.

| Order | Step 1 `Order:TakeOrganicOrder` | Step 2 `IOOrder:UpdateStatusFromOrganic` |
|---|---|---|
| Card (BOG), `POST /checkout`, **paid** (v1.2.4) | from the bank callback, `paymentMethod: 0` ("online payment") | right after step 1 |
| Card (BOG), **not paid** (v1.2.5) | 3 min after checkout, found by a look every minute, `paymentMethod: 1` (cash, so an operator can call) | if the buyer still pays later (bank page lives 30 min): the callback confirms this same invoice |
| Courier (cash), `POST /api/order/courier` (called by the theme) | right after the Shopify order is created, `paymentMethod: 1` | never |
| Shopify's own checkout, webhook `orders/create` | when Shopify reports the order, `1` (or `0` + step 2 if it is already paid) | only when paid |

- Body: `Order:TakeOrganicOrder:#<ORDER_JSON>##<city>#`, `text/plain; charset=utf-8`; every `#` sent as `\H`.
  `uId` = `ORG-<Shopify order number>`; dates in Georgia time (UTC+4) without offset; phone = 9 digits; `total` with delivery;
  `deliveryPrice` whole GEL; `items[].orderPrice` = unit price after discount; city argument `tbilisi` or the city in Latin letters.
- **Product keys:** RRM's `productKey` is the **Shopify product id**, one per product; a package is sent as that key ×
  bottles (qty multiplied, unit price divided). `rrm-products.json` lists every variant explicitly; a variant that is not
  there (new product / package) is sent with its product id and the number in its package name ("3 ფლაკონი" → 3).
  A line with no product id at all (custom line) stops the invoice: tag `RRM-NO-KEY`, log `RRM INVOICE NOT SENT`.
- **No duplicates** (RRM does not de-duplicate): what was sent is written on the Shopify order as tags — `RRM-<invoice>`,
  `RRM-PAID`, `RRM-UNKNOWN` — so a repeated callback / webhook / restart never sends again. Repeats only after a clear failure
  (connection refused, HTTP 5xx, `error:` answer), max 3. A timeout is never repeated: the order gets `RRM-UNKNOWN` and
  the log line `RRM INVOICE UNKNOWN - check RRM by hand`. If step 1 failed at checkout, the bank callback tries it again.
- Log lines: `RRM INVOICE CREATED`, `RRM INVOICE FAILED` (with the request body), `RRM INVOICE UNKNOWN`, `RRM INVOICE NOT SENT`,
  `RRM PAYMENT CONFIRMED`, `RRM PAYMENT NOT CONFIRMED`.
- Courier endpoint: JSON or form, from the store's pages only (Origin / Referer), rate limited, `request_id` makes a repeat
  return the same order. Creates a pending Shopify order tagged `Courier (cash)` with Shopify's prices + the delivery fee.
- Shopify checkout webhook: `POST /api/shopify/orders-create`, HMAC-checked with `SHOPIFY_CLIENT_SECRET`. Register once:
  `GET /test-shopify-webhook?token=<TEST_ENDPOINTS_TOKEN>&create=1`. Orders this server created and orders made in admin
  (`source_name` other than `web`) are skipped.
- Tests: `npm test` (unit tests for the body + an offline flow test with RRM on; nothing leaves the machine).

## Environment variables

See [deploy/env.example](deploy/env.example). Required:

- `APP_URL` – public base URL of this app (used for BOG callback/redirect URLs)
- `BOG_CLIENT_ID`, `BOG_CLIENT_SECRET`
- `SHOPIFY_SHOP`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`
- `META_PIXEL_ID`, `META_ACCESS_TOKEN`

Store: `STORE_NAME` (Organical), `STORE_DOMAIN` (organical.ge), `STORE_LOGO_URL` (`/assets/organical-logo.png`), `STORE_PHONE`,
`META_EVENT_ID_PREFIX` (`organical_purchase_`).

Optional: `PORT` (3000), `HOST` (127.0.0.1, or 0.0.0.0 on Render), `TRUST_PROXY` (`loopback`),
`SHIPPING_TBILISI` (7), `SHIPPING_OTHER` (9), `RRM_SOURCE_ID` (17 for organical.ge; empty = off), `RRM_API_BASE`, `RRM_ORDER_URL` / `RRM_STATUS_URL` (production for organical.ge; empty = invoices off), `RRM_PRODUCTS_FILE`, `RRM_UNPAID_AFTER_MIN` (3), `RRM_UNPAID_SWEEP_MIN` (1; 0 = off, `GET /test-rrm-unpaid?token=` runs one look), `META_GRAPH_VERSION`, `META_TEST_EVENT_CODE`, `TEST_ENDPOINTS_TOKEN`.

## Security notes

- `/api/bog/callback` does not trust the POSTed body. It re-reads the payment from BOG
  (`GET /payments/v1/receipt/{order_id}`) and marks the Shopify order paid only if BOG says
  `completed`, and the paid amount covers the order total.
- `/test-*` endpoints return 404 unless `TEST_ENDPOINTS_TOKEN` is set and passed as `?token=...`.
- `POST /checkout` is rate limited per IP (30 per 10 minutes) and accepts only `<digits>:<digits>` item lists (max 20 lines, 99 per line).
- `POST /checkout/pay` needs the signature printed on the amount-confirmation page (HMAC of the order id).

## Deploy on a Linux server (nginx + systemd)

```bash
# 1. Node.js LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs

# 2. App user + code
sudo useradd -r -s /usr/sbin/nologin organical
sudo git clone <REPO_URL> /opt/organical-bog-payment
sudo chown -R organical: /opt/organical-bog-payment
cd /opt/organical-bog-payment && sudo -u organical npm ci --omit=dev

# 3. Secrets
sudo install -m 600 -o root -g root deploy/env.example /etc/organical-bog-payment.env
sudo nano /etc/organical-bog-payment.env

# 4. Service
sudo cp deploy/organical-bog.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now organical-bog
journalctl -u organical-bog -f

# 5. nginx + TLS (edit server_name first)
sudo cp deploy/nginx-organical-bog.conf /etc/nginx/sites-available/organical-bog
sudo ln -s /etc/nginx/sites-available/organical-bog /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d pay.organical.ge
```

Updates (current server, no git checkout) – run from this folder in Git Bash:

```bash
tar --exclude=node_modules --exclude=.git -czf - . | ssh root@80.240.26.174 \
  'tar -xzf - -C /opt/organical-bog-payment --no-same-owner && chown -R organical: /opt/organical-bog-payment \
   && cd /opt/organical-bog-payment && sudo -u organical HOME=/var/lib/organical npm ci --omit=dev \
   && systemctl restart organical-bog && systemctl is-active organical-bog'
```

If the server later clones a git repo instead: `sudo bash /opt/organical-bog-payment/deploy/deploy.sh`
