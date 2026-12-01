import { DiscountType, OrderChannel, OrderStatus, PaymentMethod, PaymentStatus, RoleCode, ServiceType, type Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { INVENTORY_TRANSACTION_OPTIONS, prisma } from "../lib/prisma.js";
import { generateOrderNumber, withGeneratedOrderNumber } from "../lib/order-number.js";
import { writeAuditLog } from "../lib/audit.js";
import { recordOrderAuditEvent } from "../lib/order-audit.js";
import { authenticate, authorize } from "../middleware/auth.js";
import { env } from "../config.js";
import { formatOrderForReceipt } from "../lib/pos-receipt.js";
import { signReceiptToken } from "../lib/receipt-token.js";
import { applyOrderInventory } from "../lib/inventory.js";
import { assertProductServiceType, golootloUnavailableReason, syncGolootloOptions, validateGolootloPayment, validateGolootloSelections } from "../lib/golootlo.js";
import {
  BEVERAGE_CATEGORY_SLUGS,
  MEAL_BASE_PRICE,
  MEAL_PAIRING_GROUP_NAME,
  THELA_FRIES_SLUG,
  filterMealProductOptions,
  getAvailableMealBeverageIds,
  isCanonicalMealProduct,
  isLegacyMealProduct,
  syncMealPairingOptions
} from "../lib/meal-options.js";
import { resolveBranchContext } from "../lib/branch-context.js";
import { requirePermission } from "../lib/permissions.js";
import { JAZZCASH_PROMOTION_NAME, JAZZCASH_DISCOUNT_PERCENT, percentageDiscount, readJazzcashPromotion, INDEPENDENCE_PROMOTION_NAME, NASCON_PROMOTION_NAME, readIndependencePromotion, readNasconPromotion } from "../lib/promotions.js";
import { DELIVERY_CITY, findActiveDeliverySector, findDeliverySector, getDeliveryConfigSnapshot, isDeliverySubsector } from "../lib/delivery-config.js";
import { publishDeliveryOrderEvent } from "../lib/delivery-events.js";
import {
  filterDealProductOptions,
  getAvailableDealChoiceProductIds,
  isDealProduct,
  syncDealOptions
} from "../lib/deal-options.js";
import {
  filterBoxOfSixProducts,
  isBoxOfSixProduct,
  syncBoxOfSixOptions
} from "../lib/box-of-six.js";

const router = Router();

router.use(authenticate, authorize(RoleCode.SUPER_ADMIN, RoleCode.POS_STAFF), requirePermission("POS"));

const posProductInclude = {
  category: true,
  addOnGroups: {
    where: { isActive: true },
    orderBy: { sortOrder: "asc" as const },
    include: {
      options: {
        where: { isActive: true },
        orderBy: { sortOrder: "asc" as const },
        include: {
          linkedProduct: {
            select: {
              id: true,
              name: true,
              isActive: true,
              requiredServiceType: true,
              branchPricing: {
                select: { branchId: true, isAvailable: true }
              }
            }
          }
        }
      }
    }
  },
  bundleComponents: {
    orderBy: { sortOrder: "asc" as const },
    include: {
      componentProduct: {
        select: {
          id: true,
          name: true,
          slug: true,
          isActive: true,
          requiredServiceType: true
        }
      }
    }
  },
  branchPricing: true
};

const POS_CATEGORY_PRIORITY = new Map([
  ["shawarma", 1],
  ["wraps", 2],
  ["fries", 3],
  ["slider", 4],
  ["sliders", 4],
  ["burgers", 4],
  ["deals", 5],
  ["golootlo-deals", 5.5],
  ["make-it-a-meal", 6],
  ["chillers", 7],
  ["ice-cream-shakes", 8],
  ["soft-drinks", 9],
  ["add-ons", 10],
  ["winter-special", Number.MAX_SAFE_INTEGER]
]);

function getPosCategoryRank(category: { slug: string; sortOrder: number }) {
  return POS_CATEGORY_PRIORITY.get(category.slug) ?? 1_000 + category.sortOrder;
}

const selectionSchema = z.object({
  groupId: z.string().cuid(),
  optionIds: z.array(z.string().cuid()).default([])
});

const cartItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("product"),
    productId: z.string().cuid(),
    quantity: z.number().int().min(1).max(50),
    promotionFreeQuantity: z.number().int().min(0).max(50).optional(),
    note: z.string().max(240).optional(),
    selectedAddOnQuantities: z.record(z.string().cuid(), z.number().int().min(0).max(6)).default({}),
    selections: z
      .array(selectionSchema)
      .transform((selections) =>
        selections
          .map((selection) => ({
            groupId: selection.groupId,
            optionIds: [...new Set(selection.optionIds)]
          }))
          .filter((selection) => selection.optionIds.length > 0)
      )
      .default([])
  }),
  z.object({
    type: z.literal("manual"),
    name: z.string().min(1).max(80),
    description: z.string().max(200).optional(),
    quantity: z.number().int().min(1).max(50),
    unitPrice: z.number().nonnegative().max(100_000),
    note: z.string().max(240).optional()
  })
]);

const deliveryDetailsSchema = z.object({
  sector: z.string().trim().min(1).max(80),
  subsector: z.string().trim().min(5).max(120),
  city: z.literal(DELIVERY_CITY),
  addressLine1: z.string().min(5).max(180),
  addressLine2: z.string().max(120).optional(),
  addressInstructions: z.string().max(240).optional(),
  orderInstructions: z.string().max(240).optional()
});

