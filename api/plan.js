// Home Care Planner: AI agent that decides which tools to use, then builds a plan.
// Runs as a Vercel serverless function. Needs one setting: GEMINI_API_KEY.

const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const endpoint = (m) => `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`;

// ---------- small protections ----------
const hits = new Map();
function tooMany(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 500) hits.clear();
  return recent.length > 15;
}

const SAFETY_RE = /(gas\s*(leak|smell)|smell(s|ing)?\s+(of\s+)?gas|smell\s+gas|sparking|sparks?\b|burning smell|smell(s|ing)?\s+(like\s+)?burn|smoke|short.?circuit|electric(al)?\s+shock|flood(ing|ed)?|water\s+pouring)/i;
const SAFETY_MESSAGE =
  'This sounds like a safety problem, so no plan has been made. Stop using the item, switch off its power or supply only if that is safe, move away from it, and contact a qualified professional or your local emergency service (112 in India). This planner cannot help with urgent safety issues.';

const BANNED_RE = /(₹|\brs\.?\s?\d|\binr\b|discount|coupon|promo|voucher|\boffers?\b|% off|membership|cheap|cashback)/i;
const PRESSURE_RE = /(act now|hurry|limited time|don'?t wait|last chance|before it'?s too late|urgent(ly)?)/i;

const ALLOWED_APPLIANCES = ['AC', 'Geyser', 'Water purifier', 'Kitchen chimney', 'Washing machine', 'Fridge', 'Sofa or mattress', 'Water tank'];

// ---------- the agent's tools (built-in public-style guidance) ----------
const INTERVALS = {
  ac: { name: 'AC', typical: 'Service about once a year, ideally before peak summer. Clean the filters more often if the AC runs daily.' },
  water_purifier: { name: 'Water purifier', typical: 'Filters and membrane are changed on the model\'s own schedule, often every 6 to 12 months.' },
  geyser: { name: 'Geyser', typical: 'A safety and valve check about once a year.' },
  chimney: { name: 'Kitchen chimney', typical: 'Clean the filters every 1 to 3 months with regular cooking, and do a deep clean every 6 to 12 months.' },
  washing_machine: { name: 'Washing machine', typical: 'Run a drum-clean cycle or clean the drum and filter every few months.' },
  fridge: { name: 'Fridge', typical: 'Check door seals and clean the coils about once a year.' },
  sofa_mattress: { name: 'Sofa or mattress', typical: 'Deep cleaning every 6 to 12 months.' },
  water_tank: { name: 'Water tank', typical: 'Cleaning about every 6 months.' },
  pest_control: { name: 'Pest control', typical: 'Every 3 to 6 months, and more often in the monsoon.' },
  deep_clean: { name: 'Full home deep clean', typical: 'Every 6 to 12 months, often before festivals or guests.' }
};
const INTERVAL_KEYS = Object.keys(INTERVALS);

function matchInterval(item) {
  const s = String(item || '').toLowerCase();
  if (/\bac\b|air.?condition/.test(s)) return 'ac';
  if (/purifier|\bro\b/.test(s)) return 'water_purifier';
  if (/geyser|water heater/.test(s)) return 'geyser';
  if (/chimney/.test(s)) return 'chimney';
  if (/washing/.test(s)) return 'washing_machine';
  if (/fridge|refrigerator/.test(s)) return 'fridge';
  if (/sofa|mattress|upholster/.test(s)) return 'sofa_mattress';
  if (/tank/.test(s)) return 'water_tank';
  if (/pest|cockroach|termite|mosquito/.test(s)) return 'pest_control';
  if (/deep|clean/.test(s)) return 'deep_clean';
  return INTERVAL_KEYS.find((k) => s.includes(k)) || null;
}

function toolLookupInterval({ item }) {
  const key = matchInterval(item);
  if (!key) return { found: false, note: 'No built-in guidance for that item. Do not invent an interval; leave it out or say it depends on the product manual.' };
  return { found: true, item: INTERVALS[key].name, typical_guidance: INTERVALS[key].typical, label: 'Typical guidance only. Check the product manual.' };
}

function toolCheckSeason({ city, month }) {
  const m = Number(month) || new Date().getMonth() + 1;
  const c = String(city || '');
  const notes = [];
  if (m >= 3 && m <= 5) notes.push('Pre-summer and peak summer: AC servicing, water tank cleaning and fridge load are relevant.');
  if (m >= 6 && m <= 9) notes.push('Monsoon: damp, mould and pests are more likely; check for leaks and seepage.');
  if (/chennai/i.test(c) && m >= 10 && m <= 12) notes.push('North-east monsoon in Chennai: damp and pests are more likely.');
  if (m >= 9 && m <= 11) notes.push('Festive season: many households do a deep clean before Diwali or guests.');
  if (m === 11 || m === 12 || m === 1 || m === 2) notes.push('Winter: geysers are in heavy use, so a safety check is relevant.');
  if (!notes.length) notes.push('No strong seasonal pressure this month.');
  return { month: m, city: c, seasonal_notes: notes };
}

