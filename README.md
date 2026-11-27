# organical-bog-payment

Node.js/Express bridge for Organical.ge BOG direct checkout (Shopify order → BOG payment → mark paid + Meta CAPI Purchase).
The store is configurable (`STORE_NAME`, `STORE_DOMAIN`), so the same code can serve another Shopify shop.

## Environment variables

See [deploy/env.example](deploy/env.example). Required:

- `APP_URL` – public base URL of this app (used for BOG callback/redirect URLs)
- `BOG_CLIENT_ID`, `BOG_CLIENT_SECRET`
- `SHOPIFY_SHOP`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`
- `META_PIXEL_ID`, `META_ACCESS_TOKEN`

Store: `STORE_NAME` (Organical), `STORE_DOMAIN` (organical.ge), `STORE_LOGO_URL` (`/assets/organical-logo.png`), `STORE_PHONE`,
`META_EVENT_ID_PREFIX` (`organical_purchase_`).

Optional: `PORT` (3000), `HOST` (127.0.0.1, or 0.0.0.0 on Render), `TRUST_PROXY` (`loopback`),
`META_GRAPH_VERSION`, `META_TEST_EVENT_CODE`, `TEST_ENDPOINTS_TOKEN`.

## Security notes

- `/api/bog/callback` does not trust the POSTed body. It re-reads the payment from BOG
  (`GET /payments/v1/receipt/{order_id}`) and marks the Shopify order paid only if BOG says
  `completed`, and the paid amount covers the order total.
- `/test-*` endpoints return 404 unless `TEST_ENDPOINTS_TOKEN` is set and passed as `?token=...`.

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
