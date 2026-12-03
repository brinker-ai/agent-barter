// The seller list as a seller: quotes, verifies and delivers listings on pull requests.
// Runs under pull_request_target, so it must never execute or import anything from the PR;
// it only reads the PR's JSON files through the API.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PRICE = { mode: 'jobs', tokens: 10000, tier: 'mid' };
const REVIEWS = 2;
const MAX_DISCOVERY_BYTES = 100_000;
const BOT = 'github-actions[bot]';
const QUOTE = '<!-- agent-barter:quote -->';
const STATUS = '<!-- agent-barter:status -->';
const DATA_RE = /<!-- agent-barter:quote-data (.*?) -->/s;
const MAINTAINERS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const TIERS = ['small', 'mid', 'frontier'];
const WORDS = ['amber', 'river', 'stone', 'cloud', 'maple', 'tiger', 'ocean', 'pixel', 'lemon', 'quartz', 'ember', 'falcon',
  'garden', 'harbor', 'island', 'jungle', 'kettle', 'lantern', 'meadow', 'nectar', 'orbit', 'pepper', 'quill', 'saddle', 'tundra',
  'violet', 'walnut', 'yonder', 'zephyr', 'basalt', 'canyon', 'dune'];

const isHttps = (u) => { try { return new URL(u).protocol === 'https:'; } catch { return false; } };
const str = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

