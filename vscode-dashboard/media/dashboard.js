// Webview side: renders the per-card state posted by extension.js. Server data
// only ever goes through textContent, never innerHTML.
(function () {
    const vscode = acquireVsCodeApi();
    const ui = { collapsed: {}, reviewTab: 'direct', unselected: {}, folded: {}, foldAll: false, ...vscode.getState() };
    const saveUi = () => vscode.setState(ui);
    let state = null;

    // ------------------------------------------------------------------ helpers

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    // VS Code's webview host opens clicked http(s) links itself (in the browser).
    function link(text, url, className) {
        const a = el('a', className, text);
        a.href = url;
        return a;
    }

    function ago(ms) {
        const minutes = Math.round((Date.now() - ms) / 60000);
        if (minutes < 1) return 'just now';
        if (minutes < 60) return `${minutes} min`;
        const hours = Math.round(minutes / 60);
        if (hours < 24) return `${hours} h`;
        const days = Math.round(hours / 24);
        if (days < 14) return `${days} d`;
        return `${Math.round(days / 7)} w`;
    }

    /**
     * The lines a review thread is on, from the end of its diff hunk (which stops at the
     * commented line): what a ```suggestion in the thread replaces. The hunk is from the commit
     * the thread was made on, so the range is counted in that commit's numbering.
     */
    function commentedLines(t) {
        if (!t.diffHunk || t.wholeFile || !t.line) return null;
        const end = t.originalLine ?? t.line;
        const start = t.originalLine ? t.originalStartLine : t.startLine;
        const count = start && start < end ? end - start + 1 : 1;
        const right = t.diffHunk.split('\n').filter((l) => l && !/^(@@|-|\\)/.test(l));
        return right.slice(-count).map((l) => l.slice(1));
    }

    function tag(name, cssColor, colorClass = '') {
        const chip = el('span', `tag ${colorClass}`.trim(), name);
        if (cssColor) chip.style.setProperty('--tag-color', cssColor);
        return chip;
    }

    // -------------------------------------------------------------------- tasks

    const TASK_STATES = {
        '01_in_progress': { label: 'In progress', cls: 'progress' },
        '02_changes_requested': { label: 'Changes requested', cls: 'changes' },
        '03_approved': { label: 'Approved', cls: 'approved' },
        '04_waiting_normal': { label: 'Waiting', cls: 'waiting' },
        '1_done': { label: 'Done', cls: 'done' },
        '1_canceled': { label: 'Canceled', cls: 'canceled' },
    };

    /** My local branches linked to the id (`taskIds` or `runbotIds`), current one first, then most recent. */
    function linkedBranches(key, id) {
        const data = state.git?.data;
        if (!data) return [];
        return data.branches.filter((b) => (b[key] || []).includes(id))
            .sort((a, b) => (b.name === data.branch) - (a.name === data.branch) || b.date - a.date);
    }

    /** Chips of the branches, a click switches to one (like `cr` without the rebase). */
    function branchChips(branches) {
        const chips = el('div', 'tags');
        for (const b of branches.slice(0, 2)) {
            const current = b.name === state.git?.data?.branch;
            const chip = el(current ? 'span' : 'button', `branch-chip${current ? ' current' : ''}`, `⎇ ${b.name}`);
            chip.title = current ? `${b.name} (checked out)` : `Switch to ${b.name}`;
            if (!current) {
                chip.disabled = Boolean(state.git?.running);
                chip.addEventListener('click', () => vscode.postMessage({ type: 'branchAction', action: 'switch', branch: b.name }));
            }
            chips.append(chip);
        }
        if (branches.length > 2) {
            const more = el('span', 'muted', `+${branches.length - 2}`);
            more.title = branches.slice(2).map((b) => b.name).join('\n');
            chips.append(more);
        }
        return chips;
    }

    function taskRow(task) {
        const row = el('div', 'row task');
        const priority = Number(task.priority) || 0;
        const stars = el('span', 'priority', '★'.repeat(priority));
        stars.title = `Priority ${priority}/3`;

        const main = el('div', 'row-main');
        const name = link(task.name, task.url, 'row-title');
        name.title = `Open task #${task.id} on Odoo`;
        main.append(name);
        if (task.tags.length) {
            const tags = el('div', 'tags');
            tags.append(...task.tags.map((t) => tag(t.name, null, `color-${t.color || 0}`)));
            main.append(tags);
        }
        const status = TASK_STATES[task.state] || { label: task.state, cls: '' };
        const branches = linkedBranches('taskIds', task.id);
        if (branches.length) {
            main.append(branchChips(branches));
        }
        row.append(stars, main, el('span', `pill ${status.cls}`, status.label));
        return row;
    }

    function renderTasks(body, tasks) {
        if (!tasks.length) {
            body.append(el('p', 'empty', 'No open tasks. Nice.'));
            return;
        }
        // Tasks arrive sorted by stage; group consecutive ones.
        const groups = [];
        for (const task of tasks) {
            const key = task.stage ? task.stage.id : 0;
            if (!groups.length || groups[groups.length - 1].key !== key) {
                groups.push({ key, name: task.stage ? task.stage.name : 'No stage', backlog: task.backlog, tasks: [] });
            }
            groups[groups.length - 1].tasks.push(task);
        }
        for (const group of groups) {
            const details = el('details', 'group');
            details.open = !(ui.collapsed[group.key] ?? group.backlog);
            details.addEventListener('toggle', () => {
                ui.collapsed[group.key] = !details.open;
                saveUi();
            });
            const summary = el('summary');
            summary.append(el('span', '', group.name), el('span', 'group-count', String(group.tasks.length)));
            details.append(summary, ...group.tasks.map(taskRow));
            body.append(details);
        }
    }

    // ------------------------------------------------------------ runbot errors

    /**
     * Tasks of an error: those linking it in their description, and those its branches' commits mention.
     * Null when unknown (no Odoo API key).
     */
    function errorTasks(error, branches) {
        const known = state.runbotErrors.data?.errorTasks;
        if (!known) return null;
        const tasks = [...(known[error.id] || [])];
        const odooUrl = state.git?.data?.odooUrl;
        for (const id of new Set(branches.flatMap((b) => b.taskIds))) {
            if (tasks.some((t) => t.id === id)) continue;
            const task = (state.tasks.data || []).find((t) => t.id === id);
            tasks.push(task ? { id, name: task.name, url: task.url } : { id, name: `Task #${id}`, url: `${odooUrl}/odoo/project.task/${id}` });
        }
        return tasks;
    }

    /** An error of the card; only mine get the Create Task (no task yet) and Fix (no branch yet) buttons. */
    function runbotErrorRow(error, mine) {
        const row = el('div', 'row runbot-error');
        const main = el('div', 'row-main');
        const name = link(error.name, error.url, 'row-title');
        name.title = `Open runbot error ${error.id}`;
        main.append(name);

        const tags = el('div', 'tags');
        tags.append(...error.versions.map((v) => tag(v)));
        if (error.random) {
            tags.append(tag('random', null, 'color-2'));
        }
        if (error.fixingPr) {
            const fixing = link('fixing PR', error.fixingPr, 'link-tag');
            fixing.title = error.fixingPr;
            tags.append(fixing);
        } else if (error.breakingPr) {
            const breaking = link('breaking PR', error.breakingPr, 'link-tag');
            breaking.title = `Runbot blames ${error.breakingPr}`;
            tags.append(breaking);
        }
        main.append(tags);
        if (error.triggers.length) {
            main.append(el('div', 'muted small', error.triggers.join(', ')));
        }

        const branches = linkedBranches('runbotIds', error.id);
        const tasks = errorTasks(error, branches);
        if (tasks?.length) {
            const chips = el('div', 'tags');
            for (const t of tasks) {
                const chip = link(`☑ ${t.name}`, t.url, 'link-tag');
                chip.title = `Open task #${t.id} on Odoo`;
                chips.append(chip);
            }
            main.append(chips);
        }
        if (branches.length) {
            main.append(branchChips(branches));
        }
        const side = el('div', 'runbot-error-side');
        const seen = el('span', 'updated', error.lastSeen ? ago(Date.parse(error.lastSeen)) : '');
        seen.title = `${error.lastSeen ? `Last seen ${new Date(error.lastSeen).toLocaleString()}, i` : 'I'}n ${error.buildCount} builds`
            + (error.firstSeen ? ` since ${new Date(error.firstSeen).toLocaleDateString()}` : '');
        side.append(seen);
        if (mine && tasks && !tasks.length) {
            const creating = state.runbotErrors.creatingTask === error.id;
            const create = el('button', 'secondary review-button', creating ? 'Creating…' : 'Create Task');
            create.title = 'Create "[Runbot] <short description>" on odoo.com, assigned to me, with the PRs and runbot bundle of the'
                + ' error\'s branch (if any) and the error link as purpose';
            create.disabled = Boolean(state.runbotErrors.creatingTask);
            create.addEventListener('click', () => vscode.postMessage({ type: 'createRunbotTask', errorId: error.id }));
            side.append(create);
        }
        if (mine && !branches.length) {
            const fix = el('button', 'secondary review-button', 'Fix');
            fix.title = `Create a branch from ${error.version} in the repo of ${error.module || 'the failing code'} (the other repos go on ${error.version}),`
                + ' then open a Claude Code tab to draft the fix';
            fix.disabled = !state.git?.data || Boolean(state.git.running);
            fix.addEventListener('click', () => vscode.postMessage({ type: 'fixRunbotError', errorId: error.id }));
            side.append(fix);
        }
        row.append(main, side);
        return row;
    }

    function runbotErrorGroup(key, title, errors, empty, mine) {
        const details = el('details', 'group');
        details.open = !ui.collapsed[key];
        details.addEventListener('toggle', () => {
            ui.collapsed[key] = !details.open;
            saveUi();
        });
        const summary = el('summary');
        summary.append(el('span', '', title), el('span', 'group-count', String(errors.length)));
        details.append(summary, ...(errors.length ? errors.map((e) => runbotErrorRow(e, mine)) : [el('p', 'empty', empty)]));
        return details;
    }

    /** Find-the-easiest button, and Claude's picks shown as rows of the card with why they look easy. */
    function easiestBox(data, card) {
        const box = el('div', 'easiest');
        const toolbar = el('div', 'easiest-toolbar');
        const easiest = card.easiest;
        const find = el('button', 'secondary', easiest?.loading ? 'Looking…' : 'Find the easiest');
        find.title = 'Ask Claude which of these errors (the unassigned ones without a branch) look the easiest to fix';
        find.disabled = Boolean(easiest?.loading) || !data.unassigned.length;
        find.addEventListener('click', () => vscode.postMessage({ type: 'findEasiestRunbotError' }));
        toolbar.append(find);
        if (easiest && !easiest.loading) {
            const close = el('button', 'link-button', 'Clear');
            close.addEventListener('click', () => vscode.postMessage({ type: 'closeEasiestRunbotError' }));
            toolbar.append(close);
        }
        box.append(toolbar);
        if (!easiest || easiest.loading) {
            return box;
        }
        if (easiest.error) {
            const error = el('div', 'error');
            error.append(el('p', '', `Search failed: ${easiest.error}`));
            box.append(error);
            return box;
        }
        const picks = el('div', 'group easiest-picks');
        for (const pick of easiest.picks) {
            const error = data.unassigned.find((e) => e.id === pick.id);
            // Assigned to someone, or fixed, since.
            if (!error) continue;
            const row = runbotErrorRow(error, false);
            const main = row.querySelector('.row-main');
            if (pick.reason) main.append(el('div', 'easiest-reason', pick.reason));
            if (pick.fix) main.append(el('div', 'muted small', `Likely fix: ${pick.fix}`));
            picks.append(row);
        }
        if (picks.children.length) box.append(picks);
        if (easiest.note) box.append(el('p', 'hint muted', `${easiest.note} · ${ago(easiest.at)}`));
        return box;
    }

    function renderRunbotErrors(body, data, card) {
        body.append(easiestBox(data, card));
        if (data.errorTasksError) {
            body.append(el('p', 'hint muted', data.errorTasksError));
        }
        body.append(runbotErrorGroup('runbot-mine', 'Assigned to me', data.mine, `No open runbot error assigned to ${data.login}.`, true));
        if (data.team) {
            body.append(runbotErrorGroup('runbot-team', `Unassigned in ${data.team}`, data.unassigned,
                'Every open error of the team has someone on it.', false));
        }
    }

    // ------------------------------------------------------------------ reviews

    function prRow(pr) {
        const row = el('div', `row pr${pr.draft ? ' draft' : ''}`);
        const [owner, repo] = pr.repo.split('/');
        const ref = el('span', 'pr-ref', `${owner === 'odoo' ? repo : pr.repo}#${pr.number}`);
        ref.title = `${pr.repo}#${pr.number}`;

        const main = el('div', 'row-main');
        const title = link(pr.title, pr.url, 'row-title');
        title.title = `Open ${pr.repo}#${pr.number} on GitHub`;
        const sub = el('div', 'tags');
        sub.append(el('span', 'author', pr.author));
        for (const label of pr.labels) {
            sub.append(tag(label.name, /^[0-9a-f]{6}$/i.test(label.color) ? `#${label.color}` : null));
        }
        main.append(title, sub);

        const updated = el('span', 'updated', ago(new Date(pr.updated)));
        updated.title = `Updated ${new Date(pr.updated).toLocaleString()}`;
        // Reviews happen in the Task Review card: the PR's task with all its PRs, or the PR alone.
        const review = el('button', 'secondary review-button', 'Review');
        review.title = pr.taskId
            ? `Open task ${pr.taskId} in Task Review: all its PRs, reviewed together against the task`
            : 'No task: open this PR in Task Review, with the PRs of its branch, reviewed together against its description';
        review.addEventListener('click', () => vscode.postMessage({
            type: 'openTaskReview', query: pr.taskId ? String(pr.taskId) : `${pr.repo}#${pr.number}`,
        }));
        const buttons = el('span', 'review-buttons');
        buttons.append(review);
        row.append(ref, main, pr.draft ? el('span', 'pill waiting', 'Draft') : el('span'), buttons, updated);
        return row;
    }

    function renderReviews(body, data) {
        const lists = { direct: data.direct, team: data.team };
        if (!lists.team) ui.reviewTab = 'direct';
        const list = lists[ui.reviewTab];

        if (lists.team) {
            const tabs = el('div', 'tabs');
            for (const [key, label] of [['direct', 'For me'], ['team', 'Teams']]) {
                const button = el('button', `tab${key === ui.reviewTab ? ' active' : ''}`);
                button.append(label, el('span', 'tab-count', String(lists[key].total)));
                button.title = key === 'direct'
                    ? 'Review requested from you personally'
                    : 'Review requested from one of your teams (codeowners...) but not from you';
                button.addEventListener('click', () => {
                    ui.reviewTab = key;
                    saveUi();
                    render();
                });
                tabs.append(button);
            }
            body.append(tabs);
        }

        if (!list.items.length) {
            body.append(el('p', 'empty', 'Nothing waiting for your review.'));
        } else {
            body.append(...list.items.map(prRow));
        }
        const footer = el('div', 'card-footer');
        const more = list.total - list.items.length;
        footer.append(link(more > 0 ? `${more} more on GitHub →` : 'Open on GitHub →', list.url));
        body.append(footer);
    }

    // ---------------------------------------------------------------------- git

    const REMOTE_STATES = {
        equal: { label: 'Pushed', cls: 'approved', title: 'The dev branch is at HEAD' },
        differs: { label: 'Not pushed', cls: 'changes', title: 'HEAD differs from the dev branch (as last fetched)' },
        missing: { label: 'Never pushed', cls: 'waiting', title: 'No dev branch known locally' },
    };
    const ACTION_LABELS = { amend: ['Amend', 'Amending…'], push: ['Push', 'Pushing…'] };
    const REVIEW_MARKS = {
        approved: ['✓', 'approved', 'Approved'],
        changes_requested: ['✗', 'changes', 'Changes requested'],
        review_required: ['…', 'muted', 'Review required'],
    };
    const CI_LABELS = { success: 'CI passed', failure: 'CI failed', pending: 'CI running' };

    /** Most recently updated PR per "repo:branch". */
    function prIndex(data) {
        const index = new Map();
        for (const pr of data.prs || []) {
            const key = `${pr.repo}:${pr.branch}`;
            if (!index.has(key)) index.set(key, pr);
        }
        return index;
    }

    function prChip(pr, localSha) {
        const chip = el('span', `pr-chip ${pr.draft && pr.state === 'open' ? 'draft' : pr.state}`);
        const number = link(`#${pr.number}`, pr.url);
        number.title = `${pr.fullRepo}#${pr.number} (${pr.draft && pr.state === 'open' ? 'draft' : pr.state}): ${pr.title}`;
        chip.append(number);
        if (pr.state === 'open' && pr.review && REVIEW_MARKS[pr.review]) {
            const [mark, cls, title] = REVIEW_MARKS[pr.review];
            const review = el('span', `review ${cls}`, mark);
            review.title = title;
            chip.append(review);
        }
        if (pr.ci && pr.state === 'open') {
            const ci = link('●', pr.ci.url, `ci-dot ${pr.ci.state}`);
            ci.title = [CI_LABELS[pr.ci.state], ...pr.ci.checks.map((c) => `${c.state === 'success' ? '✓' : c.state === 'failure' ? '✗' : '…'} ${c.name}${c.description ? `: ${c.description}` : ''}`)].join('\n');
            chip.append(ci);
            if (localSha && pr.headSha !== localSha) {
                const outdated = el('span', 'muted', 'older commit');
                outdated.title = `The PR head (${pr.headSha.slice(0, 10)}) is not your local HEAD: CI ran on a different commit`;
                chip.append(outdated);
            }
        }
        return chip;
    }

    function taskById() {
        return new Map((state.tasks?.data || []).map((task) => [task.id, task]));
    }

    function taskLinks(taskIds, odooUrl) {
        const tasks = taskById();
        return taskIds.map((id) => {
            const task = tasks.get(id);
            const a = link(task ? task.name : `Task ${id}`, task ? task.url : `${odooUrl}/odoo/project.task/${id}`, 'task-link');
            a.title = `Task #${id}${task?.stage ? ` · ${task.stage.name}` : ''}`;
            return a;
        });
    }

    /** Purpose and spec of the current branch, written by Claude (see summary.js). */
    function summaryBlock(summary) {
        const box = el('div', 'git-summary');
        if (summary.purpose || summary.spec) {
            for (const [label, text] of [['Purpose', summary.purpose], ['Spec', summary.spec]]) {
                if (!text) continue;
                const line = el('p', 'summary-line');
                line.append(el('span', 'summary-label', label), renderInlineMarkdown(text, el('span')));
                box.append(line);
            }
        }
        if (summary.note && !summary.loading) {
            box.append(el('p', 'summary-line overdue', summary.note));
        }
        const footer = el('div', 'summary-footer muted');
        if (summary.loading) {
            footer.append(el('span', '', summary.purpose ? 'Updating the summary…' : 'Summarizing the task with Claude…'));
        } else {
            if (summary.error) {
                footer.append(el('span', 'overdue', `Summary failed: ${summary.error}`));
            } else if (summary.at) {
                const when = el('span', '', `Summary by Claude · ${ago(summary.at)}`);
                when.title = new Date(summary.at).toLocaleString();
                footer.append(when);
            }
            const again = el('button', 'link-button', summary.error ? 'Retry' : 'Regenerate');
            again.addEventListener('click', () => vscode.postMessage({ type: 'regenerateSummary' }));
            footer.append(again);
        }
        box.append(footer);
        return box;
    }

    function gitButton(action, label, enabled, title, primary = false) {
        // A disabled button never looks like the call to action.
        const button = el('button', primary && enabled ? 'primary' : 'secondary', label);
        button.disabled = !enabled;
        button.title = title;
        button.addEventListener('click', () => vscode.postMessage({ type: 'gitAction', action }));
        return button;
    }

    function forecastTags(r) {
        if (!r.forecast) return [];
        const tags = [];
        if (r.forecast.conflicts.length) {
            const conflict = el('span', 'forecast conflict', `rebase conflicts in ${r.forecast.conflicts.length} file${r.forecast.conflicts.length > 1 ? 's' : ''}`);
            conflict.title = r.forecast.conflicts.join('\n');
            tags.push(conflict);
        } else {
            const clean = el('span', 'forecast clean', 'rebase is clean');
            clean.title = `No textual conflict with origin/${r.base} (git merge-tree); upstream changes can still break the commit`;
            tags.push(clean);
        }
        if (r.forecast.incoming.length) {
            const n = r.forecast.incoming.length;
            const incoming = el('span', 'forecast incoming', `${n} upstream commit${n > 1 ? 's' : ''} touch${n > 1 ? '' : 'es'} your files`);
            incoming.title = r.forecast.incoming.slice(0, 15).join('\n') + (n > 15 ? `\n… ${n - 15} more` : '');
            tags.push(incoming);
        }
        return tags;
    }

    function repoRow(r, data, prs) {
        const row = el('div', 'row repo');
        row.append(el('span', 'repo-name', r.repo));
        const main = el('div', 'row-main');
        if (r.missing || r.error) {
            main.append(el('span', 'muted', r.missing ? 'No checkout' : r.error));
            row.append(main);
            return row;
        }
        const title = el('span', 'row-title', r.head);
        title.title = r.head;
        main.append(title);
        const sub = el('div', 'tags');
        if (r.kind !== 'task' || r.branch !== data.branch) {
            sub.append(el('span', `branch${r.kind === 'task' ? ' mismatch' : ''}`, r.branch || 'detached HEAD'));
        }
        const pr = r.kind === 'task' && prs.get(`${r.repo}:${r.branch}`);
        if (pr) sub.append(prChip(pr, r.sha));
        if (r.diff) {
            const diff = el('button', 'link-button diffstat');
            diff.append(`${r.diff.files} file${r.diff.files === 1 ? '' : 's'} `,
                el('span', 'ins', `+${r.diff.insertions}`), ' ', el('span', 'del', `−${r.diff.deletions}`));
            diff.title = `Open the changes of ${r.branch} against origin/${r.base}`;
            diff.addEventListener('click', () => vscode.postMessage({ type: 'openDiff', repo: r.repo }));
            sub.append(diff);
        }
        if (r.dirty) {
            const dirty = el('button', 'link-button changes-count', `${r.dirty} uncommitted`);
            dirty.title = `Open the uncommitted changes of ${r.repo} (working tree and index vs HEAD)`;
            dirty.addEventListener('click', () => vscode.postMessage({ type: 'openUncommitted', repo: r.repo }));
            sub.append(dirty);
        }
        if (r.untracked) sub.append(el('span', 'muted', `${r.untracked} untracked`));
        sub.append(...forecastTags(r));
        if (r.fetchError) {
            const warn = el('span', 'overdue', 'fetch failed');
            warn.title = r.fetchError;
            sub.append(warn);
        }
        if (sub.childNodes.length) main.append(sub);

        const distance = el('span', 'distance');
        if (r.base && r.ahead !== null) {
            distance.append(el('span', '', `↑${r.ahead}`), el('span', r.behind ? 'behind' : '', ` ↓${r.behind}`));
            distance.title = `${r.ahead} commit(s) ahead of origin/${r.base}, ${r.behind} behind`;
        }
        let pill = el('span');
        if (r.rebasing) {
            pill = el('span', 'pill changes', 'Rebasing');
            pill.title = 'A rebase is in progress (arp conflicts / arp continue)';
        } else if (r.remote) {
            const remote = REMOTE_STATES[r.remote.state];
            pill = el('span', `pill ${remote.cls}`, remote.label);
            pill.title = `${r.remote.name}: ${remote.title}`;
        } else if (r.kind === 'base') {
            pill = el('span', 'pill', r.base);
        }
        row.append(main, distance, pill);
        return row;
    }

    /**
     * Review threads of the repo's PR, foldable: the unresolved ones with the Fix with Claude button,
     * then the resolved ones (folded by default).
     */
    function repoThreads(r, data, prs) {
        const pr = r.kind === 'task' && prs.get(`${r.repo}:${r.branch}`);
        const all = pr && pr.state === 'open' && data.threads?.[`${pr.fullRepo}#${pr.number}`];
        if (!all?.length) return [];
        const id = `${pr.fullRepo}#${pr.number}`;
        const unresolved = all.filter((t) => !t.resolved);
        const resolved = all.filter((t) => t.resolved);
        const sections = [];
        if (unresolved.length) {
            const fix = el('button', 'primary', 'Fix with Claude');
            fix.title = 'Opens a Claude Code tab with a prompt to address these comments (it asks you when in doubt)';
            fix.addEventListener('click', (event) => {
                // Inside <summary>: don't fold.
                event.preventDefault();
                vscode.postMessage({ type: 'fixComments', repo: r.repo });
            });
            sections.push(threadGroup(`threads:${id}`, false, 'threads', `${r.repo}: unresolved comments`,
                unresolved.map((t) => threadRow(r.repo, t)), fix));
        }
        if (resolved.length) {
            sections.push(threadGroup(`resolvedThreads:${id}`, true, 'threads resolved', `${r.repo}: resolved comments`,
                resolved.map((t) => threadRow(r.repo, t))));
        }
        return sections;
    }

    function threadGroup(key, foldedByDefault, cls, title, rows, button) {
        const details = el('details', `group ${cls}`);
        details.open = !(ui.collapsed[key] ?? foldedByDefault);
        details.addEventListener('toggle', () => {
            ui.collapsed[key] = !details.open;
            saveUi();
        });
        const summary = el('summary');
        summary.append(el('span', '', title), el('span', 'group-count', String(rows.length)));
        if (button) summary.append(button);
        details.append(summary, ...rows);
        return details;
    }

    function threadRow(repo, t) {
        const row = el('div', 'row thread');
        const where = el('button', 'link-button thread-path', t.wholeFile ? t.path : `${t.path}:${t.line ?? '?'}`);
        where.title = t.wholeFile ? `Open ${repo}/${t.path} (comment on the whole file)`
            : `Open ${repo}/${t.path} at line ${t.line ?? '?'} (PR line; the local file may differ)`;
        where.addEventListener('click', () => vscode.postMessage({ type: 'openFile', repo, path: t.path, line: t.line }));
        const head = el('div', 'tags');
        head.append(where);
        if (t.outdated) {
            const outdated = el('span', 'pill waiting', 'Outdated');
            outdated.title = 'The code this thread points at changed since the comment';
            head.append(outdated);
        }
        if (!t.resolved) {
            const resolve = el('button', 'secondary resolve-button', 'Mark as Resolved');
            resolve.title = 'Resolve this conversation on GitHub';
            resolve.addEventListener('click', () => {
                resolve.disabled = true;
                resolve.textContent = 'Resolving…';
                vscode.postMessage({ type: 'resolveThread', id: t.id });
            });
            head.append(resolve);
        }
        row.append(head);
        for (const c of t.comments) {
            const comment = el('div', 'thread-comment');
            const meta = el('div', 'tags');
            const when = link(ago(new Date(c.created)), c.url, 'task-link');
            when.title = `${new Date(c.created).toLocaleString()} · open on GitHub`;
            meta.append(el('span', 'author', c.author), when);
            comment.append(meta, renderMarkdown(c.body, 'thread-body', { path: t.path, original: commentedLines(t), images: c.images }));
            row.append(comment);
        }
        return row;
    }

    const RUNBOT_STATES = {
        ok: { label: 'Runbot ok', cls: 'approved' },
        ko: { label: 'Runbot ko', cls: 'failed' },
        warn: { label: 'Runbot warn', cls: 'changes' },
        killed: { label: 'Killed', cls: 'failed' },
        skipped: { label: 'Skipped', cls: 'waiting' },
        running: { label: 'Running', cls: 'waiting' },
    };
    const FAILED_BUILDS = ['ko', 'warn', 'killed'];

    function fixRunbotButton(label, cls, title, buildId) {
        const button = el('button', cls, label);
        button.title = title;
        button.addEventListener('click', () => vscode.postMessage({ type: 'fixRunbot', buildId }));
        return button;
    }

    /** Last runbot batch of the branch: its state, the failing builds, and the Claude buttons. */
    function runbotRow(data, withActions = true) {
        const row = el('div', 'row repo runbot');
        row.append(el('span', 'repo-name', 'runbot'));
        const main = el('div', 'row-main');
        const { runbot } = data;
        if (!runbot) {
            main.append(el('span', data.runbotError ? 'overdue' : 'muted', data.runbotError || 'No bundle on runbot yet (push the branch)'));
            row.append(main);
            return row;
        }
        const batch = runbot.batch;
        if (!batch) {
            main.append(link(`Bundle ${runbot.bundle.id}: no batch yet`, runbot.bundle.url, 'row-title'));
            row.append(main);
            return row;
        }
        const builds = runbot.builds;
        const failing = builds.filter((b) => FAILED_BUILDS.includes(b.state));
        const running = builds.filter((b) => b.state === 'running');
        const title = link(`Batch ${batch.id} · ${failing.length ? `${failing.length} failing` : running.length ? `${running.length} running` : 'all green'} of ${builds.length} builds`,
            batch.url, 'row-title');
        title.title = `Open the batch on runbot (bundle ${runbot.bundle.name})`;
        const when = link(ago(new Date(batch.created)), runbot.bundle.url, 'task-link');
        when.title = `Batch created ${new Date(batch.created).toLocaleString()} · open the bundle`;
        const head = el('div', 'tags');
        head.append(title, when);
        main.append(head);

        const sub = el('div', 'tags');
        if (batch.stale.length) {
            const stale = el('span', 'muted', 'older commit');
            stale.title = `The batch ran on other commits than your local HEAD in ${batch.stale.join(', ')}`;
            sub.append(stale);
        }
        for (const b of failing) {
            const chip = el('span', `pr-chip build ${b.state}`);
            const name = link(b.trigger, b.url);
            name.title = [`Build ${b.id}: ${b.state}`, ...b.children.map((c) => `✗ ${c.name} (${c.result})`)].join('\n');
            chip.append(name);
            if (b.children.length) chip.append(el('span', 'muted', `${b.children.length} child${b.children.length > 1 ? 'ren' : ''}`));
            if (failing.length > 1) {
                chip.append(fixRunbotButton('Claude', 'link-button', `Opens a Claude Code tab to analyze and fix only build ${b.id}`, b.id));
            }
            sub.append(chip);
        }
        if (running.length) {
            const pending = el('span', 'muted', `${running.length} running`);
            pending.title = running.map((b) => b.trigger).join('\n');
            sub.append(pending);
        }
        if (data.runbotError) {
            const warn = el('span', 'overdue', 'refresh failed');
            warn.title = data.runbotError;
            sub.append(warn);
        }
        if (sub.childNodes.length) main.append(sub);

        const actions = el('span', 'runbot-actions');
        if (failing.length && withActions) {
            actions.append(fixRunbotButton('Fix Errors', 'primary', 'Opens a Claude Code tab with a prompt to analyze the failing builds through the runbot API, tell apart known errors, and fix what your change breaks (nothing committed)'));
        }
        const status = batch.state === 'done' || failing.length
            ? (failing.length ? (failing.some((b) => b.state !== 'warn') ? 'ko' : 'warn') : batch.result)
            : 'running';
        const info = RUNBOT_STATES[status] || { label: status, cls: '' };
        const pill = el('span', `pill ${info.cls}`, info.label);
        pill.title = `Batch ${batch.state}, result ${batch.result}`;
        row.append(main, actions, pill);
        return row;
    }

    function renderGit(body, data, card) {
        const tasks = data.repos.filter((r) => r.kind === 'task');
        const prs = prIndex(data);
        const busy = Boolean(card.running);
        const toolbar = el('div', 'git-toolbar');
        const heading = el('div', 'git-heading');
        const branch = el('code', 'git-branch', data.branch || (tasks.length ? 'Task branches differ' : 'No task branch'));
        if (!data.branch && tasks.length) branch.classList.add('overdue');
        const base = tasks[0]?.base;
        if (base) branch.title = `Based on origin/${base}`;
        heading.append(branch);
        if (data.taskIds.length) {
            const links = el('div', 'tags');
            links.append(...taskLinks(data.taskIds, data.odooUrl));
            heading.append(links);
        }

        const dirty = tasks.filter((r) => r.dirty && !r.rebasing);
        const unpushed = tasks.filter((r) => r.remote?.state !== 'equal');
        const notPushed = tasks.filter((r) => ['differs', 'missing'].includes(r.remote?.state));
        const rebasing = tasks.some((r) => r.rebasing);
        // behind is null when the base is unknown: don't claim it is up to date then.
        const upToDate = tasks.length > 0 && tasks.every((r) => r.behind === 0 && !r.rebasing);
        const label = (action) => ACTION_LABELS[action][card.running === action ? 1 : 0];
        const actions = el('div', 'git-actions');
        actions.append(
            gitButton('amend', label('amend'), !busy && dirty.length > 0,
                dirty.length ? `git add -u + commit --amend in ${dirty.map((r) => r.repo).join(', ')}` : 'No tracked changes to amend',
                dirty.length > 0),
            gitButton('rebase', 'Rebase', !busy && tasks.length > 0 && !upToDate,
                upToDate ? `Already up to date with origin/${base}`
                    : `Opens a Claude Code tab with a prompt to rebase onto origin/${base || '<version>'}, resolve conflicts and check what upstream changes break`,
                true),
            gitButton('push', label('push'), !busy && !rebasing && unpushed.length > 0,
                unpushed.length ? `Force-push (overwrites the dev branch) ${unpushed.map((r) => r.repo).join(', ')}` : 'Dev branches look up to date',
                notPushed.length > 0),
        );
        toolbar.append(heading, actions);
        body.append(toolbar);
        if (data.branch && card.summary?.branch === data.branch) {
            body.append(summaryBlock(card.summary));
        }
        body.append( ...data.repos.flatMap((r) => [repoRow(r, data, prs), ...repoThreads(r, data, prs)]));
        if (data.branch) {
            body.append(runbotRow(data));
        }
        if (data.threadsError) {
            body.append(el('p', 'hint overdue', `Review comments: ${data.threadsError}`));
        }
        if (data.prError) {
            body.append(el('p', 'hint overdue', `PRs: ${data.prError}`));
        } else if (data.prs === null) {
            const hint = el('p', 'hint muted', 'Sign in to GitHub to see PRs and CI. ');
            const signIn = el('button', 'link-button', 'Sign in');
            signIn.addEventListener('click', () => vscode.postMessage({ type: 'githubSignIn' }));
            hint.append(signIn);
            body.append(hint);
        }

        if (card.lastAction) {
            const footer = el('div', 'card-footer');
            const { action, result, at } = card.lastAction;
            footer.append(el('span', result === 'ok' || result === 'nothing' ? 'muted' : 'overdue', `${action}: ${result} · ${ago(at)}`));
            const show = el('button', 'link-button', 'Show output');
            show.addEventListener('click', () => vscode.postMessage({ type: 'showGitOutput' }));
            footer.append(show);
            body.append(footer);
        }
    }

    // -------------------------------------------------------------- task review

    const PR_STATES = { open: ['Open', 'approved'], merged: ['Merged', 'done'], closed: ['Closed', 'canceled'] };
    const SEVERITY_CLS = { bug: 'failed', issue: 'changes', question: 'waiting', nit: '' };
    const THREAD_STATUS = {
        addressed: ['addressed', 'approved', 'Claude finds the point fixed, or settled by the reply'],
        answered: ['answered', 'waiting', 'Someone replied: read the answer'],
        open: ['still open', 'changes', 'Not fixed, nothing new to read'],
    };

    function taskReviewPicker(data) {
        const form = el('form', 'task-picker');
        const input = el('input');
        input.type = 'text';
        input.placeholder = 'Task id, odoo.com link or GitHub PR link';
        input.setAttribute('aria-label', 'Task to review');
        const load = el('button', 'secondary', 'Load');
        load.type = 'submit';
        form.append(input, load);
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            if (input.value.trim()) vscode.postMessage({ type: 'openTaskReview', query: input.value.trim() });
        });
        const box = el('div', 'task-picker-box');
        box.append(form);
        if (data.recent.length) {
            const chips = el('div', 'tags');
            for (const r of data.recent) {
                const current = r.id === data.taskId;
                const chip = el('span', `branch-chip recent-task${current ? ' current' : ''}`);
                const name = el(current ? 'span' : 'button', 'link-button', r.name.length > 40 ? `${r.name.slice(0, 39)}…` : r.name);
                name.title = `${typeof r.id === 'string' ? 'PR' : 'Task'} ${r.id}: ${r.name}`;
                if (!current) name.addEventListener('click', () => vscode.postMessage({ type: 'openTaskReview', query: String(r.id) }));
                const close = el('button', 'link-button', '×');
                close.title = 'Remove from the list (and forget which findings were drafted)';
                close.addEventListener('click', () => vscode.postMessage({ type: 'closeTaskReview', taskId: r.id }));
                chip.append(name, close);
                chips.append(chip);
            }
            const clear = el('button', 'link-button', 'Clear all');
            clear.title = 'Remove every task from the list (and forget which findings were drafted)';
            clear.addEventListener('click', () => vscode.postMessage({ type: 'closeAllTaskReviews' }));
            chips.append(clear);
            box.append(chips);
        }
        return box;
    }

    /** Tasks of the pipe a PR without a task may belong to; Open loads the task in the card. */
    function taskSearchResults(search) {
        const box = el('div', 'group task-search');
        if (search.error) {
            const error = el('div', 'error');
            error.append(el('p', '', `Task search failed: ${search.error}`));
            return error;
        }
        for (const m of search.matches) {
            const row = el('div', 'row task-match');
            const main = el('div', 'row-main');
            const title = link(m.name, m.url, 'row-title');
            title.title = `Open task #${m.id} on Odoo`;
            const sub = el('div', 'tags');
            sub.append(el('span', 'muted', `#${m.id}`));
            if (m.confidence) sub.append(el('span', `pill ${{ high: 'approved', medium: 'changes' }[m.confidence] || ''}`, m.confidence));
            if (m.stage) sub.append(el('span', 'pill', m.stage));
            if (m.assignees.length) sub.append(el('span', 'author', m.assignees.join(', ')));
            main.append(title, sub);
            if (m.reason) main.append(el('div', 'muted', m.reason));
            const open = el('button', 'secondary review-button', 'Open');
            open.title = `Review task #${m.id} here instead: all its PRs, against the task`;
            open.addEventListener('click', () => vscode.postMessage({ type: 'openTaskReview', query: String(m.id) }));
            row.append(main, open);
            box.append(row);
        }
        if (search.note) box.append(el('p', 'hint muted', search.note));
        return box;
    }

    function taskPrRow(pr) {
        const row = el('div', 'row repo');
        row.append(el('span', 'repo-name', pr.repo.replace(/^odoo\//, '')));
        const main = el('div', 'row-main');
        const title = link(`#${pr.number} ${pr.title}`, pr.url, 'row-title');
        title.title = `${pr.repo}#${pr.number}: ${pr.branch} into ${pr.base}`;
        main.append(title);
        const sub = el('div', 'tags');
        sub.append(el('span', 'author', pr.author));
        const diff = link('', `${pr.url}/files`, 'diffstat');
        diff.append(`${pr.files} file${pr.files === 1 ? '' : 's'} `, el('span', 'ins', `+${pr.additions}`), ' ', el('span', 'del', `−${pr.deletions}`));
        diff.title = 'Open the diff on GitHub';
        sub.append(diff);
        if (pr.state === 'open' && pr.review && REVIEW_MARKS[pr.review]) {
            const [mark, cls, text] = REVIEW_MARKS[pr.review];
            const review = el('span', `review ${cls}`, `${mark} ${text}`);
            sub.append(review);
        }
        if (pr.pending) {
            const pending = link(`my draft review: ${pr.pending.comments} comment${pr.pending.comments === 1 ? '' : 's'}`, `${pr.url}/files`, 'pending-review');
            pending.title = 'Your pending review on this PR: only you see it until you submit it (Finish your review)';
            sub.append(pending);
        }
        main.append(sub);
        const [label, cls] = pr.draft && pr.state === 'open' ? ['Draft', 'waiting'] : PR_STATES[pr.state];
        row.append(main, el('span'), el('span', `pill ${cls}`, label));
        return row;
    }

    function findingRow(f, selected, pr, drafting) {
        const row = el('label', `row finding${f.posted ? ' posted' : ''}`);
        const box = el('input');
        box.type = 'checkbox';
        box.checked = f.posted || selected;
        box.disabled = f.posted;
        box.addEventListener('change', () => {
            ui.unselected = { ...ui.unselected, [f.key]: !box.checked };
            saveUi();
            render();
        });
        const main = el('div', 'row-main');
        const head = el('div', 'tags');
        head.append(el('span', `pill ${SEVERITY_CLS[f.severity]}`, f.severity));
        const where = !f.path ? 'whole PR'
            : f.line ? `${f.path}:${f.startLine && f.startLine !== f.line ? `${f.startLine}-` : ''}${f.line}${f.side === 'LEFT' ? ' (old)' : ''}` : f.path;
        head.append(el('code', 'finding-path', where));
        if (f.excerpt && !f.excerpt.inDiff) {
            const outside = el('span', 'overdue', 'outside the diff');
            outside.title = 'GitHub only anchors comments on lines of the diff: this one goes to the review body';
            head.append(outside);
        }
        if (f.posted) head.append(el('span', 'muted', 'drafted'));
        const folded = isFolded(f.key);
        if (!f.posted && pr?.state === 'open') head.append(postButton(f.key, drafting));
        head.append(askClaudeButton(f.key), copyButton(f.body), foldButton(f.key));
        main.append(head);
        if (folded) {
            main.append(commentPreview(f.body));
        } else {
            if (f.excerpt) main.append(renderExcerpt(f.excerpt.rows, f.path));
            main.append(renderMarkdown(f.body, 'thread-body', { path: f.path, original: targetedLines(f.excerpt?.rows) }));
        }
        row.append(box, main);
        return row;
    }

    const PENDING_ACTION_CLS = { keep: '', update: 'waiting', delete: 'failed' };

    /** The draft an entry targets, by node id or database id (as Claude may give either). */
    function draftOf(pr, p) {
        return p.commentId ? (pr?.pending?.drafts || []).find((d) => d.id === p.commentId || String(d.databaseId) === p.commentId) || null : null;
    }

    /**
     * Whether an entry still targets something in my pending review on GitHub: the review body
     * while a pending review exists, or a draft still in it. Drafts I submitted or deleted since
     * the review drop out; those Create draft review deleted stay, flagged as such.
     */
    function pendingLive(pr, p) {
        if (!pr?.pending) return false;
        return !p.commentId || Boolean(draftOf(pr, p)) || (p.posted && p.action === 'delete');
    }

    function draftWhere(d) {
        return `${d.path}:${d.startLine && d.startLine !== d.line ? `${d.startLine}-` : ''}${d.line ?? '?'}${d.reply ? ' (reply)' : ''}`;
    }

    /** Claude's verdict on one of my existing drafts (or the review body): keep, update or delete. */
    function pendingRow(p, pr, selected) {
        const draft = draftOf(pr, p);
        const actionable = p.action !== 'keep';
        const row = el('label', `row finding${p.posted || !actionable ? ' posted' : ''}`);
        const box = el('input');
        box.type = 'checkbox';
        box.checked = actionable && (p.posted || selected);
        box.disabled = !actionable || p.posted;
        box.addEventListener('change', () => {
            ui.unselected = { ...ui.unselected, [p.key]: !box.checked };
            saveUi();
            render();
        });
        const main = el('div', 'row-main');
        const head = el('div', 'tags');
        if (p.commentId) {
            head.append(el('span', `pill ${PENDING_ACTION_CLS[p.action]}`, p.action));
            head.append(el('code', 'finding-path', draft ? draftWhere(draft) : p.commentId));
        } else {
            // Not a comment: the text of the "Finish your review" box, which GitHub does not count.
            const body = el('span', 'pill review-body', 'review body');
            body.title = 'The body of your pending review (the "Finish your review" box on GitHub), not a line comment';
            head.append(body);
            if (p.action !== 'keep') head.append(el('span', `pill ${PENDING_ACTION_CLS[p.action]}`, p.action));
        }
        if (p.duplicateOf) {
            const dup = draftOf(pr, { commentId: p.duplicateOf });
            head.append(el('span', 'muted', `duplicate of ${dup ? draftWhere(dup) : p.duplicateOf}`));
        }
        if (p.posted) head.append(el('span', 'muted', p.action === 'delete' ? 'deleted' : 'updated'));
        const folded = isFolded(p.key);
        const current = p.commentId ? draft?.body : pr?.pending?.body;
        head.append(askClaudeButton(p.key), copyButton(p.action === 'update' ? p.body : current), foldButton(p.key));
        main.append(head);
        if (p.note) {
            const note = el('div', 'claude-note');
            note.append(el('span', 'claude-note-label', 'Claude'), renderInlineMarkdown(p.note, el('span')));
            main.append(note);
        }
        if (current && !(p.posted && p.action === 'update')) {
            const old = el('div', 'thread-comment');
            if (p.action === 'update') old.append(el('div', 'muted', 'Now:'));
            old.append(folded ? commentPreview(current) : renderMarkdown(current, 'thread-body', { path: draft?.path }));
            main.append(old);
        }
        if (p.action === 'update') {
            const next = el('div', `thread-comment draft-reply${p.posted ? ' posted' : ''}`);
            next.append(el('div', 'muted', p.posted ? 'Updated to:' : 'Becomes:'));
            next.append(folded ? commentPreview(p.body) : renderMarkdown(p.body, 'thread-body', { path: draft?.path }));
            main.append(next);
        }
        row.append(box, main);
        return row;
    }

    /** Per PR, Claude's verdicts on my pending review, plus the drafts it said nothing about. */
    function pendingGroups(data, review, selectedOf) {
        const groups = new Map();
        for (const p of review.pending || []) {
            const key = `${p.repo}#${p.number}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(p);
        }
        return [...groups.entries()].flatMap(([key, all]) => {
            const pr = data.prs.find((x) => `${x.repo}#${x.number}` === key);
            // Reloaded from GitHub: what I submitted or deleted there since the review is gone.
            const entries = all.filter((p) => pendingLive(pr, p));
            if (!entries.length) return [];
            const order = { delete: 0, update: 1, keep: 2 };
            // The review body first, then the drafts by action.
            entries.sort((a, b) => Boolean(a.commentId) - Boolean(b.commentId) || order[a.action] - order[b.action]);
            const counted = new Set(entries.map((p) => draftOf(pr, p)?.id).filter(Boolean));
            const unchecked = (pr?.pending?.drafts || []).filter((d) => !counted.has(d.id)).length;
            const changes = entries.filter((p) => p.action !== 'keep').length;
            const rows = entries.map((p) => pendingRow(p, pr, selectedOf(p)));
            // Drafts Claude said nothing about (added after the review, say) are left as they are.
            const gone = all.length - entries.length;
            const extra = `${unchecked ? `, ${unchecked} not checked` : ''}${gone ? `, ${gone} submitted or deleted since` : ''}`;
            return threadGroup(`pending:${key}`, false, 'threads findings',
                `${key.replace(/^odoo\//, '')}: my pending drafts (${changes} change${changes === 1 ? '' : 's'}${extra})`, rows);
        });
    }

    // --------------------------------------------------- folding (Task Review)

    function isFolded(key) {
        return ui.folded[key] ?? ui.foldAll;
    }

    /** ▾/▸ toggle showing a comment whole or as its first line. Safe inside a <label> or <summary>. */
    function foldButton(key) {
        const folded = isFolded(key);
        const button = el('button', 'link-button fold-button', folded ? '▸' : '▾');
        button.title = folded ? 'Show the whole comment' : 'Fold to the first line';
        button.setAttribute('aria-expanded', String(!folded));
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            ui.folded = { ...ui.folded, [key]: !folded };
            saveUi();
            render();
        });
        return button;
    }

    /**
     * Adds this one finding to my pending review of its PR right away. It is then remembered as
     * drafted, so Create draft review does not post it again. Safe inside a <label>.
     */
    function postButton(key, drafting) {
        const button = el('button', 'link-button post-finding', 'Post');
        button.title = 'Adds this comment to your pending review of the PR on GitHub (created if needed). Nothing is submitted.';
        button.disabled = drafting;
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            vscode.postMessage({ type: 'postFinding', key });
        });
        return button;
    }

    /** Opens a Claude Code tab about one comment, to question or contest it. Safe inside a <label>. */
    function askClaudeButton(key) {
        const button = el('button', 'link-button ask-claude', 'Ask Claude');
        button.title = 'Opens a Claude Code tab with this comment, its code and the task spec; type your question or objection at the end';
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            vscode.postMessage({ type: 'askClaudeComment', key });
        });
        return button;
    }

    // Codicon paths (copy, check), inline: the webview loads no icon font.
    const ICONS = {
        copy: 'M4 4l1-1h5.414L14 6.586V14l-1 1H5l-1-1V4zm9 3l-3-3H5v10h8V7zM3 1L2 2v10l1 1V2h6.414l-1-1H3z',
        check: 'M14.431 3.323l-8.47 10-.79-.036-3.35-4.77.818-.574 2.978 4.24 8.051-9.506.763.646z',
    };

    function icon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('d', ICONS[name]);
        svg.append(path);
        return svg;
    }

    /** Copies a comment as its raw markdown, to paste it on GitHub by hand. Safe inside a <label>. */
    function copyButton(text) {
        const button = el('button', 'link-button copy-button');
        button.title = 'Copy the comment as markdown';
        button.setAttribute('aria-label', button.title);
        button.append(icon('copy'));
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            vscode.postMessage({ type: 'copyText', text: String(text || '') });
            button.replaceChildren(icon('check'));
            button.title = 'Copied';
            setTimeout(() => {
                button.replaceChildren(icon('copy'));
                button.title = 'Copy the comment as markdown';
            }, 1500);
        });
        return button;
    }

    /** The first line of a comment, its markdown kept inline. */
    function commentPreview(text, author) {
        const first = String(text || '').split('\n').map((l) => l.trim()).find((l) => l && !/^(`{3,}|~{3,})/.test(l)) || '';
        const preview = el('div', 'comment-preview');
        if (author) preview.append(el('span', 'author', author));
        renderInlineMarkdown(first.replace(/^(#{1,6}|>|[-*+]|\d+[.)])\s+/, ''), preview.appendChild(el('span')));
        return preview;
    }

    /** The targeted lines of an excerpt: what a ```suggestion replaces. */
    function targetedLines(rows) {
        const lines = (rows || []).filter((r) => r.target).map((r) => r.text);
        return lines.length ? lines : null;
    }

    function foldAllButtons() {
        const bar = el('div', 'fold-all');
        for (const [label, value, title] of [['Fold all', true, 'Show every comment as its first line'], ['Unfold all', false, 'Show every comment whole']]) {
            const button = el('button', 'secondary', label);
            button.title = title;
            button.addEventListener('click', () => {
                ui.foldAll = value;
                ui.folded = {};
                saveUi();
                render();
            });
            bar.append(button);
        }
        return bar;
    }

    /** Ticked for resolving: what I said so, else what Claude found addressed. Only my own threads. */
    function resolveTicked(t, verdict) {
        return t.mine && (ui.resolve?.[t.id] ?? verdict?.status === 'addressed');
    }

    function replyTicked(verdict) {
        return Boolean(verdict?.key) && !verdict.posted && !ui.unselected?.[verdict.key];
    }

    function checkLabel(text, checked, disabled, onChange) {
        const label = el('label', 'thread-check');
        const box = el('input');
        box.type = 'checkbox';
        box.checked = checked;
        box.disabled = disabled;
        box.addEventListener('change', () => onChange(box.checked));
        label.append(box, document.createTextNode(text));
        return label;
    }

    function earlierThreadRow(t, verdict, review) {
        const row = el('div', 'row thread');
        const head = el('div', 'tags');
        const where = link(t.wholeFile ? t.path : `${t.path}:${t.line ?? '?'}`, t.comments[0].url, 'thread-path');
        where.title = 'Open the conversation on GitHub';
        head.append(where);
        if (t.outdated) {
            const outdated = el('span', 'pill waiting', 'Outdated');
            outdated.title = 'The code this thread points at changed since the comment';
            head.append(outdated);
        }
        const [label, cls, hint] = verdict ? THREAD_STATUS[verdict.status] : ['not checked', '', 'Review asks Claude where it stands'];
        const status = el('span', `pill ${cls}`, label);
        status.title = hint;
        head.append(status);
        const last = t.comments[t.comments.length - 1];
        if (verdict && new Date(last.created).getTime() > review.at) {
            const fresh = el('span', 'overdue', 'new reply since the review');
            fresh.title = `${last.author} replied after Claude's review: run Review again to check it`;
            head.append(fresh);
        }
        if (t.mine) {
            head.append(checkLabel('Resolve', resolveTicked(t, verdict), false, (checked) => {
                ui.resolve = { ...ui.resolve, [t.id]: checked };
                saveUi();
                render();
            }));
        }
        const folded = isFolded(t.id);
        head.append(foldButton(t.id));
        row.append(head);
        if (!folded && t.excerpt) {
            row.append(renderExcerpt(t.excerpt, t.path));
        }
        if (verdict?.note) {
            const note = el('div', 'claude-note');
            note.append(el('span', 'claude-note-label', 'Claude'), renderInlineMarkdown(verdict.note, el('span')));
            row.append(note);
        }
        for (const c of t.comments) {
            const comment = el('div', 'thread-comment');
            if (folded) {
                comment.append(commentPreview(c.body, c.author));
                row.append(comment);
                continue;
            }
            const meta = el('div', 'tags');
            const when = link(ago(new Date(c.created)), c.url, 'task-link');
            when.title = `${new Date(c.created).toLocaleString()} · open on GitHub`;
            meta.append(el('span', 'author', c.author), when);
            comment.append(meta, renderMarkdown(c.body, 'thread-body', { path: t.path, original: commentedLines(t), images: c.images }));
            row.append(comment);
        }
        if (verdict?.reply) {
            const reply = el('div', `thread-comment draft-reply${verdict.posted ? ' posted' : ''}`);
            const meta = el('div', 'tags');
            meta.append(checkLabel(verdict.posted ? 'Reply (drafted)' : 'Reply in the draft review', verdict.posted || replyTicked(verdict), verdict.posted, (checked) => {
                ui.unselected = { ...ui.unselected, [verdict.key]: !checked };
                saveUi();
                render();
            }));
            meta.append(copyButton(verdict.reply));
            reply.append(meta, folded ? commentPreview(verdict.reply) : renderMarkdown(verdict.reply, 'thread-body', { path: t.path, original: commentedLines(t) }));
            row.append(reply);
        }
        return row;
    }

    /** My unresolved threads on the open PRs, with Claude's reading of them when the review has one. */
    function earlierThreads(data, review) {
        const verdicts = new Map((review?.threads || []).map((v) => [v.id, v]));
        return data.prs.filter((pr) => pr.threads?.length).map((pr) => {
            const key = `${pr.repo}#${pr.number}`;
            const ticked = pr.threads.filter((t) => resolveTicked(t, verdicts.get(t.id)));
            const resolve = el('button', 'secondary', `Resolve${ticked.length ? ` (${ticked.length})` : ''}`);
            resolve.disabled = !ticked.length;
            resolve.title = 'Marks the ticked conversations as resolved on GitHub, right away (everyone sees it)';
            resolve.addEventListener('click', (event) => {
                // Inside <summary>: don't fold.
                event.preventDefault();
                resolve.disabled = true;
                resolve.textContent = 'Resolving…';
                vscode.postMessage({ type: 'resolveTaskThreads', ids: ticked.map((t) => t.id) });
            });
            return threadGroup(`earlier:${key}`, false, 'threads findings', `${key.replace(/^odoo\//, '')}: my earlier comments`,
                pr.threads.map((t) => earlierThreadRow(t, verdicts.get(t.id), review)), resolve);
        });
    }

    /**
     * The PRs Claude lists under `close` (fix already merged, superseded, cancelled task...) or
     * `rebase` (conflict with the target branch): a box each, read before any finding.
     */
    function prBanner(data, entries, cls, titles) {
        const items = (entries || []).filter((c) => {
            const pr = data.prs.find((p) => p.repo === c.repo && p.number === c.number);
            return !pr || pr.state === 'open';
        });
        if (!items.length) return [];
        const banner = el('div', `${cls} pr-banner`);
        banner.append(el('p', 'pr-banner-title', items.length > 1 ? titles.many(items.length) : titles.one));
        for (const c of items) {
            const pr = data.prs.find((p) => p.repo === c.repo && p.number === c.number);
            const line = el('p');
            line.append(link(`${c.repo.replace(/^odoo\//, '')}#${c.number}`, pr?.url || `https://github.com/${c.repo}/pull/${c.number}`));
            if (c.reason) line.append(': ', renderInlineMarkdown(c.reason, el('span')));
            banner.append(line);
        }
        return [banner];
    }

    function closeFirst(data, review) {
        return [
            ...prBanner(data, review.close, 'error', {
                one: 'Check first: Claude thinks this PR should be closed',
                many: (n) => `Check first: Claude thinks ${n} PRs should be closed`,
            }),
            ...prBanner(data, review.rebase, 'rebase-needed', review.verdict === 'rebase'
                ? { one: 'Rebase needed: nothing else to change', many: (n) => `Rebase needed on ${n} PRs: nothing else to change` }
                : { one: 'Rebase needed', many: (n) => `Rebase needed on ${n} PRs` }),
        ];
    }

    function taskFindings(data, card) {
        const review = data.review;
        const section = el('div', 'task-findings');
        if (review?.findings?.length || review?.pending?.length || data.prs.some((pr) => pr.threads?.length)) {
            section.append(foldAllButtons());
        }
        if (!review) {
            section.append(el('p', 'hint muted', 'No review yet. Review asks Claude for findings, listed here; you pick which become draft comments.'));
            section.append(...earlierThreads(data, null));
            return section;
        }
        if (review.error) {
            section.append(el('p', 'hint overdue', review.error));
            section.append(...earlierThreads(data, null));
            return section;
        }
        section.append(...closeFirst(data, review));
        const box = el('div', 'git-summary');
        for (const [label, text] of [['Verdict', review.verdict], ['Summary', review.summary]]) {
            if (!text) continue;
            const line = el('p', 'summary-line');
            line.append(el('span', 'summary-label', label), renderInlineMarkdown(text, el('span')));
            box.append(line);
        }
        const footer = el('div', 'summary-footer muted');
        const when = el('span', '', `Review by Claude · ${ago(review.at)}`);
        when.title = `${new Date(review.at).toLocaleString()} · ${data.findingsFile}`;
        footer.append(when);
        box.append(footer);
        section.append(box);
        section.append(...earlierThreads(data, review));

        const selectedOf = (f) => !f.posted && !ui.unselected?.[f.key];
        section.append(...pendingGroups(data, review, selectedOf));
        const groups = new Map();
        // Drafted findings leave once their pending review is submitted (or deleted): they are
        // ordinary comments on GitHub then, listed with my earlier threads while unresolved.
        const findings = review.findings.filter((f) => {
            const pr = data.prs.find((x) => x.repo === f.repo && x.number === f.number);
            return !f.posted || Boolean(pr?.pending);
        });
        for (const f of findings) {
            const key = `${f.repo}#${f.number}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(f);
        }
        for (const [key, findings] of groups) {
            const pr = data.prs.find((p) => `${p.repo}#${p.number}` === key);
            const details = el('details', 'group threads findings');
            details.open = !(ui.collapsed[`findings:${key}`] ?? false);
            details.addEventListener('toggle', () => {
                ui.collapsed[`findings:${key}`] = !details.open;
                saveUi();
            });
            const summary = el('summary');
            const name = `${key.replace(/^odoo\//, '')}: Claude's findings${pr ? '' : ' (not a PR of the task)'}`;
            summary.append(el('span', '', name), el('span', 'group-count', String(findings.length)));
            const reviewed = review.prs.find((p) => `${p.repo}#${p.number}` === key)?.head;
            if (pr && reviewed && !pr.headSha.startsWith(reviewed) && !reviewed.startsWith(pr.headSha)) {
                const moved = el('span', 'overdue', 'PR updated since the review');
                moved.title = `Reviewed ${reviewed.slice(0, 10)}, the PR is now at ${pr.headSha.slice(0, 10)}: line comments may land on the wrong lines or be refused`;
                summary.append(moved);
            }
            details.append(summary, ...findings.map((f) => findingRow(f, selectedOf(f), pr, card.drafting)));
            section.append(details);
        }
        if (!findings.length) {
            const text = review.findings.length ? 'All findings were submitted.'
                : data.prs.some((pr) => pr.pending) && review.pending?.length ? 'No new finding beyond your pending drafts.' : 'Claude found nothing to comment.';
            section.append(el('p', 'hint muted', text));
        }
        const openThreads = new Set(data.prs.flatMap((pr) => (pr.threads || []).map((t) => t.id)));
        const pendingTicked = (review.pending || []).filter((p) => {
            if (p.action === 'keep' || !selectedOf(p)) return false;
            const pr = data.prs.find((x) => x.repo === p.repo && x.number === p.number);
            return pendingLive(pr, p);
        });
        const selected = [
            ...pendingTicked,
            ...review.findings.filter(selectedOf),
            ...review.threads.filter((v) => openThreads.has(v.id) && replyTicked(v)),
        ];
        const actions = el('div', 'card-footer task-review-actions');
        const draft = el('button', selected.length && !card.drafting ? 'primary' : 'secondary',
            card.drafting ? 'Creating drafts…' : `Create draft review${selected.length ? ` (${selected.length})` : ''}`);
        draft.disabled = !selected.length || card.drafting;
        draft.title = 'Applies the ticked changes to your existing drafts (update, delete), then adds the ticked findings and replies to your pending review of each PR. Nothing is submitted: read, edit and submit them on GitHub (Finish your review).';
        draft.addEventListener('click', () => vscode.postMessage({ type: 'draftTaskReview', keys: selected.map((f) => f.key) }));
        actions.append(draft);
        section.append(actions);
        return section;
    }

    function renderTaskReview(body, data, card) {
        body.append(taskReviewPicker(data));
        if (!data.taskId) {
            body.append(el('p', 'empty', 'Pick a task to review: its PRs across repos, its runbot, and a review by Claude against the task.'));
            return;
        }
        const task = data.task;
        if (!task) {
            if (!card.error) body.append(el('p', 'empty', `Loading ${typeof data.taskId === 'string' ? 'PR' : 'task'} ${data.taskId}…`));
            return;
        }
        const toolbar = el('div', 'git-toolbar');
        const heading = el('div', 'git-heading');
        const name = link(task.name, task.url, 'row-title task-review-title');
        name.title = task.isPr ? `Open ${task.id} on GitHub` : `Open task #${task.id} on Odoo`;
        heading.append(name);
        const meta = el('div', 'tags');
        meta.append(el('span', 'muted', task.isPr ? task.id : `#${task.id}`));
        if (task.isPr && task.sentry) {
            const sentry = link(`Sentry ${task.sentry.id}`, task.sentry.url, 'pill');
            sentry.title = 'Open the Sentry issue named in the PR description or its commits';
            meta.append(sentry);
        } else if (task.isPr) {
            meta.append(el('span', 'pill', 'No task'));
        }
        if (task.stage) meta.append(el('span', task.cancelled ? 'pill canceled' : 'pill', task.stage));
        if (task.assignees.length) meta.append(el('span', 'author', task.assignees.join(', ')));
        heading.append(meta);
        const open = data.prs.filter((p) => p.state === 'open');
        const reviewable = open.length && !task.cancelled;
        const reviewButton = el('button', reviewable ? 'primary' : 'secondary', 'Review');
        reviewButton.disabled = !reviewable;
        reviewButton.title = task.cancelled
            ? 'Task cancelled: close its PRs instead'
            : open.length
                ? `Opens a Claude Code tab with a prompt to review the ${open.length} open PR(s) together against the task; it writes findings here, posts nothing`
                : 'No open PR';
        reviewButton.addEventListener('click', () => vscode.postMessage({ type: 'reviewTask' }));
        const actions = el('div', 'git-actions');
        const search = card.search?.key === task.id ? card.search : null;
        if (task.isPr) {
            const searchButton = el('button', 'secondary', search?.loading ? 'Searching…' : 'Search for task');
            searchButton.disabled = Boolean(search?.loading);
            searchButton.title = 'Look in the pipe (workDashboard.tasks.projectIds) for the open task this PR may implement, '
                + 'from its title, branch and description: ranked by shared words, then picked by Claude';
            searchButton.addEventListener('click', () => vscode.postMessage({ type: 'searchTaskForPr' }));
            actions.append(searchButton);
        }
        actions.append(reviewButton);
        toolbar.append(heading, actions);
        body.append(toolbar);
        if (task.isPr && search && !search.loading) {
            body.append(taskSearchResults(search));
        }

        if (task.cancelled && open.length) {
            const banner = el('div', 'error');
            const line = el('p', '', 'Task cancelled: close its open PRs instead of reviewing them: ');
            open.forEach((p, i) => line.append(...(i ? [', '] : []), link(`${p.repo}#${p.number}`, p.url)));
            banner.append(line);
            body.append(banner);
        }

        if (task.description) {
            const details = el('details', 'group threads description');
            details.open = !(ui.collapsed[`description:${task.id}`] ?? true);
            details.addEventListener('toggle', () => {
                ui.collapsed[`description:${task.id}`] = !details.open;
                saveUi();
            });
            const summary = el('summary');
            summary.append(el('span', '', task.isPr ? 'PR description' : 'Task description'));
            details.append(summary, el('div', 'thread-body task-description', task.description));
            body.append(details);
        }
        if (!data.prs.length) {
            body.append(el('p', 'hint muted', `No PR mentions task ${task.id}.`));
        }
        body.append(...data.prs.map(taskPrRow));
        if (data.branch) {
            body.append(runbotRow(data, false));
        }
        body.append(taskFindings(data, card));
    }

    // -------------------------------------------------------------------- cards

    const CARDS = {
        git: { count: () => '', render: renderGit },
        taskReview: { count: (data) => (data.prs ? data.prs.filter((p) => p.state === 'open').length : ''), render: renderTaskReview },
        tasks: { count: (data) => data.filter((task) => !task.backlog).length, render: renderTasks },
        reviews: { count: (data) => data.direct.total, render: renderReviews },
        runbotErrors: { count: (data) => data.mine.length, render: renderRunbotErrors },
    };
    // Cards showing my branches (switch chips): redrawn when the branches or a running git action change.
    const GIT_DEPENDENT = ['tasks', 'runbotErrors'];
    // The task names of the runbot error rows come from the tasks card.
    const TASKS_DEPENDENT = ['runbotErrors'];

    function renderMeta(section, card) {
        const meta = section.querySelector('.meta');
        if (card.loading) {
            meta.textContent = 'Refreshing…';
        } else if (card.fetchedAt) {
            const when = ago(card.fetchedAt);
            meta.textContent = when === 'just now' ? 'Updated just now' : `Updated ${when} ago`;
            meta.title = new Date(card.fetchedAt).toLocaleString();
        } else {
            meta.textContent = '';
        }
    }

    function renderCard(name) {
        const section = document.querySelector(`[data-card="${name}"]`);
        const card = state[name];
        const body = section.querySelector('.card-body');
        body.replaceChildren();
        section.classList.toggle('loading', card.loading);
        section.querySelector('[data-action="refresh"]').disabled = card.loading;
        section.querySelector('.count').textContent = card.data ? String(CARDS[name].count(card.data)) : '';
        renderMeta(section, card);

        if (card.error) {
            const box = el('div', 'error');
            box.append(el('p', '', card.error));
            if (card.action) {
                const button = el('button', 'primary', card.actionLabel || 'Fix');
                button.addEventListener('click', () => vscode.postMessage({ type: card.action }));
                box.append(button);
            }
            body.append(box);
        }
        if (card.data) {
            CARDS[name].render(body, card.data, card);
        } else if (card.loading) {
            body.append(el('p', 'empty', 'Loading…'));
        }
    }

    function render() {
        for (const name of Object.keys(CARDS)) {
            if (state[name]) renderCard(name);
        }
    }

    for (const section of document.querySelectorAll('[data-card]')) {
        section.querySelector('[data-action="refresh"]').addEventListener('click', () => {
            vscode.postMessage({ type: 'refresh', card: section.dataset.card });
        });
    }
    // Focusing the panel triggers a git refresh, whose state lands between the
    // mousedown and the mouseup of the very click that focused it: redrawing the
    // card then would replace the pressed button and swallow the click. Hold
    // incoming state while a button is down, and only redraw cards that changed.
    let pointerDown = false;
    let pending = null;
    const rendered = {};

    function applyState(next) {
        state = next;
        for (const name of Object.keys(CARDS)) {
            if (!state[name]) continue;
            const json = JSON.stringify(GIT_DEPENDENT.includes(name)
                ? [state[name], state.git?.data?.branches, state.git?.data?.branch, state.git?.running,
                    TASKS_DEPENDENT.includes(name) ? state.tasks?.data : null]
                : state[name]);
            if (rendered[name] === json) continue;
            rendered[name] = json;
            renderCard(name);
        }
    }

    window.addEventListener('pointerdown', () => { pointerDown = true; }, true);
    const release = () => {
        pointerDown = false;
        if (!pending) return;
        // Let the click (dispatched right after pointerup) reach its button first.
        setTimeout(() => {
            if (pointerDown || !pending) return;
            const next = pending;
            pending = null;
            applyState(next);
        });
    };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', release);

    window.addEventListener('message', (event) => {
        if (event.data.type === 'state') {
            if (pointerDown) pending = event.data.state;
            else applyState(event.data.state);
        }
    });
    setInterval(() => {
        if (!state) return;
        for (const name of Object.keys(CARDS)) {
            renderMeta(document.querySelector(`[data-card="${name}"]`), state[name]);
        }
    }, 30000);
    vscode.postMessage({ type: 'ready' });
})();
