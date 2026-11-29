ALTER TABLE "suggested_questions" ADD COLUMN "source_provider" text DEFAULT 'etc' NOT NULL;--> statement-breakpoint
UPDATE "suggested_questions" SET "source_provider" = 'ziggle' WHERE "notice_id" IS NOT NULL;
