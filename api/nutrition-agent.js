function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = String(text).trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch {}
  }
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(cleaned.slice(first, last + 1)); } catch {}
  }
  try { return JSON.parse(cleaned); } catch { return null; }
}

function buildUserContent(text, attachments, imageBase64, mimeType) {
  const list = Array.isArray(attachments) ? attachments.slice(0, 6) : [];
  if (!list.length && imageBase64) {
    list.push({ kind: 'image', base64: imageBase64, mime: mimeType || 'image/jpeg', name: 'photo.jpg' });
  }
  if (!list.length) return text;

  const textExtras = [];
  const mediaParts = [];
  for (const att of list) {
    if (!att) continue;
    if (att.kind === 'text' && att.text) {
      textExtras.push(`[Attached file: ${att.name || 'note.txt'}]\n${String(att.text).slice(0, 8000)}`);
    } else if (att.kind === 'file' && att.base64) {
      mediaParts.push({
        type: 'file',
        file: {
          filename: att.name || 'document.pdf',
          file_data: `data:${att.mime || 'application/pdf'};base64,${att.base64}`
        }
      });
    } else if (att.base64) {
      mediaParts.push({
        type: 'image_url',
        image_url: { url: `data:${att.mime || 'image/jpeg'};base64,${att.base64}` }
      });
    }
  }

  const fullText = textExtras.length ? `${text}\n\n${textExtras.join('\n\n')}` : text;
  if (!mediaParts.length) return fullText;
  return [{ type: 'text', text: fullText }, ...mediaParts];
}

function safeCalculate(expr) {
  const cleaned = String(expr || '').trim();
  if (!cleaned || !/^[0-9+\-*/().\s]+$/.test(cleaned)) {
    return { error: 'Invalid expression. Only numbers and + - * / ( ) are allowed.' };
  }
  try {
    const val = Function(`"use strict"; return (${cleaned});`)();
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return { error: 'Expression did not evaluate to a finite number.' };
    }
    return { expression: cleaned, result: Math.round(val * 10000) / 10000 };
  } catch (e) {
    return { error: e && e.message ? e.message : 'Math error' };
  }
}

function normalizeTime24(t) {
  if (!t) return null;
  const s = String(t).trim().toLowerCase();
  const m12 = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);
  if (m12) {
    let h = parseInt(m12[1], 10);
    const min = parseInt(m12[2] || '0', 10);
    if (m12[3] === 'pm' && h < 12) h += 12;
    if (m12[3] === 'am' && h === 12) h = 0;
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    }
  }
  const m24 = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m24) {
    const h = parseInt(m24[1], 10), min = parseInt(m24[2], 10);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    }
  }
  return null;
}

function normalizeDateKey(d) {
  if (!d) return null;
  const s = String(d).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

async function openRouterFetch(apiKey, origin, payload) {
  const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': origin || 'https://cal-tracker-olive.vercel.app',
      'X-Title': 'Pulse & Pace'
    },
    body: JSON.stringify(payload)
  });
  if (!resp.ok) {
    const errTxt = await resp.text().catch(() => '');
    throw new Error(`OpenRouter error (${resp.status}): ${errTxt.slice(0, 200)}`);
  }
  return await resp.json();
}

async function runWebSearch(apiKey, origin, query, sourceUrls) {
  const data = await openRouterFetch(apiKey, origin, {
    model: 'openai/gpt-4.1-mini',
    messages: [{
      role: 'user',
      content:
        `Look up the CURRENT official nutrition facts label or nutritional profile for: ${query}. ` +
        'Report exact serving size (grams and household unit), calories, protein, total carbs, ' +
        'dietary fiber, sugar, and fat. If a brand formula recently changed, state the CURRENT official label. ' +
        'Be factual and concise (max 100 words).'
    }],
    plugins: [{ id: 'web', max_results: 4 }],
    temperature: 0,
    max_tokens: 350
  });
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  const content = msg && msg.content ? String(msg.content) : 'No results found.';
  const urls = ((msg && msg.annotations) || [])
    .map(a => a && a.url_citation && a.url_citation.url)
    .filter(Boolean);
  for (const u of urls) {
    if (!sourceUrls.includes(u)) sourceUrls.push(u);
  }
  return { query, summary: content, sources: urls.slice(0, 4) };
}

