BEGIN;

-- Rename in place so existing products, links and history keep their category.
UPDATE "Category"
SET "name" = 'Burgers', "updatedAt" = CURRENT_TIMESTAMP
WHERE "slug" IN ('slider', 'sliders')
   OR LOWER(TRIM("name")) IN ('slider', 'sliders');

-- Fresh databases may not have the admin-created slider category yet.
INSERT INTO "Category" ("id", "slug", "name", "sortOrder", "isActive", "createdAt", "updatedAt")
SELECT 'cburgerscategory20261130', 'slider', 'Burgers', 4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM "Category" WHERE "slug" IN ('slider', 'sliders', 'burgers') OR LOWER(TRIM("name")) = 'burgers'
)
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "Category" ("id", "slug", "name", "sortOrder", "isActive", "imageUrl", "createdAt", "updatedAt")
SELECT 'cwintercategory20261130', 'winter-special', 'Winter Special', COALESCE(MAX("sortOrder"), 0) + 1,
       true, '/images/product-placeholder.svg', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Category"
ON CONFLICT ("slug") DO NOTHING;

UPDATE "Category"
SET "name" = 'Winter Special',
    "sortOrder" = GREATEST("sortOrder", (SELECT COALESCE(MAX(other."sortOrder"), 0) + 1 FROM "Category" other WHERE other."slug" <> 'winter-special')),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "slug" = 'winter-special';

WITH burger_category AS (
  SELECT "id" FROM "Category"
  WHERE "slug" IN ('slider', 'sliders', 'burgers') OR LOWER(TRIM("name")) = 'burgers'
  ORDER BY CASE "slug" WHEN 'slider' THEN 0 WHEN 'sliders' THEN 1 ELSE 2 END, "id"
  LIMIT 1
), additions("id", "slug", "sku", "name", "description", "price", "categoryId", "position") AS (
  SELECT 'czingerfries20261130xxxx', 'zinger-fries', 'PKT-ZINGER-FRIES', 'Zinger + Fries', 'Zinger with fries.', 350.00::DECIMAL(10,2), "id", 1 FROM burger_category
  UNION ALL
  SELECT 'cchickensoup20261130xxx', 'chicken-soup', 'PKT-CHICKEN-SOUP', 'Chicken Soup', 'Chicken soup.', 150.00::DECIMAL(10,2), "id", 1 FROM "Category" WHERE "slug" = 'winter-special'
  UNION ALL
  SELECT 'chotchocolate20261130xx', 'hot-chocolate', 'PKT-HOT-CHOCOLATE', 'Hot Chocolate', 'Hot chocolate.', 150.00::DECIMAL(10,2), "id", 2 FROM "Category" WHERE "slug" = 'winter-special'
)
INSERT INTO "Product" ("id", "categoryId", "slug", "sku", "name", "description", "ingredients", "basePrice", "featured", "bestSeller", "isActive", "sortOrder", "stockStatus", "requiredServiceType", "createdAt", "updatedAt")
SELECT addition."id", addition."categoryId", addition."slug", addition."sku", addition."name", addition."description", ARRAY[]::TEXT[], addition."price",
       false, false, true,
       COALESCE((SELECT MAX(existing."sortOrder") FROM "Product" existing WHERE existing."categoryId" = addition."categoryId"), -1) + addition."position",
       'IN_STOCK', NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM additions addition
ON CONFLICT ("slug") DO NOTHING;

-- Default images can be replaced in Admin Products; reruns retain uploaded photos.
INSERT INTO "ProductImage" ("id", "productId", "url", "alt", "sortOrder")
SELECT 'c' || SUBSTRING(MD5('winter-menu-image-' || product."id") FROM 1 FOR 24), product."id", '/images/product-placeholder.svg', product."name", 1
FROM "Product" product
WHERE product."slug" IN ('zinger-fries', 'chicken-soup', 'hot-chocolate')
AND NOT EXISTS (SELECT 1 FROM "ProductImage" image WHERE image."productId" = product."id");

-- Append new items without changing existing branch ordering or prices.
WITH additions AS (
  SELECT product.*, CASE product."slug" WHEN 'zinger-fries' THEN 1 WHEN 'chicken-soup' THEN 2 ELSE 3 END AS position
  FROM "Product" product WHERE product."slug" IN ('zinger-fries', 'chicken-soup', 'hot-chocolate')
)
INSERT INTO "BranchProduct" ("id", "branchId", "productId", "price", "isAvailable", "stockStatus", "sortOrder")
SELECT 'c' || SUBSTRING(MD5('winter-menu-branch-' || branch."id" || addition."id") FROM 1 FOR 24), branch."id", addition."id", addition."basePrice", true, 'IN_STOCK',
       COALESCE((SELECT MAX(existing."sortOrder") FROM "BranchProduct" existing WHERE existing."branchId" = branch."id"), -1) + addition.position
FROM "Branch" branch CROSS JOIN additions addition
WHERE branch."isActive" = true
ON CONFLICT ("branchId", "productId") DO NOTHING;

COMMIT;
