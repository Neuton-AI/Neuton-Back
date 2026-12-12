CREATE TABLE "ingredient_conversion_discrepancies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"factor_id" uuid NOT NULL,
	"cached_factor" numeric(24, 12) NOT NULL,
	"fresh_factor" numeric(24, 12) NOT NULL,
	"from_unit" text NOT NULL,
	"to_unit" text NOT NULL,
	"difference_pct" numeric(18, 4) NOT NULL,
	"tolerance_pct" numeric(10, 4) NOT NULL,
	"fresh_model_version" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingredient_conversion_discrepancies_factors_positive" CHECK ("ingredient_conversion_discrepancies"."cached_factor" > 0 AND "ingredient_conversion_discrepancies"."cached_factor" <> 'NaN'::numeric AND "ingredient_conversion_discrepancies"."cached_factor" <> 'Infinity'::numeric AND "ingredient_conversion_discrepancies"."fresh_factor" > 0 AND "ingredient_conversion_discrepancies"."fresh_factor" <> 'NaN'::numeric AND "ingredient_conversion_discrepancies"."fresh_factor" <> 'Infinity'::numeric),
	CONSTRAINT "ingredient_conversion_discrepancies_units_check" CHECK ("ingredient_conversion_discrepancies"."from_unit" IN ('g', 'ml', 'each') AND "ingredient_conversion_discrepancies"."to_unit" IN ('g', 'ml', 'each') AND "ingredient_conversion_discrepancies"."from_unit" <> "ingredient_conversion_discrepancies"."to_unit"),
	CONSTRAINT "ingredient_conversion_discrepancies_percentages_valid" CHECK ("ingredient_conversion_discrepancies"."difference_pct" >= 0 AND "ingredient_conversion_discrepancies"."difference_pct" <> 'NaN'::numeric AND "ingredient_conversion_discrepancies"."difference_pct" <> 'Infinity'::numeric AND "ingredient_conversion_discrepancies"."tolerance_pct" > 0 AND "ingredient_conversion_discrepancies"."tolerance_pct" <> 'NaN'::numeric AND "ingredient_conversion_discrepancies"."tolerance_pct" <> 'Infinity'::numeric)
);
--> statement-breakpoint
CREATE TABLE "ingredient_conversions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"country_code" varchar(2) NOT NULL,
	"canonical_ingredient" text NOT NULL,
	"preparation" text NOT NULL,
	"from_unit" text NOT NULL,
	"to_unit" text NOT NULL,
	"measurement_convention" text NOT NULL,
	"factor" numeric(24, 12) NOT NULL,
	"source" text NOT NULL,
	"model_version" text,
	"status" text DEFAULT 'active' NOT NULL,
	"confirmation_count" integer DEFAULT 0 NOT NULL,
	"discrepancy_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingredient_conversions_country_code_canonical" CHECK ("ingredient_conversions"."country_code" ~ '^[A-Z]{2}$'),
	CONSTRAINT "ingredient_conversions_identity_non_empty" CHECK (length(btrim("ingredient_conversions"."canonical_ingredient")) > 0 AND length(btrim("ingredient_conversions"."preparation")) > 0 AND length(btrim("ingredient_conversions"."measurement_convention")) > 0 AND length(btrim("ingredient_conversions"."source")) > 0),
	CONSTRAINT "ingredient_conversions_units_check" CHECK ("ingredient_conversions"."from_unit" IN ('g', 'ml', 'each') AND "ingredient_conversions"."to_unit" IN ('g', 'ml', 'each') AND "ingredient_conversions"."from_unit" <> "ingredient_conversions"."to_unit"),
	CONSTRAINT "ingredient_conversions_factor_positive" CHECK ("ingredient_conversions"."factor" > 0 AND "ingredient_conversions"."factor" <> 'NaN'::numeric AND "ingredient_conversions"."factor" <> 'Infinity'::numeric),
	CONSTRAINT "ingredient_conversions_status_check" CHECK ("ingredient_conversions"."status" IN ('active', 'invalidated')),
	CONSTRAINT "ingredient_conversions_counts_non_negative" CHECK ("ingredient_conversions"."confirmation_count" >= 0 AND "ingredient_conversions"."discrepancy_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD COLUMN "conversion_factor_id" uuid;--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD COLUMN "conversion_source" text;--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD COLUMN "conversion_mode" text;--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD COLUMN "applied_conversion_factor" numeric(24, 12);--> statement-breakpoint
ALTER TABLE "ingredient_conversion_discrepancies" ADD CONSTRAINT "ingredient_conversion_discrepancies_factor_id_ingredient_conversions_id_fk" FOREIGN KEY ("factor_id") REFERENCES "public"."ingredient_conversions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ingredient_conversion_discrepancies_factor_id_idx" ON "ingredient_conversion_discrepancies" USING btree ("factor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ingredient_conversions_active_key_unique" ON "ingredient_conversions" USING btree ("country_code","canonical_ingredient","preparation","from_unit","to_unit","measurement_convention") WHERE "ingredient_conversions"."status" = 'active';--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD CONSTRAINT "recipe_ingredients_conversion_factor_id_ingredient_conversions_id_fk" FOREIGN KEY ("conversion_factor_id") REFERENCES "public"."ingredient_conversions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD CONSTRAINT "recipe_ingredients_conversion_mode_check" CHECK ("recipe_ingredients"."conversion_mode" IS NULL OR "recipe_ingredients"."conversion_mode" IN ('fresh_estimate', 'cache_hit'));--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD CONSTRAINT "recipe_ingredients_applied_conversion_factor_positive" CHECK ("recipe_ingredients"."applied_conversion_factor" IS NULL OR ("recipe_ingredients"."applied_conversion_factor" > 0 AND "recipe_ingredients"."applied_conversion_factor" <> 'NaN'::numeric AND "recipe_ingredients"."applied_conversion_factor" <> 'Infinity'::numeric));--> statement-breakpoint
CREATE TRIGGER "ingredient_conversions_set_updated_at" BEFORE UPDATE ON "public"."ingredient_conversions" FOR EACH ROW EXECUTE FUNCTION "public"."set_updated_at"();