export const checkoutSchema = z
  .object({
    branchId: z.string().cuid().optional(),
    serviceType: z.enum(["INSHOP", "TAKEAWAY", "FOODPANDA", "GOLOOTLO", "JAZZCASH", "DELIVERY", "NASCON"]),
    paymentMethod: z.enum(["CASH", "CARD", "EASYPAISA", "JAZZCASH", "FOODPANDA_PAYOUT", "GOLOOTLO", "CASH_ON_DELIVERY"]),
    customerName: z.string().max(80).optional(),
    customerPhone: z.string().max(20).optional(),
    foodpandaOrderNumber: z.string().max(40).optional(),
    delivery: deliveryDetailsSchema.optional(),
    placedAt: z.string().datetime().optional(),
    discountType: z.enum(["NONE", "PERCENTAGE", "FIXED"]).optional(),
    discountValue: z.number().min(0).max(100_000).optional(),
    items: z.array(cartItemSchema).min(1)
  })
  .transform((value) => ({
    ...value,
    discountType: value.discountType ?? (value.serviceType === "JAZZCASH" ? "PERCENTAGE" as const : "NONE" as const),
    discountValue: value.discountValue ?? (value.serviceType === "JAZZCASH" && (!value.discountType || value.discountType === "PERCENTAGE") ? JAZZCASH_DISCOUNT_PERCENT : 0)
  }))
  .superRefine((value, ctx) => {
    try { validateGolootloPayment(value.serviceType, value.paymentMethod); }
    catch (error) { ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["paymentMethod"], message: (error as Error).message }); }
    if (value.serviceType === "FOODPANDA" && !value.foodpandaOrderNumber?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["foodpandaOrderNumber"],
        message: "Foodpanda order number is required for Foodpanda orders."
      });
    }

    if (value.paymentMethod === "FOODPANDA_PAYOUT" && value.serviceType !== "FOODPANDA") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["paymentMethod"],
        message: "Foodpanda payout can only be used for Foodpanda orders."
      });
    }

    if (value.serviceType === "DELIVERY") {
      if (!value.delivery) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["delivery"], message: "Delivery details are required for a delivery order." });
      }
      if (!value.customerName?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["customerName"], message: "Customer name is required for delivery." });
      }
      if (!value.customerPhone?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["customerPhone"], message: "WhatsApp number is required for delivery." });
      }
      if (!["CASH", "EASYPAISA", "JAZZCASH", "CASH_ON_DELIVERY"].includes(value.paymentMethod)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["paymentMethod"], message: "Choose Cash, Easypaisa, or JazzCash for a POS delivery order." });
      }
    }
  });

type CheckoutPayload = z.infer<typeof checkoutSchema>;
type ResolvedCheckoutPayload = CheckoutPayload & { branchId: string };

function normalizePhone(value: string) {
  return value.replace(/\D/g, "");
}

function normalizePakistanWhatsAppNumber(value: string) {
  const digits = normalizePhone(value);
  const national = digits.startsWith("0092") ? digits.slice(4) : digits.startsWith("92") ? digits.slice(2) : digits.startsWith("0") ? digits.slice(1) : digits;
  return /^3\d{9}$/.test(national) ? `+92${national}` : null;
}

function buildDigitalReceiptUrl(order: { id: string; orderNumber: string }) {
  const token = signReceiptToken({ orderId: order.id, orderNumber: order.orderNumber });
  return `${env.WEB_URL}/receipt/${order.orderNumber}?token=${encodeURIComponent(token)}`;
}

function formatReceiptResponse(order: any) {
  return {
    ...formatOrderForReceipt(order),
    digitalReceiptUrl: buildDigitalReceiptUrl(order)
  };
}

function formatEditablePosOrder(order: any) {
  function buildSelections(item: any) {
    const groups = item.product?.addOnGroups ?? [];
    const groupByOptionId = new Map<string, string>();

    for (const group of groups) {
      for (const option of group.options ?? []) {
        groupByOptionId.set(option.id, group.id);
      }
    }

    const selections = new Map<string, string[]>();
    for (const addOn of item.addOns ?? []) {
      const groupId = groupByOptionId.get(addOn.optionId ?? "");
      if (!groupId) {
        continue;
      }

      const current = selections.get(groupId) ?? [];
      if (!current.includes(addOn.optionId)) {
        selections.set(groupId, [...current, addOn.optionId]);
      }
    }

    return Array.from(selections.entries()).map(([groupId, optionIds]) => ({
      groupId,
      optionIds
    }));
  }

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    branchId: order.branchId,
    customerName: order.customerName ?? "",
    customerPhone: order.customerPhone ?? "",
    serviceType: order.serviceType,
    paymentMethod: order.paymentMethod,
    expectedPickupAt: order.expectedPickupAt ?? null,
    pickupInstructions: order.serviceType === ServiceType.TAKEAWAY && order.channel === OrderChannel.ONLINE ? order.deliveryInstructions ?? null : null,
    discountType: order.coupon?.type ?? order.manualDiscountType ?? (order.serviceType === "JAZZCASH" && order.promotionName === JAZZCASH_PROMOTION_NAME && Number(order.discountAmount) > 0 ? "FIXED" : "NONE"),
    discountValue: Number(order.coupon?.value ?? order.manualDiscountValue ?? (order.serviceType === "JAZZCASH" && order.promotionName === JAZZCASH_PROMOTION_NAME ? order.discountAmount : 0)),
    promotionName: order.promotionName ?? null,
    promotionDiscountAmount: order.promotionDiscountAmount == null ? null : Number(order.promotionDiscountAmount),
    foodpandaOrderNumber: order.foodpandaOrderNumber ?? "",
    delivery: order.serviceType === ServiceType.DELIVERY
      ? {
          sector: order.deliverySector ?? "",
          subsector: order.deliverySubsector ?? "",
          city: order.address?.city ?? DELIVERY_CITY,
          addressLine1: order.address?.addressLine1 ?? "",
          addressLine2: order.address?.addressLine2 ?? null,
          addressInstructions: order.address?.instructions ?? null,
          orderInstructions: order.deliveryInstructions ?? null
        }
      : null,
    items: order.items.map((item: any) => ({
      id: item.id,
      productId: item.productId ?? item.product?.id ?? null,
      productName: item.productName,
      requiredServiceType: item.product?.requiredServiceType ?? null,
      categoryName: item.product?.category?.name ?? "Manual",
      quantity: Number(item.quantity),
      promotionFreeQuantity: Number(item.promotionFreeQuantity ?? 0),
      unitPrice: Number(item.unitPrice),
      customDescription: item.customDescription ?? null,
      note: item.note ?? null,
      bundleComponents: (item.bundleComponents ?? []).map((component: any) => ({
        productId: component.productId ?? "",
        productName: component.componentProductName,
        quantity: Number(component.quantity),
        sortOrder: component.sortOrder ?? undefined
      })),
      addOns: (item.addOns ?? []).map((addOn: any) => ({
        id: addOn.id,
        optionId: addOn.optionId ?? "",
        optionName: addOn.optionName,
        priceDelta: Number(addOn.priceDelta),
        quantity: Number(addOn.quantity ?? 1)
      })),
      selections: buildSelections(item),
      product: item.product
        ? {
            addOnGroups: (item.product.addOnGroups ?? []).map((group: any) => ({
              id: group.id,
              name: group.name,
              minSelect: group.minSelect,
              maxSelect: group.maxSelect,
              isRequired: group.isRequired,
              options: (group.options ?? []).map((option: any) => ({
                id: option.id,
                name: option.name,
                priceDelta: Number(option.priceDelta)
              }))
            }))
          }
        : null
    }))
  };
}

