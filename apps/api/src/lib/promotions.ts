import type { PrismaClient } from "@prisma/client";
import { getBusinessDateKey, formatPakistanDate } from "./business-day.js";

export const INDEPENDENCE_PROMOTION_KEY = "promotion.independence-day";
export const INDEPENDENCE_PROMOTION_NAME = "Independence Day Offer";
export const INDEPENDENCE_PROMOTION_THRESHOLD = 3;
export const JAZZCASH_PROMOTION_KEY = "promotion.jazzcash";
export const JAZZCASH_PROMOTION_NAME = "JazzCash 10% Off";
export const JAZZCASH_DISCOUNT_PERCENT = 10;

export const percentageDiscount = (subtotal: number, percent: number) => Math.round(Math.round(subtotal * 100) * percent / 100) / 100;

export type JazzcashPromotion = {
  key: string;
  name: string;
  isActive: boolean;
  serviceType: "JAZZCASH";
  discountPercent: number;
};

export async function readJazzcashPromotion(client: Pick<PrismaClient, "setting">): Promise<JazzcashPromotion> {
  const setting = await client.setting.findUnique({ where: { key: JAZZCASH_PROMOTION_KEY } });
  const value = setting?.value as PromotionSettingValue | null;
  return { key: JAZZCASH_PROMOTION_KEY, name: JAZZCASH_PROMOTION_NAME, isActive: value?.isActive === true, serviceType: "JAZZCASH", discountPercent: JAZZCASH_DISCOUNT_PERCENT };
}

export async function saveJazzcashPromotion(client: Pick<PrismaClient, "setting">, isActive: boolean) {
  await saveServicePromotion(client, JAZZCASH_PROMOTION_KEY, isActive);
}

export async function readJazzcashPromotionStats(client: PromotionStatsClient, branchId: string, range: PromotionStatsRange): Promise<PromotionStats> {
  // Stored order tags retain historical/backdated statistics after the toggle is off.
  return readPromotionStatsFor(client, branchId, range, JAZZCASH_PROMOTION_KEY, JAZZCASH_PROMOTION_NAME, false);
}

export const NASCON_PROMOTION_KEY = "promotion.nascon-stall";
export const NASCON_PROMOTION_NAME = "Nascon Stall";

type PromotionClient = Pick<PrismaClient, "setting" | "category" | "product" | "branchProduct">;
type PromotionStatsClient = Pick<PrismaClient, "order" | "setting">;

type PromotionSettingValue = {
  isActive?: boolean;
  activePeriods?: Array<{ start: string; end?: string | null }>;
};

export type IndependencePromotion = {
  key: string;
  name: string;
  isActive: boolean;
  threshold: number;
  eligibleCategorySlug: "shawarma";
  rewardProductSlug: "loaded-fries";
  rewardProductId: string | null;
  rewardProductName: string;
  rewardUnitPrice: number | null;
  appliesTo: ["INSHOP", "TAKEAWAY"];
  available: boolean;
  unavailableReason?: string;
};

export type NasconPromotion = {
  key: string;
  name: string;
  isActive: boolean;
  serviceType: "NASCON";
};

export type PromotionStatsRange = {
  preset: string;
  label: string;
  start?: Date;
  end?: Date;
};

export type PromotionStats = {
  range: PromotionStatsRange;
  promotionOrders: number;
  totalOrders: number;
  participationRate: number;
  netRevenue: number;
  grossSales: number;
  promotionDiscount: number;
  averageOrderValue: number;
  freeRewardUnits: number;
  averageDiscountPerOrder: number;
  discountRate: number;
  paymentBreakdown: { CASH: number; EASYPAISA: number; JAZZCASH: number };
  trend: Array<{ date: string; label: string; orders: number; netRevenue: number; discount: number }>;
};

