# Pocket - The Shawarma Spot

Pocket is a multi-branch food ordering and operations platform for a shawarma
business. It includes a public customer website, an authenticated admin portal,
and a cashier-focused POS workspace backed by one Express API and PostgreSQL
database.

## Repository

```text
.
|-- apps
|   |-- api       Express + Prisma REST API
|   |-- web       Next.js customer site, admin portal, and POS
|   `-- desktop   Electron wrappers for the POS and Admin workspaces
|-- prisma        Schema, migrations, and local seed scripts
|-- scripts       Deployment and permission-registry validation scripts
|-- ecosystem.config.js
`-- .env.example
```

## Stack

- Next.js 14, React, TypeScript, and Tailwind CSS
- Express, TypeScript, and Zod validation
- PostgreSQL and Prisma
- JWT authentication with HTTP-only cookies
- Branch-scoped data access and centralized route permissions
- Helmet, CORS allowlisting, CSRF checks, rate limits, and audit logging

## Current Product Areas

### Public website

- Branch-aware catalog, prices, availability, search, menu, cart, and product pages
- Guest checkout without requiring customer login or signup
- Delivery and pickup checkout modes
- Pakistan-time shop and delivery availability banners and schedules
- Delivery sectors and generated sub-sectors
- Pickup slots within the current shop-hours window, plus Fast pickup
- Cash on Delivery for delivery orders and pay-at-counter pickup orders
- Branch-specific coupons and server-side checkout validation
- Product customization, meal customization for supported products, and Box of 6
- Order tracking, receipts, and responsive customer navigation

### POS

- Counter checkout for dine-in, takeaway, delivery, Foodpanda, Golootlo, Nascon Stall, and online pickup orders
- Active order queue, watch-later flow, order history, editing, deletion, receipts,
  payment status, and payment-method capture
- Delivery rider assignment and WhatsApp dispatch
- Pickup orders enter the queue as takeaway orders and show their requested pickup time
- JazzCash 10% Off can be toggled in Promotions. While active, JazzCash is the
  first and default order type for new POS tickets. Payment choices remain Cash,
  Easypaisa and JazzCash. The normal discount fields start at 10% and remain
  editable: cashiers can change the percentage, choose a fixed amount, or enter
  zero. The API defaults to 10% only when no discount is supplied, rounds to the
  nearest paisa, and records the chosen amount once. Reopening retains the saved
  type/value; statistics use the actual discount, including overrides.
  Create/edit flows record the promotion name and discount; disabled promotions
  reject JazzCash order types. Existing completed receipts keep their saved offer.
  Promotions shows branch-scoped all-time/today/business-day performance, payment
  totals and trends. Overview, analytics, orders, audit and PDFs label JazzCash
  separately from its payment method. Cancelled/refunded/failed JazzCash offer
  orders are excluded from promotion statistics; toggling off retains history.
- Nascon Stall can be enabled from Promotions; its POS orders are tagged and shown with red queue cards
- Realtime incoming delivery and pickup notifications with browser sound controls
- Branch-specific catalog, pricing, availability, and product ordering
- Burgers retains the former Sliders category and its existing product links.
  Zinger + Fries (Rs 350), Chicken Soup (Rs 150), and Hot Chocolate (Rs 150)
  are available in POS and the public menu. Chicken Soup and Hot Chocolate are
  in Winter Special, which is shown last. Product photos can be replaced through
  Admin Products.
- Golootlo Deals offers two shawarmas for Rs 550, three wraps for Rs 1,700, or
  one wrap and one chiller for Rs 1,000. Every item has an independent required
  flavour choice, including free items. Regular menu items can share the cart.
- Cashiers explicitly select Golootlo for its exclusive deals. Golootlo orders
  accept Cash, Easypaisa, JazzCash or Golootlo; Foodpanda keeps its payout-only
  payment and required external order number. Golootlo uses normal Pocket tickets.

### Admin portal

Main routes include:

- Overview
- Business Analytics and Product Analytics
- Products and branch-specific product ordering
- Website Control
- Promotions and coupon management
- Users and staff permissions
- Inventory
- Orders, Order Audit, Customers, and Delivery
- Expenses
- Capital: Loans, Investments, and Savings
- Finances, Daily Closing, and Foodpanda Settlements
- Foodpanda
- Business Health

Admin and POS access are controlled through the permission registry in
`apps/api/src/lib/permissions.ts`. Super Admin has unrestricted access to
registered routes. Staff accounts receive only explicitly selected permissions.
Riders are user accounts for delivery assignment and do not receive admin or
POS permissions.

## Business Rules

- Reporting uses Pakistan time (`Asia/Karachi`) with a 6:00 AM to 6:00 AM
  business day.
- The selected branch is held in the shared branch context. Super Admin can
  switch branches; other users are restricted to assigned branches.
- Product catalog prices and availability are branch-specific through
  `BranchProduct`.
