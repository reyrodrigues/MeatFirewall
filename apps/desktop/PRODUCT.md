# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

(A macOS app: a web interface in a Tauri window. It does not use native controls.)

## Users

Small teams whose pull requests are written by coding agents. Teammates review each other's agent-written PRs, usually several a day, and need the reasoning that produced the code as well as the code.

- **The author** ran the agent. They do a first pass over their own PR, flag what colleagues should look at, and upload the context. They approve nothing.
- **The next reviewer** did not see the agent work. Their app imports that context, so they start from the same briefs.

One person reviewing alone also works, but it is not the case that decides trade-offs.

## Product Purpose

MeatFirewall helps a person understand and decide on every file of a pull request written by an agent. It exists because agents write more code than people can review well, and the diff alone does not say why. A review succeeds when each file got a real decision from a person who understood it.

## Positioning

It reads the agent's own sessions, works out which session made each edit, and explains the diff against what was actually asked. A change that no captured session explains is shown as unexplained.

## Operating Context

- PRs arrive by themselves when an agent runs `gh pr create` (Claude Code, OpenCode, Antigravity). They can also be added by URL.
- The loop: a brief for each file, autopilot from least to most severe, questions in the chat, Approve or Changes for each file, then Publish. On your own PR: Looks good or Flag for each file, then Upload context.
- Used beside an editor and a terminal, for long stretches, with the hands on the keyboard or free.
- The reviewer model runs on a host the person chooses and connects with their own key.

## Capabilities and Constraints

- macOS only, dark theme only, GitHub only in v1. Smallest window 960 × 600.
- Nothing reaches GitHub until the person publishes. The model can move the review but never approve, request changes or submit.
- Fully usable signed out and with sync off. Team sync and full-context links are planned, not built.
- Voice is recognised on the Mac (macOS 26 or later); audio never leaves it.
- Terms: brief, severity, step, chunk, session, "touched by", verdict, "Changes", low-touch file, autopilot, review context.
- Undecided: whether it will be open source, its price, the final bundle identifier.

## Brand Commitments

- Name: MeatFirewall. The human is the firewall.
- Logo: a burning wall of ground beef, shown once in the window, in the title bar (`src/components/Logo.tsx`, `src-tauri/icons/icon.svg`).
- Voice: plain and exact for anything that matters (verdicts, errors, money, privacy, publishing). A light, dry joke is welcome in empty states and finished reviews.

## Evidence on Hand

- Designs: `docs/design/`. Plan: `docs/standalone-app-plan.md`.
- Demo data for screens: `src/bridge/mock/`.
- There are no customers, testimonials, benchmarks or usage numbers. Do not invent any.

## Product Principles

1. The person decides. The app explains, orders and moves, but a verdict is always a person's act.
2. Say what is known and what is not. Unexplained changes, stale verdicts and failed briefs are shown, never smoothed over.
3. The file never moves under someone who is reading or typing.
4. Hand over the reasoning, not only the result: the next reviewer should start where the last one stopped.
5. Every step works by mouse, by keyboard and by voice.

## Accessibility & Inclusion

- WCAG 2.2 AA.
- Every step of a review must also be possible by voice alone, including giving a verdict. (Moving, asking, verdicts and publishing work by voice. Settings, adding a PR and picking a model do not yet.)