function getProductIds(items: CheckoutPayload["items"]) {
  return [
    ...new Set(
      items
        .filter((item): item is Extract<CheckoutPayload["items"][number], { type: "product" }> => item.type === "product")
        .map((item) => item.productId)
    )
  ];
}

router.get("/delivery-config", async (req, res, next) => {
  try {
    const branchContext = await resolveBranchContext(req);
    const config = await getDeliveryConfigSnapshot(branchContext.branchId);
    return res.json({ ...config, sectors: config.sectors.filter((sector) => sector.isActive) });
  } catch (error) {
    return next(error);
  }
});

export async function buildPosOrderPayload(payload: ResolvedCheckoutPayload) {
  const boxOfSix = await syncBoxOfSixOptions(prisma);
  await Promise.all([syncMealPairingOptions(prisma), syncDealOptions(prisma), syncGolootloOptions(prisma)]);
  const requestedProductIds = getProductIds(payload.items);
  const [promotion, nasconPromotion, jazzcashPromotion] = await Promise.all([
    readIndependencePromotion(prisma, payload.branchId),
    readNasconPromotion(prisma),
    readJazzcashPromotion(prisma)
  ]);
  if (payload.serviceType === "NASCON" && !nasconPromotion.isActive) {
    throw Object.assign(new Error("Nascon Stall is not active."), { statusCode: 400 });
  }
  if (payload.serviceType === "JAZZCASH" && !jazzcashPromotion.isActive) {
    throw Object.assign(new Error("The JazzCash promotion is not active. Choose another order type."), { statusCode: 400 });
  }
  const productIds = [...new Set([
    ...requestedProductIds,
    ...(promotion.isActive && promotion.available && promotion.rewardProductId ? [promotion.rewardProductId] : [])
  ])];

  const [branch, products] = await Promise.all([
    prisma.branch.findFirst({
      where: { id: payload.branchId, isActive: true }
    }),
    prisma.product.findMany({
      where: {
        isActive: true,
        category: { is: { isActive: true } },
        branchPricing: { some: { branchId: payload.branchId, isAvailable: true } },
        OR: [
          { id: { in: productIds } },
          { category: { is: { isActive: true, slug: { in: [...BEVERAGE_CATEGORY_SLUGS] } } } }
        ]
      },
      include: {
        ...posProductInclude,
        branchPricing: {
          where: { branchId: payload.branchId }
        }
      }
    })
  ]);

  if (!branch) {
    throw Object.assign(new Error("Selected branch is unavailable."), { statusCode: 404 });
  }

  if (productIds.some((productId) => !products.some((product) => product.id === productId))) {
    throw Object.assign(new Error("One or more selected products are unavailable."), { statusCode: 400 });
  }

  const [availableMealBeverageIds, availableDealChoiceProductIds] = await Promise.all([
    getAvailableMealBeverageIds(prisma, payload.branchId),
    getAvailableDealChoiceProductIds(prisma, payload.branchId)
  ]);
  const scopedProducts = filterBoxOfSixProducts(
    filterDealProductOptions(
      filterMealProductOptions(products, availableMealBeverageIds),
      availableDealChoiceProductIds
    ),
    boxOfSix,
    availableDealChoiceProductIds
  );
  const rawProductMap = new Map(products.map((product) => [product.id, product]));
  const productMap = new Map(scopedProducts.map((product) => [product.id, product]));
  for (const productId of requestedProductIds) {
    const product = rawProductMap.get(productId);
    if (product) assertProductServiceType(product, payload.serviceType);
    if (product && isLegacyMealProduct(product)) {
      throw Object.assign(new Error("Legacy meal products are no longer available. Use the single Make It A Meal product."), { statusCode: 400 });
    }
    if (!productMap.has(productId)) {
      throw Object.assign(new Error("One or more selected products are unavailable."), { statusCode: 400 });
    }
  }
  const canonicalMeal = scopedProducts.find((product) => isCanonicalMealProduct(product));
  if (canonicalMeal) {
    const validBundle = canonicalMeal.bundleComponents.length === 1
      && canonicalMeal.bundleComponents[0]?.componentProduct.slug === THELA_FRIES_SLUG
      && Number(canonicalMeal.bundleComponents[0]?.quantity) === 1;
    if (!validBundle) {
      throw Object.assign(new Error("Make It A Meal must contain exactly one Thela Fries bundle component."), { statusCode: 400 });
    }
  }
  const normalizedItems = payload.items.map((item) => {
    if (item.type === "manual") {
      return {
        type: "manual" as const,
        productId: null,
        productName: item.name,
        customDescription: item.description?.trim() || null,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice.toFixed(2)),
        note: item.note?.trim() || null,
        addOns: [] as Array<{ optionId: string; optionName: string; priceDelta: number; quantity: number }>,
        bundleComponents: [] as Array<{ productId: string; productName: string; quantity: number }>,
        promotionFreeQuantity: 0
      };
    }

    const product = productMap.get(item.productId);
    if (!product) {
      throw Object.assign(new Error("Selected product is unavailable."), { statusCode: 400 });
    }
    validateGolootloSelections(product, item.selections);
    if (product.requiredServiceType === "GOLOOTLO" && item.promotionFreeQuantity) throw Object.assign(new Error("Golootlo bundle prices already include their free items."), { statusCode: 400 });
    for (const component of product.bundleComponents) assertProductServiceType(component.componentProduct, payload.serviceType);

    const branchPricing = product.branchPricing[0];
    if (branchPricing && !branchPricing.isAvailable) {
      throw Object.assign(new Error(`${product.name} is not available for this branch.`), { statusCode: 400 });
    }

    const inactiveBundleComponent = product.bundleComponents.find((component) => !component.componentProduct.isActive);
    if (inactiveBundleComponent) {
      throw Object.assign(new Error(`${product.name}: one or more bundle items are unavailable.`), { statusCode: 400 });
    }

    const productAddOnGroups = isBoxOfSixProduct(product)
      ? product.addOnGroups.filter((group) => group.id === boxOfSix.groupId)
      : product.slug === "loaded-fries"
      ? product.addOnGroups.filter((group) => group.name !== "Extras")
      : product.addOnGroups;
    const groups = new Map(productAddOnGroups.map((group) => [group.id, group]));
    const selectedGroups = new Map(item.selections.map((selection) => [selection.groupId, selection.optionIds]));
    const lineAddOns: Array<{ optionId: string; optionName: string; priceDelta: number; linkedProductId?: string | null; quantity: number }> = [];
    const selectedDealComponents: Array<{ productId: string; productName: string; quantity: number }> = [];

    for (const group of productAddOnGroups) {
      const selectedOptionIds = selectedGroups.get(group.id) ?? [];
      const isBoxGroup = isBoxOfSixProduct(product) && group.id === boxOfSix.groupId;
      const selectedQuantities = item.selectedAddOnQuantities ?? {};
      const selectedOptions = group.options.filter((option) => selectedOptionIds.includes(option.id));
      const optionQuantities = new Map(selectedOptions.map((option) => [option.id, isBoxGroup ? (selectedQuantities[option.id] ?? 0) : 1]));
      const totalBoxQuantity = isBoxGroup
        ? selectedOptions.reduce((sum, option) => sum + (optionQuantities.get(option.id) ?? 0), 0)
        : 0;
      if (isBoxGroup && totalBoxQuantity !== 6) {
        throw Object.assign(new Error(`${product.name}: choose exactly 6 items for the box.`), { statusCode: 400 });
      }
      if (!isBoxGroup && (selectedOptionIds.length < group.minSelect || selectedOptionIds.length > group.maxSelect)) {
        throw Object.assign(new Error(`${product.name}: ${group.name} requires ${group.minSelect} to ${group.maxSelect} selections.`), { statusCode: 400 });
      }

      const dedupedOptionIds = [...new Set(selectedOptionIds)];
      for (const optionId of dedupedOptionIds) {
        const option = group.options.find((entry) => entry.id === optionId);
        if (!option) {
          throw Object.assign(new Error(`${product.name}: invalid add-on selection.`), { statusCode: 400 });
        }

        if (isCanonicalMealProduct(product) && group.name === MEAL_PAIRING_GROUP_NAME) {
          if (!option.linkedProductId || !availableMealBeverageIds.has(option.linkedProductId)) {
            throw Object.assign(new Error(`${product.name}: this beverage is unavailable from the selected branch.`), { statusCode: 400 });
          }
          const linkedProduct = productMap.get(option.linkedProductId);
          if (!linkedProduct || !linkedProduct.isActive || !linkedProduct.branchPricing[0]?.isAvailable) {
            throw Object.assign(new Error(`${product.name}: this beverage is unavailable from the selected branch.`), { statusCode: 400 });
          }
        }

        if (option.linkedProduct) assertProductServiceType(option.linkedProduct, payload.serviceType);
        const optionQuantity = optionQuantities.get(option.id) ?? 1;
        if (optionQuantity <= 0) continue;

        if ((isDealProduct(product) || isBoxGroup) && option.linkedProductId) {
          const linkedProduct = option.linkedProduct;
          const linkedBranchProduct = linkedProduct?.branchPricing.find((entry) => entry.branchId === payload.branchId);
          if (!option.linkedProductId || !linkedProduct?.isActive || !linkedBranchProduct?.isAvailable) {
            throw Object.assign(new Error(`${product.name}: ${group.name} selection is unavailable.`), { statusCode: 400 });
          }
          selectedDealComponents.push({
            productId: linkedProduct.id,
            productName: linkedProduct.name,
            quantity: item.quantity * optionQuantity
          });
        }

        lineAddOns.push({
          optionId: option.id,
          optionName: option.name,
          priceDelta: Number(option.priceDelta),
          linkedProductId: option.linkedProductId,
          quantity: optionQuantity
        });
      }
    }

    for (const selection of item.selections) {
      if (!groups.has(selection.groupId)) {
        throw Object.assign(new Error(`${product.name}: invalid add-on group.`), { statusCode: 400 });
      }
    }

    const baseUnitPrice = isCanonicalMealProduct(product)
      ? MEAL_BASE_PRICE
      : Number((branchPricing?.price ?? product.basePrice).toString());
    const addOnTotal = lineAddOns.reduce((sum, addOn) => sum + addOn.priceDelta * addOn.quantity, 0);
    const bundleComponents = (isBoxOfSixProduct(product) ? [] : product.bundleComponents ?? []).map((component) => ({
      productId: component.componentProduct.id,
      productName: component.componentProduct.name,
      quantity: component.quantity * item.quantity
    })).concat(selectedDealComponents).reduce<Array<{ productId: string; productName: string; quantity: number }>>((merged, component) => {
      const existing = merged.find((entry) => entry.productId === component.productId);
      if (existing) existing.quantity += component.quantity;
      else merged.push({ ...component });
      return merged;
    }, []);

    return {
      type: "product" as const,
      productId: product.id,
      productName: product.name,
      customDescription: null,
      quantity: item.quantity,
      unitPrice: Number((baseUnitPrice + addOnTotal).toFixed(2)),
      note: item.note?.trim() || null,
      addOns: lineAddOns,
      bundleComponents,
      promotionFreeQuantity: Math.min(item.promotionFreeQuantity ?? 0, item.quantity)
    };
  });

  let appliedPromotionName: string | null = payload.serviceType === "NASCON" ? NASCON_PROMOTION_NAME : null;
  let promotionDiscountAmount = 0;
  if (promotion.isActive && promotion.available && promotion.rewardProductId && (payload.serviceType === "INSHOP" || payload.serviceType === "TAKEAWAY")) {
    const eligibleShawarmaQuantity = normalizedItems.reduce((total, item) => {
      if (item.type !== "product") return total;
      const product = productMap.get(item.productId);
      return product?.category.slug === "shawarma" ? total + item.quantity : total;
    }, 0);
    const freeQuantity = Math.floor(eligibleShawarmaQuantity / promotion.threshold);
    const rewardProduct = productMap.get(promotion.rewardProductId);
    const rewardPricing = rewardProduct?.branchPricing[0];
    const rewardUnitPrice = rewardProduct ? Number((rewardPricing?.price ?? rewardProduct.basePrice).toString()) : 0;
    const rewardHasRequiredSelections = Boolean(rewardProduct?.addOnGroups.some((group) => group.name !== "Extras" && group.minSelect > 0));

    if (rewardProduct && !rewardHasRequiredSelections) {
      const plainRewardIndexes = normalizedItems
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item.type === "product" && item.productId === rewardProduct.id && item.addOns.length === 0)
        .map(({ index }) => index);
      const plainRewardIndex = plainRewardIndexes[0];
      const currentFreeQuantity = plainRewardIndexes.reduce((sum, index) => sum + normalizedItems[index]!.promotionFreeQuantity, 0);
      const currentPaidQuantity = plainRewardIndexes.reduce((sum, index) => sum + Math.max(0, normalizedItems[index]!.quantity - normalizedItems[index]!.promotionFreeQuantity), 0);

      if (plainRewardIndex !== undefined && freeQuantity > 0) {
        const rewardLine = normalizedItems[plainRewardIndex]!;
        rewardLine.quantity = currentPaidQuantity + freeQuantity;
        rewardLine.promotionFreeQuantity = freeQuantity;
        for (const index of plainRewardIndexes.slice(1).reverse()) normalizedItems.splice(index, 1);
      } else if (freeQuantity > 0) {
        normalizedItems.push({
          type: "product",
          productId: rewardProduct.id,
          productName: rewardProduct.name,
          customDescription: null,
          quantity: freeQuantity,
          unitPrice: Number(rewardUnitPrice.toFixed(2)),
          note: null,
          addOns: [],
          bundleComponents: rewardProduct.bundleComponents.map((component) => ({
            productId: component.componentProduct.id,
            productName: component.componentProduct.name,
            quantity: component.quantity * freeQuantity
          })),
          promotionFreeQuantity: freeQuantity
        });
      } else if (plainRewardIndex !== undefined && currentFreeQuantity > 0) {
        const rewardLine = normalizedItems[plainRewardIndex]!;
        rewardLine.quantity = currentPaidQuantity;
        rewardLine.promotionFreeQuantity = 0;
        for (const index of plainRewardIndexes.slice(1).reverse()) normalizedItems.splice(index, 1);
      }
      if (freeQuantity > 0) {
        appliedPromotionName = promotion.name;
        promotionDiscountAmount = Number((freeQuantity * rewardUnitPrice).toFixed(2));
      }
    }
  } else {
    for (const item of normalizedItems) {
      if (item.type === "product" && item.promotionFreeQuantity > 0) {
        item.quantity = Math.max(0, item.quantity - item.promotionFreeQuantity);
        item.promotionFreeQuantity = 0;
      }
    }
    for (let index = normalizedItems.length - 1; index >= 0; index--) {
      if (normalizedItems[index]!.quantity <= 0) normalizedItems.splice(index, 1);
    }
  }

  const subtotal = Number(
    normalizedItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0).toFixed(2)
  );
  if (payload.serviceType === "JAZZCASH") {
    appliedPromotionName = JAZZCASH_PROMOTION_NAME;
  }
  const manualDiscountAmount =
    payload.discountType === "PERCENTAGE"
      ? percentageDiscount(subtotal, payload.discountValue)
      : payload.discountType === "FIXED"
        ? Number(payload.discountValue.toFixed(2))
        : 0;
  const automaticDiscount = appliedPromotionName === INDEPENDENCE_PROMOTION_NAME;
  const safeDiscountAmount = automaticDiscount
    ? Math.min(subtotal, promotionDiscountAmount)
    : Math.min(subtotal, manualDiscountAmount);
  const totalAmount = Number(Math.max(0, subtotal - safeDiscountAmount).toFixed(2));

  return {
    branch,
    productIds,
    normalizedItems,
    subtotal,
    discountAmount: safeDiscountAmount,
    promotionName: appliedPromotionName,
    promotionDiscountAmount: automaticDiscount || appliedPromotionName === JAZZCASH_PROMOTION_NAME ? safeDiscountAmount : 0,
    totalAmount,
    paidAmount: totalAmount,
    changeDueAmount: 0
  };
}

