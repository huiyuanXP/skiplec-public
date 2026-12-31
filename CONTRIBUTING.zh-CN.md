# 参与 Skiplec 开发

[English](CONTRIBUTING.md) · 简体中文

## 提交 issue

先搜索[已有 issue](https://github.com/huiyuanXP/skiplec-public/issues)。通过[问题报告或功能请求表单](https://github.com/huiyuanXP/skiplec-public/issues/new/choose)提交。报告 bug 时，附上最小复现示例，并从日志和截图中移除密钥、个人数据和私有课程材料。提出功能需求时，说明你想完成的任务和目前的替代做法。

不确定从哪里下手时，看看 [ROADMAP.md](ROADMAP.zh-CN.md) 和带 `good first issue` 标签的 issue。改动较大时，先开一个 issue 讨论。

安全问题的私下报告方式见 [SECURITY.md](SECURITY.zh-CN.md)。

## 本地运行

各部分的代码位置见[代码导览](docs/code-tour.zh-CN.md)。

先按 [Docker 前置要求](README.zh-CN.md#安装)准备环境。做前端开发时，安装 Node.js 24、npm 和 pnpm。在仓库根目录下用 Bash 运行以下命令。

```bash
npm ci
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml up -d --build
VITE_AUTH_MODE=local VITE_PROXY_TARGET=http://localhost:8010 pnpm dev
```

打开 Vite 打印的地址（通常是 <http://localhost:5173>）。开发用的叠加配置会挂载 `backend/` 以支持实时重载，并在本机 8010 端口提供 API。`vite.config.ts` 中的代理读取 `VITE_PROXY_TARGET`。其他本地端口和卷挂载见[部署说明](deploy/README.zh-CN.md)。

## 检查改动

改动前先运行相关检查，确定基线。改动后运行针对性的测试，再重跑受影响的检查。[测试指南](docs/testing.zh-CN.md)列出各类改动对应的测试，并说明 Docker 测试栈的工作方式。

```bash
./scripts/ci.sh contracts  # 文档、自动化与共享契约
./scripts/ci.sh frontend   # UI、客户端代码与浏览器测试
./scripts/ci.sh backend    # API、worker 与持久化
./scripts/ci.sh build      # 生产构建
```

## 提交 pull request

每个 pull request 只聚焦一项改动。如果有对应 issue，请链接它，说明对用户的影响，并写出验证步骤。为改变的行为补充回归测试，更新相关文档（[改一种语言即可](#文档语言)），界面有可见变化时附上截图。列出你运行过的命令、结果以及跳过的检查。

阅读下方条款，并在 pull request 描述里原样写上本文件末尾的同意声明。

## 文档语言

公开文档成对提供：`X.md` 是英文，`X.zh-CN.md` 是中文。你可以用任一种语言写，只改那一版，另一版由维护者在发布前补上。`scripts/check_docs.py` 在 pull request 里把两版的差异列为提示，不会让 CI 失败。在本地运行这项检查时，设置 `DOCS_LANGUAGE_MISMATCH=warn` 可以得到同样的结果。

两版都改时，术语以[领域词汇](CONTEXT.zh-CN.md)为准。

## pull request 的处理流程

1. 我们在这里审阅并讨论你的 pull request，CI 也会对它运行。
2. 本仓库由我们的主开发仓库生成，因此接受的改动会先进入主开发仓库，在下一次更新时出现在这里。
3. 更新发布时，我们会在你的 pull request 中链接包含你改动的提交并关闭它。GitHub 会显示 **Closed** 而不是 **Merged**，这表示你的改动已被接受。不接受某个 pull request 时，会在关闭前说明原因。
4. 署名：公开提交中会有一行 `Co-authored-by`，写入你提交里的姓名和邮箱。该邮箱关联到你的 GitHub 账号后，提交会显示你的头像，并计入你的贡献。想保持邮箱私密时，用 GitHub 的 noreply 地址提交（[设置你的提交邮箱地址](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/setting-your-commit-email-address)）。

## 贡献者条款

向 Skiplec 提交贡献，即表示你同意：

1. 该贡献由你编写，或你有权按照这些条款提交它。
2. 你保留贡献的版权。
3. 你授予 `LICENSE` 中列明的许可方一项永久、全球范围、非独占、免版税、不可撤销、可转让的许可，允许其使用、复制、修改、发布、分发、通过网络提供、再许可和销售你的贡献，并可按任何条款（包括商业条款和托管服务）对该贡献进行许可。
4. 你授予许可方和 Skiplec 的接收者一项永久、不可撤销、全球范围、免版税的专利许可，允许其制造、使用、要约销售、销售、进口或以其他方式转让你的贡献，无论单独使用还是与 Skiplec 结合。许可方可以再许可，包括授予托管服务的用户。对于其他接收者，该许可只适用于 `LICENSE` 允许的使用。
5. 公众依据 `LICENSE` 获得你的贡献。
6. 你的贡献按“原样”提供，不附带任何形式的担保。

在 pull request 中声明你的同意：`I have read and agree to the Skiplec contributor terms.`
