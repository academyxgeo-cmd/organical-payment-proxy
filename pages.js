// HTML pages shown to customers (checkout form, payment result, errors).
// Styled after the storefront (organical.ge): cream background, white cards,
// forest-green pill buttons with a lime icon circle, "OG Var" font.

export function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function money(amount) {
  return `${Number(amount || 0).toFixed(2)}₾`;
}

const ICONS = {
  lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7"/></svg>`,
  card: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5.5" width="18" height="13" rx="2.2"/><path d="M3 10h18M7 15h4"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  cross: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>`,
  arrow: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"/></svg>`,
  back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>`,
  phone: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4.5h3.2l1.6 4-2 1.3a10.5 10.5 0 0 0 6.4 6.4l1.3-2 4 1.6V19a1.5 1.5 0 0 1-1.6 1.5A15.5 15.5 0 0 1 3.5 6.1 1.5 1.5 0 0 1 5 4.5z"/></svg>`,
};

const CSS = `
@font-face {
  font-family: "OG Var";
  src: url("/assets/og-var.woff2") format("woff2");
  font-weight: 300 800;
  font-display: swap;
}
:root {
  --cream: #fafaf7; --paper: #ffffff; --mist: #eff3ec; --sage: #e4ecdf; --sand: #f4f2ec;
  --forest: #0b1f18; --ink: #14261c; --ink-2: #2b3d33; --muted: #5f6d64; --faint: #8b978e;
  --green: #3f7351; --moss: #6f8f4e; --lime: #b7dc8e; --lime-2: #9fcb73;
  --line: rgba(20, 38, 28, .11); --line-2: rgba(20, 38, 28, .2);
  --danger: #b4442f;
  --font: "OG Var", "Noto Sans Georgian", system-ui, -apple-system, "Segoe UI", sans-serif;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; min-height: 100vh; background: var(--cream); color: var(--ink);
  font-family: var(--font); font-size: 15px; line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
a { color: inherit; }
.shell { width: min(1120px, calc(100vw - 32px)); margin: 0 auto; padding: 16px 0 48px; }

/* Header: white floating bar like the storefront */
.bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  background: var(--paper); border-radius: 999px; padding: 10px 10px 10px 24px;
  box-shadow: 0 0 0 1px var(--line), 0 18px 40px -30px rgba(7, 26, 21, .45);
}
.bar__logo { display: block; line-height: 0; }
.bar__logo img { height: 20px; width: auto; }
.bar__logo span { font-weight: 800; font-size: 18px; color: var(--green); letter-spacing: .02em; }
.badge {
  display: inline-flex; align-items: center; gap: 8px; padding: 0 6px 0 16px; height: 40px;
  border-radius: 999px; background: var(--forest); color: #fff; font-size: 12.5px; font-weight: 600;
  white-space: nowrap;
}
.badge i, .btn i, .dot-icon {
  display: inline-grid; place-items: center; flex: none; border-radius: 50%;
  background: var(--lime); color: var(--forest);
}
.badge i { width: 28px; height: 28px; }
.badge svg { width: 15px; height: 15px; }

.back {
  display: flex; width: fit-content; align-items: center; gap: 4px; margin: 22px 0 14px; color: var(--muted);
  text-decoration: none; font-size: 13.5px; font-weight: 500;
}
.back svg { width: 16px; height: 16px; }
.back:hover { color: var(--ink); }

.eyebrow {
  display: inline-flex; align-items: center; gap: 8px; margin: 0 0 10px; color: var(--green);
  font-size: 11.5px; font-weight: 600; letter-spacing: .16em;
}
.eyebrow::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--green); }
h1 { margin: 0 0 6px; font-size: clamp(26px, 3.4vw, 34px); line-height: 1.15; font-weight: 720; letter-spacing: -.01em; }
.lead { margin: 0; color: var(--muted); max-width: 52ch; }

/* Steps */
.steps { display: flex; align-items: center; gap: 10px; margin: 22px 0 26px; padding: 0; list-style: none; flex-wrap: wrap; }
.steps li { display: flex; align-items: center; gap: 8px; color: var(--faint); font-size: 13px; font-weight: 600; }
.steps li b {
  display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%;
  box-shadow: inset 0 0 0 1.5px var(--line-2); font-size: 12px;
}
.steps li.is-on { color: var(--ink); }
.steps li.is-on b { background: var(--forest); color: var(--lime); box-shadow: none; }
.steps li.is-done b { background: var(--lime); color: var(--forest); box-shadow: none; }
.steps .sep { width: 28px; height: 1.5px; background: var(--line-2); }

/* Layout */
.grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr); gap: 20px; align-items: start; }
.card {
  background: var(--paper); border-radius: 28px; padding: 28px;
  box-shadow: 0 0 0 1px var(--line), 0 30px 60px -48px rgba(7, 26, 21, .5);
}
.card h2 { margin: 0 0 16px; font-size: 17px; font-weight: 700; }
.card h2 + .group { margin-top: 0; }
.group + .group { margin-top: 26px; padding-top: 24px; border-top: 1px solid var(--line); }

/* Form */
.row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.field { margin-bottom: 14px; }
.field label { display: block; margin: 0 0 7px; font-size: 13px; font-weight: 600; color: var(--ink-2); }
.field label small { font-weight: 500; color: var(--faint); }
.input {
  display: flex; align-items: center; height: 52px; border-radius: 14px; background: var(--paper);
  box-shadow: inset 0 0 0 1px var(--line-2); transition: box-shadow .2s;
}
.input:focus-within { box-shadow: inset 0 0 0 1.5px var(--green), 0 0 0 4px rgba(183, 220, 142, .45); }
.input input {
  flex: 1; min-width: 0; height: 100%; border: 0; outline: 0; background: transparent;
  padding: 0 16px; font: 500 15px/1 var(--font); color: var(--ink);
}
.input input::placeholder { color: var(--faint); font-weight: 400; }
.input .prefix { padding-left: 16px; color: var(--muted); font-weight: 600; font-size: 15px; }
.input .prefix + input { padding-left: 8px; }
.field.has-error .input { box-shadow: inset 0 0 0 1.5px var(--danger); }

.btn {
  display: flex; align-items: center; justify-content: space-between; gap: 14px; width: 100%;
  height: 60px; padding: 0 8px 0 24px; border: 0; border-radius: 999px; cursor: pointer;
  background: var(--forest); color: #fff; font: 600 15px/1.2 var(--font); text-decoration: none;
  box-shadow: 0 22px 44px -22px rgba(7, 26, 21, .5); transition: transform .2s, background .2s;
}
.btn:hover { background: #10302a; }
.btn:active { transform: scale(.99); }
.btn i { width: 44px; height: 44px; }
.btn__end { display: inline-flex; align-items: center; gap: 12px; }
.btn__end em { font-style: normal; font-weight: 700; color: var(--lime); white-space: nowrap; }
.btn [data-label] { text-align: left; }
.btn i svg { width: 20px; height: 20px; }
.btn[disabled] { cursor: progress; opacity: .85; }
.btn .spin { display: none; width: 20px; height: 20px; border-radius: 50%; border: 2.5px solid rgba(11,31,24,.25); border-top-color: var(--forest); animation: spin .8s linear infinite; }
.btn.is-busy .spin { display: block; }
.btn.is-busy i svg { display: none; }
@keyframes spin { to { transform: rotate(360deg); } }
.btn--ghost { background: transparent; color: var(--ink); box-shadow: inset 0 0 0 1.5px var(--line-2); justify-content: center; height: 54px; padding: 0 22px; }
.btn--ghost:hover { background: var(--mist); }

.note { margin: 14px 4px 0; color: var(--muted); font-size: 12.5px; line-height: 1.5; text-align: center; }
.note b { color: var(--ink-2); font-weight: 600; }

/* Summary */
.summary { position: sticky; top: 16px; }
.prod { display: grid; gap: 18px; }
.prod__img {
  display: grid; place-items: center; aspect-ratio: 4 / 3; border-radius: 20px; overflow: hidden;
  background: radial-gradient(circle at 50% 40%, #fff 0%, var(--mist) 70%);
}
.prod__img img { width: 100%; height: 100%; object-fit: contain; padding: 18px; }
.prod__img .ph { width: 46%; opacity: .5; }
.prod__title { margin: 0; font-size: 19px; font-weight: 720; line-height: 1.25; }
.prod__variant { margin: 4px 0 0; color: var(--muted); font-size: 13.5px; }
.lines { margin: 18px 0 0; padding: 0; list-style: none; }
.lines li { display: flex; justify-content: space-between; gap: 12px; padding: 11px 0; border-top: 1px solid var(--line); color: var(--ink-2); }
.lines li span:last-child { font-weight: 600; color: var(--ink); }
.lines .free { color: var(--green) !important; }
.total {
  display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-top: 6px;
  padding: 16px 18px; border-radius: 18px; background: var(--mist);
}
.total span { font-weight: 600; }
.total strong { font-size: 24px; font-weight: 760; letter-spacing: -.01em; }

.help {
  display: flex; align-items: center; gap: 12px; margin-top: 16px; padding: 14px 16px;
  border-radius: 18px; box-shadow: inset 0 0 0 1px var(--line); text-decoration: none;
}
.help .dot-icon { width: 38px; height: 38px; background: var(--sage); color: var(--green); }
.help .dot-icon svg { width: 18px; height: 18px; }
.help small { display: block; color: var(--muted); font-size: 12px; }
.help b { font-weight: 700; color: var(--green); }

.foot { margin-top: 28px; text-align: center; color: var(--faint); font-size: 12px; }

/* Result pages */
.result { max-width: 560px; margin: 48px auto 0; text-align: center; padding: 40px 32px 32px; }
.result .mark { display: grid; place-items: center; width: 76px; height: 76px; margin: 0 auto 22px; border-radius: 50%; }
.result .mark svg { width: 34px; height: 34px; }
.result .mark--ok { background: var(--lime); color: var(--forest); box-shadow: 0 0 0 10px rgba(183, 220, 142, .3); }
.result .mark--fail { background: var(--sand); color: var(--danger); box-shadow: 0 0 0 10px rgba(180, 68, 47, .08); }
.result .lead { margin: 0 auto; }
.order-chip { display: inline-block; margin: 18px 0 4px; padding: 8px 16px; border-radius: 999px; background: var(--mist); font-weight: 700; }
.actions { display: grid; gap: 10px; margin-top: 26px; }
.result .help { text-align: left; }

@media (max-width: 880px) {
  .grid { grid-template-columns: 1fr; }
  .summary { position: static; order: -1; }
  .prod { grid-template-columns: 88px 1fr; align-items: center; gap: 14px; }
  .prod__img { aspect-ratio: 1; border-radius: 16px; }
  .prod__img img { padding: 8px; }
  .prod__title { font-size: 16px; }
  .summary .help { display: none; }
}
@media (max-width: 560px) {
  .shell { width: calc(100vw - 24px); padding-top: 12px; }
  .bar { padding-left: 18px; }
  .bar__logo img { height: 16px; }
  .badge { padding: 0 4px 0 12px; height: 36px; font-size: 12px; }
  .badge i { width: 26px; height: 26px; }
  .card { padding: 20px; border-radius: 24px; }
  .row { grid-template-columns: 1fr; gap: 0; }
  .steps { gap: 8px; margin: 18px 0 20px; }
  .steps .sep { width: 14px; }
  .steps li span { display: none; }
  .steps li.is-on span { display: inline; }
  .result { margin-top: 24px; padding: 32px 20px 22px; }
}
`;

