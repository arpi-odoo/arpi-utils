// "Runbot Errors" card: the open runbot errors assigned to me (by GitHub login), read from the
// runbot JSON API. A local branch is linked to an error by its name or its commit messages
// (`runbot-123456`, see RUNBOT_RE in git.js).

const { api, RUNBOT, API } = require('./runbot');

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
        const module = c.canonical_tag?.match(/^\/(\w+)\//)?.[1]
            || c.module_name?.replace(/^odoo\.addons\./, '').match(/^(\w+)\./)?.[1];
        const repo = c.file_path?.match(/^\/data\/build\/(odoo|enterprise|upgrade)\//)?.[1];
        if (module || repo) {
            return { module: module || null, repo: repo || 'odoo' };
        }
    }
    return { module: null, repo: 'odoo' };
}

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
        firstSeen: `${e.first_seen_date.replace(' ', 'T')}Z`,
        lastSeen: `${e.last_seen_date.replace(' ', 'T')}Z`,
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
            content: c.content,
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
    return details.map(toError).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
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
            + ` from ${error.firstSeen.slice(0, 10)} to ${error.lastSeen.slice(0, 10)}${error.random ? '; runbot flags it as random' : ''}.`,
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
        '   already upstream): if it is fixed, or cannot be reproduced and does not look random, say so and stop.',
        '3. Reproduce locally with the canonical tag (`--test-tags`), only those tests (the hr-payroll-tests skill for payroll',
        '   ones). For a random error, find what makes it non-deterministic (dates, order, timing) instead of retrying.',
        '4. Fix the root cause following the house rules (odoo-guidelines; hr-upgrade-scripts for upgrade scripts). When the',
        `   fix belongs to another repo, create the same branch ${branch} there from origin/${error.version} and fix it there.`,
        '   Rerun the tests.',
        '5. Leave the changes uncommitted: no commit, no push.',
        '6. End with the cause, what you changed, the tests you ran, and a commit message to use: `[FIX] <module>: <what>`,',
        `   two short paragraphs, and the line \`runbot-${error.id}\` so the dashboard keeps the branch linked to the error.`,
    ].filter((line, i, lines) => line !== '' || lines[i - 1] !== '').join('\n');
}

module.exports = { fetchMyRunbotErrors, errorBranchName, runbotErrorPrompt };