- Nullable `Product.requiredServiceType` restricts the three Golootlo deals to
  POS Golootlo orders. Name/category edits preserve this restriction. Public
  catalogs, product details, cart/favorites and both checkout paths exclude or
  reject restricted products. Golootlo choice slots are fixed; active flavour
  products and branch availability supply their options at no surcharge.
- Golootlo payments are derived gross receivables from paid, non-cancelled
  order totals, labelled "Golootlo receivables - payouts not tracked" in finance
  and daily closing. They never enter the three wallets. Golootlo orders paid
  through Cash/Easypaisa/JazzCash enter those wallets normally. Order edits,
  refunds, cancellations and deletions change the derived receivables. There
  is no external redemption integration, payout recording or assumed Golootlo
  commission. Reports show Golootlo as a separate channel and count bundle
  revenue only once. Bundle stock quantities include paid and free items.
- Products are managed with a single-image editor. Slugs and legacy merchandising
  fields remain backend-compatible but are not required in the active form.
- Product order controls use `BranchProduct.sortOrder`; manual moves can cross
  category boundaries, while newly created products are inserted after the last
  existing product in their selected category.
- Product recipes are edited under Inventory -> Retail Items. Product action
  links can open the matching recipe editor directly.
- Daily Closing reconciles Cash, Easypaisa, and JazzCash, including sales,
  expenses, loans, investments, transfers, additions, savings movements, and
  expected-versus-actual differences.
- Inventory deduction is controlled by a branch-specific toggle. Stock purchases
  and explicit inventory actions remain available when order deduction is paused.
- Inventory recipes support raw ingredients, retail items, nested prep items,
  weighted-average purchase costing, and automatic complete-batch prep production.
- Expense title favorites are branch-specific, retain their category, and can be
  removed without changing historical expense records.
- Packaging is retained for compatibility but excluded from current stock
  deduction and recipe costing.
- Capital partner cards show **current holdings**: share transfers move the
  corresponding proportional committed, paid and unpaid capital to the recipient.
  The original commitment/payment records, their dates, branch/source cash flows
  and audit history stay attached to their original entries. Payment selectors
  identify the current holders; a payment on a shared original commitment is
  allocated proportionately across those holders.
- Equity is derived by replaying commitments, payments and transfers in effective
  date/creation order. Transfers use their recorded contribution reference amount,
  fixing the capital basis acquired at that time; later funding dilutes current
  holders instead of reapplying old percentages to a new denominator. Full exits
  remain exactly zero. Initial/active commitment-based equity is preserved; after
  a full exit, a fresh commitment only becomes equity-bearing once funded, or
  equity can return through an incoming transfer. Unfunded re-entry commitments
  remain visible but are excluded from equity and the 1% reference price. Active
  partner counts exclude zero-equity partners.
  A newly entered commitment is recognised for ownership after already-recorded
  share transfers even if its entered date is earlier, so backdating new capital
  cannot undo a full exit. Original ledger dates and cash-flow dates remain intact.
- Commitment owner, amount and date cannot be changed or deleted after that
  commitment has transferred holdings; notes and original history remain available.
  New capital requires a new commitment. Partners with share transfers must be
  retained rather than cascade-deleting their history. Transfer creates/edits/deletes
  and commitment/payment changes validate the resulting ledger in a serializable
  transaction. Invalid backdated/dependent transfers are rejected; pre-existing
  inconsistent transfers are flagged in the current-holdings view without showing
  negative ownership. Monetary allocations reconcile to the paisa across partners.
- Deployments run migrations and builds only. Production catalog data is not
  reseeded or overwritten during deployment.
- Business Health remains available by route but is currently hidden from the
  admin sidebar.
- New online delivery and pickup orders show only Accept in the POS queue until
  staff accepts them.
- Overview includes a Super Admin-only **Download investor PDF** button. Each
  click generates a confidential, uncached PDF from a read-only database snapshot
  covering 1 June 2026 at 06:00 Pakistan time through generation, across all branches
  (including inactive branches), independent of Overview filters. The authenticated
  `GET /api/admin/dashboard/investor-report` endpoint also enforces Super Admin access.
  The PDF includes monthly traction, expenses, channel/branch mix, products, customer
  repeat behaviour, capital, settlements, data quality and labelled growth scenarios.
  Sales include paid or fulfilled orders, excluding cancelled/refunded/failed orders;
  other open or unverified orders are disclosed separately. Foodpanda fees use the
  existing 38% estimate, with recorded settlements shown separately. Paid expenses
  include stock purchases once; unpaid fixed bills are disclosed separately. The
  indicative surplus is not audited profit or historical COGS. No records or fixed
  expense occurrences are created by exporting, and no customer contact information
  is included in the PDF.