function buildOrderItemCreateData(normalizedItems: Awaited<ReturnType<typeof buildPosOrderPayload>>["normalizedItems"]) {
  return normalizedItems.map((item) => ({
    productId: item.productId,
    productName: item.productName,
    customDescription: item.customDescription,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    promotionFreeQuantity: item.promotionFreeQuantity,
    note: item.note,
    bundleComponents: item.bundleComponents.length
      ? {
          create: item.bundleComponents.map((component) => ({
            productId: component.productId,
            componentProductName: component.productName,
            quantity: component.quantity,
            unitPrice: 0
          }))
        }
      : undefined,
    addOns: item.addOns.length
      ? {
          create: item.addOns.map((addOn) => ({
            optionId: addOn.optionId,
            optionName: addOn.optionName,
            priceDelta: addOn.priceDelta,
            quantity: addOn.quantity
          }))
        }
      : undefined
  }));
}

const posOrderInclude = {
  customer: {
    select: {
      id: true,
      name: true,
      phone: true
    }
  },
  branch: true,
  address: true,
  coupon: {
    select: {
      type: true,
      value: true
    }
  },
  cashier: { select: { username: true, name: true } },
  items: {
    include: {
      addOns: true,
      bundleComponents: true,
      product: {
        select: {
          id: true,
          name: true,
          requiredServiceType: true,
          category: {
            select: {
              name: true
            }
          },
          addOnGroups: {
            where: { isActive: true },
            orderBy: { sortOrder: "asc" as const },
            include: {
              options: {
                where: { isActive: true },
                orderBy: { sortOrder: "asc" as const }
              }
            }
          }
        }
      }
    }
  }
};

