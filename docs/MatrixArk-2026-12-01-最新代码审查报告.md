# MatrixArk 当前代码审查报告

> 审查日期：2026-12-01\
> 仓库：`12-test-12/MatrixArk`\
> 分支：`main`\
> 最新 HEAD：`7e3facdce035aad4c4413113020a6716d595a716`\
> 审查方式：基于 GitHub 当前代码、提交记录、CI
> 和仓库文档进行静态审查；本轮没有修改代码。

## 1. 执行摘要

MatrixArk
最近一轮改造是有效的。此前的敏感回执读取权限、账号发布能力口径、Web/API/Worker
部署配置、登录注册基础限流，以及
B站浏览器预填超时问题，都已经有对应实现或修复。

但目前还不能认定项目已经完成生产验收。最值得关注的是：

1.  Worker 在 50
    个任务同时到期、存在慢任务和同账号排队时，调度公平性和尾部延迟尚未经过实测。
2.  Next 内部代理已调整为 90 秒，但外部 HTTPS 反向代理还需要同步配置。
3.  邮箱级全局登录冷却存在被恶意触发、短暂阻断合法用户登录的风险。
4.  可信代理 CIDR 格式校验允许过宽的 `0.0.0.0/0`、`::/0`。
5.  本地浏览器任务级关闭操作可能影响同工作室其他用途打开的浏览器。
6.  UID / OAuth 跨档案身份统一仍未完成。
7.  真实 B站、Edge 和 Docker 实机验收仍然缺少完整证据。

**总体判断：项目已经进入核心稳定性收敛阶段。下一轮应优先验证 Worker
调度，而不是继续增加平台功能。**

------------------------------------------------------------------------

## 2. 当前版本与 CI 结果

  项目                      核对结果
  ------------------------- ---------------
  默认分支                  `main`
  最新 HEAD                 `7e3facd`
  浏览器代理修复            `2985b6c`
  浏览器预填逻辑修复        `e76c127`
  回执截图权限修复          `d614951`
  Web/API/Worker 部署配置   `41c6a2b`
  账号能力口径修复          `9b513bf`
  最新 GitHub Actions       `46573702121`
  最新 CI 结论              Success

