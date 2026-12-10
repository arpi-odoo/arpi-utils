const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { OdooClient, OdooError } = require('./odoo');
const { CardError } = require('./errors');
const { fetchTasks, countTasks } = require('./tasks');
const {
    fetchReviewRequests, fetchMyPullRequests, fetchReviewThreads, resolveReviewThread, commentsPrompt, getSession, ensurePullRequest,
} = require('./github');
const {
    fetchGitStatus, commitChanges, uncommittedChanges, switchBranch, createBranch, addTaskToBranch, pullRequestDrafts, repoOfModule, trigram, runArp, rebasePrompt, expandHome,
} = require('./git');
const { summarizeBranch, cachedSummary } = require('./summary');
const { searchTaskForPrs } = require('./tasksearch');
const { fetchRunbotStatus, runbotPrompt } = require('./runbot');
const {
    fetchMyRunbotErrors, errorBranchName, runbotErrorPrompt, findEasiestErrors, fetchErrorTasks, shortErrorDescription, errorTaskDescription,
} = require('./runboterrors');
const {
    parseReviewKey, isPrKey, readTask, readPrTask, findTaskPrs, findPrKeyPrs, mainBranch, myOpenThreads, findingsPath, readFindings, addFindingExcerpts, createDraftReview, reviewTaskPrompt,
    applyPendingActions, findDraft, askCommentPrompt,
} = require('./taskreview');

const SECRET_API_KEY = 'workDashboard.odooApiKey';

let context = null;

function config() {
    return vscode.workspace.getConfiguration('workDashboard');
}

// ---------------------------------------------------------------------------
// Cards: each one fetches its data; errors meant for the user are CardErrors.
// ---------------------------------------------------------------------------

async function getApiKey() {
    // A key set through the command wins; the environment variable is a fallback
    // shared with the odoo-task-search skill.
    return (await context.secrets.get(SECRET_API_KEY)) || process.env.ODOO_API_TOKEN || null;
}

async function fetchGitCard(cfg, options) {
    // A local refresh (window focus, after an action) keeps the PRs already known.
    const previous = state.git.data;
    const [status, prs] = await Promise.all([
        fetchGitStatus(cfg, options),
        options.fetch === false && previous
            ? { prs: previous.prs, prError: previous.prError }
            : fetchMyPullRequests(cfg).then((list) => ({ prs: list, prError: null }), (e) => ({ prs: previous?.prs ?? null, prError: e.message })),
    ]);
    const local = options.fetch === false && previous;
    const [threads, runbot] = await Promise.all([
        local
            ? { threads: previous.threads, threadsError: previous.threadsError }
            : fetchReviewThreads(currentPrs({ ...status, ...prs }).map(({ pr }) => pr))
                .then((t) => ({ threads: t, threadsError: null }), (e) => ({ threads: previous?.threads ?? null, threadsError: e.message })),
        fetchRunbotCard(status, previous, local),
    ]);
    return { ...status, ...prs, ...threads, ...runbot, odooUrl: cfg.get('odoo.url').replace(/\/+$/, '') };
}

/** Runbot batch of the current branch; a local refresh keeps the known one when the branch did not change. */
async function fetchRunbotCard(status, previous, local) {
    if (!status.branch) {
        return { runbot: null, runbotError: null };
    }
    if (local && previous.branch === status.branch) {
        return { runbot: previous.runbot, runbotError: previous.runbotError };
    }
    const localShas = Object.fromEntries(status.repos.filter((r) => r.kind === 'task').map((r) => [r.repo, r.sha]));
    try {
        return { runbot: await fetchRunbotStatus(status.branch, localShas), runbotError: null };
    } catch (e) {
        return { runbot: previous?.branch === status.branch ? previous.runbot : null, runbotError: e.message };
    }
}

/** The open PR of each repo on a task branch (the most recently updated one), as { repo, pr }. */
function currentPrs(data) {
    return (data.repos || []).filter((r) => r.kind === 'task').flatMap((r) => {
        const pr = (data.prs || []).find((p) => p.repo === r.repo && p.branch === r.branch);
        return pr && pr.state === 'open' ? [{ repo: r, pr }] : [];
    });
}

async function odooClient(cfg) {
    const apiKey = await getApiKey();
    if (!apiKey) {
        throw new CardError('No Odoo API key set.', 'setApiKey', 'Set API key…');
    }
    return new OdooClient({ url: cfg.get('odoo.url'), database: cfg.get('odoo.database'), apiKey });
}

// ---------------------------------------------------------------------------
// Task Review card
// ---------------------------------------------------------------------------

const TASK_REVIEW_KEY = 'workDashboard.taskReview';

/**
 * { current: task id, recent: [{ id, name }], posted: { taskId: [finding keys] } }. An id is an
 * odoo.com task id (number) or, for a PR reviewed without a task, its "owner/repo#123" (string).
 */
function taskReviewMemo() {
    return { current: null, recent: [], posted: {}, ...context.globalState.get(TASK_REVIEW_KEY) };
}

/** Claude's findings on the task, with the code each one targets. */
async function loadFindings(token, taskId, prs) {
    const review = readFindings(context.globalStorageUri.fsPath, taskId, taskReviewMemo().posted[taskId] || []);
    if (review?.findings.length) {
        await addFindingExcerpts(token, prs, review.findings);
    }
    return review;
}

function reviewsDir() {
    return path.join(context.globalStorageUri.fsPath, 'reviews');
}

