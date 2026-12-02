import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_assets_test';
const { ContentService } = await import('../dist/content/content.service.js');
const { ManuscriptsController } = await import('../dist/content/manuscripts.controller.js');

test('原稿移除图片只写入移除标记，并按工作室、原稿和类型查找', async () => {
  let locked = false, updated;
  const tx = {
    $queryRaw: async () => { locked = true; return [{ id: 'manuscript', workspaceId: 'workspace' }]; },
    asset: {
      findFirst: async ({ where }) => {
        assert.equal(locked, true);
        assert.deepEqual(where, { id: 'image', workspaceId: 'workspace', manuscriptId: 'manuscript', kind: 'manuscript_image', removedAt: null });
        return { id: 'image' };
      },
      update: async input => { updated = input; },
    },
  };
  const service = new ContentService({ $transaction: callback => callback(tx) });
  assert.deepEqual(await service.removeManuscriptImage('workspace', 'manuscript', 'image'), { ok: true });
  assert.deepEqual(updated.where, { id: 'image' });
  assert.ok(updated.data.removedAt instanceof Date);
  assert.deepEqual(Object.keys(updated.data), ['removedAt']);
});

test('无匹配图片、跨工作室及已归档原稿均不能移除图片', async () => {
  const tx = {
    $queryRaw: async () => [{ id: 'manuscript' }],
    asset: { findFirst: async () => null, update: () => assert.fail('must not mutate') },
  };
  const service = new ContentService({ $transaction: callback => callback(tx) });
  await assert.rejects(service.removeManuscriptImage('workspace', 'manuscript', 'image'), { status: 404 });
  tx.$queryRaw = async () => [];
  await assert.rejects(service.removeManuscriptImage('other-workspace', 'manuscript', 'image'), { status: 404 });
  tx.$queryRaw = async () => [{ id: 'manuscript', archivedAt: new Date() }];
  await assert.rejects(service.removeManuscriptImage('workspace', 'manuscript', 'image'), { status: 409 });
});

test('仅负责人和编辑能移除原稿图片', async () => {
  let called = 0;
  const controller = new ManuscriptsController({}, { removeManuscriptImage: (...args) => {
    assert.deepEqual(args, ['workspace', 'manuscript', 'image']); called++; return { ok: true };
  } }, {});
  for (const role of ['owner', 'editor']) {
    assert.deepEqual(await controller.removeAsset({ role }, 'workspace', 'manuscript', 'image'), { ok: true });
  }
  for (const role of ['operator', 'reviewer', 'viewer']) {
    assert.throws(() => controller.removeAsset({ role }, 'workspace', 'manuscript', 'image'), { status: 403 });
  }
  assert.equal(called, 2);
});

test('移除备选素材后仍能编辑引用该图片的版本，换图生成待审新版本并暂停旧排期', async () => {
  const current = { id: 'version-1', workspaceId: 'workspace', manuscriptId: 'manuscript', platform: 'bilibili',
    title: '旧标题', body: '正文', tags: [], assets: [{ assetId: 'removed-image', position: 0, isCover: true }],
    status: 'approved', snapshotVersion: 1, sealedAt: new Date(), contentHash: 'old-hash', platformFields: {} };
  let created, selected, paused;
  const tx = {
    $queryRaw: async () => [{ id: 'manuscript', workspaceId: 'workspace' }],
    asset: { findMany: async input => { selected = input.where; return input.where.id.in.map(id => ({ id })); } },
    variant: {
      findFirst: async query => query.select?.version ? { version: 1 } : current,
      create: async ({ data }) => { created = { id: 'version-2', ...data, status: 'draft', approval: null }; return created; },
      update: async () => created,
      updateManyAndReturn: async () => [{ id: 'version-1' }],
    },
    variantAsset: { createMany: async () => {} },
    publishTask: { updateManyAndReturn: async input => { paused = input; return [{ id: 'scheduled-task' }]; } },
    taskEvent: { createMany: async () => {} },
  };
  const service = new ContentService({ $transaction: callback => callback(tx) });
  const result = await service.reviseVariant({ workspaceId: 'workspace', variantId: 'version-1', userId: 'editor', input: { title: '新标题' } });
  assert.equal(selected.manuscriptId, 'manuscript');
  assert.equal(selected.removedAt, undefined, '已有版本可以保留已移除的原稿素材');
  assert.equal(selected.workspaceId, 'workspace');
  assert.deepEqual(selected.id, { in: ['removed-image'] });
  assert.equal(result.variant.version, 2);
  assert.equal(result.variant.approval, null);
  assert.equal(result.variant.status, 'draft');
  assert.equal(result.pausedTaskCount, 1);
  assert.equal(paused.where.status, 'scheduled');
  assert.equal(paused.data.status, 'paused');
  const previousHash = result.variant.contentHash;
  const replaced = await service.reviseVariant({ workspaceId: 'workspace', variantId: 'version-1', userId: 'editor', input: { assetIds: ['new-image'] } });
  assert.equal(replaced.variant.version, 2);
  assert.equal(replaced.variant.status, 'draft');
  assert.equal(replaced.variant.approval, null);
  assert.notEqual(replaced.variant.contentHash, previousHash);
  assert.equal(replaced.pausedTaskCount, 1);
});
