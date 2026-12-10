# Work Dashboard

A VS Code panel summarizing work items:

- **Current Dev**: where `~/odoo`, `~/enterprise` and `~/upgrade` stand (task branch, commits
  ahead/behind `origin/<version>`, uncommitted changes, pushed or not), with three buttons:
  - **Amend**: `arp amend` (`git add -u` + `commit --amend --no-edit` where there are tracked changes).
  - **Rebase with Claude**: opens a Claude Code chat tab holding a prompt (press Enter to send) to
    rebase through the arp skill, resolve conflicts, then check which upstream changes break the commits; fixes are left
    uncommitted for review, then Amend.
  - **Push**: `arp push` (force-with-lease to the dev remote).
  Their output goes to the *Work Dashboard: Git* output channel.

  Under the branch, a short **Purpose** / **Spec** summary written by Claude (`claude -p`, no
  tools, `workDashboard.summary.model`) from the odoo.com task description and the commit
  messages. It is cached per branch and only regenerated when the task or the commits change
  (or with *Regenerate*); without a usable Odoo API key it falls back to the commit messages.

  Per repo it also shows the PR of the branch (review state, CI dot linking to runbot or the
  failing check, *older commit* when CI did not run on the local HEAD), the size of the change
  (click to open the diff against the merge base), the uncommitted changes (click to open them against HEAD), and, when behind, a rebase forecast:
  `git merge-tree` conflicts and the upstream commits touching the files of the commit.
  Under each repo, its PR's unresolved review threads are listed (foldable; click a path to open
  the file at that line). **Fix with Claude** opens a Claude Code tab holding a prompt to address
  them in the local checkout: it asks for clarification (AskUserQuestion) when a comment is
  ambiguous or looks wrong, leaves the fixes uncommitted, never replies on GitHub nor resolves
  threads, and ends with a suggested reply per thread.

  A **runbot** row follows: the last batch of the bundle named after the branch (R&D project),
  read from the [runbot JSON API](https://runbot.odoo.com/runbot/api) (no login needed), with
  links to the batch and bundle, the failing builds (hover for their failing children) and
  *older commit* when the batch did not run on the local HEAD. **Fix Errors** opens a Claude
  Code tab with a prompt to read the failing builds through the API, set aside known/random errors
  and failures already on the base batch, reproduce the rest locally with their `canonical_tag`
  and fix them, uncommitted. With several failing builds, each one's *Claude* button targets it alone.
- **Task ↔ branch**: commits mentioning `Task: <id>` / `task-<id>` link a branch to its task:
  the Current Dev card shows its task, and each task row shows its local branches (commits authored
  with my git email). Clicking one checks it out where it exists and the version branch elsewhere
  (like `cr` without the rebase, refused with uncommitted changes).
- **My Tasks**: open odoo.com tasks assigned to me.
- **Runbot Errors** (under My Tasks): the open [runbot errors](https://runbot.odoo.com/runbot/api)
  assigned to my GitHub login, then in a second group the unassigned ones of my team
  (`workDashboard.runbot.team`; runbot only lists errors seen in more than one build), most recently
  seen first. Click an error to open it on runbot (to assign it, among others); hover the age for the
  build count. Like a task row,
  each shows my local branches linked to it, by name or commit message (`runbot-<id>`,
  `runbot-error-<id>`, `fix_runbot_<id>`, the error link), to switch to. Without a branch, my errors have **Fix**, which
  creates `<version>-<module>-fix_runbot_<id>-<me>` from `origin/<version>` (the lowest version
  it shows in) in the repo of the failing code, puts the other repos on that version branch (refused with
  uncommitted changes), then opens a Claude Code tab to reproduce the error with its canonical tag and
  fix it, then commit the fix on that branch (not pushed) with a message carrying `runbot-<id>`. When the error
  turns out to be fixed upstream already, Claude deletes that branch instead (back on the version
  branch) and ends with the fixing PR, as `odoo/<repo>#<number>`.
  Each error also shows its odoo.com tasks: those of the pipe whose description links the error, and
  those its branches' commits mention. Without any, my errors have **Create Task**, which creates `[Runbot] <short description>`
  (the description by `claude -p`, falling back to the test name) in the first project of
  `workDashboard.tasks.projectIds`, assigned to me, in the stage `workDashboard.runbot.taskStage` (RD Dev), its description listing the PRs (`PR Com` / `PR Ent` /
  `PR Upg`) and the runbot bundle of the error's branch when there is one, then a `Purpose` heading 2 and the error link. It then adds `Task: <id>` to the message of the
  last commit of that branch in each repo (only the message: index, working tree and checkout untouched),
  so the branch shows under the task too, and pushes it to the dev remote, with a lease on the commit before
  the amend: only where the dev branch held exactly that commit or does not exist yet (else **Push** is left to me);
  a branch whose commit already carries the `Task:` line is pushed the same way when it never was.
  Where the branch is then pushed without an open PR, it opens one on `odoo/<repo>` against its version, titled and
  described from the commit message, and rewrites the task description with all the PRs; the runbot bundle line is
  added as soon as runbot knows the branch (checked right away, then every 30 s for 5 minutes).
  **Find the easiest** asks `claude -p` (no tools, `workDashboard.summary.model`) which errors look the
  easiest to fix, among my errors without a branch yet and the unassigned ones of the team (none with a
  fixing PR): the 30 best by a rough score (not random, one test with a test tag, a plain assertion, no
  tour/browser/timeout) go to Claude with their tracebacks, and its 3 picks show at the top of the card
  with why they look easy and the likely fix (and *Fix* on mine). When Claude
  fails, the rough score alone ranks them.
- **Task Review** (above Review Requests): one odoo.com task under review. Load it by id or
  link, from the *Review* button of a review request, or with the
  *Review a Task…* command; the last few stay as chips. It shows the task (description folded),
  its PRs across repos (those mentioning the task id, plus the PRs of the same branches), the
  runbot batch of their branch, and my pending review on each PR if any. A PR without a task
  loads the same way from its GitHub link or `owner/repo#123` (or the *Review* button of its review
  request): the PR and the PRs of its branch, reviewed against the PR description. Its **Search
  for task** button looks for the task it may implement among the open tasks of the pipe
  (`workDashboard.tasks.projectIds`): ranked by the words they share with the PR's title, branch
  and description, then picked by `claude -p` (the summary model); **Open** loads the task found. **Review**
  opens a Claude Code tab reviewing the open PRs together against the task; Claude posts nothing
  and writes its findings to a JSON file in the extension storage, which the card reloads as soon
  as it changes. Untick the findings to drop, then **Create draft review** adds the rest to my
  *pending* review of each PR (created if needed, never submitted): only I see it on GitHub until
  I submit it with *Finish your review*. Comments GitHub cannot anchor (line outside the diff) and
  general remarks go in the review body. Drafted findings are marked *drafted* and cannot be sent
  twice; once I submit the review they leave the list (they are plain GitHub comments then).
  **Post** on a finding adds that one comment to the pending review right away; it is
  then *drafted* too, so a later **Create draft review** does not post it again.
  When I already have a pending review, Claude gets its body and draft comments and says for each
  whether to *keep*, *update* (new text) or *delete* it (fixed, wrong, or a duplicate), raising
  only new points as findings. These are listed per PR as *my pending drafts*; the ticked updates
  and deletions are applied by **Create draft review** before the new comments are added.
  On reload, drafts I submitted or deleted on GitHub since the review drop out of the list (the
  PR's whole list once its pending review is submitted).
  **Ask Claude** on a finding or a pending draft opens a Claude Code tab with that comment, the
  code it targets and the task spec, ending on *My question:* for me to type a question or an
  objection; when we agree it should change, Claude updates only that entry of the findings file.
  When Claude thinks a PR should be closed rather than fixed (task cancelled, fix already merged
  in the target branch, superseded by another PR), it lists it under `close` with the reason, and
  the review opens with a red *Check first* box naming those PRs, above the verdict and findings.
  PRs that conflict with their target branch go under `rebase` instead of in a finding, shown in
  a yellow *Rebase needed* box; with the verdict `rebase` (nothing else to change) the box says so.
  My earlier comments still unresolved on the open PRs (threads I started or replied in) are
  listed per PR and passed to Claude, which tells for each whether it was *addressed*, *answered*
  (with whether the answer holds, and a reply to draft when one is needed) or *still open*.
  Addressed threads I started come pre-ticked for **Resolve**, which resolves them on GitHub at
  once; ticked replies go into the pending review with the findings. A reply posted after
  Claude's review is flagged. Each finding and thread shows the lines it targets at the PR head
  (from the diff, or from the file when outside it, then flagged), and folds to its first line
  with ▾/▸, or all at once with *Fold all* / *Unfold all*.
- **Review Requests**: open GitHub PRs waiting for my review (like github.com/pulls/inbox).
  **Review** opens the PR in the Task Review card: its task when the PR mentions one, else the PR
  itself; the review is started from there.

## Setup

1. Generate an API key on odoo.com: My Profile → Account Security → New API Key.
2. Run **Work Dashboard: Set Odoo API Key…** and paste it. The key is kept in VS Code's
   secret storage (OS keyring). If none is set, `ODOO_API_TOKEN` from the environment is used.
3. Click **Sign in to GitHub** in the review card (or run **Work Dashboard: Sign in to GitHub**).
   This uses VS Code's built-in GitHub account, with the `repo` scope so private repos show up.

## Use

- Click the `☑ N  ⎇ M` item in the status bar (open tasks, PRs requesting your review), or run **Work Dashboard: Open Dashboard**.
- Tasks are grouped by stage, most advanced stage first. Click a task to open it on odoo.com.
- Refreshes every `workDashboard.refreshMinutes` (default 10), on opening the panel, and with ↻.

## Settings

| Setting | Default | |
|---|---|---|
| `workDashboard.odoo.url` | `https://www.odoo.com` | Odoo instance |
| `workDashboard.odoo.database` | `""` | sent as `X-Odoo-Database` if set |
| `workDashboard.tasks.projectIds` | `[1251]` | empty = all projects |
| `workDashboard.tasks.includeClosed` | `false` | include done/canceled |
| `workDashboard.tasks.backlogStages` | `["RD Backlog"]` | not counted in totals, group folded by default |
| `workDashboard.tasks.domain` | `[]` | extra `project.task` domain, e.g. `[["stage_id.name", "!=", "RD Backlog"]]` |
| `workDashboard.reviews.query` | `""` | extra GitHub search qualifiers, e.g. `org:odoo` |
| `workDashboard.reviews.showTeamRequests` | `true` | add a *Teams* tab for PRs requested from my teams |
| `workDashboard.git.root` | `~` | holds the odoo / enterprise / upgrade checkouts |
| `workDashboard.git.arpPath` | `~/.claude/skills/arp/arp` | used by Amend and Push |
| `workDashboard.git.prQuery` | `org:odoo org:odoo-dev` | where to look for my PRs (100 most recent) |
| `workDashboard.summary.claudePath` | `claude` | CLI used for the Current Dev summary |
| `workDashboard.summary.model` | `haiku` | model of that summary, empty = CLI default |
| `workDashboard.runbot.team` | `rd-vidange-hr` | its unassigned runbot errors are listed too, empty = mine only |
| `workDashboard.runbot.taskStage` | `RD Dev` | stage of the tasks made by Create Task, empty = first stage |
| `workDashboard.refreshMinutes` | `10` | 0 = no auto refresh |

## How it works

Calls Odoo's JSON-2 API (`POST /json/2/<model>/<method>`, `Authorization: Bearer <key>`):
`res.users/context_get` gives the key's uid, then `project.task/web_search_read` fetches the tasks
where `user_ids` contains it.

GitHub: two `search/issues` queries, `user-review-requested:@me` (the *For me* tab) and
`review-requested:@me` minus those (the *Teams* tab: codeowners and team requests). Each shows the
100 most recently updated; the footer links to the full list on GitHub.

New cards: a fetch module like `tasks.js` / `github.js` registered in `CARDS` in `extension.js`, and a
render function registered in `CARDS` in `media/dashboard.js`.

## Build / install

```bash
npx @vscode/vsce package --allow-missing-repository
code --install-extension work-dashboard-0.5.0.vsix
```