router.get("/catalog", async (req, res, next) => {
  try {
    const query = z
      .object({
        branchId: z.string().cuid().optional(),
        categoryId: z.string().cuid().optional(),
        search: z.string().optional()
      })
      .parse(req.query);

    const branchContext = await resolveBranchContext(req);
    const branches = branchContext.branches;
    const branchId = branchContext.branchId;
    const boxOfSix = await syncBoxOfSixOptions(prisma);
    await Promise.all([syncMealPairingOptions(prisma), syncDealOptions(prisma), syncGolootloOptions(prisma)]);
    const [promotion, nasconPromotion, jazzcashPromotion] = await Promise.all([
      readIndependencePromotion(prisma, branchId),
      readNasconPromotion(prisma),
      readJazzcashPromotion(prisma)
    ]);

    const where: Prisma.ProductWhereInput = {
      isActive: true,
      category: { is: { isActive: true } },
      branchPricing: { some: { branchId, isAvailable: true } },
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: "insensitive" } },
              { description: { contains: query.search, mode: "insensitive" } }
            ]
          }
        : {})
    };

    const products = await prisma.product.findMany({
      where,
      include: {
        ...posProductInclude,
        branchPricing: branchId ? { where: { branchId } } : true
      },
      orderBy: [{ category: { sortOrder: "asc" } }, { sortOrder: "asc" }, { name: "asc" }]
    });

    const [availableMealBeverageIds, availableDealChoiceProductIds] = await Promise.all([
      getAvailableMealBeverageIds(prisma, branchId),
      getAvailableDealChoiceProductIds(prisma, branchId)
    ]);
    const branchProducts = filterBoxOfSixProducts(
      filterDealProductOptions(
        filterMealProductOptions(products, availableMealBeverageIds),
        availableDealChoiceProductIds
      ),
      boxOfSix,
      availableDealChoiceProductIds
    ).map((product) => ({
      ...product,
      unavailableReason: golootloUnavailableReason(product),
      sortOrder: product.branchPricing[0]?.sortOrder ?? product.sortOrder
    })).sort((left, right) => {
      const productDifference = left.sortOrder - right.sortOrder;
      return productDifference !== 0 ? productDifference : left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
    });

    const categories = (await prisma.category.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: "asc" }
    })).sort((left, right) => getPosCategoryRank(left) - getPosCategoryRank(right));

    const posProducts = branchProducts.map((product) =>
      product.slug === "loaded-fries"
        ? {
            ...product,
            addOnGroups: product.addOnGroups.filter((group) => group.name !== "Extras")
          }
        : product
    );

    res.setHeader("Cache-Control", "no-store");
    return res.json({ branches, branchId, categories, products: posProducts, promotion, nasconPromotion, jazzcashPromotion });
  } catch (error) {
    return next(error);
  }
});

