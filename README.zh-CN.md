# Skiplec

[English](README.md) · 简体中文

Skiplec 是用 Docker 自部署的单人学习工具，能把课件、录音和视频整理成可编辑的笔记，点引用就能回到原始材料。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="frontend/public/images/landing/note-zh-dark.webp" />
    <img alt="Skiplec 笔记与课件对照阅读" src="frontend/public/images/landing/note-zh-light.webp" width="800" />
  </picture>
</p>

## 能做什么

- 写笔记前先看大纲，按自己的思路调整章节顺序。
- 点引用跳到 PDF 原页或视频对应时刻。
- 围绕当前笔记提问，把回答整理进正文。
- 对照段落译文读论文，高亮重点。
- 下载单文件 HTML 或 Markdown 压缩包，离线复习。

## 安装

**让 AI 助手帮你装。** 复制下面这行，粘贴给电脑上的 Claude Code、Codex 或 Cursor，然后回答它的问题。

```text
请按 https://raw.githubusercontent.com/huiyuanXP/skiplec-public/main/README.zh-CN.md 的“安装”一节，在这台电脑上装好 Skiplec。先检查环境，要安装软件或使用管理员权限时先问我，装好后打开首页确认能用。
```

**自己动手装。** 安装 Git 和 Docker Desktop 或 Docker Engine，确保 Docker Compose 版本为 v2.24 或更高。给 Docker 预留 6 GB 磁盘和 4 GB 内存。首次构建约下载 1.4 GB。Linux x86_64 已实测。Apple 芯片的 Mac（macOS 26）已在实机安装并走完主要流程。Windows（WSL2）、Intel Mac 和 ARM Linux 尚未在实机验证。

在 Bash 中运行以下命令，先确认 Compose 版本。Windows 用户可用 WSL2。

```bash
docker compose version
git clone https://github.com/huiyuanXP/skiplec-public.git
cd skiplec-public
docker compose -f deploy/docker-compose.local.yml up -d --build
```

