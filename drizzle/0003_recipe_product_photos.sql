ALTER TABLE "media_uploads" DROP CONSTRAINT "media_uploads_source_count";--> statement-breakpoint
ALTER TABLE "media_uploads" ADD CONSTRAINT "media_uploads_source_count" CHECK (jsonb_array_length("media_uploads"."sources") BETWEEN 1 AND 5);--> statement-breakpoint
ALTER TABLE "recipes" ADD COLUMN "preview_photo_id" uuid;--> statement-breakpoint
CREATE TABLE "recipe_photos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"recipe_id" uuid NOT NULL,
	"uploaded_by" uuid,
	"status" text DEFAULT 'uploading' NOT NULL,
	"raw_storage_path" text,
	"raw_content_type" text NOT NULL,
	"raw_byte_size" integer NOT NULL,
	"original_filename" text,
	"storage_path" text,
	"content_type" text,
	"byte_size" integer,
	"width" integer,
	"height" integer,
	"position" integer,
	"expires_at" timestamp with time zone,
	"committed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recipe_photos_status_check" CHECK ("recipe_photos"."status" IN ('uploading', 'ready', 'committed')),
	CONSTRAINT "recipe_photos_state_check" CHECK (("recipe_photos"."status" = 'uploading' AND "recipe_photos"."raw_storage_path" IS NOT NULL AND "recipe_photos"."position" IS NULL AND "recipe_photos"."expires_at" IS NOT NULL) OR ("recipe_photos"."status" = 'ready' AND "recipe_photos"."storage_path" IS NOT NULL AND "recipe_photos"."position" IS NULL AND "recipe_photos"."expires_at" IS NOT NULL) OR ("recipe_photos"."status" = 'committed' AND "recipe_photos"."storage_path" IS NOT NULL AND "recipe_photos"."position" BETWEEN 0 AND 4 AND "recipe_photos"."expires_at" IS NULL)),
	CONSTRAINT "recipe_photos_raw_byte_size_check" CHECK ("recipe_photos"."raw_byte_size" > 0 AND "recipe_photos"."raw_byte_size" <= 10485760),
	CONSTRAINT "recipe_photos_tenant_path_check" CHECK (("recipe_photos"."raw_storage_path" IS NULL OR left("recipe_photos"."raw_storage_path", 37) = "recipe_photos"."shop_id"::text || '/') AND ("recipe_photos"."storage_path" IS NULL OR left("recipe_photos"."storage_path", 37) = "recipe_photos"."shop_id"::text || '/'))
);
--> statement-breakpoint
ALTER TABLE "recipe_photos" ADD CONSTRAINT "recipe_photos_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_photos" ADD CONSTRAINT "recipe_photos_recipe_id_recipes_id_fk" FOREIGN KEY ("recipe_id") REFERENCES "public"."recipes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_photos" ADD CONSTRAINT "recipe_photos_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recipe_photos_shop_recipe_idx" ON "recipe_photos" USING btree ("shop_id","recipe_id");--> statement-breakpoint
CREATE UNIQUE INDEX "recipe_photos_committed_position_unique" ON "recipe_photos" USING btree ("recipe_id","position") WHERE "recipe_photos"."status" = 'committed';--> statement-breakpoint
CREATE INDEX "recipe_photos_expires_at_idx" ON "recipe_photos" USING btree ("expires_at") WHERE "recipe_photos"."expires_at" IS NOT NULL;--> statement-breakpoint
CREATE TRIGGER "recipe_photos_set_updated_at" BEFORE UPDATE ON "public"."recipe_photos" FOR EACH ROW EXECUTE FUNCTION "public"."set_updated_at"();--> statement-breakpoint
ALTER TABLE "public"."recipe_photos" ENABLE ROW LEVEL SECURITY;
