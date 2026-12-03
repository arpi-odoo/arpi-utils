// Task Review card, PR without a task: find the odoo.com task it may belong to in the pipe
// (the workDashboard.tasks.projectIds projects). The open tasks are ranked by the words they
// share with the PR, then Claude picks the related ones among the best few by meaning.

const { htmlToText, runClaude } = require('./summary');

const CLOSED_STATES = ['1_done', '1_canceled'];
// Tasks handed to Claude, and the part of each description it reads.
const CANDIDATES = 40;
const EXCERPT = 600;
const MAX_MATCHES = 5;
const STOPWORDS = new Set(`
    the and for with that this from when not are was but have has into its them they then than
    also only can should would will been being which what where who how all any each other
    some such more most very just like use used using make made does done set get add new fix
    imp ref rev mov rem task odoo issue bug spec purpose user users http https www com github
    pull see now still there their here our out per via
`.split(/\s+/).filter(Boolean));

/** Lowercase words of a text, identifiers kept whole and split on "_" and ".". */
function words(text) {
    const out = [];
    for (const token of String(text || '').toLowerCase().match(/[a-z][a-z0-9_.]{2,}/g) || []) {
        const parts = token.split(/[_.]/).filter((p) => p.length > 2);
        for (const w of parts.length > 1 ? [token, ...parts] : [token]) {
            if (!STOPWORDS.has(w) && !/^\d/.test(w)) out.push(w);
        }
    }
    return out;
}

async function readPipeTasks(client, projectIds) {
    const domain = [['state', 'not in', CLOSED_STATES]];
    if (projectIds.length) {
        domain.push(['project_id', 'in', projectIds]);
    }
    const { records } = await client.call('project.task', 'web_search_read', {
        domain,
        specification: {
            name: {},
            description: {},
            project_id: { fields: { display_name: {} } },
            stage_id: { fields: { display_name: {} } },
            user_ids: { fields: { display_name: {} } },
        },
        order: 'id desc',
        limit: 3000,
    });
    return records.map((t) => ({
        id: t.id,
        name: t.name,
        description: htmlToText(t.description),
        stage: t.stage_id ? t.stage_id.display_name : null,
        assignees: t.user_ids.map((u) => u.display_name),
        url: t.project_id ? `${client.url}/odoo/${t.project_id.id}/tasks/${t.id}` : `${client.url}/odoo/project.task/${t.id}`,
    }));
}

/** The tasks sharing the most (and the rarest) words with the PR text; a title word counts thrice. */
function rankByWords(tasks, prText) {
    const docs = tasks.map((t) => ({ task: t, title: new Set(words(t.name)), body: new Set(words(t.description)) }));
    const df = new Map();
    for (const d of docs) {
        for (const w of new Set([...d.title, ...d.body])) df.set(w, (df.get(w) || 0) + 1);
    }
    const query = new Set(words(prText));
    const scored = docs.map((d) => {
        let score = 0;
        for (const w of query) {
            if (!df.has(w)) continue;
            const idf = Math.log(1 + docs.length / df.get(w));
            score += (d.title.has(w) ? 3 : 0) * idf + (d.body.has(w) ? 1 : 0) * idf;
        }
        return { task: d.task, score };
    });
    return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
}

function buildPrompt(prs, candidates) {
    const parts = [
        'A GitHub pull request has no odoo.com task id. Find the task(s) below it most likely implements,',
        'by meaning: the same feature, bug or change, not just shared words.',
        `Answer with JSON only, no code fence: {"matches": [{"id": 123, "confidence": "high | medium | low", "reason": "one short sentence"}]}.`,
        `At most ${MAX_MATCHES} matches, best first, only ids from the list; an empty list when none is plausible.`,
        '',
    ];
    for (const pr of prs) {
        parts.push(`=== PR ${pr.repo}#${pr.number}, branch ${pr.branch}: ${pr.title} ===`, pr.body || '(no description)', '');
    }
    parts.push('=== Candidate tasks ===');
    for (const { task } of candidates) {
        const excerpt = task.description.replace(/\s+/g, ' ').slice(0, EXCERPT);
        parts.push(`#${task.id} [${task.stage || 'no stage'}] ${task.name}${excerpt ? `: ${excerpt}` : ''}`);
    }
    return parts.join('\n');
}

function parseMatches(text, byId) {
    const json = String(text).match(/\{[\s\S]*\}/)?.[0];
    if (!json) throw new Error('unexpected answer from Claude');
    const { matches } = JSON.parse(json);
    return (Array.isArray(matches) ? matches : [])
        .filter((m) => byId.has(Number(m.id)))
        .slice(0, MAX_MATCHES)
        .map((m) => ({
            ...byId.get(Number(m.id)),
            confidence: ['high', 'medium', 'low'].includes(m.confidence) ? m.confidence : 'low',
            reason: String(m.reason || ''),
        }));
}

/**
 * Tasks of the pipe the PRs may belong to: [{ id, name, stage, assignees, url, confidence, reason }],
 * plus a note when Claude could not be asked and the word ranking is shown instead.
 * `prs` are the PRs of the card ({ repo, number, branch, title, body }).
 */
async function searchTaskForPrs({ client, projectIds, prs, claudePath, model }) {
    const tasks = await readPipeTasks(client, projectIds);
    const prText = prs.map((p) => `${p.title}\n${p.title}\n${p.branch.replace(/[-]/g, ' ')}\n${p.body || ''}`).join('\n');
    const candidates = rankByWords(tasks, prText).slice(0, CANDIDATES);
    const scope = `${tasks.length} open task(s) of the pipe`;
    if (!candidates.length) {
        return { matches: [], note: `No word in common with the ${scope}.` };
    }
    const byId = new Map(candidates.map(({ task }) => [task.id, {
        id: task.id, name: task.name, stage: task.stage, assignees: task.assignees, url: task.url,
    }]));
    try {
        const answer = await runClaude(claudePath, buildPrompt(prs, candidates), model);
        const matches = parseMatches(answer, byId);
        return { matches, note: matches.length ? `Picked by Claude among ${scope}.` : `Claude found no related task among ${scope}.` };
    } catch (e) {
        return {
            matches: candidates.slice(0, MAX_MATCHES).map(({ task }) => ({ ...byId.get(task.id), confidence: null, reason: '' })),
            note: `Claude failed (${e.message}): ranked by shared words only.`,
        };
    }
}

module.exports = { searchTaskForPrs, rankByWords, words };
