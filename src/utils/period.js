// Dates manipulées en chaînes locales 'YYYY-MM-DD' : pas de décalage de fuseau horaire
const pad = n => String(n).padStart(2, '0');

export function toLocalDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseLocalDate(s) {
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

export function previousMonthKey(d = new Date()) {
  return monthKey(new Date(d.getFullYear(), d.getMonth() - 1, 1));
}

export function daysInMonth(d = new Date()) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
}

export function isLastDayOfMonth(d = new Date()) {
  return d.getDate() === daysInMonth(d);
}

export function addDays(dateStr, n) {
  const d = parseLocalDate(dateStr);
  d.setDate(d.getDate() + n);
  return toLocalDate(d);
}

export function daysBetween(fromStr, toStr) {
  return Math.round((parseLocalDate(toStr) - parseLocalDate(fromStr)) / 86400000);
}

export function mondayOf(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = d.getDay();
  d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day));
  return toLocalDate(d);
}

// Dernier retrait enregistré à aujourd'hui ou avant
export function lastWithdrawal(withdrawals = [], now = new Date()) {
  const today = toLocalDate(now);
  return withdrawals
    .filter(w => w.date <= today)
    .sort((a, b) => b.date.localeCompare(a.date))[0] || null;
}

// Début de la semaine budgétaire : calée sur le jour du dernier retrait (cycles de 7 jours),
// sinon lundi.
export function weekStart(now = new Date(), withdrawals = []) {
  const last = lastWithdrawal(withdrawals, now);
  if (!last) return mondayOf(now);
  const elapsed = daysBetween(last.date, toLocalDate(now));
  return addDays(last.date, Math.floor(elapsed / 7) * 7);
}

// 1er jour du mois qui suit le dernier mois clôturé : rien d'antérieur ne doit plus être décompté
export function closedCutoff(savingsHistory = []) {
  const last = savingsHistory.filter(s => s.closedAt).map(s => s.month).sort().pop();
  if (!last) return null;
  const [y, m] = last.split('-').map(Number);
  return `${monthKey(new Date(y, m, 1))}-01`;
}

// Le mois de cette date (YYYY-MM-DD) est-il déjà clôturé ?
export function isClosedMonth(savingsHistory = [], dateStr) {
  const month = String(dateStr || '').slice(0, 7);
  return savingsHistory.some(s => s.month === month && s.closedAt);
}

// Début de période (mois, ou semaine calée sur le dernier retrait), jamais avant le 1er du mois
// en cours : le budget est mensuel, un nouveau mois repart de zéro (retraits et dépenses du mois
// précédent ne sont plus décomptés, même si celui-ci n'est pas encore clôturé). Jamais avant la fin
// du dernier mois clôturé non plus. Un mois clôturé avant sa fin (rappel du dernier jour à 18 h)
// reste la période en cours jusqu'à minuit : sinon une dépense saisie le soir même n'était comptée nulle part.
export function periodStart(mode, { now = new Date(), withdrawals = [], savingsHistory = [] } = {}) {
  const monthStart = `${monthKey(now)}-01`;
  const week = mode === 'weekly' ? weekStart(now, withdrawals) : monthStart;
  const base = week > monthStart ? week : monthStart;
  const cutoff = closedCutoff(savingsHistory);
  return cutoff && cutoff > base && cutoff <= toLocalDate(now) ? cutoff : base;
}

// La semaine en cours a-t-elle été raccourcie (début de mois ou clôture du mois précédent) ?
export function isCutByClosure(mode, opts = {}) {
  const { now = new Date(), withdrawals = [] } = opts;
  const base = mode === 'weekly' ? weekStart(now, withdrawals) : `${monthKey(now)}-01`;
  return periodStart(mode, opts) !== base;
}

export function periodEnd(mode, opts = {}) {
  const { now = new Date() } = opts;
  if (mode === 'weekly') return addDays(weekStart(now, opts.withdrawals || []), 6);
  return `${monthKey(now)}-${pad(daysInMonth(now))}`;
}

export function formatDay(dateStr, opts = { day: 'numeric', month: 'short' }) {
  return parseLocalDate(dateStr).toLocaleDateString('fr-FR', opts);
}
