ALTER TABLE "conditions"."federation_outbox" DROP CONSTRAINT "federation_outbox_delete_shape_check";--> statement-breakpoint
ALTER TABLE "conditions"."observation_latest" ADD COLUMN "fused_location_source" text;--> statement-breakpoint
ALTER TABLE "conditions"."source_status" ADD COLUMN "last_skipped" jsonb;--> statement-breakpoint
ALTER TABLE "conditions"."federation_outbox" ADD CONSTRAINT "federation_outbox_delete_shape_check" CHECK (("conditions"."federation_outbox"."operation" = 'delete' AND "conditions"."federation_outbox"."snapshot" IS NULL AND "conditions"."federation_outbox"."tombstone_reason" IS NOT NULL)
        OR ("conditions"."federation_outbox"."operation" <> 'delete' AND "conditions"."federation_outbox"."snapshot" IS NOT NULL
            AND jsonb_typeof("conditions"."federation_outbox"."snapshot") = 'object' AND "conditions"."federation_outbox"."tombstone_reason" IS NULL));