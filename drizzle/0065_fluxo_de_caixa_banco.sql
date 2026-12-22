CREATE TABLE "bank_account" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"opening_balance_cents" bigint NOT NULL,
	"opening_date" date NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_account_tenant_id_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "bank_account_name_not_blank" CHECK (length(trim("bank_account"."name")) > 0)
);
--> statement-breakpoint
ALTER TABLE "bank_account" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "bank_entry" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"bank_account_id" text NOT NULL,
	"direction" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"occurred_at" date NOT NULL,
	"description" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_entry_direction_valid" CHECK ("bank_entry"."direction" in ('IN', 'OUT')),
	CONSTRAINT "bank_entry_amount_positive" CHECK ("bank_entry"."amount_cents" > 0),
	CONSTRAINT "bank_entry_description_not_blank" CHECK (length(trim("bank_entry"."description")) > 0)
);
--> statement-breakpoint
ALTER TABLE "bank_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_entry" ADD CONSTRAINT "bank_entry_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_entry" ADD CONSTRAINT "bank_entry_account_same_tenant_fk" FOREIGN KEY ("tenant_id","bank_account_id") REFERENCES "public"."bank_account"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bank_account_tenant_name_unique" ON "bank_account" USING btree ("tenant_id",lower("name"));--> statement-breakpoint
CREATE INDEX "bank_entry_account_date_idx" ON "bank_entry" USING btree ("tenant_id","bank_account_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_entry_tenant_idempotency_unique" ON "bank_entry" USING btree ("tenant_id","idempotency_key");--> statement-breakpoint
CREATE POLICY "admin_audit_log_insert_tenant_bank" ON "admin_audit_log" AS PERMISSIVE FOR INSERT TO public WITH CHECK (coalesce(current_setting('app.crediai_role', true), '') = 'TENANT_USER' and "admin_audit_log"."tenant_id" = nullif(current_setting('app.tenant_id', true), '') and "admin_audit_log"."entity" in ('bank_account', 'bank_entry'));--> statement-breakpoint
CREATE POLICY "bank_account_select_tenant_or_admin" ON "bank_account" AS PERMISSIVE FOR SELECT TO public USING ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_account"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));--> statement-breakpoint
CREATE POLICY "bank_account_insert_own_or_admin" ON "bank_account" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_account"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));--> statement-breakpoint
CREATE POLICY "bank_account_update_own_or_admin" ON "bank_account" AS PERMISSIVE FOR UPDATE TO public USING ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_account"."tenant_id" = nullif(current_setting('app.tenant_id', true), ''))) WITH CHECK ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_account"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));--> statement-breakpoint
CREATE POLICY "bank_account_delete_own_or_admin" ON "bank_account" AS PERMISSIVE FOR DELETE TO public USING ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_account"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));--> statement-breakpoint
CREATE POLICY "bank_entry_select_tenant_or_admin" ON "bank_entry" AS PERMISSIVE FOR SELECT TO public USING ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_entry"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));--> statement-breakpoint
CREATE POLICY "bank_entry_insert_own_or_admin" ON "bank_entry" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_entry"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));--> statement-breakpoint
CREATE POLICY "bank_entry_update_own_or_admin" ON "bank_entry" AS PERMISSIVE FOR UPDATE TO public USING ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_entry"."tenant_id" = nullif(current_setting('app.tenant_id', true), ''))) WITH CHECK ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_entry"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));--> statement-breakpoint
CREATE POLICY "bank_entry_delete_own_or_admin" ON "bank_entry" AS PERMISSIVE FOR DELETE TO public USING ((coalesce(current_setting('app.crediai_role', true), '') = 'SUPER_ADMIN' or "bank_entry"."tenant_id" = nullif(current_setting('app.tenant_id', true), '')));