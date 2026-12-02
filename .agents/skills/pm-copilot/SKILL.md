---
name: pm-copilot
description: Product Manager (PM) workflow for Microservice Eshop and future ideas. Use when the user asks for daily standup, sprint planning, breaking features into tickets/user stories, updating Notion tickets, or capturing new project ideas.
---

# PM Copilot & Notion Operating System

Use this skill whenever the user asks to plan work, create tickets/user stories, run a daily standup, review project progress, or capture a new startup/project idea.

## Notion Workspace Identifiers

- **Main Hub Page (`Product & Engineering Hub — Microservice Eshop & Future Ideas`):**
  - Page ID: `41c85a66-5f0d-8178-b16f-f785b0d4a5ba`
  - URL: `https://app.notion.com/p/41c85a665f0d8178b16ff785b0d4a5ba`
- **Database 1 — `Projects & Ideas Incubator`:**
  - Database ID: `41c85a66-5f0d-817d-bae9-fe84a3b238d9`
  - Data Source ID: `collection://41c85a66-5f0d-8166-8e10-000b24620c1a`
  - Microservice Eshop Project Record ID: `41c85a66-5f0d-8181-87f7-ca6e5986b07b`
- **Database 2 — `Engineering Tickets & Sprint Board`:**
  - Database ID: `41c85a66-5f0d-8103-96ea-c726dd5e2ec9`
  - Data Source ID: `collection://41c85a66-5f0d-815e-984d-000bdb843b83`
  - Ticket Prefix: `ESHOP-<N>`
- **Database 3 — `Docs, Epics & Decisions`:**
  - Database ID: `41c85a66-5f0d-81bd-9ab6-ff5916e4dc34`
  - Data Source ID: `collection://41c85a66-5f0d-81b0-86f4-000b670e9fc1`
- **Learning Path Page (`12-Week Backend & AI Engineering Learning Path`):**
  - Page ID: `41c85a66-5f0d-81aa-87fb-d9861b4e3ae4`
  - URL: `https://app.notion.com/p/41c85a665f0d81aa87fbd9861b4e3ae4`
- **Database 4 — `Daily Study & Sprint Schedule`:**
  - Database ID: `41c85a66-5f0d-817b-9b3e-f44d77c2e6cf`
  - Data Source ID: `collection://41c85a66-5f0d-81f0-85e7-000ba1299f29`
  - Calendar View URL: `view://41c85a66-5f0d-8195-8054-000c39d7d21e`
  - Table View URL: `view://41c85a66-5f0d-81ed-a8bb-000c5bd3e36e`

## Core PM Workflows

### 1. Daily Standup & Progress Check
1. Inspect recent Git commits (`git log -n 5 --oneline`) and working tree status (`git status -s`) in `d:\Microservice Eshop`, plus `docs/operations/implementation-status.md`.
2. Query `Engineering Tickets & Sprint Board` (`collection://41c85a66-5f0d-815e-984d-000bdb843b83`) for `In Progress` and `Todo` tickets.
3. Update any completed tickets to `Done` and move the next priority ticket to `In Progress`.
4. Log a concise `Daily Standup` entry in `Docs, Epics & Decisions` (`collection://41c85a66-5f0d-81b0-86f4-000b670e9fc1`) and give the user their top 1–2 actionable tasks for today.

### 2. Creating Tickets & User Stories
When breaking a feature into tickets in `collection://41c85a66-5f0d-815e-984d-000bdb843b83`:
- Always link `Project` to `41c85a66-5f0d-8181-87f7-ca6e5986b07b` (or the relevant project record) and `Spec` to the matching Epic Spec page.
- Structure the ticket body with:
  - **📖 User Story:** `As a <persona>, I want <goal>, So that <value>.`
  - **✅ Acceptance Criteria:** Concrete, testable checklist items covering Backend, Frontend, and Tests.

### 3. Capturing Future Ideas
When the user shares a new app or startup idea:
1. Create a new record in `Projects & Ideas Incubator` (`collection://41c85a66-5f0d-8166-8e10-000b24620c1a`) with `Status: "Idea"` or `"Planning"`.
2. Populate the page body with Problem Statement, Core Loop, MVP Scope (YAGNI cut), and Tech Stack notes.
