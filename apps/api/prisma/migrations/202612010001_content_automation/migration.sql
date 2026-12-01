ALTER TABLE "Approval" ADD COLUMN "source" text NOT NULL DEFAULT 'human', ADD COLUMN "policy" jsonb;
ALTER TABLE "Approval" ADD CONSTRAINT "Approval_source_check" CHECK (
  ("source" = 'human' AND "policy" IS NULL) OR ("source" = 'policy' AND jsonb_typeof("policy") = 'object' AND "policy" IS NOT NULL)
);
ALTER TABLE "PublishTask" ADD COLUMN "requiresHumanPublish" boolean NOT NULL DEFAULT false;
ALTER TABLE "PublishTask" ADD CONSTRAINT "PublishTask_human_publish_check" CHECK (
  NOT "requiresHumanPublish" OR ("selectedMode" IN ('manual_handoff', 'local_browser') AND "selectedMode" IS NOT NULL
    AND ("executionChannel" IS NULL OR "executionChannel" = 'manual'))
);

CREATE TABLE "AutomationPlan" (
  "id" text PRIMARY KEY, "workspaceId" text NOT NULL, "createdById" text NOT NULL, "enabledById" text, "sourceId" text NOT NULL,
  "name" text NOT NULL, "goal" text NOT NULL, "accountIds" text[] NOT NULL, "dailyLimit" integer NOT NULL DEFAULT 3,
  "intervalMinutes" integer NOT NULL DEFAULT 120, "blockedWords" text[] NOT NULL DEFAULT '{}',
  "mode" text NOT NULL DEFAULT 'manual_handoff', "enabled" boolean NOT NULL DEFAULT false,
  "budgetDate" text NOT NULL DEFAULT '', "callsToday" integer NOT NULL DEFAULT 0,
  "nextRunAt" timestamptz(3) NOT NULL DEFAULT now(), "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT "AutomationPlan_workspace_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"(id) ON DELETE RESTRICT,
  CONSTRAINT "AutomationPlan_creator_fkey" FOREIGN KEY ("createdById") REFERENCES "User"(id) ON DELETE RESTRICT,
  CONSTRAINT "AutomationPlan_source_fkey" FOREIGN KEY ("workspaceId", "sourceId") REFERENCES "TopicSource"("workspaceId", id) ON DELETE RESTRICT,
  CONSTRAINT "AutomationPlan_settings_check" CHECK ("dailyLimit" BETWEEN 1 AND 10 AND "intervalMinutes" BETWEEN 30 AND 1440
    AND cardinality("accountIds") BETWEEN 1 AND 10 AND "callsToday" >= 0 AND "mode" IN ('manual_handoff', 'local_browser'))
);
CREATE UNIQUE INDEX "AutomationPlan_workspaceId_id_key" ON "AutomationPlan"("workspaceId", id);
CREATE INDEX "AutomationPlan_enabled_nextRunAt_idx" ON "AutomationPlan"(enabled, "nextRunAt");
CREATE TABLE "AutomationRun" (
  id text PRIMARY KEY, "workspaceId" text NOT NULL, "planId" text NOT NULL, "workId" text NOT NULL,
  status text NOT NULL DEFAULT 'queued', stage text NOT NULL DEFAULT 'generate', attempts integer NOT NULL DEFAULT 0,
  "leaseId" uuid, "leaseUntil" timestamptz(3), "nextAttemptAt" timestamptz(3) NOT NULL DEFAULT now(), "lastError" text,
  "manuscriptId" text, "variantId" text, "taskIds" text[] NOT NULL DEFAULT '{}', "policySnapshot" jsonb NOT NULL,
  "createdAt" timestamptz(3) NOT NULL DEFAULT now(), "updatedAt" timestamptz(3) NOT NULL,
  CONSTRAINT "AutomationRun_plan_fkey" FOREIGN KEY ("workspaceId", "planId") REFERENCES "AutomationPlan"("workspaceId", id) ON DELETE RESTRICT,
  CONSTRAINT "AutomationRun_work_fkey" FOREIGN KEY ("workspaceId", "workId") REFERENCES "TopicWork"("workspaceId", id) ON DELETE RESTRICT,
  CONSTRAINT "AutomationRun_state_check" CHECK (status IN ('queued','running','blocked','ready','skipped') AND attempts BETWEEN 0 AND 3
    AND stage IN ('generate','materialize','done') AND ((status = 'running') = ("leaseId" IS NOT NULL AND "leaseUntil" IS NOT NULL)))
);
CREATE UNIQUE INDEX "AutomationRun_planId_workId_key" ON "AutomationRun"("planId", "workId");
CREATE INDEX "AutomationRun_status_nextAttemptAt_idx" ON "AutomationRun"(status, "nextAttemptAt");
CREATE TABLE "AutomationStep" (
  id text PRIMARY KEY, "runId" text NOT NULL, key text NOT NULL, status text NOT NULL, output jsonb NOT NULL,
  "createdAt" timestamptz(3) NOT NULL DEFAULT now(), "completedAt" timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT "AutomationStep_run_fkey" FOREIGN KEY ("runId") REFERENCES "AutomationRun"(id) ON DELETE RESTRICT,
  CONSTRAINT "AutomationStep_status_check" CHECK (status = 'completed')
);
CREATE UNIQUE INDEX "AutomationStep_runId_key_key" ON "AutomationStep"("runId", key);

-- Preserve the final human action even if an internal caller changes a task's mode.
CREATE FUNCTION matrixark_human_publish_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."requiresHumanPublish" AND NOT NEW."requiresHumanPublish" THEN
    RAISE EXCEPTION 'Human publication requirement is immutable';
  END IF;
  IF EXISTS (SELECT 1 FROM "Approval" WHERE "variantId" = NEW."variantId" AND source = 'policy') THEN
    NEW."requiresHumanPublish" := true;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PublishTask_human_publish_guard" BEFORE INSERT OR UPDATE ON "PublishTask"
  FOR EACH ROW EXECUTE FUNCTION matrixark_human_publish_guard();
CREATE FUNCTION matrixark_approval_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source IS DISTINCT FROM OLD.source OR NEW.policy IS DISTINCT FROM OLD.policy THEN
    RAISE EXCEPTION 'Approval source and policy are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Approval_source_immutable" BEFORE UPDATE ON "Approval"
  FOR EACH ROW EXECUTE FUNCTION matrixark_approval_source_guard();
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'matrixark_app') THEN
    GRANT SELECT, INSERT, UPDATE ON "AutomationPlan", "AutomationRun" TO matrixark_app;
    GRANT SELECT, INSERT ON "AutomationStep" TO matrixark_app;
  END IF;
END $$;
