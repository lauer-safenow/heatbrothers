-- AlterTable
ALTER TABLE "feature_requests" ADD COLUMN "resolved_at" INTEGER;
ALTER TABLE "feature_requests" ADD COLUMN "resolved_by" TEXT;
ALTER TABLE "feature_requests" ADD COLUMN "resolution_comment" TEXT;
