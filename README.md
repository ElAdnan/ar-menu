# AR Menu — demo

Scan the QR code, the camera opens, and each dish appears life-size on your table. Swipe to see the next one.

- Homepage: https://eladnan.github.io/ar-menu/
- Static demo (GitHub Pages): https://eladnan.github.io/ar-menu/demo/
- Android Chrome: true AR. Move the phone over the table, then tap to place the dish.
- iPhone: the dish is shown over the camera feed and stays in place when you tilt the phone, plus a button that opens Apple's own AR viewer for the current dish.

## Adding a real dish scan
1. Scan the dish with KIRI Engine / Polycam / RealityScan and export it as **GLB** (keep it under about 5 MB).
2. Put it in `models/` with the dish id as the file name, e.g. `models/tacos.glb`.
3. Commit. Pages updates within about a minute.

Current menu: two real photogrammetry scans, `models/pizza.glb` and `models/sushi-boat.glb`. Their textures were resized and their geometry meshopt-compressed to keep each under about 3 MB.

## SaaS dashboard
- Dashboard: https://eladnan.github.io/ar-menu/admin/ (super admin: restaurants, users, plans; owners: their own restaurant, categories, dishes, GLB uploads, QR codes, views)
- Customer menu for any restaurant: https://eladnan.github.io/ar-menu/m/?r=<slug>&t=<table>
- Backend: Supabase project `ar-menu` (Auth + Postgres + Storage bucket `models`). Schema and security rules: `supabase/schema.sql`.
- Make someone super admin (SQL editor): `update profiles set role = 'super_admin' where email = 'you@example.com';`

## Table ordering (per restaurant)
- Super admin switches **Ordering enabled** in a restaurant's settings.
- Guests get an "Add to order" button and a cart in the AR menu; orders go through `place_order()` (prices are read from the database).
- Owners get an **Orders** tab with live updates, sound and browser notifications, and statuses New → Preparing → Ready → Served / Cancelled.
- POS: owners can request a POS connection (Clover, Square, Lightspeed, SumUp, Toast, other). It's shown to the super admin as "POS request" on the restaurant card; the integration itself is not built yet.
- SQL: `supabase/ordering.sql`

## Plans, subscriptions & coupons
- Two plans (edit in Dashboard → Plans): **Menu 3D** and **Menu 3D + Commande**. Each has a one-time setup fee (implementation + 3D dishes) and a monthly subscription; 0 shows as "on quote".
- Each restaurant has one subscription (Restaurant settings → Plan & subscription): plan, coupon, agreed setup/monthly price, status, start date. The order button follows the plan automatically.
- Coupons (Dashboard → Coupons): % or fixed amount, on setup / monthly / both, optional plan, dates and max uses. Guests can check a code in the quote form.
- Only the super admin creates restaurants. SQL: `supabase/plans_coupons.sql`
