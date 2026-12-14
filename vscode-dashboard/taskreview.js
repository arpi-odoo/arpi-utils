// "Task Review" card: one odoo.com task under review, with its PRs across odoo / enterprise /
// upgrade, their runbot batch, and Claude's findings, which become a pending (draft) GitHub
// review per PR. A pending review is only visible to me until I submit it on GitHub.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { graphql, rest } = require('./github');
const { htmlToText } = require('./summary');

const MAX_DESCRIPTION = 12000;
const MERGEBOT_LOGINS = ['robodoo'];
const SEVERITIES = ['bug', 'issue', 'question', 'nit'];
const THREAD_STATUSES = ['addressed', 'answered', 'open'];
const PENDING_ACTIONS = ['keep', 'update', 'delete'];
const MAX_DRAFT_COMMENT = 3000;
const MAX_THREAD_COMMENT = 1500;
// Lines shown above the targeted ones, and at most that many targeted lines.
const EXCERPT_CONTEXT = 3;
const MAX_EXCERPT = 30;

/** Task id from "1234567", "task-1234567", "opw-1234567" or an odoo.com task link. */
function parseTaskId(text) {
    const ids = String(text || '').match(/\d{5,}/g);
    return ids ? Number(ids[ids.length - 1]) : null;
}

/** "owner/repo#123" from a GitHub PR link or "owner/repo#123"; null for anything else. */
function parsePrKey(text) {
    const m = String(text || '').match(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/)
        || String(text || '').trim().match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
    return m ? `${m[1]}/${m[2]}#${m[3]}` : null;
}

/**
 * What the Task Review card shows: an odoo.com task (its id, a number) or, for a PR without a
 * task, the PR itself ("owner/repo#123", a string) standing in for the task.
 */
function parseReviewKey(text) {
    return parsePrKey(text) || parseTaskId(text);
}

function isPrKey(key) {
    return typeof key === 'string';
}

// ------------------------------------------------------------------------ task

async function readTask(client, taskId) {
    const { records } = await client.call('project.task', 'web_search_read', {
        domain: [['id', '=', taskId]],
        specification: {
            name: {},
            description: {},
            state: {},
            write_date: {},
            project_id: { fields: { display_name: {} } },
            stage_id: { fields: { display_name: {} } },
            user_ids: { fields: { display_name: {} } },
        },
    });
    const task = records[0];
    if (!task) {
        return null;
    }
    return {
        id: task.id,
        name: task.name,
        description: htmlToText(task.description).slice(0, MAX_DESCRIPTION),
        stage: task.stage_id ? task.stage_id.display_name : null,
        // A cancelled task needs its PRs closed, not reviewed.
        cancelled: task.state === '1_canceled',
        assignees: task.user_ids.map((u) => u.display_name),
        url: task.project_id
            ? `${client.url}/odoo/${task.project_id.id}/tasks/${task.id}`
            : `${client.url}/odoo/project.task/${task.id}`,
    };
}

