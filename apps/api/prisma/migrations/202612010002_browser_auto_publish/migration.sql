-- 浏览器自动投稿：本机已登录的浏览器预填并点击发布，结果推送到飞书。
ALTER TYPE "NotificationKind" ADD VALUE IF NOT EXISTS 'publish_succeeded';
ALTER TYPE "NotificationKind" ADD VALUE IF NOT EXISTS 'publish_failed';
ALTER TYPE "NotificationKind" ADD VALUE IF NOT EXISTS 'publish_unknown';

ALTER TABLE "PublishTask" DROP CONSTRAINT "PublishTask_selected_mode_check";
ALTER TABLE "PublishTask" ADD CONSTRAINT "PublishTask_selected_mode_check" CHECK (
  "selectedMode" IS NULL OR "selectedMode" IN ('official_api', 'local_browser', 'browser_auto', 'manual_handoff', 'sandbox')
);
