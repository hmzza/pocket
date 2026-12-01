import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { JAZZCASH_PROMOTION_KEY, JAZZCASH_PROMOTION_NAME, percentageDiscount, readJazzcashPromotion, readJazzcashPromotionStats, saveJazzcashPromotion } from "../src/lib/promotions.js";
import { businessDayRange } from "../src/lib/business-day.js";
import { prisma } from "../src/lib/prisma.js";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/pocket_test";
process.env.JWT_SECRET = "jazzcash-promotion-test-secret";
const { buildPosOrderPayload, checkoutSchema } = await import("../src/routes/pos.js");
const branchId = "cbranchjazzcash000000000001";
function stub(target: any, name: string, fn: (...args: any[]) => any) {
  const original = target[name]; target[name] = fn;
  return () => { target[name] = original; };
}
const payload = (overrides: any = {}) => ({ ...checkoutSchema.parse({ serviceType: "JAZZCASH", paymentMethod: "CASH", items: [{ type: "manual", name: "Bill", quantity: 1, unitPrice: 1000 }], ...overrides }), branchId });

test("toggle starts off, records activation periods once, and leaves other settings alone", async () => {
  let setting: any = null;
  const client: any = { setting: {
    findUnique: async (q: any) => { assert.equal(q.where.key, JAZZCASH_PROMOTION_KEY); return setting; },
    upsert: async (q: any) => { assert.equal(q.where.key, JAZZCASH_PROMOTION_KEY); setting = { value: q.update.value }; }
  } };
  assert.equal((await readJazzcashPromotion(client)).isActive, false);
  await saveJazzcashPromotion(client, true); await saveJazzcashPromotion(client, true);
  assert.equal((await readJazzcashPromotion(client)).discountPercent, 10);
  assert.equal(setting.value.activePeriods.length, 1);
  await saveJazzcashPromotion(client, false); assert.ok(setting.value.activePeriods[0].end);
  await saveJazzcashPromotion(client, true); assert.equal(setting.value.activePeriods.length, 2);
});

test("JazzCash defaults to 10% but respects editable percentage, fixed and zero discounts", async (t) => {
  assert.equal(percentageDiscount(1.05, 10), .11); assert.equal(percentageDiscount(999.99, 10), 100); assert.equal(percentageDiscount(0, 10), 0);
  let active = true;
  const restore = [
    stub(prisma.setting, "findUnique", async (q: any) => ({ value: { isActive: q.where.key === JAZZCASH_PROMOTION_KEY && active } })),
    stub(prisma.product, "findMany", async () => []), stub(prisma.product, "findFirst", async () => null), stub(prisma.product, "findUnique", async () => null),
    stub(prisma.category, "findUnique", async () => null), stub(prisma.branchProduct, "findMany", async () => []),
    stub(prisma.branch, "findFirst", async () => ({ id: branchId }))
  ]; t.after(() => restore.reverse().forEach((fn) => fn()));
  for (const paymentMethod of ["CASH", "EASYPAISA", "JAZZCASH"]) {
    const result = await buildPosOrderPayload(payload({ paymentMethod }));
    assert.equal(result.totalAmount, 900); assert.equal(result.discountAmount, 100);
    assert.equal(result.promotionName, JAZZCASH_PROMOTION_NAME); assert.equal(result.promotionDiscountAmount, 100);
  }
  const multiple = await buildPosOrderPayload(payload({ items: [{ type: "manual", name: "Bill", quantity: 3, unitPrice: 350 }, { type: "manual", name: "Drink", quantity: 2, unitPrice: 150 }], discountType: "PERCENTAGE", discountValue: 50 }));
  assert.equal(multiple.subtotal, 1350); assert.equal(multiple.discountAmount, 675); assert.equal(multiple.totalAmount, 675);
  for (const [type, value, expected] of [["PERCENTAGE", 15, 150], ["FIXED", 125, 125], ["PERCENTAGE", 0, 0], ["FIXED", 0, 0], ["NONE", 0, 0], ["FIXED", 1500, 1000]] as const) {
    const result = await buildPosOrderPayload(payload({ discountType: type, discountValue: value }));
    assert.equal(result.discountAmount, expected); assert.equal(result.promotionDiscountAmount, expected); assert.equal(result.totalAmount, 1000 - expected);
  }
  const normal = await buildPosOrderPayload(payload({ serviceType: "INSHOP", paymentMethod: "JAZZCASH" }));
  assert.equal(normal.totalAmount, 1000); assert.equal(normal.promotionName, null);
  active = false;
  await assert.rejects(buildPosOrderPayload(payload()), /not active/);
  assert.throws(() => payload({ paymentMethod: "GOLOOTLO" }), /Golootlo/);
});

