CREATE TYPE "public"."mgr_status" AS ENUM('awaiting', 'approved', 'query', 'rejected');--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "mgr_status" "mgr_status" DEFAULT 'approved' NOT NULL;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "mgr_by" uuid;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "mgr_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "mgr_remark" text;--> statement-breakpoint
ALTER TABLE "general_expenses" ADD COLUMN "mgr_status" "mgr_status" DEFAULT 'approved' NOT NULL;--> statement-breakpoint
ALTER TABLE "general_expenses" ADD COLUMN "mgr_by" uuid;--> statement-breakpoint
ALTER TABLE "general_expenses" ADD COLUMN "mgr_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "general_expenses" ADD COLUMN "mgr_remark" text;