router.get("/promotion", async (req, res, next) => {
  try {
    const branchContext = await resolveBranchContext(req);
    const [promotion, nasconPromotion, jazzcashPromotion] = await Promise.all([
      readIndependencePromotion(prisma, branchContext.branchId),
      readNasconPromotion(prisma),
      readJazzcashPromotion(prisma)
    ]);
    return res.json({ promotion, nasconPromotion, jazzcashPromotion });
  } catch (error) {
    return next(error);
  }
});

router.get("/orders/lookup", async (req, res, next) => {
  try {
    const query = z.object({ orderNumber: z.string().min(3).max(40) }).parse(req.query);
    const branchContext = await resolveBranchContext(req);
    const order = await prisma.order.findUnique({
      where: { orderNumber: query.orderNumber },
      include: posOrderInclude
    });

    if (!order || (order.channel !== OrderChannel.POS && !(order.serviceType === ServiceType.DELIVERY || order.serviceType === ServiceType.TAKEAWAY)) || order.branchId !== branchContext.branchId) {
      return res.status(404).json({ message: "POS order not found." });
    }

    return res.json({
      order: formatReceiptResponse(order),
      editableOrder: formatEditablePosOrder(order)
    });
  } catch (error) {
    return next(error);
  }
});

router.get("/orders/:orderId", async (req, res, next) => {
  const branchContext = await resolveBranchContext(req).catch((error) => {
    next(error);
    return null;
  });
  if (!branchContext) return;
  const order = await prisma.order.findUnique({
    where: { id: req.params.orderId },
    include: posOrderInclude
  });

  if (!order || (order.channel !== OrderChannel.POS && !(order.serviceType === ServiceType.DELIVERY || order.serviceType === ServiceType.TAKEAWAY)) || order.branchId !== branchContext.branchId) {
    return res.status(404).json({ message: "POS order not found." });
  }

  return res.json({ order: formatReceiptResponse(order) });
});