test("promotion statistics retain backdated history and use the selected Pakistan business day", async () => {
  const day = businessDayRange("2026-12-01");
  const rows = [
    { placedAt: new Date("2026-11-01T01:00:00Z"), subtotal: 1000, totalAmount: 800, promotionDiscountAmount: 200, paymentMethod: "CASH", items: [] },
    { placedAt: day.start, subtotal: 500, totalAmount: 475, promotionDiscountAmount: 25, paymentMethod: "EASYPAISA", items: [] },
    { placedAt: day.end, subtotal: 1500, totalAmount: 1500, promotionDiscountAmount: 0, paymentMethod: "JAZZCASH", items: [] }
  ];
  const client: any = { setting: { findUnique: async () => ({ value: { isActive: false, activePeriods: [{ start: "2026-12-01T10:00:00Z", end: "2026-12-01T12:00:00Z" }] } }) }, order: {
    count: async () => 6,
    findMany: async (q: any) => {
      assert.equal(q.where.branchId, branchId); assert.equal(q.where.promotionName, JAZZCASH_PROMOTION_NAME);
      assert.deepEqual(q.where.status, { not: "CANCELLED" }); assert.deepEqual(q.where.paymentStatus, { notIn: ["REFUNDED", "FAILED"] });
      assert.equal(q.where.OR, undefined);
      if (q.where.placedAt) { assert.deepEqual(q.where.placedAt, { gte: day.start, lte: day.end }); return rows.slice(1); }
      return rows;
    }
  } };
  const all = await readJazzcashPromotionStats(client, branchId, { preset: "all", label: "All time" });
  assert.equal(all.promotionOrders, 3); assert.equal(all.netRevenue, 2775); assert.equal(all.grossSales, 3000); assert.equal(all.promotionDiscount, 225);
  assert.equal(all.participationRate, 50); assert.equal(all.discountRate, 7.5);
  assert.deepEqual(all.paymentBreakdown, { CASH: 800, EASYPAISA: 475, JAZZCASH: 1500 });
  const period = await readJazzcashPromotionStats(client, branchId, { ...day, preset: "custom", label: "Business day" });
  assert.equal(period.netRevenue, 1975); assert.equal(period.trend.length, 1); assert.equal(period.trend[0]!.date, "2026-12-01");
});

