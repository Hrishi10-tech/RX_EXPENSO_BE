-- Baseline: the five Drizzle migrations (drizzle/0000-0004) as one. Databases created by Drizzle are marked applied, not re-run.

-- drizzle/0000_init.sql
CREATE TYPE "public"."attachment_kind" AS ENUM('receipt', 'document');
CREATE TYPE "public"."budget_source" AS ENUM('pool', 'individual', 'unbudgeted');
CREATE TYPE "public"."budget_type" AS ENUM('pool', 'individual');
CREATE TYPE "public"."expense_category" AS ENUM('airfare', 'train', 'cab', 'fuel_toll', 'accommodation', 'meals', 'client_entertainment', 'event_fee', 'printing', 'courier', 'internet_phone', 'visa_passport', 'other');
CREATE TYPE "public"."claim_status" AS ENUM('open', 'ready', 'verified', 'part_paid', 'reimbursed');
CREATE TYPE "public"."doc_scope" AS ENUM('trip', 'claim', 'expense');
CREATE TYPE "public"."doc_type" AS ENUM('payment_proof', 'invoice', 'approval_note', 'bank_statement', 'other');
CREATE TYPE "public"."end_method" AS ENUM('member', 'finance');
CREATE TYPE "public"."export_scope" AS ENUM('trip', 'member', 'each', 'trip_and_each');
CREATE TYPE "public"."export_status" AS ENUM('queued', 'building', 'ready', 'failed');
CREATE TYPE "public"."join_status" AS ENUM('invited', 'accepted', 'declined', 'withdrawn', 'expired');
CREATE TYPE "public"."member_role" AS ENUM('owner', 'member');
CREATE TYPE "public"."message_kind" AS ENUM('query', 'reply', 'reject', 'note');
CREATE TYPE "public"."paid_by" AS ENUM('self', 'company');
CREATE TYPE "public"."payment_mode" AS ENUM('upi', 'cash', 'card', 'company');
CREATE TYPE "public"."reimbursement_mode" AS ENUM('bank_transfer', 'upi', 'cash');
CREATE TYPE "public"."start_method" AS ENUM('manual', 'automatic');
CREATE TYPE "public"."trip_purpose" AS ENUM('client_meeting', 'conference', 'training', 'audit', 'installation', 'other');
CREATE TYPE "public"."trip_status" AS ENUM('scheduled', 'active', 'extended', 'closed', 'cancelled');
CREATE TYPE "public"."trip_type" AS ENUM('same_day', 'multi_day');
CREATE TYPE "public"."upload_status" AS ENUM('pending', 'uploaded');
CREATE TYPE "public"."verification" AS ENUM('pending', 'verified', 'query', 'rejected');
CREATE TABLE "attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text,
	"kind" "attachment_kind" NOT NULL,
	"trip_id" uuid NOT NULL,
	"expense_id" uuid,
	"member_user_id" uuid,
	"message_id" uuid,
	"doc_type" "doc_type",
	"doc_scope" "doc_scope",
	"visible_to_member" boolean DEFAULT true NOT NULL,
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
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid
);

CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" uuid,
	"actor_label" text NOT NULL,
	"action" text NOT NULL,
	"entity" text NOT NULL,
	"entity_id" uuid,
	"trip_id" uuid,
	"member_user_id" uuid,
	"before" jsonb,
	"after" jsonb,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL
);

CREATE TABLE "budget_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"budget_id" uuid NOT NULL,
	"type" "budget_type" NOT NULL,
	"member_user_id" uuid,
	"old_paise" bigint,
	"new_paise" bigint,
	"note" text,
	"changed_by" uuid NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"type" "budget_type" NOT NULL,
	"member_user_id" uuid,
	"amount_paise" bigint NOT NULL,
	"alert_level" integer DEFAULT 0 NOT NULL,
	"set_by" uuid NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid
);

CREATE TABLE "departments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);

CREATE TABLE "device_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "expense_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"expense_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"side" text NOT NULL,
	"kind" "message_kind" NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "expenses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text,
	"trip_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"spent_at" timestamp with time zone NOT NULL,
	"category" "expense_category" NOT NULL,
	"description" text NOT NULL,
	"amount_paise" bigint NOT NULL,
	"payment_mode" "payment_mode" NOT NULL,
	"paid_by" "paid_by" NOT NULL,
	"budget_source" "budget_source",
	"needs_budget_choice" boolean DEFAULT false NOT NULL,
	"remarks" text,
	"verification" "verification" DEFAULT 'pending' NOT NULL,
	"approved_paise" bigint,
	"approval_reason" text,
	"finance_remark" text,
	"verified_by" uuid,
	"verified_at" timestamp with time zone,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"device_time" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);

