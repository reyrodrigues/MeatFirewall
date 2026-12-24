<p align="center"><img src="apps/desktop/src-tauri/icons/icon.png" width="160" alt="The MeatFirewall logo: a burning wall built of ground beef"></p>

# MeatFirewall

An app for macOS and Windows for reviewing pull requests written by coding agents. It reads the sessions that produced a PR, works out which session made each edit, and has a model of your choice brief every file against what was actually asked. You decide on each file. Nothing reaches GitHub until you say so.

![The review window: files on the left, the diff in the middle, the brief on the right, with comments and chat in their own tabs](docs/images/review.jpg)

## Who does what

**You wrote the PR** (your agent did). This is a first pass, not an approval.

1. Open the PR. It appears by itself after `gh pr create`.
2. Go through the files. Each one gets **Looks good**, or **Flag** with a note for your colleagues.
3. Press **Upload context**. One comment goes on the PR, already resolved so it stays out of the way. It holds your agent sessions, the briefs, your questions and your flags.

**You review a colleague's PR.**

1. Add the PR by its URL. Your app finds the author's context and starts from the same briefs, notes and flags. If the author left none, your model works out what the PR is for from its commit messages and diff, and points out claims the diff contradicts.
2. Give each file **Approve** or **Request changes**.
   Press `a` to comment on the line you are on.
3. Press **Submit review**, check what will be sent, and publish.

## Download