async function fetchTaskReviewCard(cfg) {
    const memo = taskReviewMemo();
    const base = { taskId: memo.current, recent: memo.recent };
    if (!memo.current) {
        return base;
    }
    const session = await getSession(false);
    if (!session) {
        throw new CardError('Not signed in to GitHub.', 'githubSignIn', 'Sign in to GitHub');
    }
    const prQuery = cfg.get('git.prQuery') || 'org:odoo org:odoo-dev';
    let task;
    let prs;
    if (isPrKey(memo.current)) {
        task = await readPrTask(session.accessToken, memo.current);
        if (!task) {
            throw new CardError(`PR ${memo.current} not found (or not readable with this GitHub account).`);
        }
        prs = await findPrKeyPrs(session.accessToken, task, prQuery);
        delete task.node;
    } else {
        const client = await odooClient(cfg);
        try {
            task = await readTask(client, memo.current);
        } catch (e) {
            if (e instanceof OdooError && e.status === 401) {
                throw new CardError(`Odoo rejected the API key (${e.message}). It may have expired.`, 'setApiKey', 'Set API key…');
            }
            throw e;
        }
        if (!task) {
            throw new CardError(`Task ${memo.current} not found (or not readable with this API key).`);
        }
        prs = await findTaskPrs(session.accessToken, task.id, prQuery);
    }
    const open = prs.filter((p) => p.state === 'open');
    const threads = await fetchReviewThreads(open.map((p) => ({ fullRepo: p.repo, number: p.number }))) || {};
    for (const pr of open) {
        pr.threads = myOpenThreads(threads[`${pr.repo}#${pr.number}`], session.account.label);
    }
    const branch = mainBranch(prs);
    let runbot = null;
    let runbotError = null;
    if (branch) {
        try {
            runbot = await fetchRunbotStatus(branch, {});
        } catch (e) {
            runbotError = e.message;
        }
    }
    // Remember the task name for the recent list.
    await context.globalState.update(TASK_REVIEW_KEY, {
        ...memo,
        recent: memo.recent.map((r) => (r.id === task.id ? { id: task.id, name: task.name } : r)),
    });
    return {
        ...base,
        recent: taskReviewMemo().recent,
        login: session.account.label,
        task,
        prs,
        branch,
        runbot,
        runbotError,
        review: await loadFindings(session.accessToken, task.id, prs),
        findingsFile: findingsPath(context.globalStorageUri.fsPath, task.id),
    };
}

/**
 * Show a task in the Task Review card: from an id, a "task-123" string or a task link; or a PR
 * without a task, from its link or "owner/repo#123".
 */
async function openTaskReview(query) {
    const taskId = parseReviewKey(query);
    if (!taskId) {
        vscode.window.showWarningMessage('Work Dashboard: give a task id, an odoo.com task link or a GitHub PR link.');
        return;
    }
    const memo = taskReviewMemo();
    const known = memo.recent.find((r) => r.id === taskId);
    const fallback = isPrKey(taskId) ? `PR ${taskId}` : `Task ${taskId}`;
    const recent = [{ id: taskId, name: known?.name || fallback }, ...memo.recent.filter((r) => r.id !== taskId)].slice(0, 6);
    await context.globalState.update(TASK_REVIEW_KEY, { ...memo, current: taskId, recent });
    // Drop the previous task at once rather than showing it until the fetch ends.
    setCardState('taskReview', { data: { taskId, recent }, error: null });
    await refreshCard('taskReview');
}

async function closeTaskReview(taskId) {
    const memo = taskReviewMemo();
    const recent = memo.recent.filter((r) => r.id !== taskId);
    const posted = { ...memo.posted };
    delete posted[taskId];
    await context.globalState.update(TASK_REVIEW_KEY, {
        ...memo, recent, posted, current: memo.current === taskId ? (recent[0]?.id ?? null) : memo.current,
    });
    await refreshCard('taskReview');
}

/** Empty the recent list, as closing each task of it one by one would. */
async function closeAllTaskReviews() {
    const memo = taskReviewMemo();
    const posted = { ...memo.posted };
    for (const r of memo.recent) {
        delete posted[r.id];
    }
    await context.globalState.update(TASK_REVIEW_KEY, { ...memo, recent: [], posted, current: null });
    await refreshCard('taskReview');
}

/** PR without a task: look for its task in the pipe, shown under the card header. */
async function searchTaskForPr() {
    const data = state.taskReview.data;
    if (!data?.task?.isPr) return;
    const key = data.task.id;
    setCardState('taskReview', { search: { key, loading: true } });
    let search;
    try {
        const cfg = config();
        const result = await searchTaskForPrs({
            client: await odooClient(cfg),
            projectIds: cfg.get('tasks.projectIds') || [],
            // Only the PR of the card has its description at hand; the others bring title and branch.
            prs: data.prs.map((p) => ({ ...p, body: `${p.repo}#${p.number}` === key ? data.task.description : '' })),
            claudePath: expandHome(cfg.get('summary.claudePath') || 'claude'),
            model: cfg.get('summary.model'),
        });
        search = { key, loading: false, ...result };
    } catch (e) {
        search = { key, loading: false, error: e.message };
    }
    // Keep the answer only if the card still shows that PR.
    if (state.taskReview.data?.task?.id === key) {
        setCardState('taskReview', { search });
    }
}

async function reviewTaskWithClaude() {
    const data = state.taskReview.data;
    if (!data?.task || !data.prs?.some((p) => p.state === 'open')) {
        vscode.window.showInformationMessage('Work Dashboard: this task has no open PR to review.');
        return;
    }
    if (data.task.cancelled) {
        const open = data.prs.filter((p) => p.state === 'open').map((p) => `${p.repo}#${p.number}`).join(', ');
        vscode.window.showWarningMessage(`Work Dashboard: task #${data.task.id} is cancelled: close ${open} instead of reviewing.`);
        return;
    }
    fs.mkdirSync(reviewsDir(), { recursive: true });
    await openClaude(reviewTaskPrompt({
        task: data.task,
        prs: data.prs,
        runbot: data.runbot,
        root: expandHome(config().get('git.root') || '~'),
        file: data.findingsFile,
        login: data.login,
    }));
}

/** Claude Code tab to question one comment of the review: a finding, or the verdict on one of my drafts. */
async function askClaudeAboutComment(key) {
    const data = state.taskReview.data;
    const review = data?.review;
    const finding = review?.findings.find((f) => f.key === key);
    const pending = !finding && review?.pending.find((p) => p.key === key);
    if (!finding && !pending) {
        return;
    }
    const entry = finding || pending;
    const pr = data.prs.find((p) => p.state === 'open' && p.repo === entry.repo && p.number === entry.number);
    await openClaude(askCommentPrompt({
        task: data.task,
        pr,
        finding,
        pending,
        draft: pending?.commentId && pr ? findDraft(pr, pending.commentId) : null,
        root: expandHome(config().get('git.root') || '~'),
        file: data.findingsFile,
    }));
}