CREATE TABLE "exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_via" text DEFAULT 'web' NOT NULL,
	"scope" "export_scope" NOT NULL,
	"member_user_id" uuid,
	"formats" text[] NOT NULL,
	"location_id" uuid,
	"date_from" date,
	"date_to" date,
	"provisional" boolean DEFAULT false NOT NULL,
	"status" "export_status" DEFAULT 'queued' NOT NULL,
	"base_name" text,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"missing_receipts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);

CREATE TABLE "locations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"client_id" text,
	"city" text NOT NULL,
	"venue" text,
	"address" text,
	"lat" double precision,
	"lng" double precision,
	"arrival_date" date NOT NULL,
	"departure_date" date NOT NULL,
	"notes" text,
	"is_primary" boolean DEFAULT false NOT NULL,
	"added_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);

CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"trip_id" uuid,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sensitive" boolean DEFAULT false NOT NULL,
	"channel" text DEFAULT 'app' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"pushed_at" timestamp with time zone
);

CREATE TABLE "otp_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);

CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"member_user_id" uuid NOT NULL,
	"amount_paise" bigint NOT NULL,
	"paid_on" date NOT NULL,
	"mode" "reimbursement_mode" NOT NULL,
	"reference" text,
	"proof_attachment_id" uuid,
	"note" text,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "ref_counters" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer DEFAULT 0 NOT NULL
);

CREATE TABLE "refresh_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"client" text NOT NULL,
	"device_label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);

