CREATE TABLE "recruiter_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"thread_key" text NOT NULL,
	"recruiter_name" text,
	"recruiter_email" text NOT NULL,
	"agency" text,
	"company" text,
	"role" text,
	"location" text,
	"pay" text,
	"channel" text DEFAULT 'email' NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"fit" text,
	"fit_reason" text,
	"summary" text,
	"subject" text NOT NULL,
	"job_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"messages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_message_at" timestamp with time zone NOT NULL,
	"replied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "recruiter_threads_key_uq" ON "recruiter_threads" USING btree ("thread_key");--> statement-breakpoint
CREATE INDEX "recruiter_threads_last_idx" ON "recruiter_threads" USING btree ("last_message_at");