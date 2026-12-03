// "Current Dev" card, runbot row: the last batch of the branch's bundle on runbot.odoo.com,
// read from its JSON API (the HTML pages are not open to bots; see /runbot/api for the doc).

const RUNBOT = 'https://runbot.odoo.com';
const API = `${RUNBOT}/runbot/api`;
// R&D: the project of the odoo / enterprise / upgrade bundles.
const PROJECT_ID = 1;

const FAILED = ['ko', 'warn', 'killed'];

async function api(route, params = {}) {
    const url = `${API}/${route}?${new URLSearchParams(params)}`;
    let response;
    try {
        response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
        throw new Error(`Cannot reach runbot: ${e.cause?.message || e.message}`);
    }
    if (!response.ok) {
        throw new Error(`runbot returned HTTP ${response.status}`);
    }
    return response.json();
}

const pageUrl = (kind, id) => `${RUNBOT}/runbot/${kind}/${id}`;

function toBuild(build, trigger) {
    const state = build.global_state === 'done'
        ? (build.global_result === 'ok' ? 'ok' : build.global_result)
        : 'running';
    return {
        id: build.id,
        trigger,
        state, // ok, ko, warn, killed, skipped, running
        url: pageUrl('build', build.id),
        // Failing children, one level down: the batch says which sub-test broke.
        children: (build.children || [])
            .filter((c) => FAILED.includes(c.global_result))
            .map((c) => ({ id: c.id, name: (c.description || c.display_name || `Build ${c.id}`).replace(/\*\*/g, ''), result: c.global_result })),
    };
}

/**
 * Last batch of the bundle named after the branch, with its builds per trigger.
 * `localShas` maps repo -> local HEAD, to tell whether the batch ran on these commits.
 * Null when runbot has no such bundle (never pushed).
 */
async function fetchRunbotStatus(branch, localShas) {
    const [bundle] = await api(`bundle/${encodeURIComponent(branch)}`, { project_id: PROJECT_ID });
    if (!bundle) {
        return null;
    }
    const result = { bundle: { id: bundle.id, name: bundle.name, url: pageUrl('bundle', bundle.id) }, batch: null, builds: [] };
    if (!bundle.last_batch) {
        return result;
    }
    const [batch] = await api(`batch/${bundle.last_batch.id}`, { depth: 1, logs: 'none' });
    const commits = Object.fromEntries((batch.commits || []).map((c) => [c.repo, c.sha]));
    const stale = Object.entries(localShas).filter(([repo, sha]) => commits[repo] && commits[repo] !== sha).map(([repo]) => repo);
    result.batch = {
        id: batch.id,
        url: pageUrl('batch', batch.id),
        state: batch.state,
        result: batch.result,
        created: `${batch.create_date.replace(' ', 'T')}Z`,
        baseBatchId: batch.base_reference_batch_id || null,
        commits,
        stale,
    };
    result.builds = (batch.slots || [])
        .filter((slot) => slot.build && !slot.skipped)
        .map((slot) => toBuild(slot.build, slot.trigger.name));
    return result;
}

/** Prompt for Claude Code to analyze, and fix when it is ours, the failing builds of the batch. */
function runbotPrompt({ runbot, builds, root, branch }) {
    const { batch, bundle } = runbot;
    const lines = builds.map((b) => {
        const children = b.children.length
            ? `; failing children: ${b.children.map((c) => `${c.id} "${c.name}" (${c.result})`).join(', ')}`
            : '';
        return `- ${b.trigger}: build ${b.id} (${b.state})${children}`;
    });
    const stale = batch.stale.length
        ? `Careful: the batch ran on older commits than my local HEAD in ${batch.stale.join(', ')}; check whether my local changes already address a failure before fixing it.`
        : 'The batch ran on my local HEAD commits.';
    return [
        `Analyze the failing runbot builds of my branch ${branch} (bundle ${bundle.id}, batch ${batch.id}: ${batch.url}),`,
        `and fix those my change causes. My checkouts are in ${root}/odoo, ${root}/enterprise and ${root}/upgrade. ${stale}`,
        '',
        ...lines,
        '',
        'The runbot HTML pages are not accessible to bots: use its JSON API with curl, documented at',
        `${API} (read it first). Routes: ${API}/build/<id>?depth=1&logs=errors, ${API}/batch/<id>, ${API}/error/<id>.`,
        '',
        'How to proceed:',
        '1. For each failing build, read its error logs and its failing children (fetch children past the depth by id;',
        '   the full text logs are in `log_files`). Note the `canonical_tag` of failing tests.',
        '2. Tell apart what is not mine: a `known_error` still active or flagged random, or the same trigger failing on',
        `   the base batch (${batch.baseBatchId ? `${API}/batch/${batch.baseBatchId}` : 'base_reference_batch_id of the batch'}). Do not fix those, just report them.`,
        '3. For the failures my change causes: reproduce locally with the canonical tag (`--test-tags`), only those tests',
        '   (the hr-payroll-tests skill for payroll ones), fix following the house rules (odoo-guidelines; hr-upgrade-scripts',
        '   for upgrade scripts; ruff / check style rules for style builds), across odoo / enterprise / upgrade when needed,',
        '   and rerun the tests.',
        '4. Leave the changes uncommitted (I amend from the dashboard): no commit, no push.',
        '5. End with, per failing build: the cause, whether it is mine, what you changed, and the tests you ran.',
    ].join('\n');
}

module.exports = { fetchRunbotStatus, runbotPrompt, api, RUNBOT, API };