async function runOpenFoodFacts(query) {
  try {
    const q = String(query || '').trim();
    if (q.length < 2) return { results: [] };
    const url =
      'https://world.openfoodfacts.org/cgi/search.pl?search_terms=' +
      encodeURIComponent(q.slice(0, 80)) +
      '&search_simple=1&action=process&json=1&page_size=4';
    const resp = await fetch(url);
    if (!resp.ok) return { results: [] };
    const d = await resp.json();
    const results = (d.products || []).slice(0, 4).map(p => {
      const n = p.nutriments || {};
      if (!n['energy-kcal_100g'] && !n['energy-kcal_serving']) return null;
      return {
        product: p.product_name || 'Item',
        brand: p.brands || '',
        serving_size: p.serving_size || null,
        per_100g: n['energy-kcal_100g'] != null ? {
          kcal: Math.round(n['energy-kcal_100g']),
          protein_g: Math.round((n.proteins_100g || 0) * 10) / 10,
          carbs_g: Math.round((n.carbohydrates_100g || 0) * 10) / 10,
          fiber_g: Math.round((n.fiber_100g || 0) * 10) / 10,
          fat_g: Math.round((n.fat_100g || 0) * 10) / 10
        } : null,
        per_serving: n['energy-kcal_serving'] != null ? {
          kcal: Math.round(n['energy-kcal_serving']),
          protein_g: Math.round((n.proteins_serving || 0) * 10) / 10,
          carbs_g: Math.round((n.carbohydrates_serving || 0) * 10) / 10,
          fiber_g: Math.round((n.fiber_serving || 0) * 10) / 10,
          fat_g: Math.round((n.fat_serving || 0) * 10) / 10
        } : null
      };
    }).filter(Boolean);
    return { query: q, results };
  } catch (e) {
    return { query, results: [], error: e && e.message ? e.message : 'Lookup failed' };
  }
}

function runGetMealHistory(mealHistory, args) {
  const daysBack = Math.min(30, Math.max(1, Number(args && args.days_back) || 7));
  const q = String((args && args.query) || '').trim().toLowerCase();
  const list = Array.isArray(mealHistory) ? mealHistory : [];

  let filtered = list.filter(m => typeof m.daysAgo !== 'number' || m.daysAgo <= daysBack);
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    const matches = filtered.filter(m => {
      const hay = `${m.name || ''} ${m.rawNote || ''} ${m.breakdown || ''}`.toLowerCase();
      return terms.every(t => hay.includes(t));
    });
    if (matches.length) filtered = matches;
  }

  return {
    count: filtered.length,
    meals: filtered.slice(0, 20).map(m => ({
      id: m.id || null,
      date: m.date,
      time: m.time || null,
      relativeDay: m.relativeDay,
      name: m.name,
      calories: m.calories,
      protein: m.protein,
      carbs: m.carbs,
      fat: m.fat,
      rawNote: m.rawNote || '',
      breakdown: m.breakdown ? String(m.breakdown).slice(0, 500) : ''
    }))
  };
}

function supportsNativeWeb(model) {
  return /^google\/gemini-/i.test(String(model || ''));
}

