-- 不根据旧 externalId、昵称或 authCheckedAt 回填可信身份。重新核验后再占用历史发布槽位。
ALTER TABLE "ChannelAccount" ADD COLUMN "identityIssuer" TEXT NOT NULL DEFAULT '';
DROP INDEX "ChannelAccount_external_key";
CREATE UNIQUE INDEX "ChannelAccount_external_key" ON "ChannelAccount"("workspaceId", platform, "identityIssuer", "externalId")
  WHERE "externalId" IS NOT NULL AND "archivedAt" IS NULL;
ALTER TABLE "PublishTask" ADD COLUMN "publicationIdentityKey" CHAR(64) CHECK ("publicationIdentityKey" IS NULL OR "publicationIdentityKey" ~ '^[a-f0-9]{64}$');
CREATE UNIQUE INDEX "ChannelAccount_workspaceId_platform_id_key" ON "ChannelAccount"("workspaceId", platform, id);
CREATE UNIQUE INDEX "Variant_workspaceId_platform_id_key" ON "Variant"("workspaceId", platform, id);
CREATE UNIQUE INDEX "PublishTask_identity_slot_key" ON "PublishTask"("workspaceId", "variantId", "publicationIdentityKey", id);
CREATE INDEX "PublishTask_workspaceId_publicationIdentityKey_variantId_idx" ON "PublishTask"("workspaceId", "publicationIdentityKey", "variantId");

CREATE TABLE "AccountIdentityBinding" (
  id TEXT PRIMARY KEY,
  "workspaceId" TEXT NOT NULL REFERENCES "Workspace"(id) ON DELETE RESTRICT,
  platform "Platform" NOT NULL,
  "accountId" TEXT NOT NULL,
  "identityKey" CHAR(64) NOT NULL CHECK ("identityKey" ~ '^[a-f0-9]{64}$'),
  "subjectType" TEXT NOT NULL CHECK ("subjectType" IN ('uid', 'openid')),
  issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 1 AND 256),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 256),
  source TEXT NOT NULL CHECK (source IN ('bilibili_nav', 'bilibili_oauth', 'xiaohongshu_oauth')),
  "evidenceDigest" CHAR(64) NOT NULL CHECK ("evidenceDigest" ~ '^[a-f0-9]{64}$'),
  "verifiedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "verifiedById" TEXT NOT NULL REFERENCES "User"(id) ON DELETE RESTRICT,
  "revokedAt" TIMESTAMPTZ(3),
  "revokedById" TEXT REFERENCES "User"(id) ON DELETE RESTRICT,
  "revokeReason" TEXT,
  CONSTRAINT "AccountIdentityBinding_account_fkey" FOREIGN KEY ("workspaceId", platform, "accountId")
    REFERENCES "ChannelAccount"("workspaceId", platform, id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "AccountIdentityBinding_revocation_check" CHECK (
    ("revokedAt" IS NULL AND "revokedById" IS NULL AND "revokeReason" IS NULL)
    OR ("revokedAt" IS NOT NULL AND "revokedById" IS NOT NULL AND "revokeReason" IS NOT NULL AND length(trim("revokeReason")) BETWEEN 1 AND 500)
  ),
  CONSTRAINT "AccountIdentityBinding_proof_source_check" CHECK (
    (platform = 'bilibili' AND "subjectType" = 'uid' AND issuer = 'bilibili-web' AND source = 'bilibili_nav' AND subject ~ '^[1-9][0-9]{0,19}$')
    OR (platform = 'bilibili' AND "subjectType" = 'openid' AND source = 'bilibili_oauth')
    OR (platform = 'xiaohongshu' AND "subjectType" = 'openid' AND source = 'xiaohongshu_oauth')
  )
);
CREATE UNIQUE INDEX "AccountIdentityBinding_one_active" ON "AccountIdentityBinding"("workspaceId", "accountId") WHERE "revokedAt" IS NULL;
CREATE INDEX "AccountIdentityBinding_workspaceId_accountId_verifiedAt_idx" ON "AccountIdentityBinding"("workspaceId", "accountId", "verifiedAt" DESC);
CREATE INDEX "AccountIdentityBinding_workspaceId_platform_identityKey_idx" ON "AccountIdentityBinding"("workspaceId", platform, "identityKey");

CREATE TABLE "PublicationSlot" (
  "workspaceId" TEXT NOT NULL REFERENCES "Workspace"(id) ON DELETE RESTRICT,
  platform "Platform" NOT NULL,
  "identityKey" CHAR(64) NOT NULL CHECK ("identityKey" ~ '^[a-f0-9]{64}$'),
  "variantId" TEXT NOT NULL,
  "taskId" TEXT,
  "blockedReason" TEXT,
  "resolvedTaskIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  PRIMARY KEY ("workspaceId", platform, "identityKey", "variantId"),
  CONSTRAINT "PublicationSlot_variant_fkey" FOREIGN KEY ("workspaceId", platform, "variantId")
    REFERENCES "Variant"("workspaceId", platform, id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "PublicationSlot_task_fkey" FOREIGN KEY ("workspaceId", "variantId", "identityKey", "taskId")
    REFERENCES "PublishTask"("workspaceId", "variantId", "publicationIdentityKey", id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "PublicationSlot_occupancy_check" CHECK ("taskId" IS NOT NULL OR ("blockedReason" IS NOT NULL AND length(trim("blockedReason")) > 0))
);
CREATE INDEX "PublicationSlot_taskId_idx" ON "PublicationSlot"("taskId");

CREATE FUNCTION protect_identity_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Identity evidence and publication slots cannot be deleted' USING ERRCODE = 'MI001'; END IF;
  IF TG_TABLE_NAME = 'AccountIdentityBinding' THEN
    IF (to_jsonb(NEW) - ARRAY['revokedAt', 'revokedById', 'revokeReason']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['revokedAt', 'revokedById', 'revokeReason']) OR OLD."revokedAt" IS NOT NULL OR NEW."revokedAt" IS NULL THEN
      RAISE EXCEPTION 'Identity evidence is immutable; only one revocation is allowed' USING ERRCODE = 'MI001';
    END IF;
  ELSE
    IF ROW(NEW."workspaceId", NEW.platform, NEW."identityKey", NEW."variantId", NEW."createdAt") IS DISTINCT FROM
       ROW(OLD."workspaceId", OLD.platform, OLD."identityKey", OLD."variantId", OLD."createdAt") THEN
      RAISE EXCEPTION 'Publication slot keys are immutable' USING ERRCODE = 'MI001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "AccountIdentityBinding_history" BEFORE UPDATE OR DELETE ON "AccountIdentityBinding" FOR EACH ROW EXECUTE FUNCTION protect_identity_history();
CREATE TRIGGER "PublicationSlot_history" BEFORE UPDATE OR DELETE ON "PublicationSlot" FOR EACH ROW EXECUTE FUNCTION protect_identity_history();

CREATE FUNCTION protect_task_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."publicationIdentityKey" IS NOT NULL AND NEW."publicationIdentityKey" IS DISTINCT FROM OLD."publicationIdentityKey" THEN
    RAISE EXCEPTION 'A task cannot change its verified identity' USING ERRCODE = 'MI001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PublishTask_identity_immutable" BEFORE UPDATE ON "PublishTask" FOR EACH ROW EXECUTE FUNCTION protect_task_identity();
