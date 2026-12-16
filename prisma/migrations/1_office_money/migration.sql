ALTER TYPE "public"."paid_by" ADD VALUE IF NOT EXISTS 'office';
ALTER TYPE "public"."reimbursement_mode" ADD VALUE IF NOT EXISTS 'payroll';
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "own_reason" text;
