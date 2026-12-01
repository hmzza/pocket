"use client";

import type { JazzcashPromotion, AdminOrder, Branch, DeliveryConfig, DeliveryRider, NasconPromotion, PosBranch, PosCatalogProduct, PosCustomerLookup, PosEditableOrder, PosPromotion, PosReceiptOrder } from "@/lib/types";
import { getSelectedBranchId } from "@/lib/branch-selection";
import { resolvePocketImagePath } from "@/lib/image-paths";

const API_URL = typeof window === "undefined" ? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000" : "";
const POS_RECEIPT_CACHE_PREFIX = "pocket-pos-receipt:";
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

export function isPosAuthError(error: unknown) {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  const status = Number((error as { status?: unknown }).status);
  return status === 401 || status === 403;
}

function getPosCategoryRank(slug?: string) {
  return POS_CATEGORY_PRIORITY.get(slug ?? "") ?? 1_000;
}

async function posFetch<T>(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);

  if (!headers.has("Content-Type") && init?.body) {
    headers.set("Content-Type", "application/json");
  }

  const selectedBranchId = getSelectedBranchId();
  if (selectedBranchId && !headers.has("x-branch-id")) {
    headers.set("x-branch-id", selectedBranchId);
  }

  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    headers,
    credentials: "include"
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const message =
      payload?.message ??
      payload?.error ??
      `POS request failed (${response.status}).`;
    const details = normalizeDetails(payload?.details ?? payload?.issues);
    const error = new Error(message) as Error & { details?: string[]; status?: number };
    error.details = details;
    error.status = response.status;
    throw error;
  }

  return (await response.json()) as T;
}

export function getPosReceiptCacheKey(orderId: string) {
  return `${POS_RECEIPT_CACHE_PREFIX}${orderId}`;
}

export async function fetchPosSession() {
  return posFetch<{
    user: {
      id: string;
      role: string;
      name: string;
      username: string;
      email: string;
      canAccessAdmin: boolean;
      canAccessPos: boolean;
      branches: Branch[];
      primaryBranchId: string | null;
      canSwitchBranches: boolean;
    };
  }>("/api/auth/me");
}

export async function logoutPosSession() {
  await posFetch<null>("/api/auth/logout", {
    method: "POST"
  });
}

export async function fetchPosCatalog(params?: { branchId?: string; categoryId?: string; search?: string }) {
  const query = new URLSearchParams();
  if (params?.branchId) query.set("branchId", params.branchId);
  if (params?.categoryId) query.set("categoryId", params.categoryId);
  if (params?.search) query.set("search", params.search);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  const data = await posFetch<{ branches: any[]; categories: any[]; products: any[]; branchId?: string; promotion: PosPromotion; nasconPromotion: NasconPromotion; jazzcashPromotion: JazzcashPromotion }>(`/api/pos/catalog${suffix}`, {
    cache: "no-store"
  });

  const categories = [...data.categories].sort((left, right) => {
    const priorityDifference = getPosCategoryRank(left.slug) - getPosCategoryRank(right.slug);
    if (priorityDifference !== 0) return priorityDifference;
    return Number(left.sortOrder ?? 0) - Number(right.sortOrder ?? 0);
  });

  const products = [...data.products].sort((left, right) => {
    const productDifference = Number(left.sortOrder ?? 0) - Number(right.sortOrder ?? 0);
    return productDifference !== 0
      ? productDifference
      : String(left.name).localeCompare(String(right.name)) || String(left.id).localeCompare(String(right.id));
  });

  return {
    branchId: data.branchId,
    promotion: data.promotion,
    nasconPromotion: data.nasconPromotion,
    jazzcashPromotion: data.jazzcashPromotion,
    branches: data.branches.map(
      (branch): PosBranch => ({
        id: branch.id,
        slug: branch.slug,
        name: branch.name
      })
    ),
    categories: categories.map((category) => ({
      id: category.id,
      slug: category.slug,
      name: category.name,
      description: category.description ?? undefined,
      imageUrl: resolvePocketImagePath(category.imageUrl ?? undefined)
    })),
    products: products.map(
      (product): PosCatalogProduct => ({
        requiredServiceType: product.requiredServiceType ?? null,
        unavailableReason: product.unavailableReason ?? null,
        id: product.id,
        name: product.name,
        categoryId: product.categoryId,
        categorySlug: product.category.slug,
        categoryName: product.category.name,
        price: product.category.slug === "make-it-a-meal" ? 250 : Number(product.branchPricing?.[0]?.price ?? product.basePrice),
        bundleComponents: (product.bundleComponents ?? []).map((component: any) => ({
          productId: component.componentProductId,
          productName: component.componentProduct?.name ?? "Unknown product",
          quantity: Number(component.quantity),
          sortOrder: component.sortOrder ?? undefined
        })),
        addOnGroups: (product.addOnGroups ?? []).map((group: any) => ({
          id: group.id,
          name: group.name,
          minSelect: group.minSelect,
          maxSelect: group.maxSelect,
          isRequired: group.isRequired,
          options: (group.options ?? []).map((option: any) => ({
            id: option.id,
            name: option.name,
            priceDelta: Number(option.priceDelta),
            linkedProductId: option.linkedProductId ?? null
          }))
        }))
      })
    )
  };
}

