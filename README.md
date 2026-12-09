<p align="center">
  <img src="docs/logo.png" alt="CampusCanteen. Order Ahead. Skip the Queue." width="560">
</p>

<p align="center"><strong>A smarter way to order, prepare and collect food.</strong></p>

> **Live demo:** <https://campuscanteen-app.vercel.app> (website on Vercel, API on Render's free
> plan, which sleeps when idle, so the first visit can take about a minute). Public sign-up is closed
> because email is not configured, so signing in needs a demonstration account. Payment has been
> checked with Razorpay in Test Mode on a local installation, not yet on this hosted address. See
> [before commercial use](#before-commercial-use).

CampusCanteen is a food ordering and pickup platform designed to cut queues, waiting and crowding at
busy food counters. Customers order ahead, staff accept, customers pay online and collect when the
food is ready. Customers, counter staff and administrators work on one platform.

It is intended for canteens, cafeterias, food courts, corporate dining, takeaway counters,
quick-service restaurants, educational institutions and small food businesses. One installation
currently serves one business with one or two food counters.

![CampusCanteen front page](docs/screenshots/home.jpg)

## Contents

[Features](#features) · [Screenshots](#screenshots) · [How it works](#how-it-works) ·
[Architecture](#architecture) · [Getting started](#getting-started) · [Payments](#payments) ·
[Security](#security) · [Testing](#testing) · [Performance](#performance) ·
[Deployment](#deployment) · [Limitations](#known-limitations)

## Features

### Customers

- A cinematic front page with rotating cooking videos and still pictures where video is unsuitable.
- Food counter selection, with a separate cart for each.
- Menu search, automatic menu sections and a Veg only filter.
- Current availability, stock and ordering hours.
- Pickup time selection, and payment only after staff accept, within a five-minute window with a countdown.
- Order status that updates by itself, with a warning when the screen may be out of date.
- Receipts, order history, cancellation before payment and account management.

### Staff

- Live order list for assigned counters, with filters and counts by status.
- Accept or reject, start preparing, mark ready and verify the customer's pickup PIN.
- Demand by pickup slot and a kitchen list.
- Menu items, prices, availability per counter and optional stock counts.
- Section suggestions while adding or editing an item.
- Open, close or schedule ordering for each counter, including pausing during a rush.
- Ordering windows, pickup slots, holidays, temporary closures and refunds.

Each staff action needs the matching permission and counter assignment.

### Administrators

- Create, disable and reset staff accounts, and sign people out.
- Assign counters and permissions.
- Manage the menu, availability and schedule across all counters.
- Review the audit log, reconcile payments and see flagged orders.

### Smart menu

Sections such as Biryani, Beverages and Snacks are worked out from an item's name and description
with simple word rules ([categorize.js](backend/src/services/categorize.js)). Staff can choose a
different section, and that choice is kept. Veg and Non-veg are recorded by staff and never guessed.

| Indicator | Shown when ([rules](backend/src/services/insights.js)) |
|---|---|
| Bestseller | Among the top three, with at least 10 units in 5 completed orders in 7 days |
| Trending | At least 10 units this week and 1.5 times the week before |
| Quick Pick | A median preparation time of 10 minutes or less over at least 5 single-dish orders |
| New | Added in the last 14 days, after the menu was first set up |
| Sold Out | The counted stock is used up |

An item shows at most one indicator, and none without enough history. There are no ratings, invented
sales figures or preparation promises.

## Screenshots

Taken from this release running locally with fictional accounts and a simulated payment gateway, so
the payment screens show the interface, not a real Razorpay transaction. The dish photographs are the
project owner's.

### Customer

| Menu | Checkout |
|---|---|
| ![Menu](docs/screenshots/menu.jpg) | ![Checkout](docs/screenshots/checkout.jpg) |

### Payment

| Customer: time left to pay | Staff: payment verified |
|---|---|
| ![Payment page with countdown](docs/screenshots/payment.jpg) | ![Staff view of a paid order](docs/screenshots/staff-paid.jpg) |

### Staff

| Orders | One order |
|---|---|
| ![Staff orders](docs/screenshots/staff-orders.jpg) | ![Staff order detail](docs/screenshots/staff-order.jpg) |

| Menu management | Editing an item |
|---|---|
| ![Menu management](docs/screenshots/staff-menu.jpg) | ![Menu item editor](docs/screenshots/menu-editor.jpg) |

### Administrator

![Staff account management](docs/screenshots/admin.jpg)

### Mobile

| Front page | Menu | Order tracking |
|---|---|---|
| ![Front page on a phone](docs/screenshots/mobile-home.jpg) | ![Menu on a phone](docs/screenshots/mobile-menu.jpg) | ![Order tracking on a phone](docs/screenshots/mobile-tracking.jpg) |

## How it works

1. **Order.** The customer picks a counter, items and a pickup time. The server calculates the total.
2. **Acceptance.** Staff accept or reject the order.
3. **Payment.** The customer pays within five minutes. The countdown follows the server's clock and
   Razorpay Checkout closes at the deadline.
4. **Preparation.** Staff update the order's progress.
5. **Ready.** The customer's order screen shows that the food is ready, with a pickup PIN.
6. **Collection.** Staff verify the PIN, the customer confirms, and the order is complete.

```mermaid
stateDiagram-v2
    [*] --> PENDING: order submitted
    PENDING --> ACCEPTED: staff accept
    PENDING --> REJECTED: staff reject
    PENDING --> CANCELLED
    PENDING --> EXPIRED
    ACCEPTED --> PAYMENT_VERIFIED: gateway confirms
    ACCEPTED --> CANCELLED
    ACCEPTED --> EXPIRED: payment window ends
    PAYMENT_VERIFIED --> PREPARING
    PREPARING --> READY
    READY --> PICKUP_VERIFIED: PIN matches
    PICKUP_VERIFIED --> COMPLETED
    PAYMENT_VERIFIED --> REFUND_PENDING
    PREPARING --> REFUND_PENDING
    READY --> REFUND_PENDING
    REFUND_PENDING --> REFUNDED
```

The server controls every transition with a conditional database update, so steps cannot be skipped.
Money that arrives for a closed order is marked for refund.

## Architecture

```mermaid
flowchart LR
    U["Customer, staff and admin<br/>browsers"] -->|HTTPS| N["Next.js frontend"]
    N -->|"/api rewrite"| A["Node.js and Express API"]
    A <--> D[("MongoDB<br/>replica set")]
    A <-->|"payments, signed webhooks"| R["Razorpay"]
    A -->|"verification codes"| E["Resend"]
    A -.->|"server-sent events: something changed"| U
```

The browser talks only to the frontend's address. Live updates carry no order data; they tell the page
to read again through the authorised API, and pages poll if the live connection is unavailable.

| Layer | Technology |
|---|---|
| Frontend | Next.js 16, React 18, plain responsive CSS |
| Backend | Node.js 22, Express 4, Zod validation, Helmet |
| Database | MongoDB with Mongoose 9 |
| Payments | Razorpay |
| Communication | REST APIs and server-sent events |
| Email | Resend (verification and recovery codes) |
| Tests and CI | Node test runner, Playwright, axe, GitHub Actions |
| Intended hosting | Vercel, Render, MongoDB Atlas |

```text
CampusCanteen/
├── frontend/
│   ├── public/          brand and front page media
│   ├── src/app/         pages
│   ├── src/components/
│   ├── src/lib/
│   ├── test/            unit tests
│   └── e2e/             browser tests
├── backend/
│   ├── src/             API, models, services
│   ├── scripts/         setup, backup, load testing
│   ├── test/
│   └── .env.example
├── docs/
└── render.yaml
```

## Getting started

Requires Node.js 22, npm and Git.

```bash
git clone https://github.com/DivyaShreeS09/CampusCanteen.git
cd CampusCanteen
```

### Quick demonstration, nothing to configure

This starts a temporary database, a simulated payment gateway and captured email.

```bash
cd backend
npm ci
node scripts/local-stack.js
```

In a second terminal, from the project root:

```bash
cd frontend
npm ci
BACKEND_URL=http://127.0.0.1:5199 npm run dev -- -p 3100
```

In PowerShell the last line is
`$env:BACKEND_URL="http://127.0.0.1:5199"; npm run dev -- -p 3100`.

Open <http://localhost:3100>. Temporary admin and staff sign-ins are at
<http://127.0.0.1:5198/fixtures>, and emailed codes at `http://127.0.0.1:5198/mail?to=<address>`.

### With your own database

MongoDB must run as a replica set (Atlas clusters do).

1. In `backend/`, copy `.env.example` to `.env` and set `MONGO_URI`.
2. Run `npm ci`, then `npm run migrate -- --apply`, `npm run create-admin` and `npm start`. The API
   listens on port 5001. `npm run seed:dev` adds a sample menu to an empty local database.
3. In `frontend/`, put `BACKEND_URL=http://localhost:5001` in `.env.local`, then run `npm ci` and
   `npm run dev`, and open <http://localhost:3000>.

### Environment variables

[backend/.env.example](backend/.env.example) has the full list. Never commit real values.

| Variable | Purpose |
|---|---|
| `NODE_ENV`, `PORT` | Environment (`production` enables strict startup checks) and port |
| `MONGO_URI` | MongoDB connection string |
| `APP_SECRET` | At least 32 random characters |
| `APP_ORIGINS` | Allowed frontend addresses; `https` in production |
| `TRUST_PROXY_HOPS` | Number of proxies in front of the server |
| `PAYMENT_PROVIDER` | `razorpay`, or `mock` outside production |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Gateway credentials |
| `PAYMENT_WINDOW_MINUTES` | Time to pay after acceptance |
| `MAIL_PROVIDER`, `RESEND_API_KEY`, `MAIL_FROM` | Email; the sender domain must be verified |
| `STUDENT_EMAIL_DOMAINS` | Optional list of allowed sign-up domains |

Frontend: `BACKEND_URL` is the API address. `NEXT_PUBLIC_COUNTER_MAIN_NAME`,
`NEXT_PUBLIC_COUNTER_SCAS_NAME` and `NEXT_PUBLIC_COUNTERS` rename or hide counters (the codes `MAIN`
and `SCAS` are what the database stores). All are read when the frontend is built.

## Payments

- Payment is available only after staff accept the order, for five minutes
  (`PAYMENT_WINDOW_MINUTES`). The server refuses to start a payment after that.
- Payment methods, including UPI, are offered by Razorpay Checkout according to the merchant account.
- Money paid in time but reported late is accepted; money paid after the window is marked for refund.
- The browser sends item IDs and quantities; prices are computed on the server.
- Checkout signatures and webhooks are verified, and the captured amount must match the order.
- If Razorpay will not show a payment that the browser reported with a valid signature, the order is
  settled only when Razorpay's own record of the order says it is fully paid for the right amount in
  rupees. Otherwise it stays unpaid, the screen says the payment is being confirmed (and does not offer
  to pay again), and the signed webhook or the next check settles it.
- The simulated gateway is refused in production.

Checked against Razorpay in **Test Mode** on a local installation with a temporary database:

| Case | Result |
|---|---|
| Razorpay Checkout opens with the order amount and the time left | Worked; UPI (including QR), cards, netbanking, wallet and pay later were listed |
| Successful netbanking payment | Verified by the server; customer and staff screens updated by themselves |
| Declined netbanking payment | Reported to the customer; the order stayed payable |
| Refund of a paid order, issued by staff | Created at Razorpay and processed; the order shows the refund as requested until the refund notification or a check completes it |
| Payment recorded once for one order | Razorpay held exactly one captured payment, for the order's amount, in INR |
| UPI or QR payment, cards, wallets | Not tried; Razorpay states that QR payment needs Live Mode |
| Webhooks | Not yet received from Razorpay on the hosted address; the endpoint rejects bad signatures. Webhook handling is tested with signed test requests only |
| Closing Checkout without paying | Not conclusive: the automated run could not dismiss Checkout |
| Repeated or forged confirmations, a wrong amount, expiry, late payment, Razorpay refusing a payment lookup | Tested with the simulated gateway only, not against Razorpay |
| The five minutes running out | Browser test with a skipped clock: the page stops offering payment |

- Use Razorpay **Test Mode** and an isolated database for demonstrations. Make no real transactions
  while testing.

Live payments additionally need authorised credentials, a settlement account, a verified webhook,
HTTPS and a reconciliation check.

## Security

- Passwords hashed with scrypt; sessions in `HttpOnly`, `SameSite` cookies with only a hash stored.
- CSRF tokens and an allowed-origin check on state-changing requests.
- Role-based and counter-specific authorisation on the server. Public registration creates customers
  only.
- Strict request validation and size limits.
- Server-side price calculation, payment signature and webhook verification.
- Idempotent order submission and once-only webhook processing.
- Rate limits on requests, sign-ins, email and writes.
- Content Security Policy and related response headers.
- Secrets come from environment variables and are never committed.

## Testing

Results for this release on Node 22.23.5, Windows 11, December 2026:

| Check | Result |
|---|---|
| Backend tests | 158 of 158 passed |
| Frontend unit tests | 26 of 26 passed |
| Browser tests, desktop and mobile | 68 passed, 0 skipped |
| Lint and production build | Clean |
| `npm audit`, frontend and backend | No known vulnerabilities |

The browser tests include one that waits and checks the payment countdown actually counts down, and
one that jumps the clock past the five minutes and checks that the page stops offering payment.

| Command | Run in | Covers |
|---|---|---|
| `npm test` | `backend/` | Authorisation, menu and categories, orders, payments, email, live updates, two servers, restarts, migration, limits |
| `npm test` | `frontend/` | Cart, menu, formatting, polling, live updates, API client |
| `npm run lint` | `frontend/` | Lint |
| `npm run build` | `frontend/` | Production build |
| `npm run test:e2e` | `frontend/` | Browser workflows and accessibility, desktop and mobile (first run: `npx playwright install chromium`) |
| `npm audit` | both | Known vulnerabilities in dependencies |

The automated tests use an in-memory database, a simulated gateway and captured email, so **they do
not cover Razorpay itself** (see [payments](#payments) for the manual check), email delivery or
hosting. Accessibility has not been checked by hand with a screen reader.

## Performance

### Front page

Cold load of the production build in Chrome, served from the same machine, so no real network
distance is included.

| Measure | Desktop 1440 px, unthrottled | Phone 390 px, 1.6 Mbit/s, 150 ms, 4× slower CPU |
|---|---|---|
| Largest contentful paint | 0.32 s | 1.30 s |
| Cumulative layout shift | 0.005 | 0.006 over 35 s (it was 0.37 before the hero caption was given its own row) |
| Transferred in the first 3 s | 10.1 MB, mostly video | 0.97 MB, no video |
| Transferred after watching | 24.6 MB after 70 s | 1.05 MB after 30 s |

The cooking videos are served as supplied (4–6 MB each). Phones show lightweight stills unless the
visitor presses play, and ordering does not depend on video.

### Server load

Measured in December 2026 on the server **before the CampusCanteen redesign** and not repeated since.
One laptop (Intel i7-14650HX, 16 GB) ran the server, database, simulated gateway and simulated users,
so these **do not predict hosted capacity**.

| Scenario | Highest passing result |
|---|---|
| Half browsing, half ordering once, one server | 1,000 concurrent users (p95 581 ms); 2,000 did not pass |
| Everyone ordering repeatedly, one server | 500 concurrent users (p95 401 ms); 1,000 did not pass |
| A 60-minute lunch period with 8,000 customers | 316,695 requests, none failed, p95 109 ms |

Held to 0.1 of a CPU core, as on a free hosting tier, no tested level passed.

## Deployment

**Current status.** A demonstration is online: the website
(<https://campuscanteen-app.vercel.app>, Vercel) calls the API (<https://campuscanteen-btvo.onrender.com>,
Render) which uses a MongoDB Atlas free cluster holding fictional data. Razorpay is in Test Mode.
Render's free service sleeps when idle, so the first request after a pause can take up to a minute.
This is a live demonstration, **not a production deployment**; see
[before commercial use](#before-commercial-use). The steps below recreate it.

1. **Database.** Create a MongoDB Atlas cluster and a user limited to this application's database.
   Allow only the addresses that need access.
2. **Prepare it.** From `backend/`, with `MONGO_URI` set for that terminal only, run
   `npm run migrate -- --apply` and `npm run create-admin`. The server will not start in production
   without the indexes. For fictional demonstration data instead, use a database whose name contains
   `demo` and run `node scripts/seed-demo.js`.
3. **Razorpay.** In Test Mode, create API keys, turn on automatic capture and choose a webhook secret.
4. **API (Render).** New Blueprint from [render.yaml](render.yaml). Leaving the email values empty
   keeps public sign-up closed.
5. **Frontend (Vercel).** Root directory `frontend`, with `BACKEND_URL` set to the API address.
6. **Connect.** Set `APP_ORIGINS` to the frontend's address and redeploy the API. Add
   `https://<api-host>/api/pay/webhook` in Razorpay with the events `payment.captured`,
   `payment.failed`, `order.paid`, `refund.created`, `refund.processed` and `refund.failed`.
7. **Verify** every workflow on a computer and a phone, and confirm `/health/ready` returns `200`.

**Check the plan terms.** Render's free services sleep when idle and are
[not meant for production](https://render.com/docs/free). Vercel's
[terms](https://vercel.com/legal/terms) limit the Hobby plan to personal or non-commercial use. Atlas
free clusters have [small limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/).
Free tiers are for demonstration, not production.

## Business benefits

| Challenge | CampusCanteen's approach |
|---|---|
| Long ordering queues | Ordering in advance |
| Crowding at the counter | Collection once the food is ready |
| Manual coordination | One staff dashboard |
| Unclear availability | Menu availability and stock |
| Payment confusion | Payment after acceptance |
| Peak-hour overload | Staff can pause ordering |
| Unorganised menus | Automatic section suggestions |
| Little order visibility | Order status tracking |

## Known limitations

- Pickup is same-day only.
- At most two food counters; their names can be changed.
- No push or email notification when food is ready; the customer sees it on the order screen.
- Section suggestions rely on words in names, mainly South Indian and common cafeteria food.
- Webhooks, UPI/QR payment and recovery of an unreported payment have not been tested against
  Razorpay itself.
- Razorpay sometimes answered "Access Denied" to API calls during testing, on single calls such as
  looking up one payment. It stopped without any change to the application, and the cause was not
  established (Razorpay lists IP allowlisting as a common cause). The recovery above covers it.
- Rate limits, caches and the email queue are per server instance.
- Next.js 16 treats React 18 as deprecated.

## Before commercial use

- Finish rehearsing payments in Razorpay Test Mode on the hosted address, including a delivered and
  a lost webhook.
- Set up email from a verified domain.
- Load test on the chosen hosting and database.
- Rehearse backup, restore and rollback.
- Use hosting plans whose terms allow commercial use.
- Settle data protection, staff onboarding, operating hours and business policies.
- Review accessibility by hand.

## Possible future enhancements

None of these exist yet: QR-based pickup, demand forecasting, inventory analytics, more languages,
configurable branding, operational analytics, installable web app, more payment providers,
multi-location management and better preparation-time estimates.

## Developer

**Divya Shree S**, Computer Science and Engineering (Artificial Intelligence and Machine Learning) ·
[DivyaShreeS09](https://github.com/DivyaShreeS09)

---

<p align="center"><strong>Good food should be worth the craving, not the waiting.</strong><br>
Order Ahead. Skip the Queue.</p>