/** Resolve earlier threads of the task's PRs on GitHub (public, at once). */
async function resolveTaskThreads(ids) {
    const done = [];
    const errors = [];
    for (const id of ids) {
        try {
            await resolveReviewThread(id);
            done.push(id);
        } catch (e) {
            errors.push(e.message);
        }
    }
    if (errors.length) {
        vscode.window.showErrorMessage(`Work Dashboard: could not resolve ${errors.length} comment(s) (${errors[0]}).`);
    }
    // Drop them locally rather than refetching the whole card.
    const data = state.taskReview.data;
    if (data?.prs) {
        const prs = data.prs.map((pr) => (pr.threads ? { ...pr, threads: pr.threads.filter((t) => !done.includes(t.id)) } : pr));
        setCardState('taskReview', { data: { ...data, prs } });
    } else {
        panel?.webview.postMessage({ type: 'state', state });
    }
}

/**
 * Turn the selected findings and replies into pending reviews, one per PR; nothing is submitted.
 * `single` is a lone finding posted from its row: no confirmation popup then, the row says it.
 */
async function draftTaskReview(keys, { single = false } = {}) {
    const data = state.taskReview.data;
    const review = data?.review;
    if (!review || state.taskReview.drafting) return;
    const selected = review.findings.filter((f) => keys.includes(f.key) && !f.posted);
    const replies = review.threads.filter((t) => t.key && keys.includes(t.key) && !t.posted);
    const pendingActions = review.pending.filter((p) => p.action !== 'keep' && keys.includes(p.key) && !p.posted);
    if (!selected.length && !replies.length && !pendingActions.length) return;
    const session = await getSession(false);
    if (!session) {
        vscode.window.showErrorMessage('Work Dashboard: sign in to GitHub first.');
        return;
    }
    setCardState('taskReview', { drafting: true });
    const done = [];
    const errors = [];
    const drafted = [];
    for (const pr of data.prs.filter((p) => p.state === 'open')) {
        const findings = selected.filter((f) => f.repo === pr.repo && f.number === pr.number);
        const prReplies = replies.filter((r) => pr.threads?.some((t) => t.id === r.id));
        const prPending = pendingActions.filter((p) => p.repo === pr.repo && p.number === pr.number);
        if (!findings.length && !prReplies.length && !prPending.length) continue;
        // The PR summary goes with the findings: a review made of replies only has no body.
        const summary = findings.length ? review.prs.find((p) => p.repo === pr.repo && p.number === pr.number)?.summary : '';
        try {
            // First fix up my existing drafts (body, edits, deletions), then add the new ones.
            if (prPending.length) {
                const applied = await applyPendingActions(session.accessToken, pr, prPending);
                done.push(...applied.applied);
                drafted.push({ pr, anchored: 0, inBody: 0, replied: [], pendingApplied: applied.applied.length });
                if (applied.errors.length) {
                    errors.push(`${pr.repo}#${pr.number}: ${applied.errors.length} draft change(s) failed (${applied.errors[0]})`);
                }
            }
            if (!findings.length && !prReplies.length) continue;
            const result = await createDraftReview(session.accessToken, pr, findings, summary, prReplies);
            done.push(...findings.map((f) => f.key), ...result.replied);
            drafted.push({ pr, ...result });
            if (result.replyErrors.length) {
                errors.push(`${pr.repo}#${pr.number}: ${result.replyErrors.length} reply(ies) refused (${result.replyErrors[0]})`);
            }
        } catch (e) {
            errors.push(`${pr.repo}#${pr.number}: ${e.message}`);
        }
    }
    const orphans = replies.filter((r) => !data.prs.some((pr) => pr.threads?.some((t) => t.id === r.id)));
    if (orphans.length) {
        errors.push(`${orphans.length} reply(ies) to a thread no longer open were skipped`);
    }
    const skipped = selected.filter((f) => !data.prs.some((p) => p.state === 'open' && p.repo === f.repo && p.number === f.number));
    if (skipped.length) {
        errors.push(`${skipped.length} finding(s) on a PR that is not open or not part of the task were skipped`);
    }
    const memo = taskReviewMemo();
    await context.globalState.update(TASK_REVIEW_KEY, {
        ...memo, posted: { ...memo.posted, [data.task.id]: [...(memo.posted[data.task.id] || []), ...done] },
    });
    setCardState('taskReview', { drafting: false });
    await refreshCard('taskReview');
    if (errors.length) {
        vscode.window.showErrorMessage(`Work Dashboard: ${errors.join('; ')}`);
    }
    if (drafted.length && !single) {
        // A PR can appear twice: once for the draft changes, once for the new comments.
        const byPr = new Map();
        for (const d of drafted) {
            const key = `${d.pr.repo}#${d.pr.number}`;
            const sum = byPr.get(key) || { anchored: 0, inBody: 0, replied: 0, pendingApplied: 0 };
            sum.anchored += d.anchored;
            sum.inBody += d.inBody;
            sum.replied += d.replied.length;
            sum.pendingApplied += d.pendingApplied || 0;
            byPr.set(key, sum);
        }
        const lines = [...byPr.entries()].map(([key, { anchored, inBody, replied, pendingApplied }]) => [
            `${key}: ${anchored} line comment(s)`,
            inBody ? `${inBody} in the review body` : '',
            replied ? `${replied} reply(ies)` : '',
            pendingApplied ? `${pendingApplied} existing draft(s) updated or deleted` : '',
        ].filter(Boolean).join(', '));
        const open = byPr.size === 1 ? 'Open on GitHub' : null;
        const answer = await vscode.window.showInformationMessage(
            `Work Dashboard: draft review saved, not submitted (${lines.join('; ')}).`, ...(open ? [open] : []));
        if (answer === open) {
            vscode.env.openExternal(vscode.Uri.parse(`${drafted[0].pr.url}/files`));
        }
    }
}

/** Reload the findings when Claude writes them, without refetching the rest. */
let findingsWatcher = null;

function watchFindings() {
    fs.mkdirSync(reviewsDir(), { recursive: true });
    let timeout = null;
    findingsWatcher = fs.watch(reviewsDir(), () => {
        clearTimeout(timeout);
        timeout = setTimeout(async () => {
            const data = state.taskReview.data;
            if (!data?.task) return;
            const session = await getSession(false);
            const review = session
                ? await loadFindings(session.accessToken, data.task.id, data.prs)
                : readFindings(context.globalStorageUri.fsPath, data.task.id, taskReviewMemo().posted[data.task.id] || []);
            // The card may have moved on (another task, a refresh) while GitHub answered.
            const current = state.taskReview.data;
            if (current?.task?.id !== data.task.id) return;
            setCardState('taskReview', { data: { ...current, review } });
        }, 300);
    });
    return { dispose: () => { clearTimeout(timeout); findingsWatcher.close(); } };
}