export async function readIndependencePromotion(client: PromotionClient, branchId: string): Promise<IndependencePromotion> {
  const setting = await client.setting.findUnique({ where: { key: INDEPENDENCE_PROMOTION_KEY } });
  const settingValue = setting?.value && typeof setting.value === "object" && !Array.isArray(setting.value)
    ? setting.value as PromotionSettingValue
    : {};
  const category = await client.category.findUnique({ where: { slug: "shawarma" }, select: { id: true, isActive: true } });
  const rewardProduct = await client.product.findUnique({
    where: { slug: "loaded-fries" },
    select: { id: true, name: true, isActive: true, category: { select: { isActive: true } } }
  });
  const branchPrice = rewardProduct
    ? await client.branchProduct.findUnique({ where: { branchId_productId: { branchId, productId: rewardProduct.id } }, select: { price: true, isAvailable: true } })
    : null;
  const available = Boolean(category?.isActive && rewardProduct?.isActive && rewardProduct.category.isActive && branchPrice?.isAvailable !== false && branchPrice);

  return {
    key: INDEPENDENCE_PROMOTION_KEY,
    name: INDEPENDENCE_PROMOTION_NAME,
    isActive: Boolean(settingValue.isActive),
    threshold: INDEPENDENCE_PROMOTION_THRESHOLD,
    eligibleCategorySlug: "shawarma",
    rewardProductSlug: "loaded-fries",
    rewardProductId: rewardProduct?.id ?? null,
    rewardProductName: rewardProduct?.name ?? "Loaded Fries",
    rewardUnitPrice: branchPrice ? Number(branchPrice.price) : null,
    appliesTo: ["INSHOP", "TAKEAWAY"],
    available,
    ...(available ? {} : { unavailableReason: !category?.isActive ? "Shawarma category is unavailable." : !rewardProduct?.isActive ? "Loaded Fries product is unavailable." : "Loaded Fries is unavailable for this branch." })
  };
}

export async function saveIndependencePromotion(client: PromotionClient, isActive: boolean) {
  const current = await client.setting.findUnique({ where: { key: INDEPENDENCE_PROMOTION_KEY } });
  const value = current?.value && typeof current.value === "object" && !Array.isArray(current.value)
    ? current.value as PromotionSettingValue
    : {};
  const periods = [...(value.activePeriods ?? [])];
  const openPeriod = periods.find((period) => !period.end);
  if (isActive && !openPeriod) periods.push({ start: new Date().toISOString() });
  if (!isActive && openPeriod) openPeriod.end = new Date().toISOString();
  const nextValue = { isActive, activePeriods: periods };
  await client.setting.upsert({
    where: { key: INDEPENDENCE_PROMOTION_KEY },
    update: { value: nextValue },
    create: { key: INDEPENDENCE_PROMOTION_KEY, value: nextValue }
  });
}

export async function readNasconPromotion(client: Pick<PrismaClient, "setting">): Promise<NasconPromotion> {
  const setting = await client.setting.findUnique({ where: { key: NASCON_PROMOTION_KEY } });
  const settingValue = setting?.value && typeof setting.value === "object" && !Array.isArray(setting.value)
    ? setting.value as PromotionSettingValue
    : {};

  return {
    key: NASCON_PROMOTION_KEY,
    name: NASCON_PROMOTION_NAME,
    isActive: Boolean(settingValue.isActive),
    serviceType: "NASCON"
  };
}

export async function saveNasconPromotion(client: Pick<PrismaClient, "setting">, isActive: boolean) {
  await saveServicePromotion(client, NASCON_PROMOTION_KEY, isActive);
}

async function saveServicePromotion(client: Pick<PrismaClient, "setting">, key: string, isActive: boolean) {
  const current = await client.setting.findUnique({ where: { key } });
  const value = current?.value && typeof current.value === "object" && !Array.isArray(current.value)
    ? current.value as PromotionSettingValue
    : {};
  const periods = [...(value.activePeriods ?? [])];
  const openPeriod = periods.find((period) => !period.end);
  if (isActive && !openPeriod) periods.push({ start: new Date().toISOString() });
  if (!isActive && openPeriod) openPeriod.end = new Date().toISOString();

  await client.setting.upsert({
    where: { key },
    update: { value: { isActive, activePeriods: periods } },
    create: { key, value: { isActive, activePeriods: periods } }
  });
}

export async function readPromotionStats(client: PromotionStatsClient, branchId: string, range: PromotionStatsRange): Promise<PromotionStats> {
  return readPromotionStatsFor(client, branchId, range, INDEPENDENCE_PROMOTION_KEY, INDEPENDENCE_PROMOTION_NAME);
}

export async function readNasconPromotionStats(client: PromotionStatsClient, branchId: string, range: PromotionStatsRange): Promise<PromotionStats> {
  // Nascon is a service-type tracker, not a time-limited offer. Its all-time
  // totals must include orders entered with a backdated business date, even
  // when that date is before the Nascon toggle was enabled.
  return readPromotionStatsFor(client, branchId, range, NASCON_PROMOTION_KEY, NASCON_PROMOTION_NAME, false);
}