CREATE TABLE "trip_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "member_role" DEFAULT 'member' NOT NULL,
	"join_status" "join_status" DEFAULT 'invited' NOT NULL,
	"invited_by" uuid,
	"invited_at" timestamp with time zone DEFAULT now() NOT NULL,
	"responded_at" timestamp with time zone,
	"invite_reminded_at" timestamp with time zone,
	"actual_start" timestamp with time zone,
	"start_method" "start_method",
	"start_device_time" timestamp with time zone,
	"start_received_at" timestamp with time zone,
	"start_backdated" boolean DEFAULT false NOT NULL,
	"actual_end" timestamp with time zone,
	"end_method" "end_method",
	"end_reason" text,
	"ended_by" uuid,
	"end_device_time" timestamp with time zone,
	"end_received_at" timestamp with time zone,
	"extension_prompted_at" timestamp with time zone,
	"last_reminder_at" timestamp with time zone,
	"claim_status" "claim_status" DEFAULT 'open' NOT NULL,
	"claim_status_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reopened_at" timestamp with time zone,
	"reopen_reason" text,
	"reopened_by" uuid,
	"left_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "trips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ref" text NOT NULL,
	"client_id" text,
	"name" text NOT NULL,
	"type" "trip_type" NOT NULL,
	"purpose" "trip_purpose" NOT NULL,
	"client_event" text,
	"department_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"scheduled_start" timestamp with time zone NOT NULL,
	"tentative_end" timestamp with time zone NOT NULL,
	"primary_city" text NOT NULL,
	"notes" text,
	"status" "trip_status" DEFAULT 'scheduled' NOT NULL,
	"entered_after_start" boolean DEFAULT false NOT NULL,
	"created_offline" boolean DEFAULT false NOT NULL,
	"copied_from" uuid,
	"first_start_at" timestamp with time zone,
	"extended_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "user_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"daily_digest" boolean DEFAULT false NOT NULL,
	"theme" text DEFAULT 'system' NOT NULL,
	"notification_prefs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_code" text NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"department_id" uuid NOT NULL,
	"is_finance" boolean DEFAULT false NOT NULL,
	"is_admin" boolean DEFAULT false NOT NULL,
	"password_hash" text,
	"active" boolean DEFAULT true NOT NULL,
	"deactivated_at" timestamp with time zone,
	"failed_logins" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"first_mobile_login_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE "attachments" ADD CONSTRAINT "attachments_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_expense_id_expenses_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expenses"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_member_user_id_users_id_fk" FOREIGN KEY ("member_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_message_id_expense_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."expense_messages"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_member_user_id_users_id_fk" FOREIGN KEY ("member_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budget_changes" ADD CONSTRAINT "budget_changes_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budget_changes" ADD CONSTRAINT "budget_changes_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budget_changes" ADD CONSTRAINT "budget_changes_member_user_id_users_id_fk" FOREIGN KEY ("member_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budget_changes" ADD CONSTRAINT "budget_changes_changed_by_users_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_member_user_id_users_id_fk" FOREIGN KEY ("member_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_set_by_users_id_fk" FOREIGN KEY ("set_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "device_tokens" ADD CONSTRAINT "device_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "expense_messages" ADD CONSTRAINT "expense_messages_expense_id_expenses_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expenses"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "expense_messages" ADD CONSTRAINT "expense_messages_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "expense_messages" ADD CONSTRAINT "expense_messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_verified_by_users_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "exports" ADD CONSTRAINT "exports_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "exports" ADD CONSTRAINT "exports_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "exports" ADD CONSTRAINT "exports_member_user_id_users_id_fk" FOREIGN KEY ("member_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "exports" ADD CONSTRAINT "exports_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "locations" ADD CONSTRAINT "locations_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "locations" ADD CONSTRAINT "locations_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "otp_codes" ADD CONSTRAINT "otp_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "payments" ADD CONSTRAINT "payments_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "payments" ADD CONSTRAINT "payments_member_user_id_users_id_fk" FOREIGN KEY ("member_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "payments" ADD CONSTRAINT "payments_proof_attachment_id_attachments_id_fk" FOREIGN KEY ("proof_attachment_id") REFERENCES "public"."attachments"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "payments" ADD CONSTRAINT "payments_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_ended_by_users_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_reopened_by_users_id_fk" FOREIGN KEY ("reopened_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trips" ADD CONSTRAINT "trips_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trips" ADD CONSTRAINT "trips_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "trips" ADD CONSTRAINT "trips_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "users" ADD CONSTRAINT "users_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;
CREATE INDEX "attachments_expense_idx" ON "attachments" USING btree ("expense_id");
CREATE INDEX "attachments_trip_idx" ON "attachments" USING btree ("trip_id");
CREATE UNIQUE INDEX "attachments_client_uq" ON "attachments" USING btree ("uploaded_by","client_id");
CREATE INDEX "audit_trip_idx" ON "audit_log" USING btree ("trip_id","at");
CREATE INDEX "audit_actor_idx" ON "audit_log" USING btree ("actor_id","at");
CREATE INDEX "audit_action_idx" ON "audit_log" USING btree ("action");
CREATE INDEX "budget_changes_trip_idx" ON "budget_changes" USING btree ("trip_id");
CREATE INDEX "budgets_trip_idx" ON "budgets" USING btree ("trip_id");
CREATE UNIQUE INDEX "budgets_pool_uq" ON "budgets" USING btree ("trip_id") WHERE "budgets"."type" = 'pool' and "budgets"."removed_at" is null;
CREATE UNIQUE INDEX "budgets_individual_uq" ON "budgets" USING btree ("trip_id","member_user_id") WHERE "budgets"."type" = 'individual' and "budgets"."removed_at" is null;
CREATE UNIQUE INDEX "departments_name_uq" ON "departments" USING btree (lower("name"));
CREATE UNIQUE INDEX "device_tokens_token_uq" ON "device_tokens" USING btree ("token");
CREATE INDEX "expense_messages_expense_idx" ON "expense_messages" USING btree ("expense_id");
CREATE UNIQUE INDEX "expenses_client_uq" ON "expenses" USING btree ("user_id","client_id");
CREATE INDEX "expenses_trip_idx" ON "expenses" USING btree ("trip_id");
CREATE INDEX "expenses_user_idx" ON "expenses" USING btree ("user_id");
CREATE INDEX "expenses_location_idx" ON "expenses" USING btree ("location_id");
CREATE INDEX "exports_trip_idx" ON "exports" USING btree ("trip_id");
CREATE INDEX "locations_trip_idx" ON "locations" USING btree ("trip_id");
CREATE UNIQUE INDEX "locations_client_uq" ON "locations" USING btree ("trip_id","client_id");
CREATE INDEX "notifications_user_idx" ON "notifications" USING btree ("user_id","created_at");
CREATE INDEX "otp_codes_user_idx" ON "otp_codes" USING btree ("user_id");
CREATE INDEX "payments_claim_idx" ON "payments" USING btree ("trip_id","member_user_id");
CREATE UNIQUE INDEX "refresh_tokens_hash_uq" ON "refresh_tokens" USING btree ("token_hash");
CREATE INDEX "refresh_tokens_user_idx" ON "refresh_tokens" USING btree ("user_id");
CREATE UNIQUE INDEX "trip_members_uq" ON "trip_members" USING btree ("trip_id","user_id");
CREATE INDEX "trip_members_user_idx" ON "trip_members" USING btree ("user_id");
CREATE UNIQUE INDEX "trips_ref_uq" ON "trips" USING btree ("ref");
CREATE UNIQUE INDEX "trips_client_uq" ON "trips" USING btree ("owner_id","client_id");
CREATE INDEX "trips_status_idx" ON "trips" USING btree ("status");
CREATE INDEX "trips_department_idx" ON "trips" USING btree ("department_id");
CREATE INDEX "trips_start_idx" ON "trips" USING btree ("scheduled_start");
CREATE UNIQUE INDEX "users_email_uq" ON "users" USING btree (lower("email"));
CREATE UNIQUE INDEX "users_code_uq" ON "users" USING btree ("employee_code");
CREATE INDEX "users_department_idx" ON "users" USING btree ("department_id");

-- drizzle/0001_round2.sql
ALTER TYPE "public"."message_kind" ADD VALUE 'dispute';
ALTER TABLE "attachments" ADD COLUMN "note" text;
ALTER TABLE "expense_messages" ADD COLUMN "client_id" text;
ALTER TABLE "exports" ADD COLUMN "client_id" text;
ALTER TABLE "user_settings" ADD COLUMN "last_digest_on" date;
ALTER TABLE "users" ADD COLUMN "designation" text;
CREATE UNIQUE INDEX "expense_messages_client_uq" ON "expense_messages" USING btree ("author_id","client_id");
CREATE UNIQUE INDEX "exports_client_uq" ON "exports" USING btree ("requested_by","client_id");
CREATE INDEX "exports_queue_idx" ON "exports" USING btree ("status","created_at") WHERE "exports"."status" in ('queued', 'building');

-- drizzle/0002_general_expenses.sql
CREATE TYPE "public"."general_category" AS ENUM('office_commute', 'local_travel', 'working_meal', 'stationery', 'internet_phone', 'parking_toll', 'team_event', 'courier', 'other');
CREATE TYPE "public"."general_status" AS ENUM('submitted', 'query', 'verified', 'rejected', 'reimbursed');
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

CREATE TABLE "general_ref_counters" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer DEFAULT 0 NOT NULL
);

ALTER TABLE "general_expense_files" ADD CONSTRAINT "general_expense_files_general_expense_id_general_expenses_id_fk" FOREIGN KEY ("general_expense_id") REFERENCES "public"."general_expenses"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "general_expense_files" ADD CONSTRAINT "general_expense_files_message_id_general_expense_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."general_expense_messages"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "general_expense_files" ADD CONSTRAINT "general_expense_files_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "general_expense_messages" ADD CONSTRAINT "general_expense_messages_general_expense_id_general_expenses_id_fk" FOREIGN KEY ("general_expense_id") REFERENCES "public"."general_expenses"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "general_expense_messages" ADD CONSTRAINT "general_expense_messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_verified_by_users_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_paid_by_users_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
CREATE INDEX "general_expense_files_expense_idx" ON "general_expense_files" USING btree ("general_expense_id");
CREATE UNIQUE INDEX "general_expense_files_client_uq" ON "general_expense_files" USING btree ("uploaded_by","client_id");
CREATE INDEX "general_expense_messages_expense_idx" ON "general_expense_messages" USING btree ("general_expense_id");
CREATE UNIQUE INDEX "general_expense_messages_client_uq" ON "general_expense_messages" USING btree ("author_id","client_id");
CREATE UNIQUE INDEX "general_expenses_ref_uq" ON "general_expenses" USING btree ("ref");
CREATE UNIQUE INDEX "general_expenses_client_uq" ON "general_expenses" USING btree ("user_id","client_id");
CREATE INDEX "general_expenses_user_idx" ON "general_expenses" USING btree ("user_id","spent_at");
CREATE INDEX "general_expenses_status_idx" ON "general_expenses" USING btree ("status");

-- drizzle/0003_hierarchy.sql
CREATE TYPE "public"."user_tier" AS ENUM('staff', 'manager', 'admin', 'super_admin');
ALTER TABLE "users" ADD COLUMN "tier" "user_tier" DEFAULT 'staff' NOT NULL;
ALTER TABLE "users" ADD COLUMN "manager_id" uuid;
ALTER TABLE "users" ADD CONSTRAINT "users_manager_id_users_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
UPDATE "users" SET "tier" = 'super_admin' WHERE "is_admin" = true;
CREATE INDEX "users_manager_idx" ON "users" USING btree ("manager_id");


-- drizzle/0004_manager_approval.sql
CREATE TYPE "public"."mgr_status" AS ENUM('awaiting', 'approved', 'query', 'rejected');
ALTER TABLE "expenses" ADD COLUMN "mgr_status" "mgr_status" DEFAULT 'approved' NOT NULL;
ALTER TABLE "expenses" ADD COLUMN "mgr_by" uuid;
ALTER TABLE "expenses" ADD COLUMN "mgr_at" timestamp with time zone;
ALTER TABLE "expenses" ADD COLUMN "mgr_remark" text;
ALTER TABLE "general_expenses" ADD COLUMN "mgr_status" "mgr_status" DEFAULT 'approved' NOT NULL;
ALTER TABLE "general_expenses" ADD COLUMN "mgr_by" uuid;
ALTER TABLE "general_expenses" ADD COLUMN "mgr_at" timestamp with time zone;
ALTER TABLE "general_expenses" ADD COLUMN "mgr_remark" text;