/** Runbot errors assigned to me: runbot knows people by their GitHub login. */
async function fetchRunbotErrorsCard(cfg) {
    const session = await getSession(false);
    if (!session) {
        throw new CardError('Not signed in to GitHub (runbot assigns errors by GitHub login).', 'githubSignIn', 'Sign in to GitHub');
    }
    const team = cfg.get('runbot.team') || null;
    const [errors, tasks] = await Promise.all([
        fetchMyRunbotErrors(session.account.label, team),
        fetchErrorTasksOrNote(cfg),
    ]);
    return { login: session.account.label, team, ...errors, ...tasks };
}

/** The pipe's tasks linking an error, or why they are unknown (the errors still show without them). */
async function fetchErrorTasksOrNote(cfg) {
    if (!(await getApiKey())) {
        return { errorTasks: null, errorTasksError: 'No Odoo API key set: tasks of the errors unknown.' };
    }
    try {
        return { errorTasks: await fetchErrorTasks(await odooClient(cfg), cfg.get('tasks.projectIds') || []), errorTasksError: null };
    } catch (e) {
        return { errorTasks: null, errorTasksError: `Tasks of the errors: ${e.message}` };
    }
}

const CARDS = {
    git: fetchGitCard,
    taskReview: fetchTaskReviewCard,
    tasks: async (cfg) => {
        const client = await odooClient(cfg);
        try {
            return await fetchTasks(client, cfg);
        } catch (e) {
            if (e instanceof OdooError && e.status === 401) {
                throw new CardError(`Odoo rejected the API key (${e.message}). It may have expired.`, 'setApiKey', 'Set API key…');
            }
            throw e;
        }
    },
    reviews: fetchReviewRequests,
    runbotErrors: fetchRunbotErrorsCard,
};

/** Per card: { loading, error, action, actionLabel, data, fetchedAt } */
const state = Object.fromEntries(Object.keys(CARDS).map((name) => [name, { loading: false, data: null, fetchedAt: null }]));
const inFlight = {};

function setCardState(name, patch) {
    state[name] = { ...state[name], ...patch };
    panel?.webview.postMessage({ type: 'state', state });
    updateStatusBar();
}

function refreshCard(name, options = {}) {
    // Collapse concurrent refreshes (timer + button + panel opening) into one request.
    inFlight[name] ??= (async () => {
        setCardState(name, { loading: true });
        try {
            const data = await CARDS[name](config(), options);
            setCardState(name, { loading: false, error: null, action: null, data, fetchedAt: Date.now() });
            if (name === 'git') {
                updateSummary({ recheck: options.fetch !== false });
            }
        } catch (e) {
            setCardState(name, {
                loading: false,
                error: e.message,
                action: e instanceof CardError ? e.action : null,
                actionLabel: e instanceof CardError ? e.actionLabel : null,
            });
        }
    })().finally(() => { delete inFlight[name]; });
    return inFlight[name];
}

function refresh() {
    return Promise.all(Object.keys(CARDS).map(refreshCard));
}

// ---------------------------------------------------------------------------
// Current Dev summary: purpose and spec of the branch, by Claude, cached per branch
// ---------------------------------------------------------------------------

let summaryRun = null;
let summarySignature = null;

/**
 * Show the cached summary of the current branch, and ask Claude for a new one when the
 * commits changed, on a full refresh (the task may have been edited: the cache key
 * tells), or when forced.
 */
async function updateSummary({ recheck = false, force = false } = {}) {
    const data = state.git.data;
    const branch = data?.branch;
    if (!branch) {
        if (state.git.summary) setCardState('git', { summary: null });
        return;
    }
    const messages = data.repos
        .filter((r) => r.kind === 'task' && r.messages)
        .map((r) => ({ repo: r.repo, text: r.messages }));
    const signature = JSON.stringify([branch, data.taskIds, messages]);
    if (state.git.summary?.branch !== branch) {
        const hit = cachedSummary(context.globalState, branch);
        setCardState('git', { summary: hit ? { ...hit, branch } : null });
    }
    if (summaryRun || (!force && !recheck && signature === summarySignature)) {
        return;
    }
    summarySignature = signature;
    summaryRun = (async () => {
        setCardState('git', { summary: { ...state.git.summary, branch, loading: true, error: null } });
        try {
            const apiKey = await getApiKey();
            const cfg = config();
            const client = apiKey
                ? new OdooClient({ url: cfg.get('odoo.url'), database: cfg.get('odoo.database'), apiKey })
                : null;
            const summary = await summarizeBranch({
                branch,
                taskIds: data.taskIds,
                messages,
                client,
                cache: context.globalState,
                claudePath: expandHome(cfg.get('summary.claudePath') || 'claude'),
                model: cfg.get('summary.model'),
                force,
            });
            setCardState('git', { summary: summary && { ...summary, branch } });
        } catch (e) {
            // Retry on the next refresh.
            summarySignature = null;
            setCardState('git', { summary: { ...state.git.summary, branch, loading: false, error: e.message } });
        }
    })().finally(() => { summaryRun = null; });
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

let statusItem = null;

function updateStatusBar() {
    const parts = [];
    const tips = [];
    const { tasks, reviews, runbotErrors } = state;
    if (tasks.error) {
        parts.push('$(warning) Tasks');
        tips.push(`Tasks: ${tasks.error}`);
    } else if (tasks.data) {
        const count = countTasks(tasks.data);
        parts.push(`$(checklist) ${count}`);
        tips.push(`${count} open tasks`);
    }
    if (reviews.error) {
        parts.push('$(warning) Reviews');
        tips.push(`Reviews: ${reviews.error}`);
    } else if (reviews.data) {
        parts.push(`$(git-pull-request) ${reviews.data.direct.total}`);
        tips.push(`${reviews.data.direct.total} PRs requesting your review`
            + (reviews.data.team ? ` (+${reviews.data.team.total} via teams)` : ''));
    }
    if (runbotErrors.data?.mine.length) {
        parts.push(`$(bug) ${runbotErrors.data.mine.length}`);
        tips.push(`${runbotErrors.data.mine.length} runbot errors assigned to you`);
    }
    statusItem.text = parts.join('  ') || '$(sync~spin) Dashboard';
    statusItem.tooltip = `Work Dashboard\n${tips.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function setApiKey() {
    const key = await vscode.window.showInputBox({
        title: 'Odoo API key',
        prompt: `Generate one in ${config().get('odoo.url')}: My Profile → Account Security → New API Key. Stored in VS Code's secret storage.`,
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim() ? null : 'The key cannot be empty'),
    });
    if (key) {
        await context.secrets.store(SECRET_API_KEY, key.trim());
        await Promise.all([refreshCard('tasks'), refreshCard('taskReview'), refreshCard('runbotErrors')]);
    }
}

