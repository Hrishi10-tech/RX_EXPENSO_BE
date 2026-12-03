CREATE TYPE "public"."general_category" AS ENUM('office_commute', 'local_travel', 'working_meal', 'stationery', 'internet_phone', 'parking_toll', 'team_event', 'courier', 'other');--> statement-breakpoint
CREATE TYPE "public"."general_status" AS ENUM('submitted', 'query', 'verified', 'rejected', 'reimbursed');--> statement-breakpoint
CREATE TABLE "general_expense_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text,
	"general_expense_id" uuid NOT NULL,
	"message_id" uuid,
	"storage_key" text,
	"original_name" text NOT NULL,
	"mime" text NOT NULL,
	"size_bytes" integer DEFAULT 0 NOT NULL,
	"width" integer,
	"height" integer,
	"sha256" text,
	"captured_at" timestamp with time zone,
	"status" "upload_status" DEFAULT 'pending' NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"uploaded_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "general_expense_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text,
	"general_expense_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"side" text NOT NULL,
	"kind" "message_kind" NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "general_expenses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ref" text NOT NULL,
	"client_id" text,
	"user_id" uuid NOT NULL,
	"spent_at" timestamp with time zone NOT NULL,
	"category" "general_category" NOT NULL,
	"description" text NOT NULL,
	"amount_paise" bigint NOT NULL,
	"payment_mode" "payment_mode" NOT NULL,
	"remarks" text,
	"status" "general_status" DEFAULT 'submitted' NOT NULL,
	"approved_paise" bigint,
	"approval_reason" text,
	"finance_remark" text,
	"verified_by" uuid,
	"verified_at" timestamp with time zone,
	"paid_paise" bigint,
	"paid_on" date,
	"pay_mode" "reimbursement_mode",
	"pay_reference" text,
	"pay_note" text,
	"paid_by" uuid,
	"paid_at" timestamp with time zone,
	"device_time" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "general_ref_counters" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "general_expense_files" ADD CONSTRAINT "general_expense_files_general_expense_id_general_expenses_id_fk" FOREIGN KEY ("general_expense_id") REFERENCES "public"."general_expenses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_expense_files" ADD CONSTRAINT "general_expense_files_message_id_general_expense_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."general_expense_messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_expense_files" ADD CONSTRAINT "general_expense_files_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_expense_messages" ADD CONSTRAINT "general_expense_messages_general_expense_id_general_expenses_id_fk" FOREIGN KEY ("general_expense_id") REFERENCES "public"."general_expenses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_expense_messages" ADD CONSTRAINT "general_expense_messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_verified_by_users_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_paid_by_users_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "general_expense_files_expense_idx" ON "general_expense_files" USING btree ("general_expense_id");--> statement-breakpoint
CREATE UNIQUE INDEX "general_expense_files_client_uq" ON "general_expense_files" USING btree ("uploaded_by","client_id");--> statement-breakpoint
CREATE INDEX "general_expense_messages_expense_idx" ON "general_expense_messages" USING btree ("general_expense_id");--> statement-breakpoint
CREATE UNIQUE INDEX "general_expense_messages_client_uq" ON "general_expense_messages" USING btree ("author_id","client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "general_expenses_ref_uq" ON "general_expenses" USING btree ("ref");--> statement-breakpoint
CREATE UNIQUE INDEX "general_expenses_client_uq" ON "general_expenses" USING btree ("user_id","client_id");--> statement-breakpoint
CREATE INDEX "general_expenses_user_idx" ON "general_expenses" USING btree ("user_id","spent_at");--> statement-breakpoint
CREATE INDEX "general_expenses_status_idx" ON "general_expenses" USING btree ("status");