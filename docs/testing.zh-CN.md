# Skiplec 测试地图

[English](testing.md) · 简体中文

在 Bash 中从仓库根目录运行命令。安装 Python 3、Node.js 24、npm、pnpm，以及带 Compose 和 Buildx 的 Docker。运行前端检查前，先执行 `npm ci`，再执行 `npx playwright install --only-shell chromium`。在 Linux 上，浏览器检查还需要中文、日文和韩文的系统字体，例如 `fonts-noto-cjk` 和 `fonts-dejavu-core` 包。设置 `SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=false` 可让本地应用在后端 CI 结束后保持不变。

## CI 阶梯

| 改动类型 | 针对性测试 | 必需的本地关卡 |
| --- | --- | --- |
| React 页面、组件、hook、context、service | `scripts/heavy.sh npx vitest run frontend/contexts/AuthContext.local.test.tsx` | `./scripts/ci.sh frontend` |
| 浏览器契约测试（`e2e/`） | `pnpm run test:chat-model-smoke`、`pnpm run test:pdf-smoke`、`pnpm run test:offline-note-smoke`、[`pnpm run test:workbench-smoke`](../e2e/README.zh-CN.md#工作台冒烟测试)、`pnpm run test:toolbar-account-smoke` | `./scripts/ci.sh frontend` |
| FastAPI 路由、后端服务、持久化规则 | `scripts/backend-test.sh -q tests/test_runtime_config.py` | `./scripts/ci.sh backend` |
| Operation 声明、SDK 生成器或客户端 | `scripts/backend-test.sh -q tests/sdk` 和 `scripts/heavy.sh npx vitest run scripts/sdk` | `./scripts/ci.sh backend` 和 `./scripts/ci.sh frontend` |
| 后端或前端镜像 | `./scripts/ci.sh container-backend` 或 `./scripts/ci.sh container-frontend` | `./scripts/ci.sh containers` |
| Vite 构建配置 | `npm run build` | `./scripts/ci.sh build` |
| CI 工作流、打包、安全契约 | 运行 `scripts/tests/` 下对应的文件 | `./scripts/ci.sh contracts` |
| Daemon（`agent-connector/` 协议、Provider、沙箱） | `npm --prefix agent-connector ci && npm --prefix agent-connector test` | `./scripts/ci.sh contracts` |
| 中英文两版公开文档（`X.md`、`X.zh-CN.md`）、模块 README、`docs/` | `python3 scripts/check_docs.py` | `./scripts/ci.sh contracts` |
| Alembic 迁移版本或编号 SQL 文件 | `python3 scripts/check_migrations.py` 以及相关迁移测试 | `./scripts/ci.sh contracts` 和 `./scripts/ci.sh backend` |
| 跨边界功能 | 运行所有受影响的针对性测试 | 运行受影响的阶段；风险覆盖整条流水线时使用 `all` |

完整的本地发布关卡（每个独立改动不必运行）是：

```bash
./scripts/ci.sh all
```

`all` 并行运行 `contracts`、`frontend`、`backend`、`build` 和 `containers`。可用 `./scripts/ci.sh --help` 查看可用阶段。自部署版前端镜像使用 `app` 构建目标。



为了检查 **SDK 漂移**，`backend` 阶段运行 [test_generated.py](../backend/tests/sdk/test_generated.py)，从注册表重新生成 `sdk/operations.json` 和 `operations_gen.py`。`frontend` 阶段运行 [generateTs.test.ts](../scripts/sdk/generateTs.test.ts)，从已提交的契约重新生成 `operations.gen.ts` 和 `definitions.gen.ts`。两者都逐字节比较结果。如果结果不同，运行 `pnpm sdk:generate`，检查[生成的文件](../sdk/README.zh-CN.md#重新生成)，重新运行两个 SDK 测试，并把改动和声明一起提交。

`backend` 阶段还用 [backend/.importlinter](../backend/.importlinter) 运行 `lint-imports`：`app.kernel` 不得直接引用 `app.vibe_study` 或 `app.cheatsheet`，`app` 不得引用 `plugins` 包；两个第一方插件包受保护，现存的反向依赖逐条列出，不再匹配任何引用的例外会使契约失败。

## 托管版前端任务

GitHub CI 把前端作为两个独立任务运行，`frontend / unit` 和 `frontend / browser`，因此各自符合时间上限，也能单独重跑。两者都使用 Node 24；只有浏览器任务安装 Playwright Chromium。

- `frontend-unit`（`./scripts/ci.sh frontend-unit`）：占用一个前端槽位，并行运行 ESLint 和 TypeScript，然后运行带覆盖率的 Vitest，并使用两个 reporter：默认 reporter 和 [vitestProgress.ts](../scripts/vitestProgress.ts)。ESLint 加载 `scripts/eslint-rules` 的 `plugin-boundary` 规则，发现跨边界的插件引用时失败；现存例外列在 `scripts/eslint-rules/plugin-boundary.json`。Vitest 在运行时直接写入任务日志，且即使 lint 或 typecheck 失败仍会运行。三者中任何一个失败，该阶段即失败。
- `frontend-browser`（`./scripts/ci.sh frontend-browser`）：占用一个前端槽位，按顺序运行五个浏览器冒烟测试：chat model、PDF、offline note、workbench 和 toolbar account。只有 workbench 冒烟测试使用生产构建（`pnpm run test:workbench-smoke --built`）；其余四个针对 Vite 开发服务器运行。workbench 场景按空闲内存分成最多三组并行运行。失败的 workbench 场景会带 trace 和视频录制重跑一次，使失败记录进诊断产物。

在 2 核的托管运行器上，unit 任务给 Vitest 两个线程：`VITEST_MAX_THREADS` 默认为 `getconf _NPROCESSORS_ONLN` 给出的核心数，`VITEST_MIN_THREADS` 默认为 1，环境中已设置的值优先。Vitest 默认留出一个闲置核心，在双核上会只剩一个 worker。

文件运行期间，进度 reporter 每 30 秒打印一行：

```text
[vitest] 12:34:56 120/480 files done, 2 running: frontend/foo.test.tsx 31s, frontend/bar.test.ts 12s
```

文件从其模块开始加载时就被列为运行中，因此卡在 import 或第一个测试中的文件仍会显示名称和耗时。

运行以 `[vitest] slowest files:` 结束，列出最慢的十个文件及其耗时和测试数量。覆盖率上传到诊断产物，未配置阈值。

unit 任务预计用时 15–25 分钟，上限 45 分钟；浏览器任务预计用时 35–50 分钟，上限 75 分钟。运行超过 15 分钟的 workbench 场景会自行失败，任务日志因此会给出它的名称。

重跑单个任务时，在该任务的 GitHub 运行页上使用 **Re-run jobs**。本地运行 `./scripts/ci-local.sh frontend-unit` 或 `./scripts/ci-local.sh frontend-browser`；它会补上较新 Node 需要的 Web Storage 选项和线程限制。`./scripts/ci.sh` 是托管环境 Node 24 使用的入口。本地 `frontend` 阶段运行 lint、typecheck、Vitest 和浏览器冒烟测试，workbench 使用 Vite 开发服务器。


## 与其他工作并行运行测试

一台机器上可能有多个检出同时测试，因此内存由两个脚本协调分配。后端测试栈有三个槽位。前端命令和 `ci.sh` 的 `frontend`、`scenarios`、`containers` 阶段共享两个槽位，每个槽位只在空闲内存足够运行该命令时才开放。第二个前端命令还需要 6 GB 空闲内存。脚本在需要时等待，为已等待两分钟的命令保留内存，在命令结束时释放槽位，并通过普通 `flock` 统计仍持有 `/tmp/skiplec-test-stack.lock` 或 `/tmp/skiplec-heavy.lock` 的命令。

- **后端**：`scripts/backend-test.sh [pytest args]`。不传路径或传目录时，pytest 在并行 worker 中运行（`BACKEND_TEST_WORKERS`，默认为 6，核心数更低时取核心数）。只传测试文件时在单个进程中运行。每次运行有自己的 Compose 项目，因此多个可以并行运行，其容器、网络和卷在退出或中断时清除。依赖哈希相同的检出共享镜像标签。本地缺少该标签时，脚本会构建镜像。`scripts/backend-test.sh --types` 在该镜像中运行后端类型检查，不启动数据库，同样占用一个后端名额。
- **前端**：`scripts/heavy.sh <command>` 用于 vitest、eslint、typecheck、build 和浏览器冒烟测试。带一到三个已有测试文件的 `vitest run` 立即启动，不受空闲内存限制；其他命令按到达顺序占用两个槽位之一。`ci.sh frontend` 把 workbench 冒烟测试分成最多三组并行运行：`heavy.sh` 中的 `slot_parts` 根据空闲内存换算出组数，最少一组，并把这组数计入槽位的新峰值。


使用 `pytest -n` 时，每个 worker 有自己的已迁移数据库副本，以及独立的 Redis 数据库、bucket、数据目录和临时目录（`backend/tests/worker_isolation.py`）。用固定名称创建数据库的测试通过 `worker_name()` 传入该名称。`--dist loadfile` 让同一文件的测试按顺序留在同一个 worker 中。文件以任意顺序到达 worker，因此每个文件都从空数据库开始。如果一个文件在 `app` 模块或 `settings` 中留下 mock，它会在结束时失败（`conftest.py` 中的 `app_left_unpatched`）。当 fixture 和它的测试修改同一属性时，两者都通过 `monkeypatch` 修改，使原始值最后恢复。

浏览器冒烟测试以 `import './isolated-network.mjs'` 开头，它会在只有回环接口的容器中重跑测试；见 [e2e](../e2e/README.zh-CN.md#网络隔离)。

## 现有测试位置

- 前端：与源码同目录的 `frontend/**/*.test.ts` 和 `frontend/**/*.test.tsx`，沿用附近已有的 Vitest 和 Testing Library 约定。
- 后端：`backend/tests/`，按领域组织，使用 `backend/tests/conftest.py` 里的 pytest fixture。
- CI/CD 契约测试：`scripts/tests/`，按邻近测试的写法使用 Bash 或 Python。
- Daemon：`agent-connector/test/*.test.ts`，通过 `npm --prefix agent-connector test` 运行 `node --test`；`contracts` 阶段用 `contract_agent_connector` 运行它，仅当 `agent-connector/node_modules` 或其 `.package-lock.json` 缺失，或 `.package-lock.json` 比 `package-lock.json` 旧时，才用 `npm ci` 安装。
- 全仓库源码检查：`scripts/**/*.test.ts`，`npm test` 用 Vitest 扫描源码树（完整运行一次；`npm run test:watch` 保持监听），`scripts/ci.sh frontend` 也会运行。例如，`scripts/iconButtonAudit.test.ts` 检查 `.tsx` 文件里的控件，`scripts/errorDisplayAudit.test.ts` 标出 `frontend/` 和 `plugins/` 里直接显示的原始错误，以及传给 `t()` 的原始错误。
- 浏览器冒烟测试：`e2e/`。e2e 文件仅仅存在并不代表已被覆盖；要确认某个 package script 和 `scripts/ci.sh` 阶段调用了它。

## 可容忍负载的前端测试

完整运行会与覆盖率、lint、类型检查等其他工作共用同一台机器，所以每个用例在比单独运行慢数倍时也必须通过：

- `findBy*` 和 `waitFor` 在 1 秒后放弃等待。在首次挂载惰性 slot 组件的操作之后，先 await `frontend/test/slotHarness.tsx` 里的 `settleLazyContent()`，再断言。对于其他慢速或防抖的工作，在 `act` 里 await 或 resolve mock 自身的 promise。
- 带 name 的 `*ByRole` 查询会遍历整个页面计算无障碍名称，在大页面上要花数百毫秒。查询按钮用 `frontend/test/buttonQueries.ts`，或改用 `*ByLabelText` / `*ByText`。当角色本身就是契约时保留 role 查询，例如 dialog、region 和 alert。
- 以完成的工作量（调用次数、比较次数、渲染次数）断言性能；实际耗时测量的是机器。

## 基于风险的覆盖

挑选下面适用的风险并复用已有覆盖。这些不是新增测试的配额。

### 新增 React 页面

覆盖路由或页面入口、数据成功加载的状态、主要用户操作、加载状态、有意义的错误状态，以及适用时的访问控制。只有当跨页面或浏览器运行时契约至关重要时，才补一个浏览器冒烟测试。

### 新增 API 或服务

覆盖成功响应、输入校验、身份认证、授权或归属、持久化副作用，以及一种真实的依赖失败。该操作可重复执行时，测试幂等或重试行为。

### 上传、解析或后台工作

覆盖事件或请求校验、存储键归属与路径遍历安全、任务状态流转、确定性失败、重试或幂等行为，以及适用时的打包运行时导入。

### 认证、计费、密钥或用户数据

为缺失身份、跨用户访问、重放或重复事件、不安全的路径或输入、密钥意外泄露写负面测试。优先用边界测试代替 mock 内部调用。

### 横切审查

对受影响的行为，检查租户隔离、计费幂等、路径与上传安全、SQL 与 shell 注入、HTML 净化与密钥处理。检查运行时分发、重试、超时与部分失败。在前端检查过期的异步状态、无障碍与破坏性操作。


### Bug 修复

在最近的领域测试套件里写一个最小的回归测试，让它在旧行为上失败、在修复后通过。针对用户可能遇到的问题的测试长期保留。重复的用例和只锁定实现细节的用例可以合并或删除。

### 纯视觉打磨

不要为像素值或组件结构编造脆弱的单元测试。改用现有的类型检查、lint、构建，以及针对性的浏览器或视觉验证。

## CI 集成规则

功能收尾前，把新测试追溯到 `scripts/ci.sh` 里的以下某个函数：

- `stage_contracts`
- `stage_frontend`
- `stage_frontend_unit`
- `stage_frontend_browser`
- `stage_backend`
- `stage_build`
- `stage_containers`

如果还不存在这样的路径，就往合适的阶段加一个最小的 runner 函数，并扩展 `scripts/tests/test_ci.sh` 或最近的工作流契约测试，避免以后的改动悄悄丢掉它。