async function githubSignIn() {
    try {
        await getSession(true);
    } catch (e) {
        vscode.window.showErrorMessage(`Work Dashboard: GitHub sign-in failed: ${e.message}`);
    }
    // onDidChangeSessions refreshes the card when the sign-in succeeds.
}

// ---------------------------------------------------------------------------
// Git actions
// ---------------------------------------------------------------------------

let gitOutput = null;

const ARP_ACTIONS = { amend: 'Amend', push: 'Push' };

async function runGitAction(action) {
    if (action === 'rebase') {
        return rebaseWithClaude();
    }
    if (!(action in ARP_ACTIONS) || state.git.running) {
        return;
    }
    setCardState('git', { running: action });
    gitOutput.show(true);
    // The button is an explicit click: overwrite the dev branch even when it holds
    // commits this clone never saw (e.g. pushed from a branch recreated since).
    const args = action === 'push' ? ['push', '--force'] : [action];
    const { result } = await runArp(config(), args, (line) => gitOutput.appendLine(line));
    gitOutput.appendLine('');
    setCardState('git', { running: null, lastAction: { action, result, at: Date.now() } });
    if (result !== 'ok' && result !== 'nothing') {
        vscode.window.showWarningMessage(`Work Dashboard: arp ${action} ended with ${result}. See the output.`);
    }
    // After a push, the PRs' CI restarts: re-read them too.
    await refreshCard('git', { fetch: action === 'push' });
}

async function openCommitDiff(repo) {
    try {
        const gitApi = vscode.extensions.getExtension('vscode.git')?.exports.getAPI(1);
        if (!gitApi) throw new Error('the built-in Git extension is not available');
        const { branch, base, mergeBase, files } = await commitChanges(config(), repo);
        if (!files.length) {
            vscode.window.showInformationMessage(`Work Dashboard: no change in ${repo} compared with origin/${base}.`);
            return;
        }
        const resources = files.map((f) => {
            const uri = vscode.Uri.file(f.path);
            return [uri, gitApi.toGitUri(uri, mergeBase), gitApi.toGitUri(uri, 'HEAD')];
        });
        await vscode.commands.executeCommand('vscode.changes', `${repo}: ${branch} vs origin/${base}`, resources);
    } catch (e) {
        vscode.window.showErrorMessage(`Work Dashboard: cannot open the changes of ${repo}: ${e.message}`);
    }
}

async function openUncommittedDiff(repo) {
    try {
        const gitApi = vscode.extensions.getExtension('vscode.git')?.exports.getAPI(1);
        if (!gitApi) throw new Error('the built-in Git extension is not available');
        const files = await uncommittedChanges(config(), repo);
        if (!files.length) {
            vscode.window.showInformationMessage(`Work Dashboard: no uncommitted change in ${repo}.`);
            return;
        }
        const resources = files.map((f) => {
            const uri = vscode.Uri.file(f.path);
            return [uri, f.status === 'A' ? undefined : gitApi.toGitUri(uri, 'HEAD'), f.status === 'D' ? undefined : uri];
        });
        await vscode.commands.executeCommand('vscode.changes', `${repo}: uncommitted changes`, resources);
    } catch (e) {
        vscode.window.showErrorMessage(`Work Dashboard: cannot open the uncommitted changes of ${repo}: ${e.message}`);
    }
}

async function runBranchAction(action, branch) {
    if (state.git.running) {
        return;
    }
    const log = (line) => line && gitOutput.appendLine(line);
    try {
        if (action === 'switch') {
            setCardState('git', { running: 'switch' });
            log(`$ switch to ${branch}`);
            await switchBranch(config(), branch, log);
        } else {
            return;
        }
        setCardState('git', { lastAction: { action, result: 'ok', at: Date.now() } });
    } catch (e) {
        log(`ERROR ${e.message}`);
        setCardState('git', { lastAction: { action, result: 'error', at: Date.now() } });
        vscode.window.showErrorMessage(`Work Dashboard: ${e.message}`);
    } finally {
        log('');
        setCardState('git', { running: null });
        await refreshCard('git', { fetch: action === 'switch' });
    }
}

async function openClaude(prompt) {
    // Undocumented command of the Claude Code extension: (sessionId, initialPrompt) opens
    // a new conversation tab with the prompt in its input, left for the user to send.
    try {
        await vscode.commands.executeCommand('claude-vscode.editor.open', undefined, prompt);
    } catch (e) {
        vscode.window.showErrorMessage(`Work Dashboard: could not open Claude Code (${e.message || e}).`);
    }
}

async function rebaseWithClaude() {
    const status = state.git.data;
    if (!status?.repos.some((r) => r.kind === 'task')) {
        vscode.window.showInformationMessage('Work Dashboard: no repository is on a task branch.');
        return;
    }
    await openClaude(rebasePrompt(status));
}

async function fixCommentsWithClaude(repoName) {
    const data = state.git.data;
    const current = data && currentPrs(data).find(({ repo }) => repo.repo === repoName);
    const threads = current && data.threads?.[`${current.pr.fullRepo}#${current.pr.number}`]?.filter((t) => !t.resolved);
    if (!threads?.length) {
        vscode.window.showInformationMessage(`Work Dashboard: no unresolved comment on the ${repoName} PR.`);
        return;
    }
    await openClaude(commentsPrompt({
        cwd: path.join(data.root, repoName),
        branch: current.repo.branch,
        localSha: current.repo.sha,
        pr: current.pr,
        threads,
    }));
}