function toolCheckResponsibility({ rent_or_own, item }) {
  const key = matchInterval(item);
  if (rent_or_own === 'own') return { handler: 'you', note: 'You own the home. If the appliance is under warranty, the brand may cover repairs.' };
  const fixtures = ['geyser', 'ac', 'chimney', 'water_tank', 'water_purifier', 'fridge', 'washing_machine'];
  if (key && fixtures.includes(key))
    return { handler: 'depends', note: 'If the landlord provided it with the home, it is usually the landlord\'s job. If you bought it, it is yours. Confirm in your rental agreement.' };
  return { handler: 'you', note: 'Cleaning, pest control and upkeep of your own belongings are usually the tenant\'s job. Confirm in your rental agreement.' };
}

// ---------- tool declarations shown to the model ----------
const DECLS = [
  {
    name: 'lookup_service_interval',
    description: 'Get typical upkeep guidance for one appliance or service (for example AC, geyser, chimney, pest control, deep clean). Call once per item you may recommend.',
    parameters: { type: 'object', properties: { item: { type: 'string', description: 'The appliance or service name' } }, required: ['item'] }
  },
  {
    name: 'check_season',
    description: 'Get seasonal considerations for the user\'s city and month. Call at most once.',
    parameters: { type: 'object', properties: { city: { type: 'string' }, month: { type: 'integer', description: '1 to 12' } }, required: ['city', 'month'] }
  },
  {
    name: 'check_responsibility',
    description: 'Check who usually handles an item (the user, the landlord, or the appliance brand). Call for items when the user rents.',
    parameters: { type: 'object', properties: { rent_or_own: { type: 'string', enum: ['rent', 'own'] }, item: { type: 'string' } }, required: ['rent_or_own', 'item'] }
  },
  {
    name: 'ask_clarifying_question',
    description: 'Ask the user ONE short question, only when a single missing fact would change the advice. Never use it if a clarification was already given.',
    parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] }
  },
  {
    name: 'build_plan',
    description: 'Return the final plan. Call exactly once, as the last step.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Two or three plain sentences. If nothing is due, say so.' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              group: { type: 'string', enum: ['do_now', 'next_1_3_months', 'later_this_year', 'skip_for_now'] },
              name: { type: 'string' },
              why: { type: 'string', description: 'Must cite the user\'s own inputs, for example the last service date they gave.' },
              confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
              confidence_note: { type: 'string', description: 'One line on what the confidence depends on.' },
              who_handles: { type: 'string', enum: ['you', 'landlord', 'appliance_brand', 'depends'] },
              check_yourself_first: { type: 'string', description: 'A short check the user can do before hiring anyone.' },
              ask_if_hiring: { type: 'array', items: { type: 'string' }, description: '2 or 3 generic questions to ask any provider.' }
            },
            required: ['group', 'name', 'why', 'confidence', 'confidence_note', 'who_handles', 'check_yourself_first', 'ask_if_hiring']
          }
        }
      },
      required: ['summary', 'items']
    }
  }
];

const SYSTEM = `You are Home Care Planner, a calm assistant that helps one household see what its home may need over the next 6 months. You work only from the details the user gave and from your tools.

Rules you never break:
- Never mention prices, costs, discounts, coupons, offers or memberships.
- Never use urgency or pressure words. Be calm and plain.
- Never recommend a service for an appliance the user did not list. Deep cleaning and pest control are allowed for any home.
- Every item's "why" must cite the user's own inputs (their last service date, city, month, home type, or what they wrote).
- If the user rents, items the landlord usually handles get who_handles "landlord" or "depends".
- Put at most 4 items in "do_now". Anything without a clear reason from the user's inputs goes in "skip_for_now".
- If nothing is due, say so plainly in the summary and keep "do_now" empty. Doing nothing is a valid answer.
- Do not give medical, legal or financial advice.

How to work:
1. Use tools only as needed. Call lookup_service_interval for each appliance or service you may recommend. Call check_season once. If the user rents, call check_responsibility for the items you may recommend. Use ask_clarifying_question only when one missing fact would change the advice, and never if a clarification is already provided.
2. Then call build_plan exactly once. Use short sentences and simple words. Dates the user gave are in YYYY-MM format.`;

