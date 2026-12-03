const router = require('express').Router();
const { pool } = require('../db');
const auth = require('../middleware/auth');

router.use(auth);

// GET history — last 10 saved analyses
router.get('/history', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, content, created_at FROM ai_suggestions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10',
      [req.user.userId]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /suggestions — streaming SSE
router.post('/suggestions', async (req, res) => {
  const userId = req.user.userId;
  try {
    const [profileRes, chargesRes, envelopesRes, txRes, savingsRes, trendsRes] = await Promise.all([
      pool.query('SELECT * FROM profiles WHERE user_id = $1', [userId]),
      // Charges terminées (mois de fin dépassé) exclues
      pool.query("SELECT * FROM fixed_charges WHERE user_id = $1 AND (end_month IS NULL OR end_month >= TO_CHAR(NOW(), 'YYYY-MM'))", [userId]),
      pool.query('SELECT * FROM envelopes WHERE user_id = $1', [userId]),
      pool.query('SELECT * FROM transactions WHERE user_id = $1 ORDER BY date DESC LIMIT 60', [userId]),
      pool.query('SELECT * FROM savings_history WHERE user_id = $1 ORDER BY month DESC LIMIT 6', [userId]),
      pool.query(
        `SELECT TO_CHAR(date, 'YYYY-MM') AS month, envelope_id, SUM(amount) AS total
         FROM transactions
         WHERE user_id = $1 AND date >= NOW() - INTERVAL '5 months'
         GROUP BY month, envelope_id
         ORDER BY month DESC`,
        [userId]
      ),
    ]);

    const profile = profileRes.rows[0];
    if (!profile) return res.status(400).json({ error: 'Profil introuvable' });

    const charges = chargesRes.rows;
    const envelopes = envelopesRes.rows;
    const transactions = txRes.rows;
    const savingsHistory = savingsRes.rows;
    const trendsRows = trendsRes.rows;

    const salary = Number(profile.net_salary) || 0;
    const perMonth = c => Number(c.amount) / ({ yearly: 12, quarterly: 3 }[c.frequency] || 1);
    const totalFixed = Math.round(charges.reduce((s, c) => s + perMonth(c), 0));
    const envBudget = e => (e.frozen ? 0 : Number(e.budget_monthly));
    const totalEnv = envelopes.filter(e => e.type !== 'saving').reduce((s, e) => s + envBudget(e), 0);
    const totalSaving = envelopes.filter(e => e.type === 'saving').reduce((s, e) => s + envBudget(e), 0);
    const remainder = salary - totalFixed - totalEnv - totalSaving;

    // Spending this month per envelope
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthTx = transactions.filter(t => new Date(t.date) >= monthStart);
    const spentByEnv = {};
    for (const t of monthTx) {
      spentByEnv[t.envelope_id] = (spentByEnv[t.envelope_id] || 0) + Number(t.amount);
    }

    const prompt = buildPrompt(profile, charges, envelopes, spentByEnv, savingsHistory, trendsRows, {
      salary, totalFixed, totalEnv, totalSaving, remainder,
    });

    const ollamaUrl = process.env.OLLAMA_URL || 'http://ollama:11434';
    const model = process.env.OLLAMA_MODEL || 'llama3.1:8b';

    const ollamaRes = await fetch(`${ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: true,
        options: { temperature: 0.7, num_predict: 600 },
      }),
      signal: AbortSignal.timeout(300_000),
    });

    if (!ollamaRes.ok) throw new Error(`Ollama ${ollamaRes.status}`);

    // SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const reader = ollamaRes.body.getReader();
    const decoder = new TextDecoder();
    let fullText = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const lines = decoder.decode(value).split('\n').filter(Boolean);
      for (const line of lines) {
        let data;
        try { data = JSON.parse(line); } catch { continue; }

        if (data.response) {
          fullText += data.response;
          res.write(`data: ${JSON.stringify({ token: data.response })}\n\n`);
        }

        if (data.done) {
          // Persist to DB
          await pool.query(
            'INSERT INTO ai_suggestions (user_id, content) VALUES ($1, $2)',
            [userId, fullText]
          ).catch(() => {});
          res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
          res.end();
          return;
        }
      }
    }
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      res.status(isTimeout ? 504 : 503).json({ error: err.message });
    } else {
      res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
      res.end();
    }
  }
});

// POST /budget-method — avis de l'IA sur la méthode de budget la plus adaptée à l'historique.
// Le client envoie la comparaison des méthodes calculée sur les dépenses réelles
// (budgetMethodComparison) : le modèle interprète, il ne calcule pas.
const RULE_IDS = ['50-30-20', '55-10-5-15-15', '80-20', '70-20-10', 'sixty', 'six-jars', 'zero-based', 'kakeibo'];

router.post('/budget-method', async (req, res) => {
  try {
    const { comparison, currentRuleId, includeFixed } = req.body || {};
    if (!comparison || !Array.isArray(comparison.rules) || !Array.isArray(comparison.months) || !comparison.months.length) {
      return res.status(400).json({ error: 'Pas assez d\'historique : il faut au moins un mois complet de dépenses.' });
    }
    const rules = comparison.rules.filter(r => RULE_IDS.includes(r?.id)).slice(0, RULE_IDS.length);
    const best = RULE_IDS.includes(comparison.best) ? comparison.best : '50-30-20';

    const { rows: [profile] } = await pool.query('SELECT * FROM profiles WHERE user_id = $1', [req.user.userId]);
    if (!profile) return res.status(400).json({ error: 'Profil introuvable' });
    const { rows: charges } = await pool.query(
      "SELECT name, category_id, amount, frequency FROM fixed_charges WHERE user_id = $1 AND (end_month IS NULL OR end_month >= TO_CHAR(NOW(), 'YYYY-MM'))",
      [req.user.userId]
    );

    const prompt = buildMethodPrompt(profile, charges, comparison, rules, { currentRuleId, includeFixed, best });
    const ollamaUrl = process.env.OLLAMA_URL || 'http://ollama:11434';
    const model = process.env.OLLAMA_MODEL || 'llama3.1:8b';
    const ollamaRes = await fetch(`${ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt, stream: false, format: 'json', options: { temperature: 0.3, num_predict: 500 } }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!ollamaRes.ok) throw new Error(`Ollama ${ollamaRes.status}`);
    const data = await ollamaRes.json();

    let answer = {};
    try { answer = JSON.parse(data.response || '{}'); } catch { /* réponse non JSON : repli plus bas */ }
    const valid = RULE_IDS.includes(answer.ruleId) && rules.some(r => r.id === answer.ruleId);
    const reasons = (Array.isArray(answer.reasons) ? answer.reasons : [])
      .filter(r => typeof r === 'string' && r.trim())
      .slice(0, 4)
      .map(r => r.trim().slice(0, 300));
    res.json({
      ruleId: valid ? answer.ruleId : best,
      includeFixed: typeof answer.includeFixed === 'boolean' ? answer.includeFixed : !!includeFixed,
      reasons: valid && reasons.length ? reasons : [`D'après tes dépenses réelles, c'est la méthode qui colle le mieux à ton budget.`],
      tip: valid && typeof answer.tip === 'string' ? answer.tip.trim().slice(0, 300) : '',
      fallback: !valid,
      months: comparison.months,
    });
  } catch (err) {
    // 502 / 504 et pas 503 : le client réessaie les 503, ce qui relancerait une analyse de plusieurs minutes
    const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
    res.status(isTimeout ? 504 : 502).json({ error: err.message });
  }
});

function buildMethodPrompt(profile, charges, comparison, rules, { currentRuleId, includeFixed, best }) {
  const n = v => Math.round(Number(v) || 0);
  const salary = n(profile.net_salary);
  const perMonth = c => Number(c.amount) / ({ yearly: 12, quarterly: 3 }[c.frequency] || 1);
  const loans = charges.filter(c => c.category_id === 'loan').reduce((s, c) => s + perMonth(c), 0);
  const fixed = charges.filter(c => c.category_id !== 'savings').reduce((s, c) => s + perMonth(c), 0);

  const monthLines = (comparison.perMonth || []).slice(0, 6)
    .map(m => `  - ${String(m.month).slice(0, 7)} : besoins ${n(m.needs)}€, envies ${n(m.wants)}€, épargne versée ${n(m.savings)}€`)
    .join('\n');

  const ruleLines = rules.map(r => {
    const rows = (Array.isArray(r.rows) ? r.rows : []).slice(0, 8)
      .map(x => `${String(x.label).slice(0, 40)} ${n(x.actual)}€${x.ideal != null ? ` / objectif ${n(x.ideal)}€` : ''}`)
      .join(' ; ');
    const fit = r.score != null ? `écart moyen ${Number(r.score)} %` : r.toAssign != null ? `reste à affecter ${n(r.toAssign)}€` : 'pas d\'objectifs chiffrés';
    return `- ${r.id} (${String(r.label).slice(0, 30)}) — ${fit}\n    ${rows}`;
  }).join('\n');

  return `Tu es un conseiller budget français, bienveillant et concret. \
À partir des dépenses RÉELLES ci-dessous, choisis la méthode de budget la plus adaptée parmi la liste. \
L'écart moyen indique à quel point les dépenses actuelles collent déjà à la méthode (plus bas = plus proche). \
Ne choisis pas seulement le plus petit écart : tiens compte de la régularité des dépenses d'un mois à l'autre, \
des crédits, du niveau d'épargne et de ce qui aiderait la personne à progresser. \
Base zéro convient aux personnes qui veulent tout contrôler ; Kakeibo à celles qui veulent prendre conscience de leurs dépenses. \
N'invente aucun chiffre : utilise uniquement ceux fournis.

Réponds UNIQUEMENT en JSON, sous cette forme :
{"ruleId": "<un identifiant de la liste>", "includeFixed": true ou false, "reasons": ["2 ou 3 phrases courtes avec les chiffres"], "tip": "un conseil concret pour démarrer"}

PROFIL :
- Salaire net : ${salary}€/mois
- Foyer : ${profile.household_adults ?? 1} adulte(s), ${profile.household_children ?? 0} enfant(s)
- Charges fixes : ${n(fixed)}€ (${salary > 0 ? Math.round((fixed / salary) * 100) : 0} % du salaire), dont crédits ${n(loans)}€
- Méthode actuelle : ${RULE_IDS.includes(currentRuleId) ? currentRuleId : '50-30-20'}, ${includeFixed ? 'avec' : 'sans'} les charges fixes

DÉPENSES RÉELLES PAR MOIS (${comparison.months.length} mois complet(s)) :
${monthLines || '  (non détaillé)'}

MÉTHODES COMPARÉES AUX DÉPENSES RÉELLES MOYENNES (calcul ${includeFixed ? 'avec' : 'sans'} les charges fixes) :
${ruleLines}

Méthode la plus proche selon les chiffres : ${best}.`;
}

function buildPrompt(profile, charges, envelopes, spentByEnv, savingsHistory, trendsRows, summary) {
  const { salary, totalFixed, totalEnv, totalSaving, remainder } = summary;
  const savingsRate = salary > 0 ? Math.round((totalSaving / salary) * 100) : 0;

  const chargeLines = charges.length
    ? charges.map(c => `  - ${c.name}: ${Number(c.amount)}€${c.frequency === 'yearly' ? ' par an' : c.frequency === 'quarterly' ? ' par trimestre' : ''}`).join('\n')
    : '  (aucune)';

  const envLines = envelopes.length
    ? envelopes.map(e => {
        const spent = spentByEnv[e.id] || 0;
        const budget = e.frozen ? 0 : Number(e.budget_monthly);
        if (e.frozen) return `  - ${e.name}: gelée par choix (aucune dépense prévue ce mois-ci), ${spent}€ dépensés (${e.type})`;
        const pct = budget > 0 ? Math.round((spent / budget) * 100) : 0;
        const status = spent > budget ? `⚠️ dépassement +${Math.round(spent - budget)}€` : pct >= 80 ? `⚡ ${pct}% utilisé` : `✓`;
        return `  - ${e.name}: ${spent}€/${budget}€ ${status} (${e.type})`;
      }).join('\n')
    : '  (aucune)';

  const savingsLines = savingsHistory.length
    ? savingsHistory.map(s =>
        `  - ${s.month}: épargne ${Number(s.total_savings)}€, reste libre ${Number(s.remainder)}€`
      ).join('\n')
    : '  (pas encore d\'historique)';

  // Build spending trends per envelope (last 5 months)
  const trendsByEnv = {};
  for (const row of trendsRows) {
    if (!trendsByEnv[row.envelope_id]) trendsByEnv[row.envelope_id] = [];
    trendsByEnv[row.envelope_id].push({ month: row.month, total: Number(row.total) });
  }
  const trendLines = envelopes
    .filter(e => trendsByEnv[e.id]?.length >= 2)
    .map(e => {
      const months = trendsByEnv[e.id];
      const vals = months.map(m => `${m.month}: ${Math.round(m.total)}€`).join(', ');
      const last = months[0]?.total || 0;
      const prev = months[1]?.total || 0;
      const trend = prev > 0 ? ((last - prev) / prev * 100).toFixed(0) : null;
      const arrow = trend > 10 ? ` ↑+${trend}%` : trend < -10 ? ` ↓${trend}%` : '';
      return `  - ${e.name}: ${vals}${arrow}`;
    })
    .join('\n');

  return `Tu es un conseiller financier expert en budget personnel français. \
Analyse ce budget et génère exactement 5 conseils personnalisés, concis et actionnables. \
Utilise les chiffres réels. Signale les dépassements d'enveloppes. \
Réponds uniquement avec les 5 conseils numérotés (1. 2. 3. 4. 5.), sans introduction ni conclusion.

PROFIL:
- Salaire net: ${salary}€/mois
- Foyer: ${profile.household_adults} adulte(s), ${profile.household_children} enfant(s)
- Région: ${profile.region || 'France'}
- Supermarché: ${profile.supermarket || 'non précisé'}
- Fumeur: ${profile.is_smoker ? 'oui' : 'non'}
- Voiture: ${profile.has_car ? 'oui' : 'non'}

RÉPARTITION MENSUELLE:
- Charges fixes: ${totalFixed}€ (${salary > 0 ? Math.round((totalFixed / salary) * 100) : 0}% du salaire)
- Enveloppes variables: ${totalEnv}€
- Épargne: ${totalSaving}€ (taux ${savingsRate}%)
- Reste libre: ${remainder}€

CHARGES FIXES:
${chargeLines}

ENVELOPPES (dépenses mois en cours):
${envLines}

HISTORIQUE ÉPARGNE (6 derniers mois):
${savingsLines}
${trendLines ? `\nTENDANCES DÉPENSES PAR ENVELOPPE (5 derniers mois):\n${trendLines}` : ''}`;
}

module.exports = router;