function layout(store, { title, body, script = "" }) {
  const logo = store.logoUrl
    ? `<img src="${escapeHtml(store.logoUrl)}" alt="${escapeHtml(store.name)}" width="145" height="20" />`
    : `<span>${escapeHtml(store.name)}</span>`;

  return `<!doctype html>
<html lang="ka">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="robots" content="noindex" />
<meta name="theme-color" content="#fafaf7" />
<title>${escapeHtml(title)} | ${escapeHtml(store.name)}</title>
<link rel="preload" href="/assets/og-var.woff2" as="font" type="font/woff2" crossorigin />
<style>${CSS}</style>
</head>
<body>
<main class="shell">
  <header class="bar">
    <a class="bar__logo" href="${escapeHtml(store.url)}">${logo}</a>
    <span class="badge">დაცული გადახდა <i>${ICONS.lock}</i></span>
  </header>
  ${body}
  <p class="foot">© ${escapeHtml(store.domain)} · გადახდა მუშავდება საქართველოს ბანკის მიერ</p>
</main>
${script}
</body>
</html>`;
}

function helpBlock(store) {
  if (!store.phone) return "";
  const tel = store.phone.replace(/[^\d+]/g, "");
  return `<a class="help" href="tel:${escapeHtml(tel)}">
    <span class="dot-icon">${ICONS.phone}</span>
    <span><small>გაქვთ კითხვა?</small><b>${escapeHtml(store.phone)}</b></span>
  </a>`;
}

