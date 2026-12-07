import { initializeGaiaRuntimeContext, defineFunctionToolSchemas, services } from "@gaia-framework/backend-core";
import type { Knex } from "knex";

interface InventoryItem {
  sku: string;
  name: string;
  quantity: number;
}

export const inventorySchemas = defineFunctionToolSchemas({
  get_inventory_level: {
    name: "get_inventory_level",
    description: "Read the current quantity of an item in the example app inventory by its exact SKU.",
    parameters: {
      type: "object",
      properties: {
        sku: { type: "string", minLength: 1, maxLength: 64, description: "Inventory item SKU." },
      },
      required: ["sku"],
      additionalProperties: false,
    },
  },
});

export async function getInventoryLevel({ sku }: { sku: string }): Promise<InventoryItem> {
  const { container } = initializeGaiaRuntimeContext(services.config);
  const database = container.get<Knex>(Symbol.for("KnexClient"));
  const item = await database<InventoryItem>("example_inventory_items")
    .select("sku", "name", "quantity")
    .where({ sku })
    .first();

  if (!item) throw new Error("The requested inventory SKU does not exist.");

  return item;
}