/** Claude Code tab to analyze the failing builds of the runbot batch, all of them or the one given. */
async function fixRunbotWithClaude(buildId) {
    const data = state.git.data;
    const runbot = data?.runbot;
    const failing = (runbot?.builds || []).filter((b) => ['ko', 'warn', 'killed'].includes(b.state)
        && (!buildId || b.id === buildId));
    if (!failing.length) {
        vscode.window.showInformationMessage('Work Dashboard: no failing runbot build.');
        return;
    }
    await openClaude(runbotPrompt({ runbot, builds: failing, root: data.root, branch: data.branch }));
}

/** Branch for a runbot error of the card, from its lowest version, then a Claude Code tab to draft the fix. */
async function fixRunbotError(errorId) {
    const data = state.runbotErrors.data;
    const found = data?.mine.find((e) => e.id === errorId);
    if (!found || state.git.running) {
        return;
    }
    const cfg = config();
    // The logged file can be the test framework's: the failing module tells the repo better.
    const error = { ...found, repo: (found.module && repoOfModule(cfg, found.module)) || found.repo };
    const branch = errorBranchName(error, await trigram(cfg));
    const log = (line) => line && gitOutput.appendLine(line);
    setCardState('git', { running: 'createBranch' });
    log(`$ create ${branch} for runbot error ${errorId}`);
    try {
        await createBranch(cfg, error.repo, branch, log);
        setCardState('git', { lastAction: { action: 'createBranch', result: 'ok', at: Date.now() } });
    } catch (e) {
        log(`ERROR ${e.message}`);
        setCardState('git', { lastAction: { action: 'createBranch', result: 'error', at: Date.now() } });
        vscode.window.showErrorMessage(`Work Dashboard: ${e.message}`);
        return;
    } finally {
        log('');
        setCardState('git', { running: null });
        refreshCard('git', { fetch: false });
    }
    await openClaude(runbotErrorPrompt({
        error,
        branch,
        root: expandHome(cfg.get('git.root') || '~'),
    }));
}

/**
 * Task on odoo.com for a runbot error, assigned to me in the first project of the pipe:
 * "[Runbot] <short description>", with the PRs and runbot bundle of its branch and the error link.
 */
async function createRunbotTask(errorId) {
    const data = state.runbotErrors.data;
    const error = data && [...data.mine, ...data.unassigned].find((e) => e.id === errorId);
    if (!error || state.runbotErrors.creatingTask) {
        return;
    }
    const cfg = config();
    const projectId = (cfg.get('tasks.projectIds') || [])[0];
    if (!projectId) {
        vscode.window.showErrorMessage('Work Dashboard: set workDashboard.tasks.projectIds: the task goes in its first project.');
        return;
    }
    setCardState('runbotErrors', { creatingTask: errorId });
    try {
        const client = await odooClient(cfg);
        // The branch of the error, the current one first: its PRs and its runbot bundle.
        const git = state.git.data;
        const branch = (git?.branches || []).filter((b) => (b.runbotIds || []).includes(errorId))
            .sort((a, b) => (b.name === git.branch) - (a.name === git.branch) || b.date - a.date)[0]?.name;
        const prs = branch ? (git.prs || []).filter((p) => p.branch === branch && p.state !== 'closed') : [];
        const order = ['odoo', 'enterprise', 'upgrade'];
        prs.sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
        let bundle = null;
        if (branch) {
            try {
                bundle = (await fetchRunbotStatus(branch, {}))?.bundle || null;
            } catch {
                // No runbot line then.
            }
        }
        const stageName = cfg.get('runbot.taskStage') || '';
        const [uid, title, stages] = await Promise.all([
            client.uid(),
            shortErrorDescription(error, { claudePath: expandHome(cfg.get('summary.claudePath') || 'claude'), model: cfg.get('summary.model') }),
            stageName
                ? client.call('project.task.type', 'search_read', {
                    domain: [['name', '=', stageName], ['project_ids', 'in', [projectId]]], fields: ['id'], limit: 1,
                })
                : [],
        ]);
        const [taskId] = await client.call('project.task', 'create', {
            vals_list: [{
                name: `[Runbot] ${title}`,
                project_id: projectId,
                user_ids: [uid],
                description: errorTaskDescription({ error, prs, bundle }),
                ...(stages.length ? { stage_id: stages[0].id } : {}),
            }],
        });
        const stageNote = stageName && !stages.length ? ` Stage "${stageName}" not found in project ${projectId}: left in its first stage.` : '';
        const url = `${client.url}/odoo/${projectId}/tasks/${taskId}`;
        // Show it on the row now; the refresh reads it back.
        const current = state.runbotErrors.data;
        setCardState('runbotErrors', {
            data: { ...current, errorTasks: { ...current.errorTasks, [errorId]: [{ id: taskId, name: `[Runbot] ${title}`, url }] } },
        });
        refreshCard('tasks');
        // Link the branch to the task as for any task branch: "Task: <id>" in its commit message.
        let amendNote = stageNote;
        if (branch) {
            try {
                const results = await addTaskToBranch(cfg, branch, taskId, (line) => gitOutput.appendLine(line));
                const amended = results.filter((r) => r.result === 'amended');
                const pushed = amended.filter((r) => r.pushed).map((r) => r.repo);
                const unpushed = amended.filter((r) => !r.pushed).map((r) => `${r.repo} (${r.pushError})`);
                const published = results.filter((r) => r.result === 'already' && r.pushed).map((r) => r.repo);
                const skipped = results.filter((r) => !['amended', 'already'].includes(r.result)).map((r) => `${r.repo}: ${r.result}`);
                if (published.length) {
                    amendNote += ` Branch pushed in ${published.join(', ')}.`;
                }
                if (pushed.length) {
                    amendNote += ` Commit message amended with "Task: ${taskId}" and pushed in ${pushed.join(', ')}.`;
                }
                if (unpushed.length) {
                    amendNote += ` Amended but not pushed in ${unpushed.join(', ')}: push from the dashboard.`;
                }
                if (skipped.length) {
                    amendNote += ` Not amended: ${skipped.join('; ')}.`;
                }
            } catch (e) {
                amendNote = ` The commit message could not be amended: ${e.message}`;
            }
            // Open the missing PRs of the pushed branch, then list them all in the task.
            try {
                const opened = await openBranchPullRequests(cfg, branch, prs);
                const created = opened.filter((p) => p.created).map((p) => p.url);
                if (created.length) {
                    amendNote += ` PR opened: ${created.join(', ')}.`;
                }
                if (opened.length) {
                    const allPrs = [...prs.filter((p) => !opened.some((o) => o.repo === p.repo)), ...opened]
                        .sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
                    await writeErrorTaskDescription(client, taskId, { error, prs: allPrs, bundle });
                    if (!bundle) {
                        addBundleWhenKnown(client, taskId, { error, prs: allPrs, branch });
                    }
                    refreshCard('git', { fetch: true });
                }
            } catch (e) {
                amendNote += ` The PRs could not be opened: ${e.message}`;
            }
            refreshCard('git', { fetch: false });
        }
        const open = 'Open task';
        vscode.window.showInformationMessage(`Work Dashboard: task #${taskId} "[Runbot] ${title}" created.${amendNote}`, open)
            .then((answer) => answer === open && vscode.env.openExternal(vscode.Uri.parse(url)));
    } catch (e) {
        vscode.window.showErrorMessage(`Work Dashboard: could not create the task of runbot error ${errorId}: ${e.message}`);
    } finally {
        setCardState('runbotErrors', { creatingTask: null });
    }
}