function steps(active) {
  const items = ["მონაცემები", "გადახდა", "დადასტურება"];
  return `<ol class="steps">${items
    .map((label, i) => {
      const n = i + 1;
      const cls = n < active ? "is-done" : n === active ? "is-on" : "";
      const mark = n < active ? ICONS.check.replace("<svg ", '<svg width="13" height="13" ') : n;
      return `${i ? '<li class="sep" aria-hidden="true"></li>' : ""}<li class="${cls}"><b>${mark}</b><span>${label}</span></li>`;
    })
    .join("")}</ol>`;
}

const CITIES = ["თბილისი", "ბათუმი", "ქუთაისი", "რუსთავი", "გორი", "ზუგდიდი", "ფოთი", "თელავი", "ხაშური", "სამტრედია", "ზესტაფონი", "მარნეული", "ახალციხე", "ოზურგეთი", "ქობულეთი", "მცხეთა"];

// items: [{ variantId, quantity }] - posted back as "items" (id:qty,id:qty).
// shipping: { tbilisi, other } - delivery fee in GEL; the page shows it as soon as a city is typed.
// price / titles / image come from the link and are display only: the server charges what Shopify says,
// and if that differs from the total shown here the buyer is asked to confirm the real amount.
export function renderCheckoutPage(store, { items, quantity, productTitle, variantTitle, price, imageUrl, shipping }) {
  const total = price * quantity;
  const hasPrice = price > 0;
  const itemsValue = items.map((item) => `${item.variantId}:${item.quantity}`).join(",");

  const image = imageUrl
    ? `<img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(productTitle)}" />`
    : store.logoUrl
      ? `<img class="ph" src="${escapeHtml(store.logoUrl)}" alt="" />`
      : "";

  const body = `
  <a class="back" href="${escapeHtml(store.url)}" onclick="if (history.length > 1 && document.referrer) { history.back(); return false; }">${ICONS.back} დაბრუნება</a>
  <p class="eyebrow">შეკვეთის გაფორმება</p>
  <h1>თითქმის მზადაა</h1>
  <p class="lead">შეავსეთ მიწოდების მონაცემები. შემდეგ გადახვალთ საქართველოს ბანკის დაცულ გვერდზე და გადაიხდით ბარათით.</p>
  ${steps(1)}

  <div class="grid">
    <form class="card" method="POST" action="/checkout" id="checkout-form" novalidate>
      <input type="hidden" name="items" value="${escapeHtml(itemsValue)}" />
      <input type="hidden" name="client_total" value="" id="client-total" />

      <div class="group">
        <h2>საკონტაქტო მონაცემები</h2>
        <div class="row">
          <div class="field"><label for="f-first">სახელი</label><div class="input"><input id="f-first" name="first_name" autocomplete="given-name" required /></div></div>
          <div class="field"><label for="f-last">გვარი</label><div class="input"><input id="f-last" name="last_name" autocomplete="family-name" required /></div></div>
        </div>
        <div class="field"><label for="f-phone">ტელეფონი</label><div class="input"><span class="prefix">+995</span><input id="f-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel-national" placeholder="5XX XX XX XX" required /></div></div>
        <div class="field"><label for="f-email">ელფოსტა <small>(არასავალდებულო)</small></label><div class="input"><input id="f-email" name="email" type="email" inputmode="email" autocomplete="email" placeholder="example@mail.com" /></div></div>
      </div>

      <div class="group">
        <h2>მიწოდების მისამართი</h2>
        <div class="field"><label for="f-city">ქალაქი</label><div class="input"><input id="f-city" name="city" list="cities" autocomplete="address-level2" required /></div></div>
        <div class="field"><label for="f-addr">მისამართი</label><div class="input"><input id="f-addr" name="address1" autocomplete="street-address" placeholder="ქუჩა, სახლი, ბინა" required /></div></div>
        <datalist id="cities">${CITIES.map((c) => `<option value="${c}"></option>`).join("")}</datalist>
      </div>

      <button class="btn" type="submit" id="pay-btn">
        <span data-label>გადახდა ბარათით</span>
        <span class="btn__end">${hasPrice ? `<em data-total>${money(total)}</em>` : ""}<i><span class="spin"></span>${ICONS.card}</i></span>
      </button>
      <p class="note">დაჭერის შემდეგ გადახვალთ <b>საქართველოს ბანკის</b> დაცულ გვერდზე.<br />ბარათის მონაცემები ჩვენთან არ ინახება.</p>
    </form>

    <aside class="card summary">
      <h2>თქვენი შეკვეთა</h2>
      <div class="prod">
        <div class="prod__img">${image}</div>
        <div>
          <p class="prod__title">${escapeHtml(productTitle)}</p>
          ${variantTitle ? `<p class="prod__variant">${escapeHtml(variantTitle)}</p>` : ""}
        </div>
      </div>
      <ul class="lines">
        ${hasPrice ? `<li><span>ფასი</span><span>${money(price)}</span></li>` : ""}
        <li><span>რაოდენობა</span><span>${escapeHtml(quantity)}</span></li>
        <li><span>მიწოდება</span><span id="ship-fee">თბილისი ${money(shipping.tbilisi)} · სხვა ${money(shipping.other)}</span></li>
      </ul>
      <div class="total"><span>სულ</span><strong data-total>${hasPrice ? money(total) : "—"}</strong></div>
      ${helpBlock(store)}
    </aside>
  </div>`;

  // Validates required fields and locks the button after the first submit,
  // so a double click cannot create two Shopify orders.
  const script = `<script>
(function () {
  var form = document.getElementById("checkout-form");
  var btn = document.getElementById("pay-btn");
  var label = btn.querySelector("[data-label]");
  var original = label.textContent;

  // Delivery fee by city. Same rule as the server (isTbilisi in server.js); the server decides the real amount.
  var SHIP = ${JSON.stringify({ tbilisi: Number(shipping.tbilisi), other: Number(shipping.other) })};
  var SUBTOTAL = ${hasPrice ? Number(total.toFixed(2)) : "null"};
  var city = form.querySelector("input[name=city]");
  var feeEl = document.getElementById("ship-fee");
  var feeHint = feeEl.textContent;
  var clientTotal = document.getElementById("client-total");
  function gel(n) { return n.toFixed(2) + "₾"; }
  function isTbilisi(v) { return /^(?:(?:ქ|q|г)(?:\\.\\s*|\\s+)|(?:ქალაქი|город|city(?:\\s+of)?)\\s+)?(?:თბილის|tbilis|тбилис|tiflis)/.test(String(v).trim().toLowerCase()); }
  function showTotal(amount, final) {
    document.querySelectorAll("[data-total]").forEach(function (n) { n.textContent = amount == null ? "—" : gel(amount); });
    clientTotal.value = final && amount != null ? amount.toFixed(2) : "";
  }
  function updateDelivery() {
    if (!city.value.trim()) { feeEl.textContent = feeHint; showTotal(SUBTOTAL, false); return; }
    var fee = isTbilisi(city.value) ? SHIP.tbilisi : SHIP.other;
    feeEl.textContent = gel(fee);
    showTotal(SUBTOTAL == null ? null : SUBTOTAL + fee, true);
  }
  city.addEventListener("input", updateDelivery);
  city.addEventListener("change", updateDelivery);
  updateDelivery();

  form.addEventListener("submit", function (e) {
    updateDelivery();
    var firstBad = null;
    form.querySelectorAll("input[required]").forEach(function (input) {
      var field = input.closest(".field");
      var ok = input.value.trim().length > 0;
      if (input.name === "phone") ok = input.value.replace(/\\D/g, "").length >= 9;
      field.classList.toggle("has-error", !ok);
      if (!ok && !firstBad) firstBad = input;
    });
    var email = form.querySelector("input[name=email]");
    if (email.value.trim() && !email.checkValidity()) {
      email.closest(".field").classList.add("has-error");
      firstBad = firstBad || email;
    } else {
      email.closest(".field").classList.remove("has-error");
    }
    if (firstBad) { e.preventDefault(); firstBad.focus(); return; }
    if (btn.disabled) { e.preventDefault(); return; }
    btn.disabled = true;
    btn.classList.add("is-busy");
    label.textContent = "გადამისამართება...";
  });
  form.addEventListener("input", function (e) {
    var field = e.target.closest(".field");
    if (field) field.classList.remove("has-error");
  });
  // Coming back from the bank page with the browser's Back button.
  window.addEventListener("pageshow", function () {
    btn.disabled = false;
    btn.classList.remove("is-busy");
    label.textContent = original;
  });
})();
</script>`;

  return layout(store, { title: "შეკვეთის გაფორმება", body, script });
}

