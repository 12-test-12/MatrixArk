ALTER TYPE "NotificationKind" ADD VALUE 'assignment_changed' BEFORE 'handoff_ready';

ALTER TABLE "PublishTask"
  ADD COLUMN "assigneeId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD COLUMN "proposedAssigneeId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD COLUMN "assignedById" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD COLUMN "assignedAt" TIMESTAMPTZ(3),
  ADD COLUMN "acceptedAt" TIMESTAMPTZ(3),
  ADD COLUMN "assignmentStatus" TEXT NOT NULL DEFAULT 'unassigned',
  ADD COLUMN "assignmentVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "assignmentNote" TEXT,
  ADD CONSTRAINT "PublishTask_assignment_check" CHECK (
    "assignmentVersion" >= 0 AND
    ("assigneeId" IS NULL) = ("acceptedAt" IS NULL) AND
    ("proposedAssigneeId" IS NULL OR "proposedAssigneeId" IS DISTINCT FROM "assigneeId") AND (
      ("assignmentStatus" = 'unassigned' AND "assigneeId" IS NULL AND "proposedAssigneeId" IS NULL) OR
      ("assignmentStatus" = 'pending' AND "proposedAssigneeId" IS NOT NULL) OR
      ("assignmentStatus" IN ('accepted', 'transfer_requested') AND "assigneeId" IS NOT NULL AND "proposedAssigneeId" IS NULL)
    )
  );
CREATE INDEX "PublishTask_workspaceId_assigneeId_status_idx" ON "PublishTask"("workspaceId", "assigneeId", "status");
CREATE INDEX "PublishTask_workspaceId_proposedAssigneeId_status_idx" ON "PublishTask"("workspaceId", "proposedAssigneeId", "status");

CREATE FUNCTION "guard_task_assignment"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE candidate TEXT; candidate_role "Role";
BEGIN
  IF TG_OP = 'INSERT' OR NEW."assigneeId" IS DISTINCT FROM OLD."assigneeId"
    OR NEW."proposedAssigneeId" IS DISTINCT FROM OLD."proposedAssigneeId" THEN
    FOR candidate IN SELECT DISTINCT value FROM unnest(ARRAY[NEW."assigneeId", NEW."proposedAssigneeId"]) AS value WHERE value IS NOT NULL LOOP
      SELECT role INTO candidate_role FROM "Membership"
        WHERE "workspaceId" = NEW."workspaceId" AND "userId" = candidate FOR SHARE;
      IF candidate_role IS NULL OR candidate_role NOT IN ('owner', 'editor', 'operator') THEN
        RAISE EXCEPTION '执行人必须是当前工作室有执行权限的成员' USING ERRCODE = 'MA001';
      END IF;
    END LOOP;
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW."assigneeId" IS DISTINCT FROM OLD."assigneeId" OR NEW."proposedAssigneeId" IS DISTINCT FROM OLD."proposedAssigneeId"
    OR NEW."assignmentStatus" IS DISTINCT FROM OLD."assignmentStatus"
  ) AND NEW."assignmentVersion" <> OLD."assignmentVersion" + 1 THEN
    RAISE EXCEPTION '任务分工变更必须更新版本' USING ERRCODE = 'MA002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PublishTask_assignment_scope" BEFORE INSERT OR UPDATE ON "PublishTask"
FOR EACH ROW EXECUTE FUNCTION "guard_task_assignment"();

CREATE FUNCTION "guard_assigned_member"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.role NOT IN ('owner', 'editor', 'operator') THEN
    IF EXISTS (SELECT 1 FROM "PublishTask" WHERE "workspaceId" = OLD."workspaceId"
      AND ("assigneeId" = OLD."userId" OR "proposedAssigneeId" = OLD."userId")
      AND status NOT IN ('published', 'canceled')) THEN
      RAISE EXCEPTION '成员有未完成任务，请先完成转交再移除成员或取消执行权限' USING ERRCODE = 'MA002';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER "Membership_assigned_tasks" BEFORE DELETE OR UPDATE OF role ON "Membership"
FOR EACH ROW EXECUTE FUNCTION "guard_assigned_member"();