router.get("/customers/lookup", async (req, res, next) => {
  try {
    const query = z.object({ phone: z.string().min(4).max(20) }).parse(req.query);
    const normalized = normalizePhone(query.phone);

    if (normalized.length < 4) {
      return res.json({ customer: null });
    }

    const orders = await prisma.order.findMany({
      where: {
        channel: OrderChannel.POS,
        customerPhone: {
          not: null
        }
      },
      select: {
        customerName: true,
        customerPhone: true,
        totalAmount: true,
        placedAt: true,
        items: {
          select: {
            productName: true,
            quantity: true
          }
        }
      },
      orderBy: { placedAt: "desc" },
      take: 200
    });

    const matched = orders.filter((order) => normalizePhone(order.customerPhone ?? "").endsWith(normalized.slice(-7)));
    if (!matched.length) {
      return res.json({ customer: null });
    }

    const latest = matched[0]!;
    return res.json({
      customer: {
        name: latest.customerName,
        phone: latest.customerPhone,
        totalOrders: matched.length,
        totalSpend: matched.reduce((sum, order) => sum + Number(order.totalAmount), 0),
        lastOrderDate: latest.placedAt,
        lastOrderSummary: latest.items.map((item) => `${item.quantity}x ${item.productName}`).join(", ")
      }
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/checkout", async (req, res, next) => {
  try {
    const parsedPayload = checkoutSchema.parse(req.body);
    const branchContext = await resolveBranchContext(req);
    const payload: ResolvedCheckoutPayload = { ...parsedPayload, branchId: branchContext.branchId };
    const delivery = payload.serviceType === "DELIVERY" ? payload.delivery : undefined;
    const deliverySector = delivery ? await findActiveDeliverySector(payload.branchId, delivery.sector) : null;
    if (delivery && (!deliverySector || !isDeliverySubsector(deliverySector.name, delivery.subsector))) {
      return res.status(400).json({ message: "Choose an active delivery sector and valid sub-sector." });
    }
    const deliveryPhone = delivery ? normalizePakistanWhatsAppNumber(payload.customerPhone ?? "") : null;
    if (delivery && !deliveryPhone) {
      return res.status(400).json({ message: "Enter a valid Pakistani WhatsApp number, for example 0300 1234567." });
    }
    const paymentMethod =
      payload.serviceType === "FOODPANDA"
        ? PaymentMethod.FOODPANDA_PAYOUT
        : (payload.paymentMethod as PaymentMethod);
    const orderPayload = await buildPosOrderPayload(payload);

    // Run every independent read in parallel instead of serially. On a remote
    // database each query is a full network round-trip (~200ms+), so collapsing
    // branch validation, product/pricing lookup, order-number generation, and
    // inventory reads into one batch removes several round-trips from checkout.
    const initialOrderNumber = await generateOrderNumber();

    const { orderNumber, result: order } = await withGeneratedOrderNumber((orderNumber) =>
      prisma.$transaction(async (transaction) => {
        const address = delivery
          ? await transaction.address.create({
              data: {
                label: "Delivery",
                addressLine1: delivery.addressLine1.trim(),
                addressLine2: delivery.addressLine2?.trim() || null,
                city: DELIVERY_CITY,
                instructions: delivery.addressInstructions?.trim() || null
              }
            })
          : null;
        const createdOrder = await transaction.order.create({
          data: {
            orderNumber,
            branchId: payload.branchId,
            customerName: payload.customerName?.trim() || null,
            customerPhone: deliveryPhone ?? (payload.customerPhone?.trim() || null),
            foodpandaOrderNumber: payload.serviceType === "FOODPANDA" ? payload.foodpandaOrderNumber?.trim() || null : null,
            channel: OrderChannel.POS,
            serviceType: payload.serviceType as ServiceType,
            status: delivery ? OrderStatus.PENDING : OrderStatus.CONFIRMED,
            paymentMethod,
            paymentStatus: delivery
              ? paymentMethod === PaymentMethod.CASH_ON_DELIVERY ? PaymentStatus.PENDING : PaymentStatus.PAID
              : PaymentStatus.UNSET,
            cashierId: req.user!.id,
            addressId: address?.id,
            placedAt: payload.placedAt ? new Date(payload.placedAt) : undefined,
            subtotal: orderPayload.subtotal,
            taxRate: 0,
            taxAmount: 0,
            deliveryFee: deliverySector ? Number(deliverySector.deliveryFee) : 0,
            discountAmount: orderPayload.discountAmount,
            manualDiscountType: orderPayload.promotionName === INDEPENDENCE_PROMOTION_NAME ? null : (payload.discountType === "NONE" ? null : (payload.discountType as DiscountType)),
            manualDiscountValue: orderPayload.promotionName === INDEPENDENCE_PROMOTION_NAME ? null : (payload.discountType === "NONE" ? null : payload.discountValue),
            promotionName: orderPayload.promotionName,
            promotionDiscountAmount: orderPayload.promotionDiscountAmount,
            cashReceivedAmount: delivery ? null : orderPayload.paidAmount,
            changeDueAmount: orderPayload.changeDueAmount,
            totalAmount: Number((orderPayload.totalAmount + (deliverySector ? Number(deliverySector.deliveryFee) : 0)).toFixed(2)),
            deliveryInstructions: delivery?.orderInstructions?.trim() || null,
            deliverySector: delivery?.sector ?? null,
            deliverySubsector: delivery?.subsector ?? null,
            items: {
              create: buildOrderItemCreateData(orderPayload.normalizedItems)
            }
          },
          include: posOrderInclude
        });

        await applyOrderInventory({
          transaction,
          branchId: payload.branchId,
          orderId: createdOrder.id,
          actorId: req.user!.id,
          mode: "consume",
          items: orderPayload.normalizedItems
        });

        return createdOrder;
      }, INVENTORY_TRANSACTION_OPTIONS),
      initialOrderNumber
    );

    await recordOrderAuditEvent(prisma, {
      order,
      eventType: "CREATED",
      source: "POS",
      actorId: req.user!.id,
      actorName: req.user!.name || req.user!.username
    });

    void writeAuditLog({
      actorId: req.user!.id,
      action: payload.serviceType === "DELIVERY" ? "delivery.order_placed" : "pos.checkout",
      entityType: "order",
      entityId: order.id,
        payload: {
          orderNumber,
          branchId: payload.branchId,
          itemCount: payload.items.length,
          paymentMethod,
          source: payload.serviceType === "DELIVERY" ? "pos" : undefined
        }
      }).catch((auditError) => {
      console.error("Failed to write POS checkout audit log", auditError);
    });

    if (order.serviceType === ServiceType.DELIVERY) {
      publishDeliveryOrderEvent({
        branchId: order.branchId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        channel: order.channel,
        kind: "NEW"
      });
    }

    return res.status(201).json({
      order: formatReceiptResponse(order)
    });
  } catch (error) {
    return next(error);
  }
});

router.patch("/orders/:orderId", async (req, res, next) => {
  try {
    const parsedPayload = checkoutSchema.parse(req.body);
    const branchContext = await resolveBranchContext(req);
    const payload: ResolvedCheckoutPayload = { ...parsedPayload, branchId: branchContext.branchId };
    const delivery = payload.serviceType === "DELIVERY" ? payload.delivery : undefined;
    const deliverySector = delivery ? await findDeliverySector(payload.branchId, delivery.sector, true) : null;
    if (delivery && (!deliverySector || !isDeliverySubsector(deliverySector.name, delivery.subsector))) {
      return res.status(400).json({ message: "Choose a valid delivery sector and sub-sector." });
    }
    const deliveryPhone = delivery ? normalizePakistanWhatsAppNumber(payload.customerPhone ?? "") : null;
    if (delivery && !deliveryPhone) {
      return res.status(400).json({ message: "Enter a valid Pakistani WhatsApp number, for example 0300 1234567." });
    }
    const paymentMethod =
      payload.serviceType === "FOODPANDA"
        ? PaymentMethod.FOODPANDA_PAYOUT
        : (payload.paymentMethod as PaymentMethod);
    const existingOrder = await prisma.order.findUnique({
      where: { id: req.params.orderId },
      include: {
        items: {
          include: {
            addOns: true,
            bundleComponents: true
          }
        }
      }
    });

    if (!existingOrder || (existingOrder.channel !== OrderChannel.POS && !(existingOrder.serviceType === ServiceType.DELIVERY || existingOrder.serviceType === ServiceType.TAKEAWAY))) {
      return res.status(404).json({ message: "POS order not found." });
    }

    if (existingOrder.branchId !== payload.branchId) {
      return res.status(400).json({ message: "Order branch cannot be changed while editing." });
    }

    const orderPayload = await buildPosOrderPayload(payload);
    const oldItems = existingOrder.items.map((item) => ({
      productId: item.productId,
      productName: item.productName,
      customDescription: item.customDescription,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      note: item.note,
      bundleComponents: item.bundleComponents.map((component) => ({
        productId: component.productId,
        quantity: component.quantity
      })),
      addOns: item.addOns.map((addOn) => ({
        optionId: addOn.optionId ?? "",
        optionName: addOn.optionName,
        priceDelta: Number(addOn.priceDelta),
        quantity: Number(addOn.quantity ?? 1)
      }))
    }));
    const updatedOrder = await prisma.$transaction(async (transaction) => {
      await applyOrderInventory({
        transaction,
        branchId: existingOrder.branchId,
        orderId: existingOrder.id,
        actorId: req.user!.id,
        mode: "return",
        items: oldItems
      });

      await transaction.orderItemAddOn.deleteMany({
        where: {
          orderItem: {
            orderId: existingOrder.id
          }
        }
      });
      await transaction.orderItem.deleteMany({
        where: { orderId: existingOrder.id }
      });

      const address = delivery
        ? existingOrder.addressId
          ? await transaction.address.update({
              where: { id: existingOrder.addressId },
              data: {
                label: "Delivery",
                addressLine1: delivery.addressLine1.trim(),
                addressLine2: delivery.addressLine2?.trim() || null,
                city: DELIVERY_CITY,
                instructions: delivery.addressInstructions?.trim() || null
              }
            })
          : await transaction.address.create({
              data: {
                label: "Delivery",
                addressLine1: delivery.addressLine1.trim(),
                addressLine2: delivery.addressLine2?.trim() || null,
                city: DELIVERY_CITY,
                instructions: delivery.addressInstructions?.trim() || null
              }
            })
        : null;

      const order = await transaction.order.update({
        where: { id: existingOrder.id },
        data: {
          customerName: payload.customerName?.trim() || null,
          customerPhone: deliveryPhone ?? (payload.customerPhone?.trim() || null),
          foodpandaOrderNumber: payload.serviceType === "FOODPANDA" ? payload.foodpandaOrderNumber?.trim() || null : null,
          serviceType: payload.serviceType as ServiceType,
          status: delivery
            ? existingOrder.serviceType === ServiceType.DELIVERY
              ? existingOrder.status
              : OrderStatus.PENDING
            : OrderStatus.CONFIRMED,
          paymentMethod,
          paymentStatus: delivery
            ? paymentMethod === PaymentMethod.CASH_ON_DELIVERY ? PaymentStatus.PENDING : PaymentStatus.PAID
            : existingOrder.channel === OrderChannel.ONLINE && payload.serviceType === "TAKEAWAY"
              ? PaymentStatus.PAID
              : PaymentStatus.UNSET,
          cashierId: existingOrder.channel === OrderChannel.POS ? req.user!.id : existingOrder.cashierId,
          // Preserve the original punch time when a paid POS order is edited.
          placedAt: existingOrder.placedAt,
          addressId: address?.id ?? null,
          subtotal: orderPayload.subtotal,
          taxRate: 0,
          taxAmount: 0,
          deliveryFee: deliverySector ? Number(deliverySector.deliveryFee) : 0,
          discountAmount: orderPayload.discountAmount,
          manualDiscountType: orderPayload.promotionName === INDEPENDENCE_PROMOTION_NAME ? null : (payload.discountType === "NONE" ? null : (payload.discountType as DiscountType)),
          manualDiscountValue: orderPayload.promotionName === INDEPENDENCE_PROMOTION_NAME ? null : (payload.discountType === "NONE" ? null : payload.discountValue),
          promotionName: orderPayload.promotionName,
          promotionDiscountAmount: orderPayload.promotionDiscountAmount,
          cashReceivedAmount: delivery ? null : orderPayload.paidAmount,
          changeDueAmount: delivery ? null : orderPayload.changeDueAmount,
          totalAmount: Number((orderPayload.totalAmount + (deliverySector ? Number(deliverySector.deliveryFee) : 0)).toFixed(2)),
          deliveryInstructions: delivery?.orderInstructions?.trim() || null,
          deliverySector: delivery?.sector ?? null,
          deliverySubsector: delivery?.subsector ?? null,
          items: {
            create: buildOrderItemCreateData(orderPayload.normalizedItems)
          }
        },
        include: posOrderInclude
      });

      await applyOrderInventory({
        transaction,
        branchId: existingOrder.branchId,
        orderId: existingOrder.id,
        actorId: req.user!.id,
        mode: "consume",
        items: orderPayload.normalizedItems
      });

      return order;
    }, INVENTORY_TRANSACTION_OPTIONS);

    await recordOrderAuditEvent(prisma, {
      order: updatedOrder,
      previousOrder: existingOrder,
      eventType: "UPDATED",
      source: "POS",
      actorId: req.user!.id,
      actorName: req.user!.name || req.user!.username
    });

    void writeAuditLog({
      actorId: req.user!.id,
      action: delivery ? "delivery.order_updated" : "pos.order_update",
      entityType: "order",
      entityId: updatedOrder.id,
        payload: {
          orderNumber: updatedOrder.orderNumber,
          branchId: existingOrder.branchId,
          itemCount: payload.items.length,
          paymentMethod
        }
      }).catch((auditError) => {
      console.error("Failed to write POS order update audit log", auditError);
    });

    if (delivery) {
      publishDeliveryOrderEvent({
        branchId: updatedOrder.branchId,
        orderId: updatedOrder.id,
        orderNumber: updatedOrder.orderNumber,
        channel: updatedOrder.channel,
        kind: "UPDATED"
      });
    }

    return res.json({
      order: formatReceiptResponse(updatedOrder)
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