test("branch-priced products, add-ons, quantities and manual lines all receive the same 10% bill discount", async (t) => {
  const product: any = {
    id: "cproductjazzcash00000000001", name: "Wrap", slug: "classic-wrap", isActive: true, requiredServiceType: null,
    category: { slug: "wraps", isActive: true }, basePrice: 500.05, branchPricing: [{ branchId, isAvailable: true, price: 400.05 }], bundleComponents: [],
    addOnGroups: [{ id: "cgroupjazzcash000000000001", name: "Sauce", minSelect: 0, maxSelect: 1, options: [{ id: "coptionjazzcash00000000001", name: "Extra sauce", priceDelta: 49.95, linkedProductId: null }] }]
  };
  const restore = [
    stub(prisma.setting, "findUnique", async (q: any) => ({ value: { isActive: q.where.key === JAZZCASH_PROMOTION_KEY } })),
    stub(prisma.product, "findMany", async (q: any) => q.include ? [product] : []), stub(prisma.product, "findFirst", async () => null), stub(prisma.product, "findUnique", async () => null),
    stub(prisma.category, "findUnique", async () => null), stub(prisma.branchProduct, "findMany", async () => []), stub(prisma.branch, "findFirst", async () => ({ id: branchId }))
  ]; t.after(() => restore.reverse().forEach((fn) => fn()));
  const result = await buildPosOrderPayload(payload({ items: [
    { type: "product", productId: product.id, quantity: 2, unitPrice: 1, selections: [{ groupId: product.addOnGroups[0].id, optionIds: [product.addOnGroups[0].options[0].id] }] },
    { type: "manual", name: "Soup", quantity: 1, unitPrice: 150 }
  ] }));
  assert.equal(result.normalizedItems[0]!.unitPrice, 450); assert.equal(result.normalizedItems[0]!.quantity, 2);
  assert.equal(result.subtotal, 1050); assert.equal(result.discountAmount, 105); assert.equal(result.totalAmount, 945);
});

