// "Runbot Errors" card: the open runbot errors assigned to me (by GitHub login), read from the
// runbot JSON API. A local branch is linked to an error by its name or its commit messages
// (`runbot-123456`, see RUNBOT_RE in git.js).

const { api, RUNBOT, API } = require('./runbot');
const { runClaude } = require('./summary');

// The errors route caps `limit` at 50.
const PAGE = 50;
const PARALLEL_PAGES = 4;

const errorUrl = (id) => `${RUNBOT}/odoo/error/${id}`;

/** Every open error (those seen in more than one build), page by page. */
async function fetchOpenErrors() {
    const errors = [];
    for (let offset = 0; ; offset += PAGE * PARALLEL_PAGES) {
        const pages = await Promise.all(Array.from({ length: PARALLEL_PAGES }, (_, i) => api('errors', {
            sort: 'last_seen_date desc', limit: PAGE, offset: offset + i * PAGE,
        })));
        errors.push(...pages.flat());
        if (pages.some((page) => page.length < PAGE)) {
            return errors;
        }
    }
}

/** "saas-19.4" -> 19.4, "20.0" -> 20, "master" last. */
function versionKey(version) {
    if (version === 'master') return Infinity;
    return Number(version.replace(/^saas-/, '')) || Infinity;
}

/**
 * Module of the failing code, and the repo the error was logged from (`/data/build/<repo>/...`):
 * a fallback for the repo of the module, which can differ (an enterprise test failing in odoo's test framework).
 */