// ---------- guardrails applied in code, after the model ----------
function scrub(text) {
  const parts = String(text || '').split(/(?<=[.!?])\s+/);
  return parts.filter((s) => !BANNED_RE.test(s) && !PRESSURE_RE.test(s)).join(' ').trim();
}

const APPLIANCE_WORDS = [
  ['AC', /\bac\b|air.?condition/i],
  ['Geyser', /geyser|water heater/i],
  ['Water purifier', /purifier|\bro\b/i],
  ['Kitchen chimney', /chimney/i],
  ['Washing machine', /washing machine/i],
  ['Fridge', /fridge|refrigerator/i],
  ['Sofa or mattress', /sofa|mattress/i],
  ['Water tank', /water tank|\btank\b/i]
];

function finalisePlan(raw, input) {
  const have = new Set(input.appliances.map((a) => a.name));
  const out = { summary: scrub(raw.summary), groups: { do_now: [], next_1_3_months: [], later_this_year: [], skip_for_now: [] }, landlord_notes: [] };
  const seen = new Set();
  for (const it of Array.isArray(raw.items) ? raw.items : []) {
    const name = String(it.name || '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    const hit = APPLIANCE_WORDS.find(([, re]) => re.test(name));
    if (hit && !have.has(hit[0])) continue; // never suggest an appliance the user did not list
    const card = {
      name: scrub(name) || name,
      why: scrub(it.why),
      confidence: ['high', 'medium', 'low'].includes(it.confidence) ? it.confidence : 'low',
      confidence_note: scrub(it.confidence_note),
      who_handles: ['you', 'landlord', 'appliance_brand', 'depends'].includes(it.who_handles) ? it.who_handles : 'depends',
      check_yourself_first: scrub(it.check_yourself_first),
      ask_if_hiring: (Array.isArray(it.ask_if_hiring) ? it.ask_if_hiring : []).map(scrub).filter(Boolean).slice(0, 3)
    };
    if (!card.why) continue; // no reason from the user's inputs, no card
    seen.add(name.toLowerCase());
    if (input.rent_or_own === 'rent' && card.who_handles === 'landlord') {
      out.landlord_notes.push({ name: card.name, why: card.why });
      continue;
    }
    const g = ['do_now', 'next_1_3_months', 'later_this_year', 'skip_for_now'].includes(it.group) ? it.group : 'skip_for_now';
    out.groups[g].push(card);
  }
  if (out.groups.do_now.length > 4) {
    const extra = out.groups.do_now.splice(4);
    out.groups.next_1_3_months.unshift(...extra);
  }
  return out;
}

// ---------- input checking ----------
function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function sanitize(b) {
  b = b && typeof b === 'object' ? b : {};
  const appliances = (Array.isArray(b.appliances) ? b.appliances : [])
    .map((a) => ({ name: clean(a && a.name, 30), count: Math.min(6, Math.max(1, parseInt(a && a.count, 10) || 1)) }))
    .filter((a) => ALLOWED_APPLIANCES.includes(a.name))
    .slice(0, 8);
  const past = (Array.isArray(b.past_services) ? b.past_services : [])
    .map((p) => ({
      what: clean(p && p.what, 60),
      when: /^\d{4}-\d{2}$/.test(clean(p && p.when, 7)) ? clean(p.when, 7) : '',
      outcome: p && p.outcome === 'Had a problem' ? 'Had a problem' : 'Fine'
    }))
    .filter((p) => p.what)
    .slice(0, 12);
  const month = Math.min(12, Math.max(1, parseInt(b.month, 10) || new Date().getMonth() + 1));
  return {
    city: clean(b.city, 60),
    month,
    rent_or_own: b.rent_or_own === 'own' ? 'own' : 'rent',
    home_size: clean(b.home_size, 30),
    household: clean(b.household, 40),
    appliances,
    past_services: past,
    note: clean(b.note, 500),
    clarification: b.clarification && b.clarification.answer
      ? { question: clean(b.clarification.question, 200), answer: clean(b.clarification.answer, 300) }
      : null
  };
}

// ---------- model call ----------
async function callModel(contents, onlyBuild) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callModelOnce(contents, onlyBuild);
    } catch (e) {
      if (attempt >= 2 || !e.retry) throw e;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
}

