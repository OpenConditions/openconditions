-- The old canonical hash omits the record class, so these 30-day facts cannot
-- be converted to full record IDs. Discard them once before the first peering.
DELETE FROM "conditions"."federation_tombstone";
--> statement-breakpoint
ALTER TABLE "conditions"."federation_tombstone" ADD COLUMN "record_id_hash" text NOT NULL;--> statement-breakpoint
ALTER TABLE "conditions"."federation_tombstone" DROP CONSTRAINT "federation_tombstone_pkey";
--> statement-breakpoint
ALTER TABLE "conditions"."federation_tombstone" DROP COLUMN "canonical_id";--> statement-breakpoint
ALTER TABLE "conditions"."federation_tombstone" ADD CONSTRAINT "federation_tombstone_pkey" PRIMARY KEY("record_id_hash","peer_instance_id");