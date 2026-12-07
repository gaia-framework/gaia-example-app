# Check inventory with a workflow

This example uses the registered `get_inventory_level` function from the example backend. Run a workflow-enabled GAIA backend with the example inventory extension loaded. After the example migration runs, use an existing inventory SKU or seed a local test item.

```sql
INSERT INTO example_inventory_items (sku, name, quantity)
VALUES ('WORKFLOW-DEMO', 'Temperature sensor', 12)
ON CONFLICT (sku) DO NOTHING;
```

1. Send [check-inventory.json](../examples/workflows/check-inventory.json) to `POST /api/v1/workflows` as the signed-in owner. The body contains the draft and its name.
2. Open **Workflows** in GAIA and select **Check inventory**. The tool step maps the execution's `sku` input into the function's existing argument schema. The output step returns the tool result.
3. Validate and publish the definition. Start it with `{"sku":"YOUR-SKU"}` and choose a runtime profile.
4. If GAIA requires an exact operation approval, inspect the SKU in the execution timeline and approve the read. Check the output for the seeded item and its quantity.
5. To repeat the lookup, bind the published version to an owned Watcher, device or authenticated webhook, mapping the source's SKU field into the workflow input.

The same function registration serves conversation tools, Watchers and workflow executions. Account access and tool authorization remain in the backend. Verify that your installed framework version includes the workflow API before running this example.
