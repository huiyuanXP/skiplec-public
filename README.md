# Skiplec

English · [简体中文](README.zh-CN.md)

Skiplec turns slides, audio and video into editable study notes with links back to the source, all in a single-user Docker app you run yourself.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="frontend/public/images/landing/note-en-dark.webp" />
    <img alt="A Skiplec note alongside its source slides" src="frontend/public/images/landing/note-en-light.webp" width="800" />
  </picture>
</p>

## What you can do

- Review the outline and rearrange chapters before Skiplec writes the note.
- Follow a citation to the original PDF page or video timestamp.
- Ask questions about the current note and edit the answer into your text.
- Read papers alongside paragraph translations and highlight passages.
- Download a single HTML file or a Markdown ZIP for offline study.

## Install

**Let an AI assistant install it.** Copy this line into Claude Code, Codex or Cursor on your computer, then answer its questions.

```text
Read https://raw.githubusercontent.com/huiyuanXP/skiplec-public/main/README.md and install Skiplec on this computer by following its Install section. Check my environment first, ask me before installing software or using administrator rights, and open the home page at the end to confirm it works.
```

**Or install it yourself.** Install Git and either Docker Desktop or Docker Engine with Docker Compose v2.24 or later. Allow 6 GB of disk space and 4 GB of memory for Docker. The first build downloads about 1.4 GB. Linux x86_64 has been tested. On an Apple silicon Mac with macOS 26, installation and the main workflows have been tested. Windows (WSL2), Intel Macs and ARM Linux have not been tested on real machines.

Run these commands in Bash (WSL2 on Windows). Check the Compose version first.

```bash
docker compose version
git clone https://github.com/huiyuanXP/skiplec-public.git
cd skiplec-public
docker compose -f deploy/docker-compose.local.yml up -d --build
```