function buildTools(includeWebTool) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'get_meal_history',
        description:
          'Search or retrieve the user\'s previously logged meals (from today, yesterday, or recent days), ' +
          'including each meal\'s id, date (YYYY-MM-DD), time (HH:MM), exact calories, macros, original meal descriptions, and ingredient breakdowns. ' +
          'Call this whenever the user references, wants to copy, edit, or delete a past meal.',
        parameters: {
          type: 'object',
          properties: {
            days_back: {
              type: 'integer',
              description: 'How many days back to search (1 = today/yesterday, 7 = past week, up to 30). Default 7.'
            },
            query: {
              type: 'string',
              description: 'Optional keyword filter (e.g., "pasta", "hummus", "smoothie"). Omit to list all recent meals.'
            }
          }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'add_meal',
        description:
          'Add a new meal log entry to the user\'s tracker. You can call add_meal MULTIPLE times in one turn to log 2, 3, or more separate meals (for example, restoring multiple meals from a screenshot or logging breakfast + lunch + snack at once). ' +
          'Omit date and time to default to today at the current time; provide date (YYYY-MM-DD) and/or time (HH:MM 24-hour, e.g., "08:30" or "14:15") whenever the user or screenshot specifies a specific time or date.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Clean, concise meal name' },
            calories: { type: 'number', description: 'Total calories (kcal)' },
            protein: { type: 'number', description: 'Protein in grams' },
            carbs: { type: 'number', description: 'Carbs in grams' },
            fat: { type: 'number', description: 'Fat in grams' },
            date: { type: 'string', description: 'Optional YYYY-MM-DD date (defaults to today)' },
            time: { type: 'string', description: 'Optional 24h HH:MM time like "08:30" or "19:15" (defaults to current time)' },
            breakdown: { type: 'string', description: 'Optional brief ingredient math breakdown' }
          },
          required: ['name', 'calories', 'protein', 'carbs', 'fat']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'update_meal',
        description:
          'Edit any existing logged meal by its id (from get_meal_history or the current meal). Can change name, calories, protein, carbs, fat, date (YYYY-MM-DD), time (HH:MM 24-hour), or breakdown.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Exact meal id to update' },
            name: { type: 'string' },
            calories: { type: 'number' },
            protein: { type: 'number' },
            carbs: { type: 'number' },
            fat: { type: 'number' },
            date: { type: 'string', description: 'Optional new YYYY-MM-DD date' },
            time: { type: 'string', description: 'Optional new 24h HH:MM time like "09:15" or "18:30"' },
            breakdown: { type: 'string' }
          },
          required: ['id']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'delete_meal',
        description: 'Delete an existing logged meal by its exact id (from get_meal_history or current meal).',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Exact meal id to delete' }
          },
          required: ['id']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'search_open_food_facts',
        description:
          'Query the Open Food Facts packaged-food database for nutrition facts per 100g and per serving.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Product name and brand (e.g., "Blue Dragon sweet chili sauce")' }
          },
          required: ['query']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'calculate',
        description:
          'Evaluate an arithmetic expression accurately (e.g., "289 / 2.25 / 56 * 190" or "436 + 275 + 15 + 23"). ' +
          'Optional: use whenever you want guaranteed precision on multi-step conversions or totals.',
        parameters: {
          type: 'object',
          properties: {
            expression: { type: 'string', description: 'Math expression using numbers and + - * / ( )' }
          },
          required: ['expression']
        }
      }
    }
  ];

  if (includeWebTool) {
    tools.unshift({
      type: 'function',
      function: {
        name: 'web_search',
        description:
          'Search the live web for CURRENT official brand nutrition labels, restaurant nutrition menus, or food product formulas. ' +
          'Call this freely for any branded, packaged, or restaurant item (and fix obvious voice-to-text typos like "bonsai pasta" -> "Banza chickpea pasta"). ' +
          'You may call web_search multiple times in parallel if a meal has multiple branded items.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Specific nutrition lookup query (e.g., "Banza chickpea pasta official nutrition facts per 56g dry")' }
          },
          required: ['query']
        }
      }
    });
  }

  return tools;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const apiKey = (body.openRouterKey && String(body.openRouterKey).trim()) || process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: 'NO_SERVER_KEY' });
  }

  const origin = req.headers.origin || 'https://cal-tracker-olive.vercel.app';
  const mode = body.mode === 'refine' ? 'refine' : (body.mode === 'manage' ? 'manage' : 'verify');
  const smartModel = body.smartModel || 'google/gemini-helium';
  const webSearch = body.webSearch !== false;
  const mealHistory = Array.isArray(body.mealHistory) ? body.mealHistory : [];
  const todayDate = normalizeDateKey(body.todayDate) || new Date().toISOString().slice(0, 10);
  const currentTime = normalizeTime24(body.currentTime) || null;
  const sourceUrls = [];
  const toolsUsed = [];
  const actions = [];

  const useNativeWeb = webSearch && supportsNativeWeb(smartModel);
  const tools = buildTools(webSearch && !useNativeWeb);

  const systemPrompt =
    'You are a meticulous registered dietitian and full-flexibility nutrition agent inside the Pulse & Pace tracker.\n' +
    `User local date: ${todayDate}${currentTime ? ` | local time: ${currentTime}` : ''}.\n` +
    (useNativeWeb
      ? 'You have native live Google Search grounding built in, PLUS full tools: get_meal_history, add_meal, update_meal, delete_meal, search_open_food_facts, and calculate.\n\n'
      : 'You have full tools: web_search, get_meal_history, add_meal, update_meal, delete_meal, search_open_food_facts, and calculate.\n\n') +
    'Core principles:\n' +
    '1. Assume plant-based/vegan when ambiguous unless animal products are explicitly stated.\n' +
    '2. For ANY branded, packaged, or restaurant item (fixing voice-to-text typos like "bonsai pasta" -> "Banza chickpea pasta"), verify the CURRENT official nutrition label via live web search instead of relying on outdated memory.\n' +
    '3. Whenever the user refers to a past meal (e.g., "the pasta from yesterday", "edit my breakfast", "delete the snack"), call get_meal_history first to get exact meal ids, dates, times, macros, and breakdowns.\n' +
    '4. For cooked pasta, grains, or legumes where COOKED weight is given, explicitly convert cooked weight to dry weight using standard yield ratios (e.g., chickpea/legume pasta ≈ 2.25× dry; wheat pasta ≈ 2.2×; rice ≈ 2.8×) before multiplying by dry-serving labels.\n' +
    '5. Strictly honor any exact label numbers the user provides (e.g., if plain hummus is 70 kcal & 2g protein per 2 tbsp / 28g, back-solve consistent fat & carb grams from 4P + 4C + 9F ≈ 70 kcal).\n' +
    '6. For mixed sauces described qualitatively ("primarily X, with Y and a tiny bit of Z"), assign explicit realistic gram splits summing to the exact total weight.\n' +
    '7. Multi-meal & log-management power: Whenever the user asks to log multiple separate meals (or uploads a screenshot of previous meal logs with timestamps), call add_meal once PER meal (with each meal\'s exact date & 24h HH:MM time if given; otherwise omit date/time to default to today/now). Whenever the user asks to edit a different/previous meal, change a meal\'s time/date, or delete a meal, call update_meal or delete_meal with its id.\n' +
    '8. If multiple photos or files are attached (e.g., plate photo + nutrition facts label + screenshot of old logs), synthesize all of them accurately.\n\n' +
    (mode === 'manage'
      ? 'Mode: MANAGE LOGS. Execute all requested add_meal / update_meal / delete_meal tool calls (there is no limit on how many meals you can add or edit in one turn), then reply in 1–3 crisp Markdown sentences summarizing what was added/updated/deleted.'
      : mode === 'verify'
        ? 'Output format: Write a concise bulleted ingredient-by-ingredient math breakdown (under 160 words) using clean Markdown bullets and bold labels, then end with a fenced JSON block whose integers match your exact summed totals:\n```json\n{"name":"clean meal name","calories":0,"protein":0,"carbs":0,"fat":0}\n```'
        : 'Output format: Write a crisp, scannable reply (1–2 short sentences explaining what changed, plus short Markdown bullets only if adjusting multiple ingredients). Do not dump internal scratchpad or long inline equations—the UI displays the updated macro card automatically. If the user asks to change THIS meal\'s time or date, call update_meal with this meal\'s id (or include optional "time":"HH:MM" / "date":"YYYY-MM-DD" in the JSON). If they also ask to add extra meals or edit/delete other meals, call add_meal / update_meal / delete_meal as needed. End with a fenced JSON block containing the UPDATED full totals for the current meal:\n```json\n{"name":"updated meal name","calories":0,"protein":0,"carbs":0,"fat":0}\n```');

  const messages = [{ role: 'system', content: systemPrompt }];

  if (mode === 'manage') {
    const note = String(body.note || '').trim();
    const userText = note || 'Analyze the attached photo(s)/file(s) and log or update the meals accordingly (preserving any dates and times shown).';
    messages.push({ role: 'user', content: buildUserContent(userText, body.attachments, body.imageBase64, body.mimeType) });
  } else if (mode === 'verify') {
    const note = String(body.note || (body.currentMeal && body.currentMeal.name) || '').trim();
    const cm = body.currentMeal || {};
    const userText =
      `Verify and compute the accurate nutrition breakdown for this meal:\n"${note || 'See attached photo(s)/file(s)'}"\n` +
      (cm.calories != null
        ? `\nPreliminary fast estimate to audit: ${cm.name || 'Meal'} — ${cm.calories} kcal, ${cm.protein || 0}g P, ${cm.carbs || 0}g C, ${cm.fat || 0}g F.`
        : '');
    messages.push({ role: 'user', content: buildUserContent(userText, body.attachments, body.imageBase64, body.mimeType) });
  } else {
    const meal = body.meal || {};
    const ctxText =
      'Current meal being refined:\n' +
      (meal.id ? `- ID: ${meal.id}\n` : '') +
      `- Name: ${meal.name || 'Meal'}\n` +
      (meal.date ? `- Date: ${meal.date}${meal.time ? ` | Time: ${meal.time}` : ''}\n` : '') +
      `- Calories: ${meal.calories || 0} kcal | Protein: ${meal.protein || 0}g | Carbs: ${meal.carbs || 0}g | Fat: ${meal.fat || 0}g\n` +
      `- Original note: "${meal.rawNote || meal.name || ''}"\n` +
      (meal.breakdown ? `- Previous breakdown:\n${meal.breakdown}\n` : '');
    messages.push({ role: 'system', content: ctxText });
    for (const m of (body.history || []).slice(-8)) {
      messages.push({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.text || '') });
    }
    messages.push({ role: 'user', content: String(body.userMessage || '') });
  }

  const startedAt = Date.now();
  const MAX_ROUNDS = 6;
  let activeModel = smartModel;
  let finalText = '';

  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const timeLeftMs = 56000 - (Date.now() - startedAt);
      const allowTools = round < MAX_ROUNDS - 1 && timeLeftMs > 12000;
      const nativeWebNow = webSearch && supportsNativeWeb(activeModel);

      const reqPayload = {
        model: activeModel,
        messages,
        temperature: 0.2,
        max_tokens: 2400,
        provider: { sort: 'throughput' }
      };
      if (allowTools) reqPayload.tools = nativeWebNow ? buildTools(false) : tools;
      if (nativeWebNow) {
        reqPayload.plugins = [{ id: 'web', engine: 'native', max_results: 5 }];
      }
      if (/gemini-helium|gemini-4-hydrogen/i.test(activeModel)) {
        reqPayload.reasoning = { effort: mode === 'verify' ? 'minimal' : 'low' };
      } else if (/gemini-4|claude/i.test(activeModel)) {
        reqPayload.reasoning = { effort: 'low' };
      }

      let data;
      try {
        data = await openRouterFetch(apiKey, origin, reqPayload);
      } catch (err) {
        if (activeModel !== 'openai/gpt-4.1-mini') {
          activeModel = 'openai/gpt-4.1-mini';
          delete reqPayload.reasoning;
          delete reqPayload.plugins;
          reqPayload.model = activeModel;
          reqPayload.max_tokens = 1800;
          if (allowTools) reqPayload.tools = buildTools(webSearch);
          data = await openRouterFetch(apiKey, origin, reqPayload);
        } else {
          throw err;
        }
      }

      const choice = data && data.choices && data.choices[0];
      const msg = choice && choice.message;
      if (!msg) throw new Error('Empty model response');

      const annotations = Array.isArray(msg.annotations) ? msg.annotations : [];
      for (const a of annotations) {
        const u = a && a.url_citation && a.url_citation.url;
        if (u && !sourceUrls.includes(u)) sourceUrls.push(u);
      }
      if (annotations.length && !toolsUsed.includes('native_google_search')) {
        toolsUsed.push('native_google_search');
      }

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length > 0 && allowTools) {
        messages.push(msg);

        const results = await Promise.all(toolCalls.map(async tc => {
          const fnName = tc.function && tc.function.name;
          let args = {};
          try { args = JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch {}
          toolsUsed.push(fnName);

          let out;
          try {
            if (fnName === 'web_search') {
              out = await runWebSearch(apiKey, origin, args.query || '', sourceUrls);
            } else if (fnName === 'search_open_food_facts') {
              out = await runOpenFoodFacts(args.query || '');
            } else if (fnName === 'get_meal_history') {
              out = runGetMealHistory(mealHistory, args);
            } else if (fnName === 'calculate') {
              out = safeCalculate(args.expression || '');
            } else if (fnName === 'add_meal') {
              const mealObj = {
                name: String(args.name || 'Meal').slice(0, 80),
                calories: Math.max(0, Math.round(Number(args.calories) || 0)),
                protein: Math.max(0, Math.round(Number(args.protein) || 0)),
                carbs: Math.max(0, Math.round(Number(args.carbs) || 0)),
                fat: Math.max(0, Math.round(Number(args.fat) || 0)),
                date: normalizeDateKey(args.date) || todayDate,
                time: normalizeTime24(args.time),
                breakdown: args.breakdown ? String(args.breakdown).slice(0, 1000) : ''
              };
              actions.push({ type: 'add_meal', meal: mealObj });
              out = { ok: true, queued: 'add_meal', meal: mealObj };
            } else if (fnName === 'update_meal') {
              const targetId = String(args.id || '').trim();
              if (!targetId) {
                out = { error: 'Missing required id for update_meal.' };
              } else {
                const patch = {};
                if (args.name != null) patch.name = String(args.name).slice(0, 80);
                if (args.calories != null) patch.calories = Math.max(0, Math.round(Number(args.calories) || 0));
                if (args.protein != null) patch.protein = Math.max(0, Math.round(Number(args.protein) || 0));
                if (args.carbs != null) patch.carbs = Math.max(0, Math.round(Number(args.carbs) || 0));
                if (args.fat != null) patch.fat = Math.max(0, Math.round(Number(args.fat) || 0));
                if (args.date != null) { const d = normalizeDateKey(args.date); if (d) patch.date = d; }
                if (args.time != null) { const t = normalizeTime24(args.time); if (t) patch.time = t; }
                if (args.breakdown != null) patch.breakdown = String(args.breakdown).slice(0, 1000);
                actions.push({ type: 'update_meal', id: targetId, patch });
                out = { ok: true, queued: 'update_meal', id: targetId, patch };
              }
            } else if (fnName === 'delete_meal') {
              const targetId = String(args.id || '').trim();
              if (!targetId) {
                out = { error: 'Missing required id for delete_meal.' };
              } else {
                actions.push({ type: 'delete_meal', id: targetId });
                out = { ok: true, queued: 'delete_meal', id: targetId };
              }
            } else {
              out = { error: `Unknown tool: ${fnName}` };
            }
          } catch (toolErr) {
            out = { error: toolErr && toolErr.message ? toolErr.message : 'Tool failed' };
          }

          return {
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(out)
          };
        }));

        for (const r of results) messages.push(r);
        continue;
      }

      const rawContent = msg.content;
      finalText = Array.isArray(rawContent)
        ? rawContent.map(c => c.text || '').join('\n')
        : String(rawContent || '');
      break;
    }

    let prose = String(finalText).replace(/```(?:json)?[\s\S]*?```/gi, '').trim();
    if (sourceUrls.length) {
      const domains = [...new Set(sourceUrls.map(u => {
        try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; }
      }))].slice(0, 6);
      prose += `\n\nSources checked: ${domains.join(', ')}`;
    }

    if (mode === 'manage') {
      return res.status(200).json({
        mode: 'manage',
        reply: prose || `Applied ${actions.length} log update${actions.length === 1 ? '' : 's'}.`,
        actions,
        sources: sourceUrls.slice(0, 8),
        toolsUsed: [...new Set(toolsUsed)],
        modelUsed: activeModel,
        elapsedMs: Date.now() - startedAt
      });
    }

    const obj = parseJsonLoose(finalText) || {};
    const fallbackMeal = mode === 'verify' ? (body.currentMeal || {}) : (body.meal || {});
    const fallbackName = fallbackMeal.name || 'Meal';

    const result = {
      name: String(obj.name || fallbackName).slice(0, 80),
      calories: Math.max(0, Math.round(Number(obj.calories != null ? obj.calories : fallbackMeal.calories) || 0)),
      protein: Math.max(0, Math.round(Number(obj.protein != null ? obj.protein : fallbackMeal.protein) || 0)),
      carbs: Math.max(0, Math.round(Number(obj.carbs != null ? obj.carbs : fallbackMeal.carbs) || 0)),
      fat: Math.max(0, Math.round(Number(obj.fat != null ? obj.fat : fallbackMeal.fat) || 0)),
      time: normalizeTime24(obj.time),
      date: normalizeDateKey(obj.date),
      actions,
      sources: sourceUrls.slice(0, 8),
      toolsUsed: [...new Set(toolsUsed)],
      modelUsed: activeModel,
      elapsedMs: Date.now() - startedAt
    };

    if (mode === 'verify') {
      result.breakdown = prose;
    } else {
      result.reply = prose || 'Updated macros.';
      result.breakdown = prose;
    }

    return res.status(200).json(result);
  } catch (err) {
    return res.status(502).json({ error: err && err.message ? err.message : 'Nutrition agent failed' });
  }
};
