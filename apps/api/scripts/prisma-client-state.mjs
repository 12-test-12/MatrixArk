// Prisma 会对生成目录中的 schema 重新排版；忽略布局空白，但保留字符串、注释和标识符边界。
function schemaTokens(schema) {
  return JSON.stringify(schema.match(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|[^\s]/g));
}

export function canReusePrismaClient({ schema, generatedSchema, cliVersion, packageVersion, generatedVersion, engine, expectedEngine }) {
  const generators = schema.match(/(?:^|\n)\s*generator\s+\w+\s*\{[^}]*\}/g) ?? [];
  // 仅复用项目默认的单一客户端；自定义输出、多平台引擎或额外生成器仍交给 Prisma。
  return generators.length === 1
    && schemaTokens(generators[0]) === schemaTokens('generator client { provider = "prisma-client-js" }')
    && Boolean(cliVersion) && cliVersion === packageVersion && cliVersion === generatedVersion
    && schemaTokens(schema) === schemaTokens(generatedSchema) && engine.equals(expectedEngine);
}
