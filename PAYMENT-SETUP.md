# Razorpay + Cash on Delivery — setup

## What was added
- Checkout now has **Pay online** (Razorpay: UPI, cards, netbanking, wallets, EMI, Pay Later) and **Cash on Delivery (+₹50)**.
- `server/server.js` — small Node backend (no npm install needed, Node 18+). It prices the cart itself
  (reading prices from index.html), creates the Razorpay order, verifies the payment signature,
  handles COD, and saves orders to `server/data/orders.json`.

## Run it
1. Razorpay Dashboard → Account & Settings → API Keys → generate **Test** keys.
2. `cd server && cp .env.example .env` → paste `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`.
3. In `index.html` CONFIG set `backendUrl: location.origin` (when this server hosts the site),
   or your server URL if the site is hosted elsewhere (then also set `ALLOWED_ORIGIN` in .env).
4. `node server.js` → open http://localhost:3000 and test with Razorpay test UPI/cards.
5. Go live: switch to `rzp_live_` keys after KYC, and add a webhook in Razorpay
   (URL `https://YOUR-DOMAIN/api/razorpay/webhook`, events `payment.captured` + `order.paid`,
   secret → `RAZORPAY_WEBHOOK_SECRET`). The webhook marks orders paid even if the customer closes the tab.

## Payment methods
Razorpay shows whichever methods are enabled for your account:
Dashboard → Settings → Configuration → Payment Methods (UPI, Cards, Netbanking, Wallets, EMI, Pay Later).

## COD fee
`codFee: 50` in index.html CONFIG (display) and `COD_FEE=50` in server/.env (the real charge).
Optional `COD_MAX_ORDER` limits COD to orders below a value.

## See your orders
`GET /api/admin/orders` with header `Authorization: Bearer <ADMIN_TOKEN>`.
Status: `paid` (online), `placed` (COD), `created` (online payment started but not completed).

## Notes
- Never put the Key Secret in index.html — only the server uses it.
- Needs a host that runs Node (VPS, Render, Railway, etc.), not plain static hosting.
- Without `backendUrl`, the site stays in the old demo mode (order-enquiry email).