链接： -
[最新提交](https://github.com/12-test-12/MatrixArk/commit/7e3facdce035aad4c4413113020a6716d595a716) -
[提交记录](https://github.com/12-test-12/MatrixArk/commits/main) - [最新
CI](https://github.com/12-test-12/MatrixArk/actions/runs/46573702121)

最新 CI 的三个主要 Job 均通过：

-   选择本次任务：Success。
-   PostgreSQL 16 迁移与集成测试：Success。
-   API 与 Web 构建、类型检查、测试及部署配置测试：Success。
-   最终 Docker 打包：Skipped。

最新提交说明还记录了本机 PostgreSQL 18.7 隔离库 32
项集成回归通过。该结果是提交记录中的验证说明，本报告没有重新运行本机数据库。

**注意：** CI 通过不代表真实 B站投稿、Edge 沙箱启动、Docker
镜像构建、容器整体启动和恢复演练已经通过。

------------------------------------------------------------------------

## 3. 已解决的问题：不建议重复开发

  -------------------------------------------------------------------------------------
  事项                                 当前判断
  ------------------------------------ ------------------------------------------------
  浏览器预填请求被 Next 默认 30        已修复，Next `proxyTimeout` 设置为 90 秒
  秒代理提前断开

  `findAttached` 返回值与调用方不一致  已修复，只返回
                                       Locator，注释已准确说明并行探测的等待行为

  视频文件刚被选中就误报上传成功       已改进，等待元数据表单出现，否则提示人工处理

  回执截图由同工作室只读成员共享读取   已收紧，当前/历史/未引用截图均执行任务权限校验

  交接包和浏览器状态读取权限           已复用 `requireTaskExecutor`

  OAuth 失效后人工交接能力被错误关闭   主体逻辑已修复，官方授权和已核验身份分开判断

  账号页与排期页人工交接能力不一致     主体逻辑已修复，排期端复用统一能力判断

  Compose 缺少 Web 和独立 Worker       配置已补齐 migrate、API、Worker、Web 四服务

  登录/注册缺少基础限流                已增加来源限流、邮箱失败冷却和注册开关
  -------------------------------------------------------------------------------------

### 3.1 浏览器预填修复评价

`2985b6c` 将 Next 内部 rewrite 代理超时调至 90
秒，能够覆盖当前登录失效、视频被拒等慢场景。

`findAttached` 改为只返回调用方需要的
Locator，并修正了"命中即返回"的注释。

目前不建议直接改成"第一个选择器命中就返回"。多个 `contenteditable`
同时存在时，可能把正文填入错误元素。应先在真实 B站页面确认选择器唯一性。

参考： - [Next
配置](https://github.com/12-test-12/MatrixArk/blob/main/apps/web/next.config.ts#L10-L20) -
[预填实现](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/accounts/bilibili-browser-prefill.ts) -
[浏览器测试](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/test/local-browser.test.mjs)

### 3.2 权限和账号能力评价

当前 `TaskEvidenceService`
的交接包、浏览器状态、回执读取均执行任务执行人或管理代办检查。回执文件按工作室、任务和素材类型定位。

账号能力方面，`resolveAccountCapabilities` 已将人工交接能力与官方 OAuth
可用性分开，排期端通过 `TaskPlatformService` 复用判断。

因此，不建议重新创建第二套权限系统或第二套账号能力模型。后续只修复经测试确认的具体边界。

参考： -
[任务证据服务](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/application/task-evidence.service.ts) -
[拒绝访问过滤器](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/task-material-access.filter.ts) -
[账号能力策略](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/accounts/account-capabilities.ts) -
[排期策略](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/infrastructure/task-platform.service.ts)

------------------------------------------------------------------------

## 4. 当前需要改善的问题

## P1-1：Worker 调度公平性与 50 任务峰值风险

**优先级：P1，下一轮首先验证。**

### 代码依据

`TaskDispatchService.dispatchDue()` 当前：

1.  查询到期 `scheduled` 任务；
2.  按 `scheduledAt`、`id` 排序；
3.  每轮最多取 50 条；
4.  同一轮使用 `busyAccounts` 跳过同账号后续任务；
5.  每次最多领取 `concurrency` 条自动任务；
6.  等当前批次 `runBounded()` 完成后，才开始下一批。

参考： -
[TaskDispatchService](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/dispatch/task-dispatch.service.ts#L29-L74) -
[TaskClaimService](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/dispatch/task-claim.service.ts#L43-L54) -
[TaskPlatformService](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/infrastructure/task-platform.service.ts#L129-L143) -
[TaskCommandService
排期逻辑](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/application/task-command.service.ts#L58-L109)

### 风险 A：前 50 条候选被阻塞时，后续任务可能饥饿

`TaskClaimService` 会在同账号已有
`dispatching`、`handed_off`、`unknown`、`submitted` 或 `under_review`
任务时拒绝领取后续任务。

被拒绝的任务仍然保持 `scheduled`。

如果最早的 50
条到期任务长期因为账号已有未完成任务而无法领取，下一轮仍可能取到相同候选，导致第
51 条之后的可执行任务无法进入调度窗口。

这是根据当前查询与领取逻辑推导出的潜在问题，尚未通过 50 任务实测复现。

### 风险 B：慢任务会阻塞下一批领取

例如并发上限为 4：

``` text
任务 1：60 秒
任务 2：5 秒
任务 3：4 秒
任务 4：3 秒
```

任务 2、3、4 完成后，当前实现仍需等待任务
1，才能领取下一批。执行位可能空闲近一分钟。

当前设计中"不能提前领取超过可用执行位的任务"是正确的，因为提前领取会让租约在真正提交前过期。问题在于需要从"整批等待"改为"有空位就补充下一条"。

### 建议

1.  候选查询不能让大量被阻塞任务永久占据最早 50 个位置。
2.  评估按账号维度选择可执行的最早任务，或使用可推进的游标/轮转策略。
3.  保留同账号串行、行锁、租约和迟到回执保护。
4.  改为滚动有界执行池：每个执行位空闲时才领取下一条。
5.  对被阻塞任务记录原因或统计指标。

### 验收

-   50 个不同账号同时到期，不重复领取、不丢任务。
-   50 个任务分布在少数账号时，同账号仍串行，其他账号不被拖住。
-   前 50 条被活动任务阻塞时，第 51 条可执行任务仍能在合理时间内被领取。
-   一个慢投稿不应让其他空闲执行位长期闲置。
-   Worker 重启后，租约和未知结果核对仍然正确。

------------------------------------------------------------------------

## P1-2：外部 HTTPS 反向代理超时尚未与 Next 的 90 秒同步

**优先级：P1，真实部署前必须处理。**

当前 `apps/web/next.config.ts` 的 `proxyTimeout` 为 90 秒，解决的是
Next.js 到 NestJS 的内部代理超时。

但 `infra/compose.env.example` 明确要求外部 HTTPS 反向代理转发到
`127.0.0.1:3000`。外部代理不在仓库内，当前部署说明没有明确要求它的读取/空闲超时必须大于
90 秒。

如果外部 Nginx、Caddy、网关或云负载均衡仍使用 30/60
秒超时，用户仍可能收到 504。

### 建议

在 `docs/技术设计.md` 和 `infra/compose.env.example` 中补充：

-   外部代理上游响应/读取超时必须不小于 90 秒；
-   建议配置为 120 秒，留出响应收尾余量；
-   如果入口还有 CDN 或云负载均衡，需要同时检查它们的请求超时；
-   Next 的 `proxyTimeout` 不会自动修改外部代理。

另外，Next 的 `proxyTimeout` 是全局 rewrite
参数，不只影响浏览器预填。当前没有明显冲突，但未来增加长轮询或流式接口时需要重新评估。

参考： - [Next
配置](https://github.com/12-test-12/MatrixArk/blob/main/apps/web/next.config.ts#L10-L20) -
[Compose
环境模板](https://github.com/12-test-12/MatrixArk/blob/main/infra/compose.env.example) -
[部署说明](https://github.com/12-test-12/MatrixArk/blob/main/docs/技术设计.md)

------------------------------------------------------------------------

## P1-3：邮箱级登录冷却存在被恶意触发的账号阻断风险

**优先级：公网部署前处理；单人或可信小范围部署可排在后面。**

当前 `AuthLimitsService.beginLogin()` 使用规范化邮箱的 SHA-256
作为全局账户桶。连续 5 次密码验证失败后，该邮箱冷却 60 秒。

这意味着攻击者只要知道用户邮箱，就可以故意提交 5
次错误密码，让该邮箱进入冷却。冷却按邮箱全局生效，不区分来源 IP。

### 建议

-   将强制冷却主要绑定到"邮箱哈希 + 来源 IP"；
-   邮箱级全局风险计数可以保留，但考虑渐进延迟或验证码，而不是让所有来源都无法登录；
-   同一来源连续失败时增加退避；
-   不存在邮箱和已注册邮箱继续保持相同响应；
-   增加"攻击者能否持续阻断合法用户登录"的集成测试。

参考： -
[AuthLimitsService](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/auth/auth-limits.service.ts#L45-L68) -
[AuthController](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/auth/auth.controller.ts#L35-L85)

------------------------------------------------------------------------

## P2-1：可信代理 CIDR 校验允许过宽范围

当前 `config.ts` 验证 IP 和 CIDR 格式，但没有拒绝：

``` text
0.0.0.0/0
::/0
```

这两种范围符合当前格式检查。如果部署人员误配置，Express
可能信任任意来源的代理转发链。若入口没有正确覆盖
`X-Forwarded-For`，攻击者可能伪造 `req.ip`，绕过来源限流。

### 建议

-   拒绝全网范围的 IPv4/IPv6 CIDR；
-   测试全网范围、单 IP、`127.0.0.1/32`、`::1/128`；
-   保留真实 HTTP 转发头测试。

参考： -
[config.ts](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/config.ts#L35-L46) -
[main.ts](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/main.ts) -
[认证安全测试](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/test/auth-security.test.mjs)

## P2-2：登录限流为单进程内存实现

当前限流使用进程内 `Map`，最多 10,000 个桶，重启会清空，多 API
实例之间不共享。

仓库文档已经记录这些限制，因此不是隐藏问题。

-   当前单 API 部署可以保留；
-   多 API 实例之前必须改为共享限流存储；
-   桶满时会拒绝新增记录，需监控该情况；
-   不要简单随机删除有效桶，否则会削弱冷却保护。

## P2-3：任务级关闭浏览器的作用范围可能超过当前任务

`TaskEvidenceService.closeBrowser()`
验证了调用者是否有当前任务执行权限，但没有检查任务是否选择
`local_browser`。

随后 `LocalBrowserProfiles.closeTask()` 使用以下条件：

``` typescript
(!taskId || !active.activeTask || active.activeTask.taskId === taskId)
```

如果用户从账号管理页面打开了浏览器，但当前没有绑定
`activeTask`，同工作室其他任务的执行人调用任务级关闭接口，也可能关闭这个浏览器。

此外，`getTaskStatus()` 在当前工作室存在任意活动浏览器时，会返回其
`sessionId`，即使该浏览器不属于当前任务。

### 建议

1.  传入 `taskId` 时，只有 `active.activeTask?.taskId === taskId`
    才允许任务级关闭。
2.  账号管理页面继续使用独立的账号会话关闭接口。
3.  任务关闭接口验证 `selectedMode === 'local_browser'`
    和允许关闭的任务状态。
4.  任务状态接口只返回与当前任务匹配的 session ID。
5.  增加"账号页面打开浏览器 A，任务 B 不能关闭 A"的回归测试。

参考： -
[TaskEvidenceService](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/application/task-evidence.service.ts#L62-L78) -
[LocalBrowserProfiles](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/accounts/local-browser-profiles.ts#L341-L365) -
[TasksController](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/tasks/tasks.controller.ts#L172-L177)

## P1-4：账号跨档案身份统一仍未完成

**这是架构事项，当前先做设计，不建议直接改数据库。**

同一真实 B站账号仍可能存在 UID 网页档案和 OAuth
档案。当前浏览器服务只允许人工账号绑定浏览器，OAuth 档案尚不能与 UID
档案关联。

数据库任务唯一约束仍然是：

``` prisma
@@unique([accountId, variantId])
```

如果同一真实账号有两个 `ChannelAccount`
档案，数据库不能证明它们属于同一个真实账号。

### 建议

1.  核实 B站是否提供可信 UID/OpenID 关联证据。
2.  比较轻量身份映射与 `AccountPrincipal` / `AccountIdentity` 模型。
3.  设计跨档案发布槽位和数据库级并发保护。
4.  明确证据、审核、撤销和历史冲突处理。
5.  没有可信证据时保持档案独立，不自动合并。

参考： -
[BilibiliBrowserService](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/accounts/bilibili-browser.service.ts) -
[B站账号策略](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/src/accounts/platforms/bilibili-account-policy.ts) -
[Prisma
数据模型](https://github.com/12-test-12/MatrixArk/blob/main/apps/api/prisma/schema.prisma) -
[vNext
身份关联计划](https://github.com/12-test-12/MatrixArk/blob/main/docs/MatrixArk-vNext-核心稳定性专项开发计划与Codex提示词.md)

## P2-4：浏览器关键流程没有完整纳入真实浏览器 CI

当前 `local-browser.test.mjs` 覆盖 Profile 隔离、UID
核验、全局锁、iframe 延迟挂载、字段预填和视频表单就绪判断，但页面与
Locator 是模拟对象。

它不能证明当前 Windows 环境中的 Edge 能真实启动，也不能持续证明 B站实时
DOM 与选择器一致。

建议分两层：

**CI 模拟浏览器回归：** - 登录； - 原稿审核； - 排期； - 接单； -
人工交接； - 回填； - 截图权限。

**人工真实环境验收：** - Edge 启动； - UID 核验； -
专栏标题、正文和话题预填； - 视频选择与元数据表单； - 平台拒收提示； -
最终由用户手动确认发布。

不应在 CI 中依赖真实 B站账号，也不能自动绕过验证码或点击最终发布按钮。

## P2-5：专项文档基线 SHA 需要统一

最新 HEAD 已经是 `7e3facd`，但部分专项文档仍将 `41c6a2b`
写成当前代码基线。

建议将 `41c6a2b`
标注为"专项起始基线"或"部署改造基线"，并把当前核对基线更新为
`7e3facd`。每个工作包分别记录修改前基线和修改后提交，避免混用。

------------------------------------------------------------------------

## 5. 50 任务混合压测方案

这是下一轮最值得投入的测试。

不能只创建 50 个账号并检查能否排期；那只能验证批量排期，不能验证 Worker
峰值执行。

### 测试矩阵

  --------------------------------------------------------------------------------
  场景                    设置                    验证目标
  ----------------------- ----------------------- --------------------------------
  不同账号同时到期        50 个账号、50 个任务    并发上限、队列延迟、任务完整性

  混合通道                人工交接 + 官方模拟投稿 通道之间是否互相阻塞

  慢响应                  一个 Adapter 延迟 60 秒 批次屏障和执行位空闲

  超时                    一个 Adapter            是否进入待核实、不误重试
                          返回未知结果

  同账号串行              10 个账号，每个账号 5   同账号不并发提交
                          个任务

  候选窗口饥饿            前 50                   是否能越过阻塞候选
                          条被活动任务阻塞，第 51
                          条可执行

  Worker 重启             任务执行中停止 Worker   租约恢复和迟到回执

  多 Worker 竞争          两个 Worker 同时领取    不重复领取和提交
  --------------------------------------------------------------------------------

### 必须记录

-   `scheduledAt`
-   `claimedAt`
-   `submittedAt` / `handedOffAt`
-   `resultRecordedAt`
-   排队等待耗时
-   实际执行耗时
-   最大实际并发数
-   P50 / P95 / P99 等待时间
-   执行位空闲时间
-   领取失败原因
-   重复领取、重复提交和 unknown 数量

### 验收标准

-   不重复领取、不丢任务；
-   同账号保持串行；
-   慢任务不会无故拖住其他空闲执行位；
-   被阻塞的前 50 条候选不会永久阻止后续任务；
-   未知结果不会盲目重复提交；
-   Worker 重启后按租约和核对规则恢复。

------------------------------------------------------------------------

## 6. 下一轮开发顺序

  顺序   工作项                        目标
  ------ ----------------------------- ----------------------------------------
  1      50 任务混合压测与调度公平性   验证候选饥饿、批次屏障和异常恢复
  2      外部反向代理超时文档          让 90 秒预填修复在真实部署中生效
  3      登录冷却和可信代理配置加固    降低账号阻断和代理 IP 伪造风险
  4      浏览器任务关闭作用域          防止任务 B 关闭账号页或任务 A 的浏览器
  5      浏览器关键流程 CI             防止页面交互回归
  6      B站真实专栏授权、投稿和回读   验证真实业务闭环
  7      UID/OAuth 身份关联方案评审    为跨档案去重做准备，先设计不改库
  8      Docker 实机验收               按用户要求暂缓

### 本轮不建议做

-   不重复开发已经修复的 P0-A 读取权限；
-   不重建第二套账号能力判断；
-   不把 `findAttached` 改成未经唯一性验证的 first-hit；
-   不删除历史任务或唯一约束来解决取消任务问题；
-   不凭昵称或头像合并 UID 与 OAuth；
-   不宣称 B站视频官方投稿已经支持；
-   不在用户恢复授权前自行执行 Docker 镜像构建、容器整体启动或恢复演练。

------------------------------------------------------------------------

## 7. 可直接交给 Codex 的下一轮提示词

``` text
你现在负责 MatrixArk 的 Worker 调度可靠性专项。

仓库：
https://github.com/12-test-12/MatrixArk

当前审查基线：
7e3facd

本轮只处理 Worker 调度公平性和 50 任务混合压测，不做无关重构。

第一步：审查当前代码

重点检查：
- apps/api/src/tasks/dispatch/task-dispatch.service.ts
- apps/api/src/tasks/dispatch/task-claim.service.ts
- apps/api/src/tasks/dispatch/task-executor.service.ts
- apps/api/src/tasks/dispatch/task-lease.service.ts
- apps/api/src/tasks/dispatch/task-receipt.service.ts
- apps/api/src/worker/worker-runner.service.ts
- apps/api/src/worker/concurrency.ts
- apps/api/test/worker-concurrency.test.mjs
- apps/api/test/manual-handoff.test.mjs

必须确认：
1. dispatchDue 每次查询最早 50 条候选时，是否会被长期无法领取的任务占据窗口。
2. TaskClaimService 因同账号已有活动任务而返回 false 时，候选任务如何推进。
3. 多任务分布在同一账号时，是否会阻塞其他账号。
4. 当前每批最多领取 concurrency 条，再等待整批完成，是否造成慢任务拖住下一批。
5. Worker 重启、租约续期失败、迟到回执和 unknown 是否仍然安全。
6. 两个 Worker 同时运行时是否会重复领取。

第二步：建立隔离数据库测试

使用模拟 Adapter，不请求真实 B站接口。

至少覆盖：
- 50 个不同账号同时到期；
- 人工交接与官方模拟投稿混合；
- 一个 60 秒慢任务；
- 一个超时并返回 unknown 的任务；
- 多个账号各有多个到期任务；
- 前 50 条候选被活动任务阻塞、第 51 条可执行；
- Worker 中途重启；
- 两个 Worker 并发竞争。

第三步：如果复现问题，再设计最小修复

目标：
- 保留同账号串行；
- 保留任务行锁和租约；
- 不提前领取超过可用执行位的任务；
- 空闲执行位能够及时补充下一条任务；
- 不能让前 50 条被阻塞任务永久占据候选窗口；
- 不允许重复提交；
- 未知结果必须先核实。

优先评估滚动有界执行池和按账号公平选择候选任务的方案。

第四步：测试与报告

记录每个任务的计划时间、领取时间、提交/交接时间、回执时间、P50/P95/P99 等待时间、最大并发、执行位空闲时间、重复领取、重复提交和 unknown 数量。

不要为了让测试通过而降低断言或删除原测试。

本轮先给出审查和测试设计。确认问题确实存在后，再实施最小修改。
```

------------------------------------------------------------------------

## 8. 最终结论

  维度                 当前评价
  -------------------- --------------------------------------------
  模块化与后端架构     良好
  账号管理与能力判断   主体已收敛
  任务权限             关键敏感读取已修复
  Worker 可靠性        基础机制较完整，调度公平性待压测
  浏览器辅助           预填逻辑已改进，真实环境回归不足
  登录注册防护         基础保护已实现，仍需防账号锁定和代理误配置
  Docker 部署          配置主体完整，实机验收暂缓
  B站真实发布          专栏代码已具备，真实授权与投稿证据待补
  跨档案身份           尚未统一，先做方案评估

**我的最终建议：下一轮优先做 Worker 的 50 任务混合压测。**

它能同时验证并发、账号串行、队列公平性、慢请求隔离、租约恢复和未知结果处理。相比继续增加平台功能，这项工作更直接决定
MatrixArk 能否稳定承担真实运营任务。

本轮只进行了代码与仓库证据审查，没有修改项目代码，也没有执行 Docker
实机操作或真实平台投稿。