| Computer | Version 0.2.2 |
|---|---|
| Mac with Apple silicon, macOS 13 or later | [Disk image](https://github.com/reyrodrigues/MeatFirewall/releases/download/v0.2.2/MeatFirewall_0.2.2_aarch64.dmg) |
| Windows 10 or 11 (x64) | [Installer](https://github.com/reyrodrigues/MeatFirewall/releases/download/v0.2.2/MeatFirewall_0.2.2_x64-setup.exe) |

The Mac app is signed and notarized by Apple. The Windows installer has no Microsoft signature, so Windows may warn you when you open it. The app offers new versions itself. All versions are under [Releases](https://github.com/reyrodrigues/MeatFirewall/releases).

You also need the [GitHub CLI](https://cli.github.com), signed in.

## Set up

To build the app yourself, you need macOS 13 or later, [Bun](https://bun.sh), [Rust](https://rustup.rs), Xcode with its command line tools, and the [GitHub CLI](https://cli.github.com) signed in with `gh auth login`. Voice needs macOS 26 or later.

On Windows 10 or 11 (x64) you need Bun, Rust with the Visual Studio C++ build tools, Git and the GitHub CLI. The Windows version is new and [has gaps](#state-of-things).

Install the dependencies:

```sh
bun install
```

Run the app while developing:

```sh
bun run --cwd apps/desktop tauri dev
```

Or build it. The app ends up in `apps/desktop/src-tauri/target/release/bundle`, under `macos`, or as an installer under `nsis`:

```sh
bun run --cwd apps/desktop tauri build
```

[Releasing](docs/releasing.md) explains how the signed downloads are made and how the app updates itself.

### First start

With no pull requests yet, the window shows two steps and what is left of them.

![Step 1 of 2: GitHub is signed out, and the command to sign in](docs/images/setup.jpg)

1. **Connect GitHub.** The app uses the sign-in of the GitHub CLI and never asks for a token. If the CLI is missing or signed out, the step shows the commands to run and looks again when you come back. GitLab is listed there, but does not work yet.
2. **Choose the reviewer model**, after connecting the host it runs on. Claude, OpenAI, Gemini, Azure OpenAI, Fireworks, Cerebras, DeepInfra, Groq, Together AI, OpenRouter, Mistral, Z.ai, Qwen, DeepSeek and Moonshot are listed, and so are Ollama, LM Studio and any OpenAI-compatible address. Claude Code, Antigravity and Codex can write the briefs too, with their own sign-in. They cannot chat: choose a second model for that in Settings > Models, or chat and voice stay off. Because the terms of their plans leave this use unclear, the app asks before connecting them. Coding plans work too: Qwen Token Plan, Kimi Coding Plan, Mistral Vibe and Z.ai Coding Plan. The terms of the Qwen and Z.ai plans may not allow this app, so it asks before connecting them. Keys go into the macOS Keychain, or on Windows into a file that only your Windows account can decrypt. You can review without a model, but then there are no briefs.

Your open pull requests are then listed by themselves. Press ⌘K to find another, or add one by its URL. Connect **your agents** in Settings > Agents: Claude Code, OpenCode and Antigravity. This installs a small hook that notices `gh pr create`. Restart the agent afterwards.

Capturing a PR costs nothing. Opening one sends each file to your model, which you pay for. You can turn that off in Settings > Models.

## Use

- **Files** are listed from least to most severe. Pure moves, and files that match your patterns in Settings, sit in their own group and need no verdict. "No agent session" means no captured session edited the file, so nobody recorded why it changed. A pull request that came without context is listed from most to least important instead, as your model ranks it. Files that it finds nothing to review in, such as generated code or import order, go to the group that needs no verdict, and the review you publish says how many. Dependencies, CI, scripts, deleted files and files without a diff always stay in the review.
- **Autopilot** walks you through the files and scrolls to each step. At the end of a file it goes on to the next one, and at the end it opens the first file it leaves to you, such as a lockfile. Space starts and pauses it, and typing pauses it too. You can turn it off in Settings > Review.
- **Large files** (over 1,000 changed lines) are reviewed in chunks.
- **Brief, Comments and Chat** are three tabs. The number on Comments counts the open comments on the file, and turns orange when the author flagged it. Comments that are on GitHub already are at their lines too, with their replies; resolved ones are folded away, and so are those about the whole pull request. Refresh to read them again. Long comments are folded, and the reviewer model hides those with nothing for a reviewer, each behind a line that opens it. Click the title of the pull request to read its description.
- **Comments on lines:** press `a`, or click the + beside a line, type, and press Enter. The line gets a numbered pin, the comment a card with the same number, and you are back in the code. They stay on your computer until you submit your review, or upload the context of your own PR. Both post them on their lines on GitHub. If a line has changed since, its comment goes into the review text, or stays in the context.
- **Asking** works from every tab, and the answer comes in Chat. The model's reasoning is shown while it thinks, where its host sends it, and then folds into one line you can open. The model answers from the diff, the repo and the agent's history. It can read or search files up to 40 times for one answer. You can also tell it where to go: "skip", "next chunk", "open queue.ts", "go back".
- **Blame:** the bar under the diff names the commit that last changed the selected lines. Click a line, Shift-click or drag for more, and click the commit to open it.
- **Your list:** every open pull request you opened, are assigned to, or are asked to review is listed by itself, along with those you add. **Remove from list** takes one off the list once you are done with it. Nothing changes on GitHub, your work on it is kept, and adding it again brings it back. One leaves by itself when you approve it or upload its context. An approved one comes back if you are asked to review it again.
- **Finding pull requests:** ⌘K lists the latest open ones from GitHub and searches the rest as you type, merged and closed ones included. It covers the repositories you own, your organizations' repositories, those you collaborate on, and pull requests elsewhere that involve you. A repository's name, a number and GitHub's own words such as `author:dana` work too. Picking one adds it to the app.
- **Stale verdicts:** when a file changes after you decided, it asks again.

On Windows, press Ctrl where it says ⌘ and Shift where it says ⇧.

| Keys | |
|---|---|
| ⌘K | Search files, code, briefs, comments, actions, settings, and your PRs on GitHub |
| ⌘F | Filter the file list |
| ⌘N | Review a pull request by its link |
| ⌘B, ⇧⌘B | Hide or show the file list, the brief |
| ⌘[ | Back to where you were before a search or another jump |
| ⇧⌘A | Approve this file, or mark it as looking good |
| ⇧⌘M | Request changes, or flag, on this file |
| ⌘, | Settings |
| ⌘+ ⌘− ⌘0 | Zoom |

While you are not typing, these work as in vim:

| Keys | |
|---|---|
| j k, 5j | Down, up; five lines down |
| ⌃d ⌃u | Half a screen down, up |
| ]c [c | Next, previous change |
| gg G, 42G | First, last line; line 42 |
| h l | Scroll sideways |
| a | Comment on this line |
| ]a [a | Next, previous comment |
| V | Select lines, Esc to stop |
| o O | Open this line, this file on GitHub or GitLab |
| J K | Next file to review, previous file |
| ]] [[ | Next, previous chunk |
| r | Mark this chunk reviewed, go to the next |
| n N | Next, previous step of the brief |
| Space, p | Start or pause autopilot |
| b c t | Show the brief, the comments, the chat |
| T or i, Esc | Go to the chat field; back to the diff |
| v, held down | Talk; let go when you are done |
| Enter, right after v | Send what you said |
| / | Search |
| ? | List all of these |

None of the vim keys approves, flags or sends anything. Turn them off in Settings > General.

### By voice

Speech is recognised on your computer; the audio never leaves it. With **Hands-free** on, you can move around, dictate a note and cancel whenever the window is in front. Verdicts, saving a note, publishing and "confirm" need **V** held, so nobody else in the room can decide for you. The microphone button dictates into the chat instead. Hold **V** and talk: commands work, anything else goes into the chat, and Enter sends it. In a text field V is just a letter, so press Esc first.

| Say | |
|---|---|
| "next", "skip", "next chunk", "open reviewer", "go back" | Move |
| "looks good" or "approve", then "confirm" (hold V) | Decide on this file |
| "flag" or "request changes" (hold V), your note, then "save" (hold V) | Leave a note |
| "clear verdict", then "confirm" (hold V) | Take it back |
| "upload" or "publish", again "upload" or "publish" in the dialog, then "confirm" (hold V) | Send it to GitHub |
| "cancel" | Never mind |

Only your voice or your hand can do these. The model cannot, and neither can text typed in the chat.

## What leaves your computer

- **To the model host you chose:** diffs, the pull request's description and comments, the parts of the repo it looks up, and the agent history of the files under review.
- **To GitHub:** reading PRs through your own `gh`, and what you publish. The dialog shows the exact text first. Anything that looks like a key or token is replaced unless you tick it.
- **To GitHub, for updates:** released versions ask for the newest version every six hours. Turn this off in Settings > General. Apps you build yourself do not ask.
- **To us:** nothing. There is no account and no telemetry.

Reviews live in `~/.local/share/meatfirewall`. Set `MEATFIREWALL_HOME` to use another folder.

## When something is wrong

| You see | Do this |
|---|---|
| "GitHub CLI is signed out" | Run `gh auth login`, then Refresh |
| "GitHub CLI not found" | Install it, or set its path in Settings > General |
| A PR did not appear | Check Settings > Agents, or add it with ⌘N |
| No briefs | Press **Choose a model** where the brief goes, then **Generate brief** |
| "Changed since you decided" | Someone pushed. Look at the file again |

## State of things

Version 0.2, GitHub only. The review, briefs, comments and search work with sample data and have run against a real PR for reading. Publishing is tested against a stand-in for GitHub and has not yet posted to a real PR. The microphone has only been tested with synthetic voices, never with a person in the packaged app. On Windows, agents cannot report their sessions yet, but your open pull requests are listed from GitHub. Nobody has used the app there yet, and its installer carries no Microsoft signature, so Windows warns before running it. The app does not run on Linux. There is no MeatFirewall account or server: colleagues share through the pull request.

## Working on it

| Folder | |
|---|---|
| `apps/desktop` | The window (React) and its shell (Tauri, Rust) |
| `apps/docs` | The user manual (Astro, deployed to Cloudflare Workers) |
| `packages/core` | GitHub, agent sessions, models, briefs, chat and publishing. Runs beside the window |
| `packages/shared` | The contract between them |
| `docs/standalone-app-plan.md` | The plan and its decisions |

Try the window in a browser with sample data. `?mock=new` starts at the setup; `self`, `large`, `third-party`, `offline` and `empty` show other states:

```sh
bun run ui
```

Check types, lint and run the unit tests:

```sh
bun run check
```

Put the code in the house style:

```sh
bun run format
```

Run the window tests:

```sh
cd apps/desktop && bunx playwright test e2e/app
```

## Licence

[AGPL-3.0](LICENSE). You may use, change and share it. If you distribute a changed version, or let people use one over a network, you must give them its source under the same licence.
