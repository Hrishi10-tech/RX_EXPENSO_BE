ALTER TYPE "public"."paid_by" ADD VALUE IF NOT EXISTS 'office';--> statement-breakpoint
ALTER TYPE "public"."reimbursement_mode" ADD VALUE IF NOT EXISTS 'payroll';--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "own_reason" text;
