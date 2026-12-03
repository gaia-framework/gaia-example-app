import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.createTable('example_inventory_items', table => {
    table.string('sku', 64).primary();
    table.string('name').notNullable();
    table.integer('quantity').notNullable().defaultTo(0);
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable('example_inventory_items');
}