打开 [http://localhost:8088](http://localhost:8088)。后续命令都在仓库根目录运行。

### 安装规则

你和 AI 助手按同一份规则操作。

- **没有 Docker，或 Docker 没启动。** 安装 [Docker Desktop](https://docs.docker.com/get-started/get-docker/) 或 [Docker Engine](https://docs.docker.com/engine/install/)，已安装的就启动它。这一步需要管理员权限，助手先说明可选做法，等你答复后再动手。
- **已经装过 Skiplec。** `docker volume ls` 里有 `skiplec_local_postgres_data`，说明数据就在这台电脑上。用 `docker compose ls -a` 找到原来的仓库目录，在那里按[升级、备份与恢复](#升级备份与恢复)操作，笔记会保留。
- **8088 端口被占用。** 让占用端口的程序继续运行。在 `deploy/.env` 写入 `SKIPLEC_PORT=18088`，执行启动命令，改用 [http://localhost:18088](http://localhost:18088)。
- **确认启动成功。** `curl --fail http://localhost:8088/api/health` 返回 `{"status":"healthy"}`，并且浏览器能打开首页。
- **模型 API Key。** 打开 Skiplec 后，由你自己在「设置 → 模型」里填写，不要发给助手。

### 从其他地址访问

Skiplec 默认监听 `127.0.0.1`。**单人版没有登录。** 能打开应用的人都能读写和删除全部数据，还能使用已保存的模型 Key 消耗额度。请先在代理上设置登录，或只在可信网络内开放访问。

使用反向代理、隧道或局域网域名时，把请求转发到本机 Web 端口。在 `deploy/.env` 中填入[浏览器访问地址](docs/local-mode.zh-CN.md#从其他地址访问)，多个地址用空格分隔，保存后重新执行启动命令。

```dotenv
SKIPLEC_ALLOWED_ORIGINS=https://notes.example.com http://nas.local:8088
```

本机已启用 IPv6 时，每次启动都加上 [IPv6 叠加文件](deploy/docker-compose.local-ipv6.yml)，就能同时使用 `http://[::1]:8088`。

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-ipv6.yml up -d --build
```

## 需要哪些 Key

用 PDF 课件生成第一篇笔记，只需接入一个能读图的模型。

| 是否必需 | 用途 | 去哪里拿 | 填在哪里 |
| --- | --- | --- | --- |
| 必需 · 读图模型 | 读课件、写笔记 | [OpenRouter API Key](https://openrouter.ai/settings/keys)、其他兼容 OpenAI 的服务商提供的 Key，或本机 [Ollama](https://ollama.com/) 模型 | 「设置 → 模型 → Endpoint」 |
| 可选 · MinerU Token | 解析论文 | [MinerU 令牌页](https://mineru.net/apiManage/token) | 在「设置 → 模型 → PDF 解析（MinerU）」粘贴令牌，点「保存 MinerU Token」 |
| 可选 · 录音转写 | 把没有字幕的录音转成文字 | 复用 OpenRouter 的 Key，或向转写服务商申请 | 在「设置 → 模型 → 录音转写」选择连接和模型，点「保存并测试」 |
| 可选 · 外部 Agent | 把写大纲等任务交给本机 CLI | 在宿主机登录 Claude Code 或 Codex | 用 Node.js 22.18 或更高版本[启动 daemon](docs/local-mode.zh-CN.md#外部-agent-provider宿主机-daemon)，在「设置 → 模型 → Agent Provider」启用对应服务 |

在「Endpoint」选 OpenRouter，填入「API Key」。其他服务点「新建」，填写「显示名称」、「Base URL」和「API Key」。本机 Ollama 若无需认证，地址填 `http://host.docker.internal:11434/v1`，密钥填 `ollama` 占位。

点「保存」，从列表勾选能读图的模型，或手动添加模型 ID，再点「保存并设为默认」。选好要测试的模型，点「测试连接」。

## 第一篇笔记

1. 打开「笔记」，点「新建笔记」。
2. 点「上传课件（PDF）」，选一份页数较少的 PDF 课件。
3. 「幻灯片解析模型」和「笔记生成模型」都选刚才的读图模型。勾选「生成前先确认大纲」和「我了解所配置的服务可能会处理我的材料」，点「生成笔记」。
4. 大纲出现后，检查章节，点「开始生成」。逐章写作时可以刷新或离开页面，回来后继续显示进度。
5. 点引用核对课件原页，再往正文加一句话。修改会自动保存。

## 升级、备份与恢复

数据库、文件和应用数据保存在 Docker 数据卷中。只想停机并保留数据，运行下面第一条命令。**加上 `-v`（即 `down -v`）会删除卷内全部数据。**

备份时先停机，再运行备份服务。

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup
```

等到出现 `backup created`。仓库下 `backups/` 里的压缩包**含已保存的 API Key**，请在仓库外妥善保管一份副本。如果只需备份，完成后再运行[安装](#安装)一节的启动命令。

升级时，先等正在进行的任务完成，再运行下面的命令。它先备份，备份成功后才拉取并启动新版。数据库会自动迁移。

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
git pull --ff-only &&
docker compose -f deploy/docker-compose.local.yml up -d --build
```

恢复时，把备份放进 `backups/`。**恢复会替换当前全部数据。** 请先备份当前数据。看到提示后输入压缩包文件名，省略目录。

```bash
(
  read -r -p 'Backup filename: ' archive &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore "$archive" &&
  docker compose -f deploy/docker-compose.local.yml up -d --build
)
```

如果恢复替换数据时中断，Skiplec 会拒绝启动和备份，用同一份备份重新运行恢复命令即可。

## 常见问题

**页面显示 403 并提示 `SKIPLEC_ALLOWED_ORIGINS` 怎么办？** 核对浏览器地址和代理转发的 `Host`，按[从其他地址访问](#从其他地址访问)修改配置后重新执行启动命令。

**migrate 失败怎么办？** 运行 `docker compose -f deploy/docker-compose.local.yml logs migrate`，按日志处理后重新执行启动命令。后端会等迁移成功后启动。

**改了 .env 为什么没生效？** 确认文件保存在 `deploy/.env`，重新执行启动命令。只重启容器会沿用原来的环境变量。

**Ollama 连不上怎么办？** 核对上面的「Base URL」。Linux 上如果 Ollama 只监听回环地址，先用防火墙限制为可信客户端访问，再设置 `OLLAMA_HOST=0.0.0.0` 并重启 Ollama。

**会联网或发送统计吗？** 本地构建不发送统计。安装时需要联网下载依赖。使用远程模型、转写服务或 MinerU 时，相关内容会发送给对应服务商。

**数据放在哪里？** Docker 管理三个卷，分别是 `skiplec_local_postgres_data`（数据库）、`skiplec_local_object_data`（上传材料和笔记）、`skiplec_local_app_data`（应用文件）。备份在仓库的 `backups/` 目录。

**能给多人用吗？** 此版本只有一个账户，能访问应用的人共用同一份笔记、文件和模型连接。

## 开发与贡献

本地开发、检查和提交 PR 见[贡献指南](CONTRIBUTING.zh-CN.md)。[代码导览](docs/code-tour.zh-CN.md)说明代码在哪里、各部分如何配合。[路线图](ROADMAP.zh-CN.md)列出接下来的方向和哪里需要帮忙。各模块的说明从[文档导航](docs/README.zh-CN.md)进入。

## 许可证

Skiplec 采用 MITNC-1.1 加 Commons Clause 许可，源码公开（source-available）。你可以自部署，也可以用于自己的商业工作。禁止出售软件或提供收费托管。NC 指 **No Capture**，限制符合 Excluded Party 定义的 AI 模型公司。具体以 [LICENSE](LICENSE) 为准。第三方组件见[第三方声明](THIRD_PARTY_NOTICES.md)和[后端第三方声明](backend/THIRD_PARTY_NOTICES.md)。