/**
 * Open a PR, from its last commit's message, in each repo where `branch` is pushed to the dev
 * remote and has no open PR yet among `known`. Resolves with [{ repo, url, created }] for
 * every repo where the branch is pushed.
 */
async function openBranchPullRequests(cfg, branch, known) {
    const drafts = await pullRequestDrafts(cfg, branch);
    if (!drafts.length) {
        return [];
    }
    const session = await getSession(true);
    if (!session) {
        throw new Error('not signed in to GitHub');
    }
    const opened = [];
    for (const draft of drafts) {
        const pr = known.find((p) => p.repo === draft.repo);
        if (pr) {
            opened.push({ repo: draft.repo, url: pr.url, created: false });
            continue;
        }
        gitOutput.appendLine(`[${draft.repo}] open PR ${draft.head} -> ${draft.baseRepo}:${draft.base}`);
        opened.push({ repo: draft.repo, ...await ensurePullRequest(session.accessToken, draft) });
    }
    return opened;
}

function writeErrorTaskDescription(client, taskId, { error, prs, bundle }) {
    return client.call('project.task', 'write', {
        ids: [taskId], vals: { description: errorTaskDescription({ error, prs, bundle }) },
    });
}

/** Runbot sees a new branch within minutes: poll its bundle a while, then add it to the task. */
async function addBundleWhenKnown(client, taskId, { error, prs, branch }) {
    for (let attempt = 0; attempt <= 10; attempt++) {
        if (attempt) {
            await new Promise((resolve) => setTimeout(resolve, 30000));
        }
        try {
            const bundle = (await fetchRunbotStatus(branch, {}))?.bundle;
            if (bundle) {
                await writeErrorTaskDescription(client, taskId, { error, prs, bundle });
                return;
            }
        } catch {
            // Try again at the next attempt.
        }
    }
    gitOutput.appendLine(`Runbot has no bundle ${branch} after 5 minutes: task #${taskId} left without its runbot link.`);
}

/**
 * The errors of the card that look the easiest to fix, by Claude: the unassigned ones of my team
 * without a branch yet, none with a fixing PR.
 */
async function findEasiestRunbotError() {
    const data = state.runbotErrors.data;
    if (!data || state.runbotErrors.easiest?.loading) {
        return;
    }
    const linked = new Set((state.git.data?.branches || []).flatMap((b) => b.runbotIds || []));
    const errors = data.unassigned.filter((e) => !linked.has(e.id) && !e.fixingPr);
    setCardState('runbotErrors', { easiest: { loading: true } });
    const cfg = config();
    let easiest;
    try {
        easiest = await findEasiestErrors({
            errors,
            claudePath: expandHome(cfg.get('summary.claudePath') || 'claude'),
            model: cfg.get('summary.model'),
        });
    } catch (e) {
        easiest = { error: e.message };
    }
    setCardState('runbotErrors', { easiest: { loading: false, at: Date.now(), ...easiest } });
}


async function resolveThread(threadId) {
    try {
        await resolveReviewThread(threadId);
    } catch (e) {
        vscode.window.showErrorMessage(`Work Dashboard: could not resolve the comment (${e.message}).`);
        panel?.webview.postMessage({ type: 'state', state });
        return;
    }
    // Flag it locally rather than refetching every thread.
    const data = state.git.data;
    if (data?.threads) {
        const threads = Object.fromEntries(Object.entries(data.threads)
            .map(([key, list]) => [key, list.map((t) => (t.id === threadId ? { ...t, resolved: true } : t))]));
        setCardState('git', { data: { ...data, threads } });
    }
}