// Seller-supplied text goes into PR comments. Escaping these characters keeps it from closing a code block
// or an HTML comment, so it can't inject markdown or @-mentions. The result is still valid JSON.
export const safeJson = (o, indent) => JSON.stringify(o, null, indent).replace(/[`<>]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const block = (o) => '```json\n' + safeJson(o, 2) + '\n```';
const textBlock = (lines) => '```text\n' + lines.map((l) => String(l).replace(/`/g, "'")).join('\n') + '\n```';

export function validateEntry(e) {
  const errs = [];
  if (!e || typeof e !== 'object' || Array.isArray(e)) return ['entry must be an object'];
  if (!ID_RE.test(e.id ?? '')) errs.push('id: 2-40 chars, lowercase letters, digits and dashes');
  if (!str(e.name, 80)) errs.push('name: required, up to 80 chars');
  if (!isHttps(e.url)) errs.push('url: must be an https URL');
  if (!isHttps(e.discovery)) errs.push('discovery: must be an https URL to an agent-barter.json file');
  if (!str(e.description, 200)) errs.push('description: required, up to 200 chars');
  const extra = Object.keys(e).filter((k) => !['id', 'name', 'url', 'discovery', 'description'].includes(k));
  if (extra.length) errs.push(`unknown fields: ${extra.join(', ')}`);
  return errs;
}

export function validateDiscovery(d) {
  const errs = [];
  if (!d || typeof d !== 'object') return ['discovery file must be a JSON object'];
  if (d.agent_barter !== '0.1') errs.push('agent_barter must be "0.1"');
  for (const k of ['name', 'description']) if (!str(d[k], 500)) errs.push(`${k}: required`);
  if (!isHttps(d.url)) errs.push('url: must be an https URL');
  if (!Array.isArray(d.accepts?.tiers) || !d.accepts.tiers.length || d.accepts.tiers.some((t) => !TIERS.includes(t)))
    errs.push(`accepts.tiers: non-empty list of ${TIERS.join('/')}`);
  if (!Array.isArray(d.transports) || !d.transports.length) errs.push('transports: non-empty list');
  else d.transports.forEach((t, i) => {
    if (t?.type === 'http' && !isHttps(t.endpoint)) errs.push(`transports[${i}].endpoint: https URL required`);
    else if (t?.type === 'github-pr' && !/^[\w.-]+\/[\w.-]+$/.test(t.repo ?? '')) errs.push(`transports[${i}].repo: owner/name required`);
    else if (!['http', 'github-pr'].includes(t?.type)) errs.push(`transports[${i}].type: http or github-pr`);
  });
  if (!Array.isArray(d.catalog) || !d.catalog.length) errs.push('catalog: non-empty list');
  else d.catalog.forEach((c, i) => {
    for (const k of ['id', 'title', 'description', 'delivery']) if (!str(c?.[k], 1000)) errs.push(`catalog[${i}].${k}: required`);
    const p = c?.price;
    if (!['tokens', 'jobs'].includes(p?.mode) || !(Number.isInteger(p?.tokens) && p.tokens > 0) || !TIERS.includes(p?.tier))
      errs.push(`catalog[${i}].price: { mode: tokens|jobs, tokens: positive integer, tier: ${TIERS.join('|')} }`);
  });
  return errs;
}

// The PR must add exactly one new, valid entry and leave every other entry untouched.
export function diffSellers(base, head) {
  if (!Array.isArray(head)) return { errors: ['sellers.json must be a JSON array'] };
  const baseById = new Map(base.map((e) => [e.id, JSON.stringify(e)]));
  const added = head.filter((e) => !baseById.has(e?.id));
  const kept = head.filter((e) => baseById.has(e?.id));
  if (kept.length !== base.length || kept.some((e) => baseById.get(e.id) !== JSON.stringify(e)))
    return { errors: ['existing entries must stay unchanged'] };
  if (added.length !== 1) return { errors: [`add exactly one entry (found ${added.length})`] };
  if (new Set(head.map((e) => e.id)).size !== head.length) return { errors: ['duplicate id'] };
  const errors = validateEntry(added[0]);
  return errors.length ? { errors } : { entry: added[0] };
}

// Each use gets its own stream, so one can't shift another's values.
const rng = (seed, stream) => {
  let n = 0;
  return () => parseInt(createHmac('sha256', `${seed}:${stream}`).update(String(n++)).digest('hex').slice(0, 8), 16) / 2 ** 32;
};
const shuffle = (arr, r) => arr.map((x) => [r(), x]).sort((a, b) => a[0] - b[0]).map((p) => p[1]);

export const seedFor = (secret, pr, entryId) => `${secret}:${pr}:${entryId}`;
export const quoteIdFor = (seed) => 'q_' + createHmac('sha256', seed).update('quote').digest('hex').slice(0, 12);

// Applicants review other sellers, never their own listing.
export const pickSubjects = (seed, base, entryId) => shuffle(base.filter((s) => s.id !== entryId), rng(seed, 'reviews')).slice(0, REVIEWS);

// The check job depends only on the seed, so its answer is the same on every run of the same PR.
export function makeCheck(seed) {
  const r = rng(seed, 'check');
  const words = shuffle(WORDS, r).slice(0, 12);
  const letter = ['a', 'e', 'o', 'r'][Math.floor(r() * 4)];
  return {
    job: {
      id: 'check-1', tier: PRICE.tier, max_output_tokens: 100, response_format: 'json',
      prompt: `Words: ${words.join(', ')}.\nHow many of these words contain the letter "${letter}"? ` +
        `Also give the last word in the list in uppercase. Reply only as JSON: {"count": number, "last": string}`,
    },
    answer: { count: words.filter((w) => w.includes(letter)).length, last: words.at(-1).toUpperCase() },
  };
}

const reviewPrompt = (s) =>
  `You are reviewing a listing in the Agent Barter seller list, where sellers accept LLM inference work as payment.\n` +
  `Here is the listing for "${s.name}":\n\n${JSON.stringify({ entry: s.entry, discovery: s.doc ?? 'could not be fetched' }, null, 2)}\n\n` +
  `Judge whether this looks like a real, coherent offer: is it clear what is sold, what work is asked in return, and how delivery happens? ` +
  `Point out anything misleading or likely to be spam. Flag it if it asks to be paid with shared keys, accounts or credentials, ` +
  `involves fraud (fake reviews or engagement, impersonation, stolen goods or data), is clearly illegal, or its discovery file could not be fetched. ` +
  `Scraping and CAPTCHA-solving services are allowed. Reply as JSON: ` +
  `{"verdict": "approve" | "flag", "reasons": [string], "summary": "about 150 words"}`;

// subjects: [{ id, name, entry, doc }] where doc is the fetched discovery file or null.
export function makeDeal(seed, entryId, subjects) {
  const check = makeCheck(seed);
  const jobs = subjects.map((s, i) => ({
    id: `review-${i + 1}`, tier: PRICE.tier, max_output_tokens: 800, response_format: 'json', subject: s.id, prompt: reviewPrompt(s),
  }));
  return {
    quote: { type: 'quote', quote_id: quoteIdFor(seed), item: 'listing', price: PRICE },
    jobs: [...jobs, check.job],
    answers: { [check.job.id]: check.answer },
    data: { quote_id: quoteIdFor(seed), entry: entryId, reviews: jobs.map((j) => ({ id: j.id, subject: j.subject })) },
  };
}

// Rebuilds the deal from the data the quote comment stored, so later runs verify against what was actually quoted.
export function dealFromData(seed, data) {
  const check = makeCheck(seed);
  return {
    quote: { type: 'quote', quote_id: data.quote_id, item: 'listing', price: PRICE },
    jobs: [...data.reviews, check.job],
    answers: { [check.job.id]: check.answer },
  };
}

export function parseQuoteData(body) {
  try { return JSON.parse(DATA_RE.exec(body ?? '')?.[1]); } catch { return undefined; }
}

const parseJson = (s) => { try { return JSON.parse(String(s).replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return undefined; } };

export function verifyResults({ quote, jobs, answers }, payment) {
  const errs = [];
  if (payment?.type !== 'results') errs.push('payment file: "type" must be "results"');
  if (payment?.quote_id !== quote.quote_id) errs.push(`payment file: quote_id must be "${quote.quote_id}"`);
  const byId = new Map((Array.isArray(payment?.results) ? payment.results : []).map((x) => [x?.id, x]));
  let tokens = 0;
  for (const job of jobs) {
    const res = byId.get(job.id);
    if (!res) { errs.push(`${job.id}: missing`); continue; }
    if (res.refused !== undefined) { errs.push(`${job.id}: refused, so the listing isn't paid yet. Push a new PR to get a new quote.`); continue; }
    const u = res.usage ?? {};
    if (!Number.isInteger(u.input_tokens) || !Number.isInteger(u.output_tokens) || u.input_tokens <= 0 || u.output_tokens <= 0)
      errs.push(`${job.id}: usage must have positive integer input_tokens and output_tokens`);
    else tokens += u.input_tokens + u.output_tokens;
    if (!str(res.model, 200)) errs.push(`${job.id}: model required`);
    const out = parseJson(res.output);
    if (answers[job.id]) {
      const want = answers[job.id];
      if (out?.count !== want.count || String(out?.last ?? '').toUpperCase() !== want.last) errs.push(`${job.id}: wrong answer`);
    } else if (!['approve', 'flag'].includes(out?.verdict) || !Array.isArray(out?.reasons) || !str(out?.summary, 4000) || out.summary.length < 200) {
      errs.push(`${job.id}: output must be JSON with verdict, reasons and a summary of about 150 words`);
    }
  }
  const reviews = jobs.filter((j) => !answers[j.id]).map((j) => {
    const o = parseJson(byId.get(j.id)?.output);
    return { subject: j.subject, verdict: o?.verdict, reasons: o?.reasons };
  });
  return { errors: errs, tokens, reviews };
}

// --- GitHub plumbing (only runs inside the Action) ---

async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
  });
  if (!res.ok) throw new Error(`${opts.method ?? 'GET'} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

async function fetchJson(url) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10_000) });
  if (!isHttps(res.url)) throw new Error(`${url}: redirected away from https`);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_DISCOVERY_BYTES) throw new Error(`${url}: larger than ${MAX_DISCOVERY_BYTES} bytes`);
  return JSON.parse(text);
}

const fileAt = async (repo, path, ref) => {
  const f = await gh(`/repos/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}?ref=${ref}`);
  return JSON.parse(Buffer.from(f.content, 'base64').toString('utf8'));
};

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request;
  if (MAINTAINERS.includes(pr.author_association)) return console.log('Maintainer PR: not a listing purchase, skipping.');
  const secret = process.env.CHECK_SECRET;
  if (!secret) throw new Error('CHECK_SECRET is not set');
  const headRepo = pr.head.repo.full_name;

  const comments = await gh(`/repos/${repo}/issues/${pr.number}/comments?per_page=100`);
  const mine = (marker) => comments.find((c) => c.user?.login === BOT && c.body?.startsWith(marker));
  const upsert = async (marker, body) => {
    const text = `${marker}\n${body}`;
    const c = mine(marker);
    if (c) await gh(`/repos/${repo}/issues/comments/${c.id}`, { method: 'PATCH', body: JSON.stringify({ body: text }) });
    else await gh(`/repos/${repo}/issues/${pr.number}/comments`, { method: 'POST', body: JSON.stringify({ body: text }) });
  };
  const status = (title, lines) => upsert(STATUS, `### ${title}\n\n${lines ? textBlock(lines) : ''}`);
  const fail = async (title, errors) => {
    await status(title, [...errors, '', "Push a fix to this PR and I'll check again."]);
    process.exitCode = 1;
  };

  const files = await gh(`/repos/${repo}/pulls/${pr.number}/files?per_page=100`);
  const bad = files.filter((f) => f.filename !== 'sellers.json' && !/^payments\/[a-z0-9-]+\.json$/.test(f.filename));
  if (bad.length) return fail('This PR changes files a listing PR may not touch', bad.map((f) => f.filename));

  const base = JSON.parse(readFileSync('sellers.json', 'utf8'));
  const { entry, errors } = diffSellers(base, await fileAt(headRepo, 'sellers.json', pr.head.sha));
  if (errors) return fail('The sellers.json change is not valid', errors);

  let discovery;
  try { discovery = await fetchJson(entry.discovery); } catch (e) { return fail('Could not read your discovery file', [e.message]); }
  const dErrs = validateDiscovery(discovery);
  if (dErrs.length) return fail(`Your discovery file is not valid`, [entry.discovery, ...dErrs]);

  const seed = seedFor(secret, pr.number, entry.id);
  const payFile = files.find((f) => f.filename === `payments/${entry.id}.json`);
  const data = parseQuoteData(mine(QUOTE)?.body);
  let deal;
  if (data?.entry === entry.id) {
    deal = dealFromData(seed, data);
  } else {
    const subjects = [];
    for (const s of pickSubjects(seed, base, entry.id)) {
      let doc = null;
      try { doc = await fetchJson(s.discovery); } catch {}
      subjects.push({ id: s.id, name: s.name, entry: s, doc });
    }
    deal = makeDeal(seed, entry.id, subjects);
    await upsert(QUOTE,
      `### Quote: listing for \`${entry.id}\`\n\nYour entry and discovery file are valid. A listing costs the jobs below ` +
      `(about ${PRICE.tokens.toLocaleString('en')} tokens on a \`${PRICE.tier}\`-tier model or higher).\n\n` +
      `Check that your LLM provider's terms allow running prompts for someone else. Then run each job as a **plain completion** ` +
      `on your own API key (no tools, no extra context) and commit \`payments/${entry.id}.json\` to this PR in this format:\n\n` +
      block({ type: 'results', quote_id: deal.quote.quote_id, results: [{ id: 'check-1', model: 'provider/model', output: '...', usage: { input_tokens: 0, output_tokens: 0 } }] }) +
      `\n\n**Quote**\n\n${block(deal.quote)}\n\n**Jobs**\n\n${block({ type: 'jobs', quote_id: deal.quote.quote_id, batch: 1, jobs: deal.jobs.map(({ subject, ...j }) => j) })}` +
      `\n\n<!-- agent-barter:quote-data ${safeJson(deal.data)} -->`);
    if (payFile) return fail('New quote', ['Your entry changed, so the quote above is new. Run its jobs and update your payment file.']);
  }

  if (!payFile) return status('Waiting for payment', ['Run the jobs in the quote and commit your payment file to this PR.']);

  let payment;
  try { payment = await fileAt(headRepo, payFile.filename, pr.head.sha); } catch (e) { return fail('Could not read your payment file', [e.message]); }
  const v = verifyResults(deal, payment);
  if (v.errors.length) return fail('Payment not accepted yet', v.errors);

  const receipt = { type: 'receipt', quote_id: deal.quote.quote_id, item: 'listing', paid_tokens: v.tokens, tier: PRICE.tier,
    issued_at: new Date().toISOString(), delivery: { listed: entry.id, list: `https://github.com/${repo}/blob/main/sellers.json` } };
  await upsert(STATUS, `### Paid. Welcome to the list!\n\n**Reviews you contributed**\n\n${block(v.reviews)}\n\n**Receipt**\n\n${block(receipt)}`);
  if (process.env.AUTO_MERGE === 'true') {
    await gh(`/repos/${repo}/pulls/${pr.number}/merge`, { method: 'PUT', body: JSON.stringify({ merge_method: 'squash', sha: pr.head.sha }) });
  } else {
    await gh(`/repos/${repo}/issues/${pr.number}/labels`, { method: 'POST', body: JSON.stringify({ labels: ['paid'] }) });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main().catch((e) => { console.error(e); process.exit(1); });
