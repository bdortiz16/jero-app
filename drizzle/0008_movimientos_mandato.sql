ALTER TABLE "movements" ADD COLUMN "model_id" integer;--> statement-breakpoint
ALTER TABLE "movements" ADD COLUMN "notes" text;--> statement-breakpoint
ALTER TABLE "movements" ADD CONSTRAINT "movements_model_id_business_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."business_models"("id") ON DELETE no action ON UPDATE no action;