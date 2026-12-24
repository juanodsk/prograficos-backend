-- CreateTable
CREATE TABLE "product_prices" (
    "id" SERIAL NOT NULL,
    "product_id" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_prices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_prices_product_id_quantity_key" ON "product_prices"("product_id", "quantity");

-- AddForeignKey
ALTER TABLE "product_prices" ADD CONSTRAINT "product_prices_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill (dentro de la migración para que `migrate deploy` sea autosuficiente en
-- producción, sin depender de un script aparte): el precio único que existía en
-- products.sale_price era para 1000 unidades, así que pasa a ser el escalón de 1000.
-- products.sale_price se conserva (deprecada) y se eliminará en una migración posterior.
INSERT INTO "product_prices" ("product_id", "quantity", "unit_price")
SELECT "id", 1000, "sale_price"
FROM "products"
WHERE "sale_price" IS NOT NULL AND "sale_price" > 0
ON CONFLICT ("product_id", "quantity") DO NOTHING;
