CREATE TABLE "chat_generation_events" (
	"generation_id" uuid NOT NULL,
	"event_id" integer NOT NULL,
	"type" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_generation_inputs" (
	"generation_id" uuid PRIMARY KEY NOT NULL,
	"work" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_generations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"client_request_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"kind" text NOT NULL,
	"original_answer_message_id" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"user_message_id" uuid,
	"answer_message_id" uuid,
	"text" text DEFAULT '' NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_event_id" integer DEFAULT 0 NOT NULL,
	"error" jsonb,
	"owner" uuid,
	"lease_until" timestamp with time zone,
	"deadline" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"events_expire_at" timestamp with time zone,
	"purged" boolean DEFAULT false NOT NULL,
	"events_purged" boolean DEFAULT false NOT NULL,
	CONSTRAINT "chat_generations_status_check" CHECK ("chat_generations"."status" in ('queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled')),
	CONSTRAINT "chat_generations_kind_check" CHECK ("chat_generations"."kind" in ('chat', 'regenerate'))
);
--> statement-breakpoint
ALTER TABLE "chat_generation_events" ADD CONSTRAINT "chat_generation_events_generation_id_chat_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."chat_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_generation_inputs" ADD CONSTRAINT "chat_generation_inputs_generation_id_chat_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."chat_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_generations" ADD CONSTRAINT "chat_generations_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_generation_events_id_unique" ON "chat_generation_events" USING btree ("generation_id","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_generations_request_unique" ON "chat_generations" USING btree ("session_id","client_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_generations_active_session" ON "chat_generations" USING btree ("session_id") WHERE "chat_generations"."status" in ('queued', 'running', 'cancelling');--> statement-breakpoint
CREATE INDEX "chat_generations_queue_idx" ON "chat_generations" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "chat_generations_lease_idx" ON "chat_generations" USING btree ("lease_until");--> statement-breakpoint
CREATE INDEX "chat_generations_expiry_idx" ON "chat_generations" USING btree ("expires_at");