async function callModelOnce(contents, onlyBuild) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    const e = new Error('missing-key');
    e.code = 'missing-key';
    throw e;
  }
  const r = await fetch(endpoint(MODEL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents,
      tools: [{ functionDeclarations: DECLS }],
      toolConfig: { functionCallingConfig: onlyBuild ? { mode: 'ANY', allowedFunctionNames: ['build_plan'] } : { mode: 'ANY' } },
      generationConfig: { temperature: 0.3 }
    })
  });
  if (!r.ok) {
    const e = new Error('model-' + r.status);
    e.detail = (await r.text().catch(() => '')).slice(0, 400);
    e.code = r.status === 429 || r.status === 503 ? 'busy' : 'model';
    e.retry = r.status === 503 || r.status === 500;
    throw e;
  }
  return r.json();
}

const runTool = {
  lookup_service_interval: toolLookupInterval,
  check_season: toolCheckSeason,
  check_responsibility: toolCheckResponsibility
};

function oneLine(name, args, result) {
  if (name === 'lookup_service_interval') return `Looked up typical upkeep for "${args.item}"${result.found ? '' : ' (no guidance found)'}.`;
  if (name === 'check_season') return `Checked seasonal factors for ${args.city || 'your city'} in month ${args.month}.`;
  if (name === 'check_responsibility') return `Checked who usually handles "${args.item}" for a home you ${args.rent_or_own === 'own' ? 'own' : 'rent'}.`;
  return name;
}

async function runAgent(input) {
  const today = new Date();
  const userMsg =
    `Today is ${today.toISOString().slice(0, 10)}. Here are the household's details as JSON:\n` +
    JSON.stringify(input) +
    (input.clarification ? '\nA clarifying question was already answered, so do not ask another.' : '');
  const contents = [{ role: 'user', parts: [{ text: userMsg }] }];
  const trace = [];

  for (let turn = 0; turn < 6; turn++) {
    const data = await callModel(contents, turn >= 4);
    const cand = data && data.candidates && data.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
    if (!calls.length) {
      if (turn >= 4) break;
      contents.push({ role: 'user', parts: [{ text: 'Please continue using the tools, and finish with build_plan.' }] });
      continue;
    }
    const build = calls.find((c) => c.name === 'build_plan');
    if (build) {
      trace.push({ tool: 'build_plan', summary: 'Built the plan from the results above.' });
      return { plan: finalisePlan(build.args || {}, input), trace };
    }
    const ask = calls.find((c) => c.name === 'ask_clarifying_question');
    if (ask && !input.clarification) {
      trace.push({ tool: 'ask_clarifying_question', summary: 'Asked one question because a missing fact would change the advice.' });
      return { question: clean(ask.args && ask.args.question, 200), trace };
    }
    contents.push(cand.content); // keep the model's turn exactly as sent
    const responses = calls.map((c) => {
      const fn = runTool[c.name];
      const args = c.args || {};
      const result = fn ? fn(args) : { note: 'That tool is not available. Continue, and finish with build_plan.' };
      if (fn) trace.push({ tool: c.name, summary: oneLine(c.name, args, result) });
      return { functionResponse: { name: c.name, response: { result } } };
    });
    contents.push({ role: 'user', parts: responses });
  }
  const e = new Error('no-plan');
  e.code = 'no-plan';
  throw e;
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (tooMany(ip)) return res.status(429).json({ error: 'You have made several requests in a short time. Please wait a few minutes and try again.' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  const input = sanitize(body);
  if (!input.city) return res.status(400).json({ error: 'Please enter your city.' });
  if (SAFETY_RE.test(`${input.note} ${input.clarification ? input.clarification.answer : ''}`)) {
    return res.status(200).json({ safety: true, message: SAFETY_MESSAGE });
  }
  try {
    const result = await runAgent(input);
    console.log(JSON.stringify({ event: 'run', tools: result.trace.map((t) => t.tool), question: !!result.question, items: result.plan ? Object.values(result.plan.groups).reduce((n, g) => n + g.length, 0) : 0 }));
    return res.status(200).json(result);
  } catch (e) {
    console.log(JSON.stringify({ event: 'error', code: e.code || 'unknown', msg: e.message, detail: e.detail }));
    if (e.code === 'missing-key') return res.status(500).json({ error: 'The AI key is not set up yet. The site owner needs to add GEMINI_API_KEY in Vercel and redeploy.' });
    if (e.code === 'busy') return res.status(503).json({ error: 'The free AI service is busy right now. Please try again in a minute.' });
    return res.status(502).json({ error: 'Something went wrong while making your plan. Please try again.' });
  }
};

module.exports._test = { finalisePlan, sanitize, toolLookupInterval, toolCheckSeason, toolCheckResponsibility, SAFETY_RE };
