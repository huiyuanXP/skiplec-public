# Security policy

English · [简体中文](SECURITY.zh-CN.md)

Skiplec supports the latest released version of the single-user Docker edition.

## Report a vulnerability privately

Open the repository’s **Security** tab and choose [Report a vulnerability](https://github.com/huiyuanXP/skiplec-public/security/advisories/new). Use GitHub’s private vulnerability reporting feature. Keep the details out of public issues and pull requests.

Include the affected release or commit, operating system, Docker and Compose versions, relevant configuration, steps to reproduce, expected behavior and potential impact. Use dummy credentials and sample files. Remove real API keys, tokens, personal data and private material from logs and screenshots. Keep backup archives private.

## Deployment boundary

Skiplec serves one user and has no login. Docker Compose binds the web port to `127.0.0.1`. Anyone who can reach the app can use that account. Keep the app on a trusted machine. Before exposing it to the internet, provide your own authentication and HTTPS and restrict direct access to the app port.

Backups include saved API keys. Protect them like passwords and store them somewhere only you can access.
