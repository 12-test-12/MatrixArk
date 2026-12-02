-- 自定义任务提示词库：每个工作室维护自己的「标签 → 提示词」表，AI 分析时按所选标签下发。
CREATE TABLE "TopicAiPrompt" (
  "id"          TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "label"       TEXT NOT NULL,
  "prompt"      TEXT NOT NULL,
  "createdAt"   TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "TopicAiPrompt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TopicAiPrompt_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TopicAiPrompt_workspaceId_label_key" ON "TopicAiPrompt"("workspaceId", "label");
CREATE INDEX "TopicAiPrompt_workspaceId_idx" ON "TopicAiPrompt"("workspaceId");

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'matrixark_app') THEN
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "TopicAiPrompt" TO matrixark_app;
END IF; END $$;