ALTER TABLE "agent_runs" ADD COLUMN "worker_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "heartbeat_at" timestamp with time zone;