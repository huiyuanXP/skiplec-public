# Roadmap

English · [简体中文](ROADMAP.zh-CN.md)

This page shows where Skiplec is heading, not a schedule or a promise. If you want to take part, read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## What we are working on

- **Open and stabilize the single-user Docker edition.** Making the public release solid is the current focus. Fixing problems that users report comes first.
- **Plugin foundation.** A plugin today ships only its UI. The work goes in four steps:
  1. **Plugin backend.** A plugin can bring its own backend and use notes, models and other capabilities through the SDK, so developers can build features with real logic.
  2. **Cheat sheets become a standalone plugin.** You can turn cheat sheets on or off on their own, and the core app stays focused on notes.
  3. **Vibe Study becomes a standalone plugin.** Vibe Study explains a topic step by step and lets you branch off with follow-up questions; as a standalone plugin you can turn it on or off and update it on its own.
  4. **Third-party plugins.** Install plugins written by others. This comes with a development template, documentation and a stable plugin interface, so plugins keep working across releases.
- **Chat with external agents.** Chat answers with the built-in agent. Local agents such as Claude Code and Codex can already handle single tasks like outlines, one-shot note generation and paper translation; the next step is letting Chat hold conversations with them.

## Where help is welcome

- Small fixes and improvements marked [good first issue](https://github.com/huiyuanXP/skiplec-public/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
- Clear bug reports and pull requests with a way to reproduce the problem.
- Install results on Windows (WSL2) and ARM Linux.
- Compatibility problems with different models and OpenAI-compatible services.
- Wording that is hard to follow in the English or Chinese UI and docs.
- Examples where Skiplec parses your own material badly, such as slides, subtitles or recordings, with a sample you can share publicly.

## Not taking right now

- **Third-party plugins and new plugin-style panels.** The plugin interface will change until the plugin foundation is done.
- **Multiple users and login.** This edition is designed for one person, and data ownership and permissions follow from that. Put a login proxy in front when you need to restrict access.
- **Built-in presets for individual model vendors.** OpenRouter is the only built-in model service; add other OpenAI-compatible services in Settings.
- **Large features, large UI changes or data-format changes without a discussion first.** They interrupt the plugin work or need migrations for existing data. Open an issue describing the problem you want to solve.
