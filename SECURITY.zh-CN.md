# 安全策略

[English](SECURITY.md) · 简体中文

Skiplec 为单用户 Docker 版的最新发布版本提供支持。

## 私下报告漏洞

打开仓库的 **Security** 标签页，选择 [Report a vulnerability](https://github.com/huiyuanXP/skiplec-public/security/advisories/new)。请使用 GitHub 的私下漏洞报告功能。漏洞细节不要写进公开的 issue 或 pull request。

请说明受影响的版本或提交、操作系统、Docker 与 Compose 版本、相关配置、复现步骤、预期行为和潜在影响。请使用虚构的凭据和示例文件，并从日志和截图中移除真实的 API 密钥、令牌、个人数据和私有材料。备份归档请保持私有。

## 部署边界

Skiplec 只服务一个用户，没有登录功能。Docker Compose 把 Web 端口绑定到 `127.0.0.1`。能访问应用的人都能使用该账户。请把应用放在可信的机器上。在暴露到互联网之前，请自行提供身份验证和 HTTPS，并限制对应用端口的直接访问。

备份包含已保存的 API 密钥。请像保护密码一样保护它们，并存放在只有你能访问的位置。
