ALTER TABLE order_items ALTER COLUMN recipe_name SET NOT NULL;
--> statement-breakpoint
ALTER TABLE finished_stock ALTER COLUMN cost_complete SET NOT NULL;