// Shown instead of going to the bank when the order's real total (from Shopify) is not the
// total the buyer saw. Lists what will be charged; "გადახდა" posts to /checkout/pay.
export function renderConfirmAmountPage(
  store,
  { orderId, orderName, source, signature, lines, shippingTitle, shippingPrice, total, shownTotal }
) {
  const body = `
  <a class="back" href="${escapeHtml(store.url)}/cart">${ICONS.back} კალათაში დაბრუნება</a>
  <p class="eyebrow">შეკვეთის გაფორმება</p>
  <h1>გადაამოწმეთ თანხა</h1>
  <p class="lead">შეკვეთის ჯამი განსხვავდება იმისგან, რაც მაღაზიაში გამოჩნდა (${money(shownTotal)}). გადახდამდე ნახეთ ზუსტი თანხა.</p>
  ${steps(1)}

  <section class="card" style="max-width:560px">
    <h2>შეკვეთა ${escapeHtml(orderName)}</h2>
    <ul class="lines" style="margin-top:0">
      ${lines
        .map(
          (line) =>
            `<li><span>${escapeHtml(line.title)} × ${escapeHtml(line.quantity)}</span><span>${money(line.price * line.quantity)}</span></li>`
        )
        .join("")}
      <li><span>${escapeHtml(shippingTitle)}</span><span>${money(shippingPrice)}</span></li>
    </ul>
    <div class="total"><span>სულ გადასახდელი</span><strong>${money(total)}</strong></div>

    <form method="POST" action="/checkout/pay" id="confirm-form" style="margin-top:18px">
      <input type="hidden" name="order" value="${escapeHtml(orderId)}" />
      <input type="hidden" name="source" value="${escapeHtml(source)}" />
      <input type="hidden" name="signature" value="${escapeHtml(signature)}" />
      <button class="btn" type="submit" id="pay-btn">
        <span data-label>გადახდა ბარათით</span>
        <span class="btn__end"><em>${money(total)}</em><i><span class="spin"></span>${ICONS.card}</i></span>
      </button>
    </form>
    <p class="note">დაჭერის შემდეგ გადახვალთ <b>საქართველოს ბანკის</b> დაცულ გვერდზე.</p>
    ${helpBlock(store)}
  </section>`;

  const script = `<script>
(function () {
  var form = document.getElementById("confirm-form");
  var btn = document.getElementById("pay-btn");
  form.addEventListener("submit", function (e) {
    if (btn.disabled) { e.preventDefault(); return; }
    btn.disabled = true;
    btn.classList.add("is-busy");
  });
  window.addEventListener("pageshow", function () {
    btn.disabled = false;
    btn.classList.remove("is-busy");
  });
})();
</script>`;

  return layout(store, { title: "გადაამოწმეთ თანხა", body, script });
}