- Overview also has a Super Admin-only **Download P&L PDF** button. The authenticated
  `GET /api/admin/dashboard/profit-loss-report` generates an uncached PDF for the
  last fully closed Pakistan business month (06:00 on the first through 06:00 on
  the next first), across all branches including inactive ones. For example, an
  export on 5 November 2026 covers October 2026, independent of Overview filters.
  The statement includes sales excluding recorded sales tax, delivery income,
  discounts, category/title expense detail with narrations, and provisional profit
  or loss. It uses the investor report's paid-or-fulfilled order eligibility.
  Recorded unpaid fixed bills are included as costs; absent occurrences are not
  generated. Stock purchases are expensed on a recorded-cost basis rather than
  claimed as verified COGS. Explicitly named Foodpanda commission/fee/charge/deduction
  expense entries replace the 38% estimate; otherwise that estimate is added once.
  Differently labelled or incomplete fee entries require review. Borrowings, capital,
  repayments, transfers and settlement receipts are excluded from operating results.
  No supplied workbook figures, formulas, hotel tax rates or organisation details
  are imported. The reference workbook is not required at runtime.

## Local Development

1. Copy the environment template and set a local PostgreSQL connection:

```bash
cp .env.example .env
```

```env
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/pocket?schema=public"
```

2. Install dependencies:

```bash
npm install
```

3. Generate Prisma Client and apply migrations:

```bash
npx prisma generate
npx prisma migrate dev
```

4. For a fresh local/demo database only, run the seed:

```bash
npm run prisma:seed
```

The seed is for local setup. It must not be used as a production deployment
step because production catalog prices, images, availability, recipes, and
operational history must remain unchanged.

5. Start the API and website:

```bash
npm run dev
```

- Website: `http://localhost:3000`
- API: `http://localhost:4000`
- Admin login: `http://localhost:3000/admin/login`
- POS login: `http://localhost:3000/pos/login`

The public website does not expose the admin login in its customer footer.

## Environment

See `.env.example` for the supported variables:

- `DATABASE_URL`
- `API_PORT`
- `WEB_URL`
- `WEB_ORIGINS`
- `API_URL`
- `JWT_SECRET`
- `AUTH_SESSION_DAYS` (default: 30; controls both JWT and browser-cookie lifetime)
- `TRUST_PROXY`
- `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD`
- `INITIAL_POS_EMAIL` and `INITIAL_POS_PASSWORD`

Bootstrap credentials are environment-controlled. Do not commit production
credentials or reuse local demo passwords in production.

## Useful Commands

```bash
npm run lint
npm run build
npm run prisma:generate
npm run prisma:migrate
npm run validate:permissions
npm run test:investor-report --workspace @pocket/api
npm run test:profit-loss-report --workspace @pocket/api
npm run test:investment-positions --workspace @pocket/api
```

The permission validation command checks protected admin API routes against the
central permission registry.

## API Surface

The API is mounted under `/api` and includes:

- Public catalog, branches, storefront status, coupons, tracking, receipts, and checkout
- Auth login, admin login, POS login, logout, and session inspection
- Customer profile, cart, favorites, and order compatibility endpoints
- Admin dashboard, analytics, products, categories, promotions, coupons, website
  settings, users, branches, inventory, recipes, expenses, finance, daily closing,
  capital, delivery, order audit, customers, Foodpanda, and settlements
- POS catalog, checkout, order editing, lookup, receipts, and promotion data
- Operations queue, realtime incoming-order events, rider assignment, order status,
  payment status, receipt events, and permanent order deletion

Routes are implemented in `apps/api/src/routes`. Branch and permission checks are
enforced server-side; client-supplied branch values are not trusted for access
control.

## Deployment

`scripts/deploy.sh` is used by the deployment workflow. It:

1. Checks out the requested commit.
2. Restores environment files kept outside the repository.
3. Runs `npm ci`.
4. Generates Prisma Client and runs `prisma migrate deploy` for the API.
5. Builds the selected workspace.
6. Reloads the PM2 process and performs a health check.

It does not run `prisma:seed`.

The workflow waits for a successful backend deployment before releasing frontend
changes when both apps change. Golootlo deploys enum additions in
`20261108120000_golootlo_enums` before the additive catalog/metadata migration
`20261108121000_golootlo_deals`. Existing catalog values and branch prices are
not overwritten. Do not run the production seed to add these deals. Validate
with `npm run test:golootlo --workspace @pocket/api`, the existing API regression
suites, and `npm run build` before deployment.

Database migrations are additive unless explicitly reviewed otherwise. A failed
deployment can roll back application code, but an already-applied database
migration is not automatically rolled back.

## Documentation Rule

When adding or changing a user-facing route, admin tab, POS workflow, API
contract, data model, permission, or business-day rule, update this README in
the same change. Keep the feature list, route notes, setup commands, and any
operational safety notes aligned with the implementation.

For desktop-specific packaging and printer instructions, see
`apps/desktop/README.md`.
