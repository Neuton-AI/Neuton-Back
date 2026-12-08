ALTER TABLE orders ALTER COLUMN profit_snapshot SET NOT NULL;
ALTER TABLE order_items ALTER COLUMN cost_complete SET NOT NULL;