export function renderPaymentSuccess(store, { orderName }) {
  const body = `
  <section class="card result">
    <div class="mark mark--ok">${ICONS.check}</div>
    <p class="eyebrow">შეკვეთა მიღებულია</p>
    <h1>გადახდა წარმატებულია</h1>
    ${orderName ? `<div class="order-chip">შეკვეთა ${escapeHtml(orderName)}</div>` : ""}
    <p class="lead">გმადლობთ! თქვენი შეკვეთა მიღებულია და მალე დამუშავდება.</p>
    <div class="actions">
      <a class="btn" href="${escapeHtml(store.url)}"><span>${escapeHtml(store.domain)}-ზე დაბრუნება</span><i>${ICONS.arrow}</i></a>
    </div>
    ${helpBlock(store)}
  </section>`;

  return layout(store, { title: "გადახდა წარმატებულია", body });
}

export function renderPaymentFailed(store, { orderName }) {
  const body = `
  <section class="card result">
    <div class="mark mark--fail">${ICONS.cross}</div>
    <p class="eyebrow">გადახდა შეწყდა</p>
    <h1>გადახდა ვერ შესრულდა</h1>
    ${orderName ? `<div class="order-chip">შეკვეთა ${escapeHtml(orderName)}</div>` : ""}
    <p class="lead">შეგიძლიათ სცადოთ თავიდან სხვა ბარათით, ან დაგვიკავშირდით და დაგეხმარებით.</p>
    <div class="actions">
      <a class="btn" href="${escapeHtml(store.url)}"><span>მაღაზიაში დაბრუნება</span><i>${ICONS.arrow}</i></a>
    </div>
    ${helpBlock(store)}
  </section>`;

  return layout(store, { title: "გადახდა ვერ შესრულდა", body });
}

export function renderErrorPage(store, { title, message }) {
  const body = `
  <section class="card result">
    <div class="mark mark--fail">${ICONS.cross}</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="lead">${escapeHtml(message)}</p>
    <div class="actions">
      <a class="btn" href="javascript:history.back()"><span>თავიდან ცდა</span><i>${ICONS.back}</i></a>
      <a class="btn btn--ghost" href="${escapeHtml(store.url)}">მაღაზიაში დაბრუნება</a>
    </div>
    ${helpBlock(store)}
  </section>`;

  return layout(store, { title, body });
}