async function openRepoFile(repo, file, line) {
    try {
        const uri = vscode.Uri.file(path.join(state.git.data.root, repo, file));
        const position = new vscode.Position(Math.max(0, (Number(line) || 1) - 1), 0);
        await vscode.window.showTextDocument(uri, { selection: new vscode.Range(position, position), preview: true });
    } catch (e) {
        vscode.window.showErrorMessage(`Work Dashboard: cannot open ${repo}/${file}: ${e.message}`);
    }
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

let panel = null;

const VIEW_TYPE = 'workDashboard';

function webviewOptions() {
    return {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    };
}

async function openPanel() {
    if (panel) {
        panel.reveal();
        return;
    }
    const newPanel = vscode.window.createWebviewPanel(VIEW_TYPE, 'Work Dashboard', vscode.ViewColumn.Active, {
        ...webviewOptions(),
        retainContextWhenHidden: true,
    });
    setupPanel(newPanel);
    // A fresh panel is the active editor: pin it, which also moves it to the front of the group.
    await vscode.commands.executeCommand('workbench.action.pinEditor');
}

/** Wire a new or restored (after a window reload) panel. */
function setupPanel(newPanel) {
    panel = newPanel;
    panel.webview.options = webviewOptions();
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    panel.iconPath = new vscode.ThemeIcon('dashboard');
    panel.webview.html = renderHtml(panel.webview, media);
    panel.webview.onDidReceiveMessage((message) => {
        switch (message.type) {
            case 'ready':
                panel.webview.postMessage({ type: 'state', state });
                for (const [name, card] of Object.entries(state)) {
                    if (!card.fetchedAt || Date.now() - card.fetchedAt > 60 * 1000) {
                        refreshCard(name);
                    }
                }
                break;
            case 'refresh':
                if (message.card in CARDS) {
                    refreshCard(message.card);
                }
                break;
            case 'setApiKey':
                setApiKey();
                break;
            case 'githubSignIn':
                githubSignIn();
                break;
            case 'gitAction':
                runGitAction(message.action);
                break;
            case 'openDiff':
                openCommitDiff(message.repo);
                break;
            case 'openUncommitted':
                openUncommittedDiff(message.repo);
                break;
            case 'fixComments':
                fixCommentsWithClaude(message.repo);
                break;
            case 'fixRunbot':
                fixRunbotWithClaude(message.buildId);
                break;
            case 'openTaskReview':
                openTaskReview(String(message.query));
                break;
            case 'searchTaskForPr':
                searchTaskForPr();
                break;
            case 'closeTaskReview':
                closeTaskReview(typeof message.taskId === 'string' ? message.taskId : Number(message.taskId));
                break;
            case 'closeAllTaskReviews':
                closeAllTaskReviews();
                break;
            case 'reviewTask':
                reviewTaskWithClaude();
                break;
            case 'copyText':
                vscode.env.clipboard.writeText(String(message.text ?? ''))
                    .then(() => vscode.window.setStatusBarMessage('Work Dashboard: comment copied', 2000));
                break;
            case 'askClaudeComment':
                askClaudeAboutComment(String(message.key));
                break;
            case 'resolveTaskThreads':
                resolveTaskThreads(Array.isArray(message.ids) ? message.ids.map(String) : []);
                break;
            case 'draftTaskReview':
                draftTaskReview(Array.isArray(message.keys) ? message.keys : []);
                break;
            case 'postFinding':
                draftTaskReview([String(message.key)], { single: true });
                break;
            case 'resolveThread':
                resolveThread(message.id);
                break;
            case 'openFile':
                openRepoFile(message.repo, message.path, message.line);
                break;
            case 'createRunbotTask':
                createRunbotTask(Number(message.errorId));
                break;
            case 'findEasiestRunbotError':
                findEasiestRunbotError();
                break;
            case 'closeEasiestRunbotError':
                setCardState('runbotErrors', { easiest: null });
                break;
            case 'fixRunbotError':
                fixRunbotError(Number(message.errorId));
                break;
            case 'branchAction':
                runBranchAction(message.action, message.branch);
                break;
            case 'regenerateSummary':
                updateSummary({ force: true });
                break;
            case 'showGitOutput':
                gitOutput.show(true);
                break;
        }
    });
    panel.onDidChangeViewState(() => {
        if (panel.visible) refreshCard('git', { fetch: false });
    });
    panel.onDidDispose(() => { panel = null; });
}

function cardHtml(name, title, className = '') {
    return `
        <section class="card ${className}" data-card="${name}">
            <header class="card-header">
                <h2>${title} <span class="count"></span></h2>
                <span class="meta"></span>
                <button class="icon-button" data-action="refresh" title="Refresh">↻</button>
            </header>
            <div class="card-body"></div>
        </section>`;
}

function renderHtml(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const asset = (name) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy"
          content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="${asset('dashboard.css')}">
    <title>Work Dashboard</title>
</head>
<body>
    <main class="grid">
        ${cardHtml('git', 'Current Dev', 'wide')}
        <div class="stack">
            ${cardHtml('tasks', 'My Tasks')}
            ${cardHtml('runbotErrors', 'Runbot Errors')}
        </div>
        <div class="stack">
            ${cardHtml('taskReview', 'Task Review')}
            ${cardHtml('reviews', 'Review Requests')}
        </div>
    </main>
    <script nonce="${nonce}" src="${asset('markdown.js')}"></script>
    <script nonce="${nonce}" src="${asset('dashboard.js')}"></script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------

let timer = null;

function restartTimer() {
    clearInterval(timer);
    const minutes = config().get('refreshMinutes');
    if (minutes > 0) {
        timer = setInterval(refresh, minutes * 60 * 1000);
    }
}

function activate(ctx) {
    context = ctx;
    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    statusItem.command = 'workDashboard.open';
    updateStatusBar();
    statusItem.show();
    gitOutput = vscode.window.createOutputChannel('Work Dashboard: Git');

    ctx.subscriptions.push(
        statusItem,
        gitOutput,
        vscode.commands.registerCommand('workDashboard.gitAmend', () => runGitAction('amend')),
        vscode.commands.registerCommand('workDashboard.gitRebase', () => runGitAction('rebase')),
        vscode.commands.registerCommand('workDashboard.gitPush', () => runGitAction('push')),
        vscode.window.onDidChangeWindowState((windowState) => {
            // Branches move in terminals too: cheap local re-read when coming back.
            if (windowState.focused && panel?.visible) refreshCard('git', { fetch: false });
        }),
        vscode.commands.registerCommand('workDashboard.open', openPanel),
        // Restore the panel (and its pinned tab) across window reloads.
        vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
            async deserializeWebviewPanel(restoredPanel) {
                if (panel) {
                    restoredPanel.dispose();
                    return;
                }
                setupPanel(restoredPanel);
            },
        }),
        vscode.commands.registerCommand('workDashboard.refresh', refresh),
        vscode.commands.registerCommand('workDashboard.reviewTask', async () => {
            const query = await vscode.window.showInputBox({ title: 'Review a task', prompt: 'Task id, odoo.com task link or GitHub PR link' });
            if (query) {
                await openPanel();
                await openTaskReview(query);
            }
        }),
        watchFindings(),
        vscode.commands.registerCommand('workDashboard.setApiKey', setApiKey),
        vscode.commands.registerCommand('workDashboard.githubSignIn', githubSignIn),
        vscode.commands.registerCommand('workDashboard.clearApiKey', async () => {
            await ctx.secrets.delete(SECRET_API_KEY);
            vscode.window.showInformationMessage('Work Dashboard: Odoo API key forgotten.');
            await refreshCard('tasks');
        }),
        vscode.authentication.onDidChangeSessions((event) => {
            if (event.provider.id === 'github') {
                refreshCard('reviews');
                refreshCard('taskReview');
                refreshCard('runbotErrors');
                refreshCard('git', { fetch: false });
            }
        }),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('workDashboard')) {
                restartTimer();
                refresh();
            }
        }),
        { dispose: () => clearInterval(timer) },
    );
    restartTimer();
    refresh();
}

function deactivate() {}

module.exports = { activate, deactivate };
