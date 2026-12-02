import { randomUUID } from 'node:crypto';

// 旧账号单测的内存数据库补齐新委托；并发和约束由真实 PostgreSQL 回归验证。
export function identityFixture() {
  const bindings = [];
  const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => row[key] === value);
  return {
    accountIdentityBinding: {
      findFirst: async ({ where }) => bindings.find(row => matches(row, where)) ?? null,
      findMany: async ({ where }) => bindings.filter(row => matches(row, where)),
      create: async ({ data }) => { const row = { id: randomUUID(), revokedAt: null, ...data }; bindings.push(row); return row; },
      updateMany: async ({ where, data }) => {
        const found = bindings.filter(row => matches(row, where)); found.forEach(row => Object.assign(row, data)); return { count: found.length };
      },
    },
    publicationSlot: { findUnique: async () => null },
  };
}