function failingCode(contents) {
    for (const c of contents) {
        // Runbot gives false, not null, for an empty field.
        const module = (c.canonical_tag || '').match(/^\/(\w+)\//)?.[1]
            || (c.module_name || '').replace(/^odoo\.addons\./, '').match(/^(\w+)\./)?.[1];
        const repo = (c.file_path || '').match(/^\/data\/build\/(odoo|enterprise|upgrade)\//)?.[1];
        if (module || repo) {
            return { module: module || null, repo: repo || 'odoo' };
        }
    }
    return { module: null, repo: 'odoo' };
}

/** Runbot's "2026-12-03 05:00:17" (UTC), as ISO; null for false. */
const utc = (date) => (date ? `${date.replace(' ', 'T')}Z` : null);

function toError(e) {
    const versions = e.versions.map((v) => v.version).sort((a, b) => versionKey(a) - versionKey(b));
    const { module, repo } = failingCode(e.contents || []);
    return {
        id: e.id,
        name: e.name,
        url: errorUrl(e.id),
        random: e.random,
        team: e.team || null,
        versions,
        triggers: e.triggers.map((t) => t.name),
        firstSeen: utc(e.first_seen_date),
        lastSeen: utc(e.last_seen_date),
        lastSeenBuildId: e.last_seen_build_id,
        buildCount: e.build_count,
        breakingPr: e.breaking_pr_url || null,
        fixingPr: e.fixing_pr_url || null,
        module,
        repo,
        // Fixed in the lowest version it shows in, then forward-ported.
        version: versions[0] || 'master',
        contents: (e.contents || []).map((c) => ({
            module: c.module_name || null,
            function: c.function || null,
            canonicalTag: c.canonical_tag || null,
            content: c.content || '',
            buildCount: c.build_count,
        })),
    };
}

/** Full errors (the list has no contents nor PRs), most recently seen first. */
async function readErrors(listed) {
    const details = [];
    // The error route takes 50 ids at most.
    for (let i = 0; i < listed.length; i += PAGE) {
        details.push(...await api(`error/${listed.slice(i, i + PAGE).map((e) => e.id).join(',')}`));
    }
    return details.map(toError).sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
}

/** Open errors assigned to `login`, and the unassigned ones of `team` (none without a team). */
async function fetchMyRunbotErrors(login, team) {
    const open = await fetchOpenErrors();
    const [mine, unassigned] = await Promise.all([
        readErrors(open.filter((e) => (e.responsible_github_login || '').toLowerCase() === login.toLowerCase())),
        team ? readErrors(open.filter((e) => !e.assigned && e.team === team)) : [],
    ]);
    return { mine, unassigned };
}

/** `<version>-<module>-fix_runbot_<id>-<trigram>`, like my other branches. */
function errorBranchName(error, trigram) {
    return [error.version, error.module || 'fix', `fix_runbot_${error.id}`, trigram].filter(Boolean).join('-');
}

const MAX_CONTENT = 4000;

/** Prompt for Claude Code to draft a fix of the error on the branch just created for it. */
function runbotErrorPrompt({ error, branch, root }) {
    const contents = error.contents.slice(0, 3).flatMap((c) => [
        `- ${[c.module, c.function].filter(Boolean).join(' / ') || 'error'} (${c.buildCount} builds)`
            + (c.canonicalTag ? `, test tag \`${c.canonicalTag}\`` : ''),
        '```',
        c.content.length > MAX_CONTENT ? `${c.content.slice(0, MAX_CONTENT)}\n[...]` : c.content.trimEnd(),
        '```',
    ]);
    const others = error.repo === 'odoo' ? 'enterprise and upgrade' : error.repo === 'enterprise' ? 'odoo and upgrade' : 'odoo and enterprise';
    return [
        `Draft a fix for the runbot error ${error.id} assigned to me: ${error.url}`,
        `"${error.name}"`,
        `Open in ${error.versions.join(', ')} (triggers: ${error.triggers.join(', ') || 'unknown'}), seen in ${error.buildCount} builds`
            + ` from ${error.firstSeen?.slice(0, 10) || '?'} to ${error.lastSeen?.slice(0, 10) || '?'}${error.random ? '; runbot flags it as random' : ''}.`,
        error.breakingPr ? `Runbot points at this PR as the one that broke it: ${error.breakingPr}.` : '',
        error.fixingPr ? `A fixing PR is already linked: ${error.fixingPr}; check it before doing anything.` : '',
        '',
        `I created the branch ${branch} from origin/${error.version} in ${root}/${error.repo}; ${others} are on their local`,
        `${error.version} branch (upgrade on master), maybe behind origin. Fix it on this branch, in ${error.version}: it gets forward-ported.`,
        '',
        'Error contents:',
        ...contents,
        '',
        'The runbot HTML pages are not accessible to bots: use its JSON API with curl, documented at',
        `${API} (read it first). Routes: ${API}/error/${error.id}, ${API}/build/<id>?depth=1&logs=errors, ${API}/batch/<id>.`,
        '',
        'How to proceed:',
        `1. Read the error through the API. To find what broke it, compare the commits of \`previous_batch_id\` and`,
        `   \`first_seen_batch_id\` of its oldest version; read the logs of the last failing build (${error.lastSeenBuildId}) when needed.`,
        `2. Check it still happens on origin/${error.version} (\`next_batch_id\` false means no batch ran since; it may be fixed`,
        '   already upstream). If it is fixed upstream, find the fixing commit and its PR (the `closes <repo>#<number>` line',
        `   of its message), put ${error.repo} back on its local ${error.version} branch, delete ${branch} (\`git branch -D\`,`,
        '   it holds nothing of mine), say so and stop, ending with the fixing PR as `odoo/<repo>#<number>`',
        '   (e.g. `odoo/enterprise#142352`). If it cannot be reproduced and does not look random, say so and stop.',
        '3. Reproduce locally with the canonical tag (`--test-tags`), only those tests (the hr-payroll-tests skill for payroll',
        '   ones). For a random error, find what makes it non-deterministic (dates, order, timing) instead of retrying.',
        '4. Fix the root cause following the house rules (odoo-guidelines; hr-upgrade-scripts for upgrade scripts). When the',
        `   fix belongs to another repo, create the same branch ${branch} there from origin/${error.version} and fix it there.`,
        '   Rerun the tests.',
        `5. Commit the fix on ${branch}, in each repo where you changed something (never on a version branch): \`git add\``,
        '   the files you changed or created, then one commit per repo with the message `[FIX] <module>: <what>`, two short',
        `   paragraphs (no bullet list, no Co-Authored-By line), and the line \`runbot-${error.id}\` so the dashboard keeps the`,
        '   branch linked to the error. Leave out debug instrumentation and scratch files. Do not push.',
        '6. End with the cause, what you changed, the tests you ran, and the commits you made (repo and sha).',
    ].filter((line, i, lines) => line !== '' || lines[i - 1] !== '').join('\n');
}

// ------------------------------------------------------------- easiest error

const PICKS = 3;
const MAX_CANDIDATES = 30;
const EXCERPT = 1500;
// Signs of an error hard to reproduce: timing, browser, tours, infrastructure.
const HARD_RE = /\b(tour|browser|chrome|websocket|timeout|timed out|deadlock|serializ|concurrent|could not obtain lock|killed|memory|step \S+:contains)/i;

/** Rough ease score, higher is easier: a plain deterministic assertion in one test, seen in few versions. */
function easeScore(error) {
    const text = `${error.name}\n${error.contents.map((c) => c.content).join('\n')}`;
    let score = 0;
    if (!error.random) score += 3;
    if (error.contents.some((c) => c.canonicalTag)) score += 2;
    if (/AssertionError|ValidationError|UserError|KeyError|AttributeError|is a required field/.test(text)) score += 2;
    if (HARD_RE.test(text)) score -= 3;
    if (error.breakingPr) score += 1;
    score -= Math.max(0, error.contents.length - 1);
    score -= Math.max(0, error.versions.length - 2) * 0.5;
    return score;
}

function easiestPrompt(candidates) {
    const parts = [
        'Below are open runbot errors (failing tests of the Odoo CI). Pick the ones that look the easiest to fix:',
        'deterministic, one clear cause visible in the traceback (a missing field value, a wrong assertion, an',
        'access right, a test depending on demo data or on another module), a small change in one place.',
        'Hard: random or timing-dependent errors, browser/tour/websocket failures, infrastructure errors, errors',
        'with many different messages or in many unrelated tests.',
        `Answer with JSON only, no code fence: {"picks": [{"id": 123, "reason": "why it looks easy, one short sentence", "fix": "the likely fix, one short sentence"}]}.`,
        `${PICKS} picks at most, easiest first, only ids from the list.`,
        '',
    ];
    for (const e of candidates) {
        parts.push(
            `=== Error ${e.id}: ${e.name} ===`,
            `versions ${e.versions.join(', ')}; triggers ${e.triggers.join(', ') || '?'}; ${e.buildCount} builds;`
                + ` ${e.random ? 'flagged random; ' : ''}${e.breakingPr ? `breaking PR ${e.breakingPr}` : 'no breaking PR known'}`,
        );
        for (const c of e.contents.slice(0, 2)) {
            parts.push(c.canonicalTag ? `test ${c.canonicalTag}` : `in ${c.module || '?'}`, c.content.slice(0, EXCERPT).trimEnd());
        }
        parts.push('');
    }
    return parts.join('\n');
}

/**
 * The errors that look the easiest to fix among `errors`: [{ id, reason, fix }], picked by Claude
 * among the best by easeScore, or those alone when Claude cannot be asked (with a note saying so).
 */
async function findEasiestErrors({ errors, claudePath, model }) {
    const candidates = [...errors].sort((a, b) => easeScore(b) - easeScore(a)).slice(0, MAX_CANDIDATES);
    if (!candidates.length) {
        return { picks: [], note: 'No error to choose from.' };
    }
    const ids = new Set(candidates.map((e) => e.id));
    try {
        const answer = await runClaude(claudePath, easiestPrompt(candidates), model);
        const json = String(answer).match(/\{[\s\S]*\}/)?.[0];
        if (!json) throw new Error('unexpected answer from Claude');
        const picks = (JSON.parse(json).picks || [])
            .filter((p) => ids.has(Number(p.id)))
            .slice(0, PICKS)
            .map((p) => ({ id: Number(p.id), reason: String(p.reason || ''), fix: String(p.fix || '') }));
        return { picks, note: `Picked by Claude among ${candidates.length} error(s) without a fix under way.` };
    } catch (e) {
        return {
            picks: candidates.slice(0, PICKS).map((c) => ({ id: c.id, reason: '', fix: '' })),
            note: `Claude failed (${e.message}): ranked by a rough heuristic only.`,
        };
    }
}

// ------------------------------------------------------------------- tasks

// A runbot error link in a task description: /odoo/error/<id> or /odoo/runbot.build.error/<id>.
const ERROR_LINK_RE = /runbot\.odoo\.com\/odoo\/(?:runbot\.build\.)?error\/(\d+)/g;

/** Tasks of the projects linking a runbot error in their description: { errorId: [{ id, name, url }] }. */
async function fetchErrorTasks(client, projectIds) {
    const domain = [['description', 'ilike', 'runbot.odoo.com/odoo/']];
    if (projectIds.length) {
        domain.push(['project_id', 'in', projectIds]);
    }
    const { records } = await client.call('project.task', 'web_search_read', {
        domain,
        specification: { name: {}, description: {}, project_id: { fields: {} } },
        order: 'id desc',
        limit: 1000,
    });
    const byError = {};
    for (const t of records) {
        const url = t.project_id ? `${client.url}/odoo/${t.project_id.id}/tasks/${t.id}` : `${client.url}/odoo/project.task/${t.id}`;
        for (const id of new Set([...(t.description || '').matchAll(ERROR_LINK_RE)].map((m) => Number(m[1])))) {
            (byError[id] ||= []).push({ id: t.id, name: t.name, url });
        }
    }
    return byError;
}

/** "FAIL: TestFoo.test_bar" -> "TestFoo.test_bar": the fallback when Claude cannot summarize. */
const plainName = (error) => error.name.replace(/^(FAIL|ERROR|FAILED)\s*:\s*/i, '').replace(/^Subtest\s+/i, '');

/** Short description of the error for a task title, by Claude from its traceback. */
async function shortErrorDescription(error, { claudePath, model }) {
    const content = error.contents[0]?.content || error.name;
    const prompt = [
        'Write a short title (at most 8 words, no trailing period) for a task fixing this failing Odoo test,',
        'saying what goes wrong rather than naming the test, e.g. "Birthday required in employee rights test".',
        'Answer with the title alone.',
        '',
        error.name,
        content.slice(0, 3000),
    ].join('\n');
    try {
        const title = String(await runClaude(claudePath, prompt, model)).trim().split('\n')[0].replace(/^["']|["'.]$/g, '');
        return title && title.length <= 100 ? title : plainName(error);
    } catch {
        return plainName(error);
    }
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const linkHtml = (url) => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
const PR_LABELS = { odoo: 'PR Com', enterprise: 'PR Ent', upgrade: 'PR Upg' };

/** Odoo's slug of a runbot bundle, as in its page URL: saas-19-4-hr-fix-runbot-940420-arpi-547318. */
function bundleUrl(bundle) {
    const slug = bundle.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return `${RUNBOT}/runbot/bundle/${slug}-${bundle.id}`;
}

/** The task description: the PRs and runbot bundle of the branch (when there is one), then the error as purpose. */
function errorTaskDescription({ error, prs, bundle }) {
    const lines = [
        ...prs.map((pr) => `${PR_LABELS[pr.repo] || `PR ${pr.repo}`}: ${linkHtml(pr.url)}`),
        ...(bundle ? [`Runbot: ${linkHtml(bundleUrl(bundle))}`] : []),
    ];
    return [
        ...lines.map((line) => `<p>${line}</p>`),
        ...(lines.length ? ['<p><br></p>'] : []),
        '<h2>Purpose</h2>',
        `<p>${linkHtml(error.url)}</p>`,
    ].join('');
}

module.exports = {
    fetchMyRunbotErrors, errorBranchName, runbotErrorPrompt, findEasiestErrors,
    fetchErrorTasks, shortErrorDescription, errorTaskDescription,
};