test("API creation/editing enforces the active offer, saves one discount and preserves ticket numbering", async (t) => {
  const { createApp } = await import("../src/app.js"); const { signToken } = await import("../src/lib/auth.js"); const { env } = await import("../src/config.js");
  let active = true, stored: any;
  const save = (data: any) => (stored = { ...stored, ...data, id: "order", branch: { id: branchId, name: "Test" }, placedAt: stored?.placedAt ?? new Date(), ...(data.items ? { items: data.items.create.map((item: any) => ({ ...item, id: "line", addOns: item.addOns?.create ?? [], bundleComponents: item.bundleComponents?.create ?? [] })) } : {}) });
  const restore = [
    stub(prisma.user, "findUnique", async (q: any) => ({ id: q.where.id, isActive: true, role: { code: q.where.id === "super" ? "SUPER_ADMIN" : "POS_STAFF" }, email: "test@example.test", name: "Test", username: "test" })),
    stub(prisma.userPermission, "findMany", async () => [{ permission: { isActive: true, key: "POS" } }]),
    stub(prisma.branch, "findMany", async () => [{ id: branchId, name: "Test", slug: "test", isActive: true }]), stub(prisma.branch, "findFirst", async () => ({ id: branchId })),
    stub(prisma.setting, "findUnique", async (q: any) => ({ value: { isActive: q.where.key === JAZZCASH_PROMOTION_KEY && active } })),
    stub(prisma.setting, "upsert", async (q: any) => { active = q.update.value.isActive; return {}; }),
    stub(prisma.product, "findMany", async () => []), stub(prisma.product, "findFirst", async () => null), stub(prisma.product, "findUnique", async () => null),
    stub(prisma.category, "findUnique", async () => null), stub(prisma.branchProduct, "findMany", async () => []),
    stub(prisma, "$transaction", async (fn: any) => fn(prisma)), stub(prisma, "$executeRaw", async () => 1), stub(prisma.branchInventoryControl, "findUnique", async () => null),
    stub(prisma.order, "findFirst", async () => stored ?? null), stub(prisma.order, "findUnique", async () => stored ?? null), stub(prisma.order, "create", async (q: any) => save(q.data)), stub(prisma.order, "update", async (q: any) => save(q.data)),
    stub(prisma.orderItemAddOn, "deleteMany", async () => ({})), stub(prisma.orderItem, "deleteMany", async () => ({})),
    stub(prisma.orderAuditEvent, "create", async () => ({})), stub(prisma.auditLog, "create", async () => ({})),
    stub(prisma.order, "count", async () => 0), stub(prisma.order, "findMany", async () => [])
  ];
  const server = createApp().listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); assert.ok(address && typeof address !== "string");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); restore.reverse().forEach((fn) => fn()); });
  const headers = { Origin: env.WEB_ORIGINS[0]!, Authorization: `Bearer ${signToken({ sub: "super", role: "SUPER_ADMIN", email: "test@example.test" })}`, "Content-Type": "application/json", "x-branch-id": branchId };
  const request = (path: string, method = "GET", body?: any, auth = headers) => fetch(`http://127.0.0.1:${address.port}/api${path}`, { method, headers: auth, ...(body ? { body: JSON.stringify(body) } : {}) });
  const result = await request("/pos/checkout", "POST", payload({ discountType: "PERCENTAGE", discountValue: 15 }));
  assert.equal(result.status, 201); const created: any = await result.json(); assert.match(created.order.orderNumber, /^PKT-\d{4}-000001$/);
  assert.equal(stored.totalAmount, 850); assert.equal(stored.manualDiscountType, "PERCENTAGE"); assert.equal(stored.manualDiscountValue, 15); assert.equal(stored.promotionDiscountAmount, 150);
  const initialLookup: any = await (await request("/pos/orders/lookup?orderNumber=" + stored.orderNumber)).json();
  assert.equal(initialLookup.editableOrder.discountType, "PERCENTAGE"); assert.equal(initialLookup.editableOrder.discountValue, 15);
  const edited = await request("/pos/orders/order", "PATCH", payload({ paymentMethod: "EASYPAISA", discountType: "FIXED", discountValue: 125, items: [{ type: "manual", name: "Bill", quantity: 2, unitPrice: 1000 }] }));
  assert.equal(edited.status, 200); assert.equal(stored.totalAmount, 1875); assert.equal(stored.promotionDiscountAmount, 125); assert.equal(stored.manualDiscountType, "FIXED"); assert.equal(stored.manualDiscountValue, 125); assert.equal(stored.orderNumber, created.order.orderNumber);
  const lookup: any = await (await request("/pos/orders/lookup?orderNumber=" + stored.orderNumber)).json();
  assert.equal(lookup.editableOrder.discountType, "FIXED"); assert.equal(lookup.editableOrder.discountValue, 125);
  // Pre-existing JazzCash orders have no manual fields. Preserve their recorded discount on reopen.
  stored.manualDiscountType = null; stored.manualDiscountValue = null;
  const legacy: any = await (await request("/pos/orders/lookup?orderNumber=" + stored.orderNumber)).json();
  assert.equal(legacy.editableOrder.discountType, "FIXED"); assert.equal(legacy.editableOrder.discountValue, 125);
  const zero = await request("/pos/orders/order", "PATCH", payload({ discountType: "PERCENTAGE", discountValue: 0 }));
  assert.equal(zero.status, 200); assert.equal(stored.totalAmount, 1000); assert.equal(stored.promotionDiscountAmount, 0);
  assert.equal(stored.manualDiscountType, "PERCENTAGE"); assert.equal(stored.manualDiscountValue, 0);
  const stats = await request("/admin/promotions/jazzcash?preset=custom&date=2026-12-01"); assert.equal(stats.status, 200);
  const statsData: any = await stats.json(); assert.equal(statsData.promotion.discountPercent, 10); assert.equal(statsData.stats.period.range.start, "2026-12-01T01:00:00.000Z");
  const staff = { ...headers, Authorization: `Bearer ${signToken({ sub: "staff", role: "POS_STAFF", email: "test@example.test" })}` };
  assert.equal((await request("/admin/promotions/jazzcash", "PATCH", { isActive: false }, staff)).status, 403);
  assert.equal((await request("/admin/promotions/jazzcash", "PATCH", { isActive: false })).status, 200);
  assert.equal((await request("/pos/checkout", "POST", payload())).status, 400);
  assert.equal((await request("/pos/orders/order", "PATCH", payload())).status, 400);
  assert.equal(stored.totalAmount, 1000);
});