export async function fetchPosDeliveryConfig() {
  return posFetch<DeliveryConfig>("/api/pos/delivery-config");
}

export async function createPosOrder(payload: Record<string, unknown>) {
  return posFetch<{ order: PosReceiptOrder }>("/api/pos/checkout", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export async function updatePosOrder(orderId: string, payload: Record<string, unknown>) {
  return posFetch<{ order: PosReceiptOrder }>(`/api/pos/orders/${orderId}`, {
    method: "PATCH",
    body: JSON.stringify(payload)
  });
}

export async function fetchPosOrderByNumber(orderNumber: string) {
  const query = new URLSearchParams({ orderNumber });
  return posFetch<{ order: PosReceiptOrder; editableOrder: PosEditableOrder }>(`/api/pos/orders/lookup?${query.toString()}`);
}

export async function lookupPosCustomer(phone: string) {
  const query = new URLSearchParams({ phone });
  const data = await posFetch<{ customer: PosCustomerLookup | null }>(`/api/pos/customers/lookup?${query.toString()}`);
  return data.customer;
}

export async function fetchPosOrders(params?: { scope?: "active" | "watch_later" | "delivered" | "unpaid" | "all"; search?: string; today?: boolean }) {
  const query = new URLSearchParams();
  if (params?.scope) query.set("scope", params.scope);
  if (params?.search) query.set("search", params.search);
  if (params?.today) query.set("today", "true");
  const suffix = query.toString() ? `?${query.toString()}` : "";
  const data = await posFetch<{ orders: any[] }>(`/api/ops/orders${suffix}`);
  return {
    orders: data.orders.map((order): AdminOrder => ({
    id: order.id,
    orderNumber: order.orderNumber,
    channel: order.channel,
    serviceType: order.serviceType,
    foodpandaOrderNumber: order.foodpandaOrderNumber ?? null,
    customerName: order.customerName ?? order.customer?.name ?? "Walk-in Customer",
      customerPhone: order.customerPhone ?? order.customer?.phone ?? undefined,
      status: order.status,
      branch: typeof order.branch === "string" ? order.branch : order.branch?.name ?? "Unknown branch",
      totalAmount: Number(order.totalAmount),
      subtotal: Number(order.subtotal),
      discountAmount: Number(order.discountAmount),
      taxRate: Number(order.taxRate),
      taxAmount: Number(order.taxAmount),
      paidAmount: Number(order.cashReceivedAmount ?? order.totalAmount),
      changeDueAmount: Number(order.changeDueAmount ?? 0),
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      cashierUsername: order.cashierUsername ?? null,
      cashierName: order.cashierName ?? null,
      placedAt: order.placedAt,
      expectedPickupAt: order.expectedPickupAt ?? null,
      deliveryInstructions: order.deliveryInstructions ?? undefined,
      deliverySector: order.deliverySector ?? null,
      deliverySubsector: order.deliverySubsector ?? null,
      riderName: order.riderName ?? null,
      riderPhone: order.riderPhone ?? null,
      riderAssignedAt: order.riderAssignedAt ?? null,
      acceptedByName: order.acceptedByName ?? null,
      acceptedAt: order.acceptedAt ?? null,
      dispatchedByName: order.dispatchedByName ?? null,
      dispatchedAt: order.dispatchedAt ?? null,
      address: order.address
        ? {
            addressLine1: order.address.addressLine1,
            addressLine2: order.address.addressLine2 ?? undefined,
            city: order.address.city,
            instructions: order.address.instructions ?? undefined
          }
        : undefined,
      items: (order.items ?? []).map((item: any) => ({
        id: item.id,
        productName: item.productName,
        customDescription: item.customDescription ?? undefined,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        note: item.note ?? undefined,
        bundleComponents: (item.bundleComponents ?? []).map((component: any) => ({
          productId: component.productId ?? "",
          productName: component.componentProductName,
          quantity: Number(component.quantity),
          sortOrder: component.sortOrder ?? undefined
        })),
        addOns: (item.addOns ?? []).map((addOn: any) => ({
          id: addOn.id,
          optionName: addOn.optionName,
          priceDelta: Number(addOn.priceDelta)
        }))
      }))
    }))
  };
}

export async function updatePosOrderStatus(orderId: string, status: string) {
  return posFetch(`/api/ops/orders/${orderId}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status })
  });
}

export async function fetchPosDeliveryRiders(): Promise<DeliveryRider[]> {
  const data = await posFetch<{ riders: DeliveryRider[] }>("/api/ops/delivery-riders");
  return data.riders;
}

export async function dispatchPosDeliveryOrder(orderId: string, riderId: string) {
  return posFetch<{ order: { id: string; status: string; riderName?: string | null }; whatsappUrl: string; resentToRider?: boolean }>(`/api/ops/orders/${orderId}/dispatch`, {
    method: "PATCH",
    body: JSON.stringify({ riderId })
  });
}

export async function updatePosOrderPaymentStatus(orderId: string, paymentStatus: "PENDING" | "PAID") {
  return posFetch(`/api/ops/orders/${orderId}/payment-status`, {
    method: "PATCH",
    body: JSON.stringify({ paymentStatus })
  });
}

export async function recordPosReceiptEvent(orderId: string, copy: "all" | "customer" | "store" | "chef" | "store-chef", printAttemptId?: string) {
  return posFetch<{ event: { id: string; copy: string; createdAt: string } }>(`/api/ops/orders/${orderId}/receipt-events`, {
    method: "POST",
    body: JSON.stringify({ copy, printAttemptId })
  });
}

export async function fetchPosPromotion() {
  const data = await posFetch<{ promotion: PosPromotion; nasconPromotion: NasconPromotion; jazzcashPromotion: JazzcashPromotion }>("/api/pos/promotion");
  return data;
}

export async function deletePosOrder(orderId: string) {
  return posFetch<{ deleted: boolean }>(`/api/ops/orders/${orderId}`, {
    method: "DELETE"
  });
}

export async function bulkUpdatePosOrderStatus(orderIds: string[], status: string) {
  return posFetch(`/api/ops/orders/bulk-status`, {
    method: "PATCH",
    body: JSON.stringify({ orderIds, status })
  });
}

export async function fetchPosReceipt(orderId: string) {
  const data = await posFetch<{ order: PosReceiptOrder }>(`/api/pos/orders/${orderId}`);
  return data.order;
}

export async function fetchPublicReceipt(orderNumber: string, token: string) {
  const response = await fetch(`${API_URL}/api/receipts/${orderNumber}?token=${encodeURIComponent(token)}`);
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.message ?? "Receipt unavailable.");
  }

  const data = await response.json() as { order: PosReceiptOrder };
  return data.order;
}

function normalizeDetails(value: unknown, path = ""): string[] {
  if (value == null) {
    return [];
  }

  if (typeof value === "string") {
    const text = value.trim();
    return text ? [path ? `${path}: ${text}` : text] : [];
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return [path ? `${path}: ${String(value)}` : String(value)];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => normalizeDetails(entry, path)).filter(Boolean);
  }

  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
      const nextPath = path ? `${path}.${key}` : key;
      return normalizeDetails(entry, nextPath);
    });
  }

  return [path ? `${path}: ${String(value)}` : String(value)];
}
