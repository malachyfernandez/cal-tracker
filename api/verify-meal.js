function parseJsonLoose(text) {
  if (!text) throw new Error('Empty AI response');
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
  return JSON.parse(cleaned);
}

function buildUserContent(text, imageBase64, mimeType) {
  if (!imageBase64) return text;
  return [
    { type: 'text', text },
    { type: 'image_url', image_url: { url: `data:${mimeType || 'image/jpeg'};base64,${imageBase64}` } }
  ];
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
    throw new Error(`OpenRouter error (${resp.status}): ${errTxt.slice(0, 180)}`);
  }
  const data = await resp.json();
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  const rawContent = msg && msg.content;
  const content = Array.isArray(rawContent)
    ? rawContent.map(c => c.text || '').join('\n')
    : String(rawContent || '');
  const urls = ((msg && msg.annotations) || [])
    .map(a => a && a.url_citation && a.url_citation.url)
    .filter(Boolean);
  return { content, urls };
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
  const note = String(body.note || (body.currentMeal && body.currentMeal.name) || '').trim();
  const currentMeal = body.currentMeal || {};
  const imageBase64 = body.imageBase64 || null;
  const mimeType = body.mimeType || 'image/jpeg';
  const smartModel = body.smartModel || 'google/gemini-4-neon';
  const webSearch = body.webSearch !== false;

  try {
    // Step 1 & 2: Extract specific branded/specialty food items & run parallel web lookups
    const webNotes = [];
    const sourceUrls = [];

    if (webSearch && note.length >= 3) {
      let queries = [];
      try {
        const qPrompt =
          'Extract up to 3 specific branded or specialty food products from this meal description ' +
          'whose current official nutrition facts should be looked up online. Fix obvious voice-to-text ' +
          'brand typos (e.g., "bonsai pasta" -> "Banza chickpea pasta"). Skip generic items where the user ' +
          'already gave exact label numbers.\n' +
          `Meal: "${note}"\n` +
          'Return ONLY JSON: {"queries": ["exact search query 1", ...]}';
        const qRes = await openRouterFetch(apiKey, origin, {
          model: 'openai/gpt-4.1-mini',
          messages: [{ role: 'user', content: qPrompt }],
          temperature: 0,
          max_tokens: 200
        });
        const parsed = parseJsonLoose(qRes.content);
        if (Array.isArray(parsed.queries)) {
          queries = parsed.queries.map(q => String(q || '').trim()).filter(Boolean).slice(0, 3);
        }
      } catch (e) {
        // If query extraction fails, continue gracefully to Step 3
      }

      if (queries.length > 0) {
        const lookups = await Promise.allSettled(queries.map(q =>
          openRouterFetch(apiKey, origin, {
            model: 'openai/gpt-4.1-mini',
            messages: [{
              role: 'user',
              content:
                `Look up the CURRENT official nutrition facts label for: ${q}. ` +
                'Report the exact serving size (in grams and household unit), calories, protein, ' +
                'total carbs, dietary fiber, sugar, and fat. Note if the formula recently changed and ' +
                'state the CURRENT official label. Be concise (max 85 words).'
            }],
            plugins: [{ id: 'web', max_results: 3 }],
            temperature: 0,
            max_tokens: 320
          }).then(r => ({ query: q, ...r }))
        ));

        for (const item of lookups) {
          if (item.status === 'fulfilled' && item.value.content) {
            webNotes.push(`### Lookup: ${item.value.query}\n${item.value.content}`);
            for (const u of item.value.urls) {
              if (!sourceUrls.includes(u)) sourceUrls.push(u);
            }
          }
        }
      }
    }

    // Step 3: Grounded dietitian reasoning + step-by-step arithmetic
    const verifyPrompt =
      'You are a meticulous registered dietitian computing an evidence-based nutrition breakdown for a meal log.\n\n' +
      `User meal description:\n"${note || 'See attached photo'}"\n\n` +
      (currentMeal && currentMeal.calories != null
        ? `Preliminary fast estimate to audit: ${currentMeal.name || 'Meal'} — ${currentMeal.calories} kcal, ${currentMeal.protein || 0}g P, ${currentMeal.carbs || 0}g C, ${currentMeal.fat || 0}g F.\n\n`
        : '') +
      (webNotes.length
        ? `Web-retrieved current nutrition facts:\n${webNotes.join('\n\n')}\n\n`
        : '') +
      'Calculation rules (follow every step carefully):\n' +
      '1. Assume plant-based/vegan if ambiguous unless animal products are explicitly stated.\n' +
      '2. Prefer CURRENT official brand nutrition labels from the web results above over outdated memory/formulas.\n' +
      '3. For any cooked pasta, grain, or legume where the user gives COOKED weight, explicitly convert cooked weight to dry weight using standard yield ratios (e.g., cooked chickpea/legume pasta ≈ 2.25x dry weight; wheat pasta ≈ 2.2x; rice ≈ 2.8x) before multiplying by dry-serving nutrition facts.\n' +
      '4. Strictly honor any exact label numbers the user provided (e.g., if they state 70 kcal and 2g protein per 2 tbsp / 28g of plain hummus, back-solve the consistent fat & carb grams from 4*P + 4*C + 9*F ≈ 70 kcal rather than substituting a lower-fat generic entry).\n' +
      '5. For mixed sauces described qualitatively (e.g., "primarily X, with Y and a tiny bit of Z"), assign explicit realistic gram splits that sum exactly to the stated total weight.\n' +
      '6. Compute each ingredient\'s calories, protein, carbs, and fat explicitly, then sum each column to get the exact meal totals. Sanity-check total calories vs 4*P + 4*C + 9*F (accounting for fiber).\n' +
      '7. Write a clear, concise bulleted ingredient-by-ingredient math breakdown (under 180 words), then end with a fenced JSON block whose integers match your summed totals:\n' +
      '```json\n{"name":"clean meal name","calories":0,"protein":0,"carbs":0,"fat":0}\n```';

    let finalRes;
    try {
      finalRes = await openRouterFetch(apiKey, origin, {
        model: smartModel,
        messages: [{ role: 'user', content: buildUserContent(verifyPrompt, imageBase64, mimeType) }],
        reasoning: { effort: 'medium' },
        temperature: 0.2,
        max_tokens: 5000
      });
      if (!finalRes.content) throw new Error('Empty reasoning response');
    } catch (primaryErr) {
      // Fallback to openai/gpt-4.1-mini if custom model fails or returns empty
      finalRes = await openRouterFetch(apiKey, origin, {
        model: 'openai/gpt-4.1-mini',
        messages: [{ role: 'user', content: buildUserContent(verifyPrompt, imageBase64, mimeType) }],
        temperature: 0.2,
        max_tokens: 1200
      });
    }

    const obj = parseJsonLoose(finalRes.content);
    let breakdown = String(finalRes.content).replace(/```(?:json)?[\s\S]*?```/gi, '').trim();
    if (sourceUrls.length) {
      const cleanSources = sourceUrls.slice(0, 4).map(u => {
        try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; }
      });
      const uniqueDomains = [...new Set(cleanSources)];
      breakdown += `\n\nSources checked: ${uniqueDomains.join(', ')}`;
    }

    return res.status(200).json({
      name: String(obj.name || currentMeal.name || 'Meal').slice(0, 80),
      calories: Math.max(0, Math.round(Number(obj.calories) || 0)),
      protein: Math.max(0, Math.round(Number(obj.protein) || 0)),
      carbs: Math.max(0, Math.round(Number(obj.carbs) || 0)),
      fat: Math.max(0, Math.round(Number(obj.fat) || 0)),
      breakdown,
      sources: sourceUrls.slice(0, 6)
    });
  } catch (err) {
    return res.status(502).json({ error: err && err.message ? err.message : 'Verification failed' });
  }
};