Open [http://localhost:8088](http://localhost:8088). Run the remaining commands from the repository root.

### Installation rules

You and your AI assistant follow the same rules.

- **Docker is missing or not running.** Install [Docker Desktop](https://docs.docker.com/get-started/get-docker/) or [Docker Engine](https://docs.docker.com/engine/install/), or start the one you have. This needs administrator rights, so an assistant explains the options and waits for your answer.
- **Skiplec is already installed.** If `docker volume ls` lists `skiplec_local_postgres_data`, your data is on this computer. Find the existing copy with `docker compose ls -a`, then follow [Upgrade, back up and restore](#upgrade-back-up-and-restore) there. Your notes stay.
- **Port 8088 is busy.** Leave the other program running. Add `SKIPLEC_PORT=18088` to `deploy/.env`, run the startup command and use [http://localhost:18088](http://localhost:18088).
- **Check that it works.** `curl --fail http://localhost:8088/api/health` returns `{"status":"healthy"}`, and the home page opens in the browser.
- **Model API keys.** Enter them yourself under **Settings → Models** once Skiplec is open, and keep them out of the chat with your assistant.

### Using another address

Skiplec listens on `127.0.0.1` by default. **There is no login.** Anyone who can open the app can read, edit or delete all your data and use your saved model API keys. Require login at the proxy or restrict access to a trusted network first.

For a reverse proxy, tunnel or LAN hostname, forward requests to the local web port. Add the [address you use in the browser](docs/local-mode.md#accessing-from-other-addresses) to `deploy/.env` and rerun the startup command. Separate multiple addresses with spaces.

```dotenv
SKIPLEC_ALLOWED_ORIGINS=https://notes.example.com http://nas.local:8088
```

To also open `http://[::1]:8088` on an IPv6-enabled host, include the [IPv6 overlay](deploy/docker-compose.local-ipv6.yml) each time you start Skiplec.

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-ipv6.yml up -d --build
```

## Which keys do I need?

For your first PDF slide deck, you only need one model that can read images.

| Requirement | What it does | Where to get it | Where to configure it |
| --- | --- | --- | --- |
| Required · Vision model | Reads slides and writes notes | [OpenRouter API key](https://openrouter.ai/settings/keys), another OpenAI-compatible provider’s key or a local [Ollama](https://ollama.com/) model | **Settings → Models → Endpoint** |
| Optional · MinerU token | Parses research papers | [MinerU token page](https://mineru.net/apiManage/token) | Under **Settings → Models → PDF parsing (MinerU)**, paste the token and click **Save MinerU token** |
| Optional · Transcription | Converts recordings without subtitles into text | Reuse your OpenRouter key or get one from a transcription provider | Under **Settings → Models → Transcription**, select a connection and model, then click **Save and test** |
| Optional · External agent | Delegates tasks such as outlining to a local CLI | Sign in to Claude Code or Codex on the host | [Start the daemon](docs/local-mode.md#external-agent-providers-host-daemon) with Node.js 22.18+ and enable the provider under **Settings → Models → Agent Providers** |

In **Endpoint**, select OpenRouter and enter your **API Key**. For another provider, choose **New** and fill in **Display name**, **Base URL** and **API Key**. For an unauthenticated Ollama server, use `http://host.docker.internal:11434/v1` and enter `ollama` as a placeholder key.

Click **Save**, select a vision model from the list or add its ID manually, then click **Save and set as default**. Select the model for the test and click **Test connection**.

## Create your first note

1. Open **Notes** and click **New Note**.
2. Click **Upload slides (PDF)** and choose a short PDF slide deck.
3. Use your vision model for both **Parsing Model for Slides** and **Note Generation Model**. Check **Review the outline before generating** and **I understand that the configured services may process my materials**, then click **Generate Note**.
4. When the outline appears, review the chapters and click **Start generating**. You can reload or leave the page while Skiplec writes the chapters; the note shows its progress when you come back.
5. Open a citation to check a slide, then add a sentence to the note. Edits save automatically.

## Upgrade, back up and restore

Docker volumes hold your database, uploads and application data. To stop Skiplec and keep these volumes, run the first command below. **Adding `-v` (`down -v`) deletes all data in the volumes.**

To back up, stop the app and run the backup service.

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup
```

Wait for `backup created`. The archive in `backups/` **contains saved API keys**. Keep a private copy outside the repository. If you only need a backup, restart the app with the startup command under [Install](#install).

To upgrade, wait for running tasks to finish, then run the command below. It backs up first; after the backup succeeds it pulls the latest code and starts the new version. Database migrations run automatically.

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
git pull --ff-only &&
docker compose -f deploy/docker-compose.local.yml up -d --build
```

To restore, put the archive in `backups/`. **Restoring replaces all current data.** Back up the current state first. At the prompt, enter the archive filename without a directory.

```bash
(
  read -r -p 'Backup filename: ' archive &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore "$archive" &&
  docker compose -f deploy/docker-compose.local.yml up -d --build
)
```

If a restore is interrupted while replacing data, Skiplec refuses to start or back up until you rerun the restore command with the same archive.

## FAQ

**The page shows 403 and mentions `SKIPLEC_ALLOWED_ORIGINS`.** Check the browser address and the `Host` header your proxy forwards. Follow [Using another address](#using-another-address) and rerun the startup command.

**The migrate service failed.** Run `docker compose -f deploy/docker-compose.local.yml logs migrate`. Fix the reported problem and run the startup command again. The backend waits for migrations to succeed.

**Changes to .env had no effect.** Save the file as `deploy/.env` and repeat the startup command. A container restart keeps the old environment.

**Ollama is unreachable.** Check the **Base URL** above. On Linux, if Ollama listens only on loopback, restrict access to trusted clients with a firewall before setting `OLLAMA_HOST=0.0.0.0` and restarting Ollama.

**Does it go online or send analytics?** The local build sends no analytics. Installation downloads dependencies. When you use a remote model, transcription service or MinerU, the relevant content goes to that service.

**Where is my data?** Docker manages `skiplec_local_postgres_data` (database), `skiplec_local_object_data` (uploads and notes) and `skiplec_local_app_data` (application files). Backups live in the repository’s `backups/` directory.

**Can several people share it?** This edition has a single account. Everyone with access shares the same notes, files and model connections.

## Development and contributions

Read the [contribution guide](CONTRIBUTING.md) for setup, checks and pull requests. The [code tour](docs/code-tour.md) shows where the code lives and how the parts fit together. The [roadmap](ROADMAP.md) lists what we are working on and where help is welcome. Start from the [documentation index](docs/README.md) to find the README of each module.

## License

Skiplec is source-available under MITNC-1.1 with the Commons Clause. You may self-host it and use it in your own commercial work. You may not sell the software or charge for hosting it. NC means **No Capture** and restricts AI model companies that meet the Excluded Party definition. The full [LICENSE](LICENSE) governs. See the [third-party notices](THIRD_PARTY_NOTICES.md) and [backend notices](backend/THIRD_PARTY_NOTICES.md).
