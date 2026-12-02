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
| Courier / pay on delivery | storefront theme → `POST /api/meta/purchase` (theme: `snippets/og-meta.liquid`) | after Shopify confirms the order form was sent |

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

| Order | Who tells RRM | When |
|---|---|---|
| Courier / contact forms | storefront theme (`snippets/rrm-contact-forwarder.liquid`) | when the form is sent |
| Card (BOG) | this server, from `/api/bog/callback` | after the bank confirms and the order is marked paid |

- `POST {RRM_API_BASE}/{RRM_SOURCE_ID}/contact` (default `https://vitvli.com/api/shopify/17/contact` for organical.ge), same JSON
  as the theme: `sourceId, id, formName ("card-payment"), createdAt, firstName, email, phone, message, fields[{key,value}]`.
  Fields: `შეკვეთის ნომერი`, `შეკვეთა`, `ჯამი`, `გადახდა`, `წყარო`, `ქალაქი`, `მისამართი`, `მიწოდება`, `სულ მიწოდებით`, `page`.
- `id` is fixed per Shopify order, RRM keeps one lead per id (answers `#1#` new / `#0#` already there), so repeated bank
  callbacks never duplicate a lead.
- It runs in the background with 3 tries; a CRM that is down cannot delay or fail a payment. Log lines: `RRM LEAD SENT` / `RRM LEAD FAILED`.
- Unpaid attempts (buyer left the bank page) are NOT sent.

## Environment variables

See [deploy/env.example](deploy/env.example). Required:

- `APP_URL` – public base URL of this app (used for BOG callback/redirect URLs)
- `BOG_CLIENT_ID`, `BOG_CLIENT_SECRET`
- `SHOPIFY_SHOP`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`
- `META_PIXEL_ID`, `META_ACCESS_TOKEN`

Store: `STORE_NAME` (Organical), `STORE_DOMAIN` (organical.ge), `STORE_LOGO_URL` (`/assets/organical-logo.png`), `STORE_PHONE`,
`META_EVENT_ID_PREFIX` (`organical_purchase_`).

Optional: `PORT` (3000), `HOST` (127.0.0.1, or 0.0.0.0 on Render), `TRUST_PROXY` (`loopback`),
`SHIPPING_TBILISI` (7), `SHIPPING_OTHER` (9), `RRM_SOURCE_ID` (17 for organical.ge; empty = off), `RRM_API_BASE`, `META_GRAPH_VERSION`, `META_TEST_EVENT_CODE`, `TEST_ENDPOINTS_TOKEN`.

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