async function readPromotionStatsFor(
  client: PromotionStatsClient,
  branchId: string,
  range: PromotionStatsRange,
  promotionKey: string,
  promotionName: string,
  scopeAllTimeToActivePeriods = true
): Promise<PromotionStats> {
  const setting = await client.setting.findUnique({ where: { key: promotionKey } });
  const settingValue = setting?.value && typeof setting.value === "object" && !Array.isArray(setting.value)
    ? setting.value as PromotionSettingValue
    : {};
  let periods: Array<{ start: Date; end: Date }> = [];
  if (range.preset === "all" && scopeAllTimeToActivePeriods) {
    periods = (settingValue.activePeriods ?? [])
      .map((period) => ({ start: new Date(period.start), end: period.end ? new Date(period.end) : new Date() }))
      .filter((period) => !Number.isNaN(period.start.getTime()) && !Number.isNaN(period.end.getTime()));
    if (!periods.length) {
      const firstAndLastPromotion = await Promise.all([
        client.order.findFirst({ where: { branchId, channel: "POS", status: { not: "CANCELLED" }, promotionName, }, select: { placedAt: true }, orderBy: { placedAt: "asc" } }),
        client.order.findFirst({ where: { branchId, channel: "POS", status: { not: "CANCELLED" }, promotionName, }, select: { placedAt: true }, orderBy: { placedAt: "desc" } })
      ]);
      if (firstAndLastPromotion[0] && firstAndLastPromotion[1]) {
        periods = [{ start: firstAndLastPromotion[0].placedAt, end: settingValue.isActive ? new Date() : firstAndLastPromotion[1].placedAt }];
      }
    }
  }

  const dateWhere = range.start && range.end
    ? { placedAt: { gte: range.start, lte: range.end } }
    : periods.length
      ? { OR: periods.map((period) => ({ placedAt: { gte: period.start, lte: period.end } })) }
      : {};
  const baseWhere = {
    branchId,
    channel: "POS" as const,
    status: { not: "CANCELLED" as const },
    ...(promotionKey === JAZZCASH_PROMOTION_KEY ? { paymentStatus: { notIn: ["REFUNDED" as const, "FAILED" as const] } } : {}),
    ...dateWhere
  };
  const [totalOrders, promotionOrders] = await Promise.all([
    client.order.count({ where: baseWhere }),
    client.order.findMany({
      where: { ...baseWhere, promotionName },
      select: {
        placedAt: true,
        subtotal: true,
        totalAmount: true,
        promotionName: true,
        promotionDiscountAmount: true,
        paymentMethod: true,
        items: { select: { promotionFreeQuantity: true } }
      },
      orderBy: { placedAt: "asc" }
    })
  ]);
  const scopedPromotionOrders = promotionOrders;
  const numberValue = (value: unknown) => Number(value ?? 0);
  const grossSales = scopedPromotionOrders.reduce((sum, order) => sum + numberValue(order.subtotal), 0);
  const netRevenue = scopedPromotionOrders.reduce((sum, order) => sum + numberValue(order.totalAmount), 0);
  const promotionDiscount = scopedPromotionOrders.reduce((sum, order) => sum + numberValue(order.promotionDiscountAmount), 0);
  const freeRewardUnits = scopedPromotionOrders.reduce((sum, order) => sum + order.items.reduce((itemSum, item) => itemSum + item.promotionFreeQuantity, 0), 0);
  const paymentBreakdown = { CASH: 0, EASYPAISA: 0, JAZZCASH: 0 };
  for (const order of scopedPromotionOrders) {
    if (order.paymentMethod === "CASH" || order.paymentMethod === "EASYPAISA" || order.paymentMethod === "JAZZCASH") {
      paymentBreakdown[order.paymentMethod] += numberValue(order.totalAmount);
    }
  }
  const trendMap = new Map<string, { orders: number; netRevenue: number; discount: number }>();
  for (const order of scopedPromotionOrders) {
    const date = getBusinessDateKey(order.placedAt);
    const current = trendMap.get(date) ?? { orders: 0, netRevenue: 0, discount: 0 };
    current.orders += 1;
    current.netRevenue += numberValue(order.totalAmount);
    current.discount += numberValue(order.promotionDiscountAmount);
    trendMap.set(date, current);
  }
  return {
    range,
    promotionOrders: scopedPromotionOrders.length,
    totalOrders,
    participationRate: totalOrders ? (scopedPromotionOrders.length / totalOrders) * 100 : 0,
    netRevenue,
    grossSales,
    promotionDiscount,
    averageOrderValue: scopedPromotionOrders.length ? netRevenue / scopedPromotionOrders.length : 0,
    freeRewardUnits,
    averageDiscountPerOrder: scopedPromotionOrders.length ? promotionDiscount / scopedPromotionOrders.length : 0,
    discountRate: grossSales ? (promotionDiscount / grossSales) * 100 : 0,
    paymentBreakdown,
    trend: [...trendMap.entries()].map(([date, values]) => ({ date, label: formatPakistanDate(new Date(`${date}T06:00:00+05:00`), { month: "short", day: "numeric" }), ...values }))
  };
}
