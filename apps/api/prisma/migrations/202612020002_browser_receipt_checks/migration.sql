ALTER TABLE "PublishTask"
  ADD COLUMN "receiptCheckedAt" TIMESTAMPTZ(3),
  ADD COLUMN "receiptNextCheckAt" TIMESTAMPTZ(3),
  ADD COLUMN "receiptCheckError" TEXT,
  ADD COLUMN "receiptCheckLeaseId" UUID,
  ADD COLUMN "receiptCheckLeaseExpiresAt" TIMESTAMPTZ(3);

CREATE INDEX "PublishTask_browser_receipt_due_idx"
  ON "PublishTask" ("receiptNextCheckAt", "id")
  WHERE "selectedMode" = 'browser_auto'
    AND "executionChannel" = 'manual'
    AND "status" IN ('submitted', 'under_review');
