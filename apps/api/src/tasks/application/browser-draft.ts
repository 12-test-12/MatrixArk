import type { PrismaService } from '../../prisma/prisma.service';
import type { StorageService } from '../../content/storage.service';
import type { BilibiliBrowserDraft } from '../../accounts/bilibili-browser-prefill';

/** 浏览器辅助与浏览器自动投稿共用同一份投稿草稿，保证两条路径填进去的内容一致。 */
export async function browserDraft(prisma: PrismaService, storage: StorageService, workspaceId: string,
  variantId: string, taskId: string): Promise<BilibiliBrowserDraft> {
  const variant = await prisma.variant.findUniqueOrThrow({
    where: { id: variantId },
    select: {
      title: true, body: true, tags: true, platformFields: true,
      videoAsset: { select: { storageKey: true } },
      assets: { orderBy: { position: 'asc' }, select: { isCover: true, asset: { select: { storageKey: true } } } },
    },
  });
  const fields = variant.platformFields && typeof variant.platformFields === 'object' && !Array.isArray(variant.platformFields)
    ? variant.platformFields as Record<string, unknown>
    : {};
  const imagePaths = await Promise.all(
    variant.assets.map(({ asset }) => storage.imagePath(workspaceId, asset.storageKey)),
  );
  const videoPath = variant.videoAsset ? storage.videoPath(workspaceId, variant.videoAsset.storageKey) : undefined;
  return {
    taskId,
    kind: videoPath ? 'video' : 'article',
    title: variant.title,
    body: variant.body,
    tags: variant.tags,
    summary: typeof fields.summary === 'string' ? fields.summary : undefined,
    imagePaths,
    coverImageIndex: variant.assets.some(asset => asset.isCover) ? variant.assets.findIndex(asset => asset.isCover) : undefined,
    videoPath,
  };
}