/** The PR of a PR key, as a task: its description is the spec. Null when GitHub has no such PR. */
async function readPrTask(token, key) {
    const [, owner, name, number] = key.match(/^([^/]+)\/([^#]+)#(\d+)$/);
    let data;
    try {
        data = await graphql(token, `query($owner: String!, $name: String!, $number: Int!) {
            repository(owner: $owner, name: $name) { pullRequest(number: $number) {
                ${PR_FIELDS}
                commits(last: 50) { nodes { commit { message } } }
            } }
        }`, { owner, name, number: Number(number) });
    } catch (e) {
        if (/Could not resolve/.test(e.message)) {
            return null;
        }
        throw e;
    }
    const node = data.repository?.pullRequest;
    if (!node) {
        return null;
    }
    return {
        id: key,
        isPr: true,
        name: node.title,
        description: (node.body || '').slice(0, MAX_DESCRIPTION),
        stage: null,
        cancelled: false,
        assignees: [node.author?.login || 'ghost'],
        url: node.url,
        sentry: sentryIssue([node.body, ...(node.commits?.nodes || []).map((c) => c.commit.message)].join('\n')),
        node,
    };
}

/** The Sentry issue a text refers to ("sentry-1234567890" or its URL), as { id, url }; null if none. */
function sentryIssue(text) {
    const m = String(text || '').match(/\bsentry[-_ #]?(\d{5,})\b|sentry\.io\/(?:organizations\/[\w-]+\/)?issues\/(\d+)/i);
    if (!m) {
        return null;
    }
    const id = m[1] || m[2];
    return { id, url: `https://online.sentry.io/issues/${id}` };
}

// ------------------------------------------------------------------------- PRs

/** Local checkout folder (under git.root) of each repo whose PRs we review. */
const LOCAL_REPOS = {
    'odoo/odoo': 'odoo', 'odoo/enterprise': 'enterprise', 'odoo/upgrade': 'upgrade',
    // Dev forks: same history, so their PR heads fetch into the same checkouts.
    'odoo-dev/odoo': 'odoo', 'odoo-dev/enterprise': 'enterprise', 'odoo-dev/upgrade': 'upgrade',
};

const PR_FIELDS = `
  ... on PullRequest {
    id number title url body state isDraft headRefName headRefOid baseRefName
    additions deletions changedFiles reviewDecision updatedAt
    author { login }
    repository { nameWithOwner }
    timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { actor { login } } } }
    reviews(first: 1, states: PENDING) {
      nodes {
        id body
        comments(first: 100) { totalCount nodes { id databaseId path line originalLine startLine body replyTo { id } } }
      }
    }
  }`;

/** My draft comments of a pending review: { id (node id), databaseId, path, line, startLine, body, reply }. */
function toDrafts(comments) {
    return (comments?.nodes || []).map((c) => ({
        id: c.id,
        databaseId: c.databaseId,
        path: c.path,
        line: c.line ?? c.originalLine ?? null,
        startLine: c.startLine ?? null,
        body: c.body || '',
        reply: Boolean(c.replyTo),
    }));
}

function toPr(node) {
    const pending = node.reviews.nodes[0];
    return {
        id: node.id,
        repo: node.repository.nameWithOwner,
        number: node.number,
        title: node.title,
        url: node.url,
        state: node.state === 'CLOSED' && MERGEBOT_LOGINS.includes(node.timelineItems?.nodes[0]?.actor?.login)
            ? 'merged' : node.state.toLowerCase(),
        draft: node.isDraft,
        author: node.author?.login || 'ghost',
        branch: node.headRefName,
        base: node.baseRefName,
        headSha: node.headRefOid,
        additions: node.additions,
        deletions: node.deletions,
        files: node.changedFiles,
        review: node.reviewDecision ? node.reviewDecision.toLowerCase() : null,
        updated: node.updatedAt,
        // Pending reviews are only returned to their author: this one is mine.
        pending: pending
            ? { id: pending.id, body: pending.body || '', comments: pending.comments.totalCount, drafts: toDrafts(pending.comments) }
            : null,
    };
}

/**
 * PRs of the task: those mentioning its id, plus the PRs of the same branches (an enterprise
 * or upgrade PR often only links the odoo one). Open ones first.
 */
async function findTaskPrs(token, taskId, orgQuery) {
    const mention = new RegExp(`(^|\\D)${taskId}(\\D|$)`);
    const first = await graphql(token, `query($q: String!) { search(query: $q, type: ISSUE, first: 30) { nodes { ${PR_FIELDS} } } }`,
        { q: `is:pr ${orgQuery} ${taskId} in:body,title` });
    const found = first.search.nodes.filter((n) => n.number && mention.test(`${n.title}\n${n.body}`));
    return withBranchPrs(token, found, orgQuery);
}

/** The PRs of a PR key: the PR, plus the PRs of the same branch in the other repos. */
async function findPrKeyPrs(token, task, orgQuery) {
    return withBranchPrs(token, [task.node], orgQuery);
}

/** The given PR nodes plus the PRs of their branches, open ones first, as PRs. */
async function withBranchPrs(token, found, orgQuery) {
    const branches = [...new Set(found.map((n) => n.headRefName))].slice(0, 10);
    const byId = new Map(found.map((n) => [n.id, n]));
    if (branches.length) {
        const parts = branches.map((b, i) => `b${i}: search(query: ${JSON.stringify(`is:pr ${orgQuery} head:${b}`)}, type: ISSUE, first: 10) { nodes { ${PR_FIELDS} } }`);
        const more = await graphql(token, `query { ${parts.join('\n')} }`);
        for (const [i, b] of branches.entries()) {
            for (const n of more[`b${i}`].nodes) {
                // head: is a prefix match: keep the exact branch.
                if (n.number && n.headRefName === b) byId.set(n.id, n);
            }
        }
    }
    const order = { open: 0, merged: 1, closed: 2 };
    const repoOrder = (repo) => ['odoo', 'enterprise', 'upgrade'].indexOf(repo.split('/')[1]) + 1 || 9;
    return [...byId.values()].map(toPr)
        .sort((a, b) => order[a.state] - order[b.state] || repoOrder(a.repo) - repoOrder(b.repo) || b.updated.localeCompare(a.updated));
}

/** The branch most open PRs share: the runbot bundle to show. */
function mainBranch(prs) {
    const counts = new Map();
    for (const pr of prs.filter((p) => p.state === 'open')) counts.set(pr.branch, (counts.get(pr.branch) || 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// ------------------------------------------------------------- earlier threads

/**
 * The unresolved review threads of a PR I started or replied in: the ones to follow up. My
 * pending (draft) comments are left out, they are not part of the discussion yet.
 */
function myOpenThreads(threads, login) {
    return (threads || []).filter((t) => !t.resolved).map((t) => {
        const comments = t.comments.filter((c) => !c.pending);
        const count = t.startLine && t.startLine < t.line ? t.line - t.startLine + 1 : 1;
        return { ...t, comments, mine: comments[0]?.author === login, excerpt: t.wholeFile ? null : hunkExcerpt(t.diffHunk, count) };
    }).filter((t) => t.comments.length && t.comments.some((c) => c.author === login));
}

// --------------------------------------------------------------- code excerpts

/** Rows of a unified diff, { sign, text, old, new } with the line number on each side; a gap row between hunks. */
function parsePatch(patch) {
    const rows = [];
    let oldNo = 0;
    let newNo = 0;
    for (const line of String(patch || '').split('\n')) {
        const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (hunk) {
            if (rows.length) rows.push({ sign: 'gap', text: '' });
            oldNo = Number(hunk[1]);
            newNo = Number(hunk[2]);
        } else if (line.startsWith('+')) {
            rows.push({ sign: '+', text: line.slice(1), new: newNo++ });
        } else if (line.startsWith('-')) {
            rows.push({ sign: '-', text: line.slice(1), old: oldNo++ });
        } else if (line.startsWith(' ')) {
            rows.push({ sign: ' ', text: line.slice(1), old: oldNo++, new: newNo++ });
        }
    }
    return rows;
}

/** The rows to show, from `first` to `last` (indexes) targeted, with some context above. */
function excerptRows(rows, first, last, isTarget = () => true) {
    const from = Math.max(0, first - EXCERPT_CONTEXT);
    const to = Math.min(last, first + MAX_EXCERPT - 1);
    return rows.slice(from, to + 1)
        .map((r, i) => ({
            sign: r.sign, text: r.text, no: r.sign === '-' ? r.old : r.new, target: from + i >= first && isTarget(r),
        }))
        .filter((r, i) => r.sign !== 'gap' || i);
}

/** The commented lines of a review thread: its diff hunk ends with them. */
function hunkExcerpt(diffHunk, count) {
    const rows = parsePatch(diffHunk);
    return rows.length ? excerptRows(rows, Math.max(0, rows.length - count), rows.length - 1) : null;
}

const patchCache = new Map();
const fileCache = new Map();

function cached(cache, key, load) {
    if (!cache.has(key)) {
        if (cache.size > 50) cache.clear();
        cache.set(key, load().catch((e) => {
            cache.delete(key);
            throw e;
        }));
    }
    return cache.get(key);
}

/** The parsed patch of each file of the PR at its head, by path (null for binary or huge files). */
function prPatches(token, pr) {
    return cached(patchCache, `${pr.repo}#${pr.number}@${pr.headSha}`, async () => {
        const files = new Map();
        for (let page = 1; page <= 30; page++) {
            const chunk = await rest(token, `/repos/${pr.repo}/pulls/${pr.number}/files?per_page=100&page=${page}`) || [];
            for (const f of chunk) files.set(f.filename, f.patch ? parsePatch(f.patch) : null);
            if (chunk.length < 100) break;
        }
        return files;
    });
}

function fileAt(token, repo, sha, filePath) {
    const encoded = filePath.split('/').map(encodeURIComponent).join('/');
    return cached(fileCache, `${repo}@${sha}:${filePath}`, () => rest(token, `/repos/${repo}/contents/${encoded}?ref=${sha}`, { raw: true }));
}

/**
 * Set `excerpt` on the findings with a line: the code they target at the PR head, taken from
 * the diff (`inDiff`, where GitHub can anchor the comment) or else from the file. Best effort:
 * a finding GitHub gives no code for has no excerpt.
 */
async function addFindingExcerpts(token, prs, findings) {
    await Promise.all(findings.filter((f) => f.path && f.line).map(async (f) => {
        const pr = prs.find((p) => p.repo === f.repo && p.number === f.number);
        if (!pr) return;
        const start = f.startLine && f.startLine < f.line ? f.startLine : f.line;
        const side = f.side === 'LEFT' ? 'old' : 'new';
        try {
            const rows = (await prPatches(token, pr)).get(f.path);
            const first = rows ? rows.findIndex((r) => r[side] === start) : -1;
            const last = rows ? rows.findIndex((r) => r[side] === f.line) : -1;
            if (first >= 0 && last >= first) {
                f.excerpt = { inDiff: true, rows: excerptRows(rows, first, last, (r) => r[side] !== undefined) };
                return;
            }
            if (side === 'old') return;
            const text = await fileAt(token, pr.repo, pr.headSha, f.path);
            const lines = text === null ? [] : text.split('\n');
            if (f.line > lines.length) return;
            const fileRows = lines.map((t, i) => ({ sign: ' ', text: t, new: i + 1 }));
            f.excerpt = { inDiff: false, rows: excerptRows(fileRows, start - 1, f.line - 1) };
        } catch {
            // No excerpt.
        }
    }));
}

// -------------------------------------------------------------------- findings

function findingsPath(storageDir, taskId) {
    const name = isPrKey(taskId) ? `pr-${taskId.replace(/[^\w.-]+/g, '-')}` : `task-${taskId}`;
    return path.join(storageDir, 'reviews', `${name}.json`);
}

function findingKey(f) {
    return crypto.createHash('sha1').update(JSON.stringify([f.repo, f.number, f.path, f.line, f.body])).digest('hex').slice(0, 16);
}

function replyKey(threadId, body) {
    return `reply-${crypto.createHash('sha1').update(JSON.stringify([threadId, body])).digest('hex').slice(0, 16)}`;
}

function pendingKey(p) {
    return `pending-${crypto.createHash('sha1').update(JSON.stringify([p.repo, p.number, p.commentId, p.action, p.body])).digest('hex').slice(0, 16)}`;
}

/**
 * Claude's verdict on my existing draft comments: keep, update (new `body`) or delete. An entry
 * without `comment_id` is about the body of the pending review itself (keep or update only).
 */
function parsePending(entries, posted) {
    return (Array.isArray(entries) ? entries : []).filter((p) => p && p.repo && p.number && PENDING_ACTIONS.includes(p.action)).map((p) => {
        const entry = {
            repo: String(p.repo),
            number: Number(p.number),
            // Node id (PRRC_...) or REST/database id: both are matched against the drafts.
            commentId: p.comment_id === undefined || p.comment_id === null || p.comment_id === '' ? null : String(p.comment_id),
            action: p.action,
            body: p.body ? String(p.body).trim() : '',
            duplicateOf: p.duplicate_of ? String(p.duplicate_of) : null,
            note: String(p.note || '').trim(),
        };
        if (!entry.commentId && entry.action === 'delete') entry.action = 'keep';
        if (entry.action === 'update' && !entry.body) entry.action = 'keep';
        entry.key = pendingKey(entry);
        entry.posted = entry.action !== 'keep' && posted.has(entry.key);
        return entry;
    });
}

/** The draft of the pending review an entry targets, by node id or database id. */
function findDraft(pr, commentId) {
    return (pr.pending?.drafts || []).find((d) => d.id === commentId || String(d.databaseId) === commentId) || null;
}

/** Claude's review of the task, as written to the findings file; null when there is none yet. */
function readFindings(storageDir, taskId, postedKeys) {
    const file = findingsPath(storageDir, taskId);
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
    const at = fs.statSync(file).mtimeMs;
    let data;
    try {
        data = JSON.parse(raw);
    } catch (e) {
        return { at, error: `The findings file is not valid JSON (${e.message}).`, close: [], rebase: [], findings: [], prs: [], threads: [], pending: [] };
    }
    const posted = new Set(postedKeys);
    const findings = (Array.isArray(data.findings) ? data.findings : []).filter((f) => f && f.repo && f.number && f.body).map((f) => {
        const finding = {
            repo: String(f.repo),
            number: Number(f.number),
            path: f.path ? String(f.path) : null,
            line: Number(f.line) || null,
            startLine: Number(f.start_line) || null,
            side: f.side === 'LEFT' ? 'LEFT' : 'RIGHT',
            severity: SEVERITIES.includes(f.severity) ? f.severity : 'issue',
            body: String(f.body).trim(),
        };
        finding.key = findingKey(finding);
        finding.posted = posted.has(finding.key);
        return finding;
    });
    return {
        at,
        verdict: data.verdict ? String(data.verdict) : '',
        summary: data.summary ? String(data.summary) : '',
        // PRs Claude thinks should be closed: shown first, before any finding.
        close: prList(data.close),
        // PRs whose only remaining issue is that they conflict with or lag behind their target branch.
        rebase: prList(data.rebase),
        prs: (Array.isArray(data.prs) ? data.prs : []).map((p) => ({
            repo: String(p.repo), number: Number(p.number), head: p.head ? String(p.head) : null, summary: String(p.summary || ''),
        })),
        findings,
        // Claude's reading of the earlier threads, keyed by thread id in the card.
        threads: (Array.isArray(data.threads) ? data.threads : []).filter((t) => t && t.id && THREAD_STATUSES.includes(t.status)).map((t) => {
            const reply = t.reply ? String(t.reply).trim() : '';
            const key = reply ? replyKey(String(t.id), reply) : null;
            return { id: String(t.id), status: t.status, note: String(t.note || '').trim(), reply, key, posted: Boolean(key && posted.has(key)) };
        }),
        pending: parsePending(data.pending, posted),
    };
}

/** The `close` and `rebase` entries of the findings file: { repo, number, reason }, malformed ones dropped. */
function prList(entries) {
    return (Array.isArray(entries) ? entries : []).filter((c) => c && c.repo && c.number).map((c) => ({
        repo: String(c.repo), number: Number(c.number), reason: String(c.reason || '').trim(),
    }));
}

/**
 * Apply Claude's verdicts on my existing drafts of the PR: replace the review body, edit or
 * delete draft comments. Still nothing is submitted. Returns the keys applied and the errors.
 */
async function applyPendingActions(token, pr, entries) {
    const applied = [];
    const errors = [];
    for (const p of entries) {
        try {
            if (!p.commentId) {
                if (!pr.pending) throw new Error('no pending review any more');
                await graphql(token,
                    'mutation($id: ID!, $body: String!) { updatePullRequestReview(input: { pullRequestReviewId: $id, body: $body }) { pullRequestReview { id } } }',
                    { id: pr.pending.id, body: p.body });
                // createDraftReview appends to the body: let it start from the new one.
                pr.pending.body = p.body;
            } else {
                const draft = findDraft(pr, p.commentId);
                if (!draft) throw new Error(`draft ${p.commentId} not found (already deleted or submitted?)`);
                if (p.action === 'update') {
                    await graphql(token,
                        'mutation($id: ID!, $body: String!) { updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $id, body: $body }) { pullRequestReviewComment { id } } }',
                        { id: draft.id, body: p.body });
                } else {
                    await graphql(token,
                        'mutation($id: ID!) { deletePullRequestReviewComment(input: { id: $id }) { pullRequestReview { id } } }',
                        { id: draft.id });
                }
            }
            applied.push(p.key);
        } catch (e) {
            errors.push(`${p.action} ${p.commentId || 'review body'}: ${e.message}`);
        }
    }
    return { applied, errors };
}

// --------------------------------------------------------------- draft reviews

function location(f) {
    if (!f.path) return '';
    if (!f.line) return `\`${f.path}\`: `;
    return `\`${f.path}:${f.startLine && f.startLine !== f.line ? `${f.startLine}-` : ''}${f.line}\`: `;
}

/**
 * Add the findings, and the replies to earlier threads, to my pending review of the PR
 * (created when there is none), never submitting it. Findings GitHub cannot anchor (line
 * outside the diff) and general ones go in the review body. Returns { anchored, inBody } counts,
 * the keys of the replies added and the errors of those GitHub refused.
 */
async function createDraftReview(token, pr, findings, prSummary, replies = []) {
    let reviewId = pr.pending?.id;
    let body = pr.pending?.body || '';
    if (!reviewId) {
        // No `event`: the review stays PENDING, visible only to me.
        const created = await graphql(token,
            'mutation($pr: ID!, $body: String) { addPullRequestReview(input: { pullRequestId: $pr, body: $body }) { pullRequestReview { id state } } }',
            { pr: pr.id, body: prSummary || '' });
        const review = created.addPullRequestReview.pullRequestReview;
        if (review.state !== 'PENDING') {
            throw new Error(`GitHub created a ${review.state} review instead of a pending one`);
        }
        reviewId = review.id;
        body = prSummary || '';
    }
    const extra = [];
    let anchored = 0;
    for (const f of findings) {
        if (!f.path || !f.line) {
            extra.push(f);
            continue;
        }
        const input = { pullRequestReviewId: reviewId, path: f.path, line: f.line, side: f.side, body: f.body };
        if (f.startLine && f.startLine < f.line) {
            Object.assign(input, { startLine: f.startLine, startSide: f.side });
        }
        try {
            await graphql(token,
                'mutation($input: AddPullRequestReviewThreadInput!) { addPullRequestReviewThread(input: $input) { thread { id } } }',
                { input });
            anchored++;
        } catch {
            // Mostly "line must be part of the diff": keep it in the body.
            extra.push(f);
        }
    }
    if (extra.length) {
        const notes = extra.map((f) => `- ${location(f)}${f.body.replace(/\n/g, '\n  ')}`).join('\n');
        const newBody = [body.trim(), notes].filter(Boolean).join('\n\n');
        await graphql(token,
            'mutation($id: ID!, $body: String!) { updatePullRequestReview(input: { pullRequestReviewId: $id, body: $body }) { pullRequestReview { id } } }',
            { id: reviewId, body: newBody });
    }
    const replied = [];
    const replyErrors = [];
    for (const r of replies) {
        try {
            await graphql(token,
                'mutation($input: AddPullRequestReviewThreadReplyInput!) { addPullRequestReviewThreadReply(input: $input) { comment { id } } }',
                { input: { pullRequestReviewId: reviewId, pullRequestReviewThreadId: r.id, body: r.reply } });
            replied.push(r.key);
        } catch (e) {
            replyErrors.push(e.message);
        }
    }
    return { anchored, inBody: extra.length, replied, replyErrors };
}

// ---------------------------------------------------------------------- prompt

function threadLines(open, login) {
    const lines = [];
    for (const pr of open) {
        for (const t of pr.threads || []) {
            const where = t.wholeFile ? `${t.path} (whole file)` : `${t.path}:${t.line ?? '?'}`;
            lines.push(`[thread ${t.id}] ${pr.repo}#${pr.number} ${where}${t.outdated ? ' (outdated: the code changed since)' : ''}, started by ${t.mine ? 'me' : t.comments[0].author}`);
            for (const c of t.comments) {
                const body = c.body.trim().length > MAX_THREAD_COMMENT ? `${c.body.trim().slice(0, MAX_THREAD_COMMENT)}…` : c.body.trim();
                lines.push(`  ${c.author === login ? 'me' : c.author} (${c.created.slice(0, 10)}): ${body.replace(/\n/g, '\n    ')}`);
            }
        }
    }
    return lines;
}

function clip(text, max) {
    const t = String(text || '').trim();
    return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** My pending (unsubmitted) reviews: their body and each draft comment, with its id. */
function pendingLines(open) {
    const lines = [];
    for (const pr of open.filter((p) => p.pending)) {
        lines.push(`[pending review] ${pr.repo}#${pr.number}, body:`);
        lines.push(`  ${clip(pr.pending.body, MAX_DRAFT_COMMENT).replace(/\n/g, '\n  ') || '(empty)'}`);
        for (const d of pr.pending.drafts || []) {
            const where = `${d.path}:${d.startLine && d.startLine !== d.line ? `${d.startLine}-` : ''}${d.line ?? '?'}`;
            lines.push(`[draft ${d.id}] ${pr.repo}#${pr.number} ${where}${d.reply ? ' (reply in a thread)' : ''}:`);
            lines.push(`  ${clip(d.body, MAX_DRAFT_COMMENT).replace(/\n/g, '\n  ')}`);
        }
    }
    return lines;
}

function reviewTaskPrompt({ task, prs, runbot, root, file, login }) {
    const open = prs.filter((p) => p.state === 'open');
    const threads = threadLines(open, login);
    const drafts = pendingLines(open);
    const pendingSection = drafts.length
        ? [
            '',
            'My pending review(s), not submitted yet (only I see them): their body and draft comments:',
            ...drafts,
            '',
            'Check each draft against the PR head and your own findings, and give it a `pending` entry (`comment_id` is the',
            'id after `draft`; no `comment_id` for the review body):',
            '- `keep`: still right, and nothing to add.',
            '- `update`: still relevant but wrong, incomplete or overlapping one of your points: give the whole new `body`.',
            '  For the review body, update it when your PR summary or a whole-PR remark should change it.',
            '- `delete`: fixed at the head, wrong, or a duplicate of another draft (`duplicate_of`: the draft kept).',
            'Do not repeat in `findings` a point a draft already makes (update that draft instead): findings are only for',
            'new points, and become new draft comments. Same for the thread replies: a draft reply already in a thread counts.',
        ]
        : [];
    const threadSection = threads.length
        ? [
            '',
            `Earlier review threads, still unresolved, that I (${login}) started or replied in:`,
            ...threads,
            '',
            'Check where each one stands at the PR head (the code, and the replies), and give it a `threads` entry:',
            '- `addressed`: the point is fixed in the code, or the reply settles it; I will resolve the thread.',
            '- `answered`: someone replied (an answer to my question, a disagreement, a question to me) and I must read it.',
            '  Say in `note` whether the answer holds. Draft a `reply` when one is needed (a follow-up, an objection, the',
            '  answer to their question), in my voice, short; none when the answer is fine and nothing is left to say.',
            '- `open`: neither: not fixed, nothing new to read.',
            '`note` is one or two sentences: what changed (commit, file) or what is still missing. Do not raise these points',
            'again as findings.',
        ]
        : [];
    const prLines = open.map((p) => {
        const checkout = LOCAL_REPOS[p.repo] ? ` Local checkout: ${root}/${LOCAL_REPOS[p.repo]}.` : ' No local checkout: read files through `gh api`.';
        return `- ${p.repo}#${p.number} "${p.title}" by ${p.author} (${p.url}), ${p.branch} into ${p.base}, head ${p.headSha}.${checkout}`;
    });
    const failing = (runbot?.builds || []).filter((b) => ['ko', 'warn', 'killed'].includes(b.state));
    const runbotLines = failing.length
        ? [
            '',
            `Runbot batch ${runbot.batch.id} (${runbot.batch.url}) has failing builds: ${failing.map((b) => `${b.trigger} (build ${b.id}, ${b.state})`).join(', ')}.`,
            'Its HTML pages are not open to bots: read them through the JSON API (https://runbot.odoo.com/runbot/api, e.g.',
            '/runbot/api/build/<id>?depth=1&logs=errors). Report the failures these PRs cause as findings; ignore known or random errors.',
        ]
        : [];
    const schema = JSON.stringify({
        task: task.id,
        verdict: 'approve | rebase | changes needed | questions | close',
        summary: 'two or three sentences on the whole task',
        close: [{ repo: 'odoo/odoo', number: 123, reason: 'why it should be closed rather than reviewed' }],
        rebase: [{ repo: 'odoo/odoo', number: 123, reason: 'what it conflicts with, or why it must be rebased' }],
        prs: [{ repo: 'odoo/odoo', number: 123, head: 'the head sha you reviewed', summary: 'review body for this PR: what it does, overall opinion' }],
        findings: [{
            repo: 'odoo/odoo', number: 123, path: 'addons/x/models/y.py', line: 42, start_line: 40, side: 'RIGHT',
            severity: 'bug | issue | question | nit', body: 'the comment, as I would post it',
        }],
        ...(threads.length ? {
            threads: [{ id: 'the thread id, e.g. PRRT_kwDO...', status: 'addressed | answered | open', note: 'where it stands', reply: 'optional' }],
        } : {}),
        ...(drafts.length ? {
            pending: [{
                repo: 'odoo/odoo', number: 123, comment_id: 'the draft id, e.g. PRRC_kwDO... (omit for the review body)',
                action: 'keep | update | delete', body: 'the new text, for update', duplicate_of: 'optional: the draft kept', note: 'why',
            }],
        } : {}),
    }, null, 2);
    return [
        ...(task.isPr
            ? [
                `Review the PR ${task.id} "${task.name}" (${task.url}), with the PRs of the same branch, which await my review:`,
                ...prLines,
                '',
                'It has no odoo.com task: its description is the spec the PRs must meet. When it leaves the purpose unclear,',
                'say so in a `question` finding rather than guessing it.',
            ]
            : [
                `Review the odoo.com task #${task.id} "${task.name}" (${task.url}) and its PRs, which await my review:`,
                ...prLines,
                '',
                `Task stage: ${task.stage || 'none'}. If the task turns out to be cancelled, do not review: list the PRs in \`close\`.`,
                '',
                'The task description, the spec the PRs must meet:',
            ]),
        '"""',
        task.description || '(no description)',
        '"""',
        ...runbotLines,
        ...threadSection,
        ...pendingSection,
        '',
        'The local checkouts are on my own branches: do not check out, reset or modify anything there. Fetch each PR head',
        'without checking it out (`git -C <checkout> fetch https://github.com/<repo> pull/<number>/head`) and read files',
        'with `git show <head sha>:<path>` when the diff (`gh pr diff <number> -R <repo>`) does not give enough context.',
        '',
        'How to proceed:',
        '1. Read each PR description, commits and existing discussion (`gh pr view <number> -R <repo> --comments`,',
        '   `gh api repos/<repo>/pulls/<number>/comments`), then the diffs.',
        '2. Check the PRs together against the task: does the change do what the spec asks, nothing missing, nothing extra?',
        '   Then across repos: odoo changes the enterprise PR relies on, renamed or removed fields/models/xmlids without an',
        '   upgrade script, upgrade scripts that do not match the code.',
        '3. Review with the odoo-review skill (house rules, web guidelines, security), plus hr-upgrade-scripts for upgrade',
        '   scripts. Bugs first: wrong behaviour, missed cases, multi-company, access rights, performance, weak tests.',
        '   Check the callers and overrides of what changes. Skip what the linters catch and points already raised.',
        '   Scope: I own the HR apps (hr*, l10n_*_hr*, their upgrade scripts). When the PRs touch many apps beyond HR (a',
        '   cross-app refactor, a mass rename, a framework change), review only the HR part: findings only on HR files,',
        '   and on other files only where they break HR. Say in `summary` that you limited the review to HR.',
        '4. Do not post anything on GitHub and do not change any file in the checkouts.',
        `5. Write the review to ${file} (create the directory), as JSON:`,
        schema,
        '   - `line` is the line number in the PR head version of the file (`side` RIGHT) or, for a removed line, in the',
        '     base version (`side` LEFT); it must be inside a diff hunk, else GitHub cannot attach the comment.',
        '     `start_line` only for a range. Omit `path` and `line` for a remark on the PR as a whole.',
        '   - `body` is written to the PR author, in English, short and concrete, with a suggestion when there is one',
        '     (GitHub ```suggestion blocks are welcome). One finding per point, most important first.',
        '   - `close` lists the PRs that look like they should be closed rather than fixed: the task is cancelled, the fix',
        '     is already merged in the target branch (say by which commit or PR), another PR supersedes it, or it has',
        '     nothing left to do. Leave it out (or empty) otherwise; set `verdict` to `close` when every PR is in it.',
        '   - `rebase` lists the open PRs that must be rebased: they conflict with their target branch, or something merged',
        '     there since changes what they must do (say what). Write no finding for that. Set `verdict` to `rebase` when',
        '     a rebase is the only thing left to do on every PR; leave it out (or empty) when no rebase is needed.',
        '   The dashboard turns this file into draft reviews I read and submit myself.',
        '6. End with the verdict and a one-line summary per finding.',
    ].join('\n');
}

function quoted(text) {
    return ['"""', String(text || '').trim() || '(empty)', '"""'];
}

/**
 * A Claude Code conversation about one comment of the task review: a finding, or Claude's verdict
 * on one of my drafts (or on the review body). It ends on "My question:", left for me to fill in:
 * a question, a doubt, an objection to the comment.
 */
function askCommentPrompt({ task, pr, finding, pending, draft, root, file }) {
    const entry = finding || pending;
    const prLine = pr
        ? `${pr.repo}#${pr.number} "${pr.title}" by ${pr.author} (${pr.url}), ${pr.branch} into ${pr.base}, head ${pr.headSha}.`
            + (LOCAL_REPOS[pr.repo] ? ` Local checkout: ${root}/${LOCAL_REPOS[pr.repo]}.` : ' No local checkout: read files through `gh api`.')
        : `${entry.repo}#${entry.number} (not an open PR of the task any more).`;
    const lines = [
        task.isPr
            ? `A question about a comment of my review of the PR ${task.id} "${task.name}" (${task.url}) and its branch, on the PR`
            : `A question about a comment of my review of the odoo.com task #${task.id} "${task.name}" (${task.url}), on the PR`,
        prLine,
        '',
    ];
    let where = '';
    if (finding) {
        where = finding.path
            ? `${finding.path}${finding.line ? `:${finding.startLine && finding.startLine !== finding.line ? `${finding.startLine}-` : ''}${finding.line}` : ''}${finding.side === 'LEFT' ? ' (base version, removed lines)' : ''}`
            : 'the PR as a whole';
        lines.push(
            `The comment is ${finding.severity === 'issue' ? 'an' : 'a'} ${finding.severity} found by your review of the task, ${finding.posted
                ? 'already added to my pending review on GitHub (only I see it)'
                : 'not drafted on GitHub yet'}, on ${where}:`,
            ...quoted(finding.body),
        );
        const target = (finding.excerpt?.rows || []).filter((r) => r.target);
        if (target.length) {
            lines.push('', `The code it targets, at the PR head${finding.excerpt.inDiff ? '' : ' (outside the diff)'}:`, '```');
            lines.push(...target.map((r) => `${r.no ?? ''}${r.sign === ' ' ? ' ' : r.sign} ${r.text}`), '```');
        }
    } else {
        const what = pending.commentId
            ? `a draft comment of my pending review (${pending.commentId}${draft ? `, on ${draft.path}:${draft.startLine && draft.startLine !== draft.line ? `${draft.startLine}-` : ''}${draft.line ?? '?'}${draft.reply ? ', a reply in a thread' : ''}` : ', not found in the pending review any more'})`
            : 'the body of my pending review';
        where = !pending.commentId ? 'the review body'
            : draft ? `${draft.path}:${draft.startLine && draft.startLine !== draft.line ? `${draft.startLine}-` : ''}${draft.line ?? '?'}`
                : pending.commentId;
        const current = pending.commentId ? draft?.body : pr?.pending?.body;
        lines.push(`The comment is ${what}, only visible to me until I submit it. Its current text:`, ...quoted(current));
        lines.push('', `Your review said to ${pending.action} it${pending.note ? `: ${pending.note}` : '.'}`);
        if (pending.action === 'update') lines.push('With this new text:', ...quoted(pending.body));
        if (pending.posted) lines.push(`That ${pending.action} is already applied on GitHub.`);
    }
    lines.push(
        '',
        task.isPr ? `The description of ${task.id}, the spec the PR must meet:` : 'The task description, the spec the PR must meet:',
        '"""',
        task.description || '(no description)',
        '"""',
        '',
        'How to answer:',
        '- Check the code at the PR head (`git -C <checkout> fetch https://github.com/<repo> pull/<number>/head`, then',
        '  `git show <head sha>:<path>`), the callers and the spec, rather than trusting the comment. If it is wrong,',
        '  overstated or unclear, say so plainly; if it holds, say why, with the concrete case.',
        '- Do not post anything on GitHub, and do not check out, reset or modify anything in the local checkouts.',
        `- If we agree the comment should change, offer to update its entry in ${file}, and only that entry once I agree:`,
        finding
            ? '  the finding\'s `body` (or remove the finding).'
            : `  its \`pending\` entry (${pending.commentId ? `\`comment_id\` ${pending.commentId}` : 'the one without `comment_id`'}): \`action\` \`update\` with the whole new \`body\`${pending.commentId ? ', or `delete`' : ''}, and a \`note\`.`,
        '  Keep the rest of the file as is: the dashboard reloads it.',
        (finding?.posted || pending?.posted)
            ? '  It is already on GitHub, so the file no longer drives it: give me the new text to paste there instead.'
            : '',
        '',
        `My question about the comment on ${where}:`,
        '',
    );
    return lines.filter((l, i, all) => l !== '' || all[i - 1] !== '' || i === all.length - 1).join('\n');
}

module.exports = {
    LOCAL_REPOS, parseTaskId, parseReviewKey, isPrKey, readTask, readPrTask, findTaskPrs, findPrKeyPrs, mainBranch, myOpenThreads, findingsPath, readFindings, addFindingExcerpts, createDraftReview, reviewTaskPrompt,
    applyPendingActions, findDraft, askCommentPrompt,
};
