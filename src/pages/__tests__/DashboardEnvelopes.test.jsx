import { describe, it, expect, vi } from 'vitest';
import { screen, within, waitFor, fireEvent } from '@testing-library/react';
import Dashboard from '../Dashboard';
import Envelopes from '../Envelopes';
import { renderPage, field, modal } from '../../test/render';

describe('Tableau de bord', () => {
  it('dépenses du mois, prévision zen, fin de mois prévue avec prélèvements, tabac, bandeaux', async () => {
    const { user, navigate, fake } = await renderPage(Dashboard);
    expect(screen.getByText('Dépensé ce mois-ci')).toBeInTheDocument();
    // La carte attend les comptes bancaires (chargés à part)
    expect(await screen.findByText('Fin de mois prévue')).toBeInTheDocument();
    expect(screen.getByText('1 840,25 €')).toBeInTheDocument();
    expect(screen.getByText('Prélèvements à venir')).toBeInTheDocument();
    expect(screen.getByText('Assurance habitation')).toBeInTheDocument();
    expect(screen.getByText(/blagues? ce mois-ci/)).toBeInTheDocument();
    // Octobre non clôturé → bandeau de clôture
    await user.click(screen.getByText('Clôture octobre'));
    expect(navigate).toHaveBeenCalledWith('history', { close: '2026-10' });
    // Paiements carte à classer → lien vers la banque
    await user.click(screen.getByText(/à classer →/));
    expect(navigate).toHaveBeenCalledWith('bank');
    // Salaire différent repéré sur le relevé
    expect(screen.getByText(/Salaire reçu le 30 oct\..*2 580 €/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mettre à jour' }));
    await waitFor(() => expect(fake.called('PUT', /\/api\/profile\/salary/)[0].body).toMatchObject({ amount: 2580, from: '2026-11' }));
    expect(screen.queryByText(/Salaire reçu/)).not.toBeInTheDocument();
    // Vue hebdo
    await user.click(screen.getByRole('button', { name: 'Hebdo' }));
    await waitFor(() => expect(fake.called('PUT', /\/api\/settings/)).toHaveLength(1));
  });

  it('salaire ignoré, solde saisi à la main, dernier jour du mois, arrêt du tabac', async () => {
    const { user, fake } = await renderPage(Dashboard, {
      date: '2026-11-30T12:00:00',
      api: {
        bankStatus: { providerConfigured: false, connections: [], accounts: [], rules: [] },
        profile: { tobaccoQuitDate: '2026-11-20' },
        savingsHistory: [{ month: '2026-10', closedAt: 'x', totalSavings: 1 }],
      },
    });
    expect(screen.getByText(/Dernier jour de novembre/)).toBeInTheDocument();
    expect(screen.getByText(/10 jours sans tabac/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Ignorer' }));
    expect(localStorage.getItem('messous_salary_dismissed')).toBe('b-sal');
    expect(await screen.findByText('Indique ton solde pour voir la prévision')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Saisir/ }));
    await user.type(within(screen.getByText('Fin de mois prévue').closest('div.rounded-2xl')).getByRole('spinbutton'), '900');
    await user.click(screen.getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(fake.called('PUT', /\/api\/profile\/balance/)[0].body.balance).toBe(900));
    expect(await screen.findByText(/le 30 novembre/)).toBeInTheDocument();
  });

  it('début de mois, dépassement, déficit, sans salaire ni tabac', async () => {
    await renderPage(Dashboard, {
      date: '2026-11-02T12:00:00',
      api: {
        profile: { isSmoker: false, netSalary: 500 },
        transactions: [{ id: 'x', envelopeId: 'env-courses', amount: 900, date: '2026-11-01', paymentMethod: 'card' }],
        bankTransactions: [],
        fixedCharges: [],
      },
    });
    expect(screen.getByText(/Enveloppes dépassées de/)).toBeInTheDocument();
    expect(screen.getByText(/Budget prévisionnel en déficit/)).toBeInTheDocument();
    expect(await screen.findByText(/Toutes les charges fixes du mois sont passées/)).toBeInTheDocument();
  });

  it('rythme soutenu en cours de mois : message rassurant ; tout va bien : tranquille', async () => {
    await renderPage(Dashboard, {
      api: { transactions: [{ id: 'x', envelopeId: 'env-courses', amount: 500, date: '2026-11-10', paymentMethod: 'card' }], bankTransactions: [] },
    });
    expect(screen.getByText(/Rythme un peu soutenu/)).toBeInTheDocument();
  });

  // Enveloppe gelée : budget et report comptés à 0 € dès l'affichage du tableau de bord
  it('enveloppe gelée : la fin de mois prévue récupère son budget et son report', async () => {
    const fx = (await import('../../test/fixtures')).fixtures();
    const envelopes = fx.envelopes.map(e => (e.name === 'Cadeaux' ? { ...e, frozen: true } : e));
    await renderPage(Dashboard, { api: { envelopes } });
    expect(await screen.findByText('Fin de mois prévue')).toBeInTheDocument();
    // Sans gel : 1 215 € (enveloppes −215 €). Gel de Cadeaux : +40 € de budget +25 € reportés
    const card = screen.getByText('Fin de mois prévue').closest('div.rounded-2xl');
    expect(within(card).getByText('1 280 €')).toBeInTheDocument();
    expect(within(card).getByText('−150 €')).toBeInTheDocument();
  });

  it('dépenses faibles : « Tranquille »', async () => {
    await renderPage(Dashboard, { api: { transactions: [], bankTransactions: [] } });
    expect(screen.getByText(/Tranquille/)).toBeInTheDocument();
  });
});

const envCard = name => screen.getAllByText(name, { selector: 'p' }).map(e => e.closest('.card')).at(-1);

describe('Enveloppes', () => {
  it('cartes : reste, report, prévision, dépenses de la période', async () => {
    const { user } = await renderPage(Envelopes);
    const courses = envCard('Courses');
    expect(within(courses).getByText('150 €')).toBeInTheDocument();
    expect(within(envCard('Cadeaux')).getByText(/dont 25\s€ reporté/)).toBeInTheDocument();
    expect(within(envCard('Restos')).getByText(/Dépassé de 15/)).toBeInTheDocument();
    expect(within(envCard('Livret A')).getByText(/à verser/)).toBeInTheDocument();
    await user.click(within(courses).getByText(/2 dépenses/));
    expect(within(courses).getByText('Marché')).toBeInTheDocument();
    expect(screen.getByText('Retraits réels')).toBeInTheDocument();
    expect(screen.getByText(/conseillé 55/)).toBeInTheDocument();
    expect(screen.getByText(/🏦 banque/)).toBeInTheDocument();
  });

  it('vue hebdomadaire calée sur le dernier retrait', async () => {
    const { user, fake } = await renderPage(Envelopes);
    await user.click(screen.getAllByRole('button', { name: 'Hebdomadaire' })[0]);
    expect(await screen.findByText(/calée sur ton retrait du 12 nov/)).toBeInTheDocument();
    await waitFor(() => expect(fake.called('PUT', /\/api\/settings/)).toHaveLength(1));
  });

  it('semaine raccourcie par la clôture du mois précédent ; sans retrait : semaine du lundi', async () => {
    await renderPage(Envelopes, {
      date: '2026-11-02T12:00:00',
      api: { settings: { view_mode: 'weekly' }, withdrawals: [{ id: 'w', date: '2026-10-30', amount: 50 }], savingsHistory: [{ month: '2026-10', closedAt: 'x' }] },
    });
    expect(screen.getByText(/nouveau mois : les retraits et dépenses du mois précédent/)).toBeInTheDocument();
  });

  // Bug vu en prod : le 3 décembre, novembre pas encore clôturé, le retrait du 28 novembre était
  // encore listé et décompté (« Déjà retiré sur la période »)
  it('nouveau mois sans clôture : le retrait du mois précédent n\'apparaît plus', async () => {
    const { user } = await renderPage(Envelopes, {
      date: '2026-12-03T09:00:00',
      api: { settings: { view_mode: 'weekly' }, withdrawals: [{ id: 'w', date: '2026-11-28', amount: 80 }], savingsHistory: [] },
    });
    expect(screen.getByText(/Du 1 déc\.? au 4 déc/)).toBeInTheDocument();
    expect(screen.queryByText('Retraits réels')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Retrait/ }));
    expect(within(modal()).queryByText('Déjà retiré sur la période')).not.toBeInTheDocument();
  });

  it('semaine sans retrait', async () => {
    await renderPage(Envelopes, { api: { settings: { view_mode: 'weekly' }, withdrawals: [] } });
    expect(screen.getByText(/enregistre un retrait pour caler la semaine/)).toBeInTheDocument();
  });

  it('créer, modifier, supprimer une enveloppe', async () => {
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    const { user, fake } = await renderPage(Envelopes);
    await user.click(screen.getByRole('button', { name: /Ajouter/ }));
    await user.selectOptions(field('Catégorie'), 'vacation');
    expect(field('Nom personnalisé')).toHaveValue('Vacances');
    await user.type(field('Budget mensuel (€)'), '87');
    expect(screen.getByText(/Soit 20\s€ \/ semaine/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Créer' }));
    await waitFor(() => expect(fake.called('POST', /\/api\/envelopes$/)[0].body).toMatchObject({ name: 'Vacances', categoryId: 'vacation', budgetMonthly: 87 }));

    const restos = envCard('Restos');
    await user.click(within(restos).getByTitle('Modifier'));
    await user.clear(field('Budget mensuel (€)'));
    await user.type(field('Budget mensuel (€)'), '150');
    await user.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await waitFor(() => expect(fake.called('PUT', /\/api\/envelopes\/env-restos/)[0].body.budgetMonthly).toBe(150));

    await user.click(within(envCard('Restos')).getByTitle('Supprimer'));
    expect(fake.called('DELETE', /\/api\/envelopes\//)).toHaveLength(0);
    await user.click(within(envCard('Restos')).getByTitle('Supprimer'));
    await waitFor(() => expect(fake.called('DELETE', /\/api\/envelopes\/env-restos/)).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: /Ajouter/ }));
    await user.click(screen.getByRole('button', { name: 'Annuler' }));
  });

  it('dépense datée d\'un mois clôturé : avertissement, la dépense reste enregistrée à sa date', async () => {
    const { user, fake } = await renderPage(Envelopes);
    await user.click(within(envCard('Courses')).getByTitle('Ajouter une dépense'));
    await user.type(screen.getByPlaceholderText('0.00'), '20');
    expect(screen.queryByText(/est déjà clôturé/)).not.toBeInTheDocument();
    fireEvent.change(field('Date'), { target: { value: '2026-09-29' } });
    expect(screen.getByText(/septembre 2026 est déjà clôturé/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await waitFor(() => expect(fake.called('POST', /\/api\/transactions$/)[0].body).toMatchObject({ amount: 20, date: '2026-09-29' }));
  });

  it('dépense en carte, dépense récurrente, suppression d\'une dépense', async () => {
    const { user, fake } = await renderPage(Envelopes);
    const courses = envCard('Courses');
    await user.click(within(courses).getByTitle('Ajouter une dépense'));
    await user.type(screen.getByPlaceholderText('0.00'), '12.5');
    await user.click(screen.getByRole('button', { name: /Carte/ }));
    await user.type(screen.getByPlaceholderText('Ex. Carrefour, Total, …'), 'Boulangerie');
    await user.click(screen.getByText('Dépense récurrente'));
    await user.clear(field(/Jour du mois/));
    await user.type(field(/Jour du mois/), '40');
    expect(screen.getByText(/le 28 de chaque mois/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await waitFor(() => expect(fake.called('POST', /\/api\/transactions$/)[0].body).toMatchObject({ amount: 12.5, paymentMethod: 'card', note: 'Boulangerie' }));
    await waitFor(() => expect(fake.called('POST', /\/api\/recurring$/)[0].body.dayOfMonth).toBe(28));

    await user.click(within(envCard('Courses')).getByText(/dépenses/));
    // Le premier « Supprimer » de la carte est celui de l'enveloppe : on vise celui d'une dépense
    await user.click(within(envCard('Courses')).getAllByTitle('Supprimer').at(-1));
    await waitFor(() => expect(fake.called('DELETE', /\/api\/transactions\//)).toHaveLength(1));
    await user.click(within(envCard('Tabac')).getByTitle('Ajouter une dépense'));
    await user.click(screen.getByRole('button', { name: 'Annuler' }));
  });

  it('retrait : budget idéal / enveloppes, mensuel / hebdo, enregistrement avec écart, suppression', async () => {
    const { user, fake } = await renderPage(Envelopes);
    await user.click(screen.getByRole('button', { name: /Retrait/ }));
    const m = modal();
    expect(within(m).getByText('Total besoins')).toBeInTheDocument();
    expect(within(m).getByText(/idéal 50 % du disponible/)).toBeInTheDocument();
    expect(within(m).getByText('Déjà retiré sur la période')).toBeInTheDocument();
    await user.click(within(m).getByRole('button', { name: /Mes enveloppes/ }));
    expect(within(m).getAllByText(/Courses|Restos/).length).toBeGreaterThan(0);
    expect(within(m).getByText(/montant barré = déjà couvert/)).toBeInTheDocument();
    await user.click(within(m).getByRole('button', { name: 'Hebdomadaire' }));
    expect(within(m).getByText('/ semaine')).toBeInTheDocument();
    await user.click(within(m).getByRole('button', { name: /Budget idéal/ }));
    const amount = within(m).getByPlaceholderText(/^\d+$/);
    await user.type(amount, '35');
    expect(within(m).getByText(/Écart avec le conseillé/)).toBeInTheDocument();
    await user.click(within(m).getByRole('button', { name: /J'ai retiré 35/ }));
    await waitFor(() => expect(fake.called('POST', /\/api\/withdrawals$/)[0].body).toMatchObject({ amount: 35, mode: 'weekly' }));

    const card = screen.getByText('Retraits réels').closest('.card');
    await user.click(within(card).getAllByTitle('Supprimer')[0]);
    await waitFor(() => expect(fake.called('DELETE', /\/api\/withdrawals\//)).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: /Retrait/ }));
    await user.click(within(modal()).getByRole('button', { name: 'Fermer' }));
  });

  it('retrait sans arrondi (profil) ; aucune enveloppe', async () => {
    const { user } = await renderPage(Envelopes, { api: { profile: { roundWithdrawals: false }, withdrawals: [] } });
    await user.click(screen.getByRole('button', { name: /Retrait/ }));
    expect(within(modal()).getByText('Total à retirer')).toBeInTheDocument();
  });

  it('geler / dégeler une enveloppe : 0 € partout, budget d\'origine gardé', async () => {
    const { user, fake } = await renderPage(Envelopes);
    const cadeaux = envCard('Cadeaux');
    expect(within(cadeaux).getByText(/dont 25\s€ reporté/)).toBeInTheDocument();
    await user.click(within(cadeaux).getByTitle('Geler'));
    await waitFor(() => expect(fake.called('PUT', /\/api\/envelopes\//)[0].body).toMatchObject({ name: 'Cadeaux', frozen: true, budgetMonthly: 40 }));
    const frozen = envCard('Cadeaux');
    expect(within(frozen).getByText('❄️ Gelée')).toBeInTheDocument();
    expect(within(frozen).getByText(/budget habituel 40\s€ \/ mois/)).toBeInTheDocument();
    expect(within(frozen).queryByText(/reporté/)).not.toBeInTheDocument();
    // Dépense dans une enveloppe gelée : possible, avec un avertissement
    await user.click(within(frozen).getByTitle('Ajouter une dépense'));
    expect(within(modal()).getByText(/Tu as gelé cette enveloppe/)).toBeInTheDocument();
    await user.click(within(modal()).getByRole('button', { name: 'Annuler' }));
    // Retrait : rien à retirer pour l'enveloppe gelée
    await user.click(screen.getByRole('button', { name: /Retrait/ }));
    await user.click(within(modal()).getByRole('button', { name: /Mes enveloppes/ }));
    const row = within(modal()).getByText(/🎁 Cadeaux/).closest('div.flex');
    expect(row.textContent).toMatch(/0\s€$/);
    await user.click(within(modal()).getByRole('button', { name: 'Fermer' }));
    // Dégel
    await user.click(within(envCard('Cadeaux')).getByTitle('Dégeler'));
    await waitFor(() => expect(fake.called('PUT', /\/api\/envelopes\//)[1].body.frozen).toBe(false));
    expect(screen.queryByText('❄️ Gelée')).not.toBeInTheDocument();
  });

  it('enveloppe gelée avec dépense : dépassement signalé', async () => {
    const fx = (await import('../../test/fixtures')).fixtures();
    const envelopes = fx.envelopes.map(e => (e.name === 'Cadeaux' ? { ...e, frozen: true } : e));
    const transactions = [...fx.transactions, { id: 'tc', envelopeId: envelopes.find(e => e.name === 'Cadeaux').id, amount: 12, note: 'Fleurs', date: '2026-11-14', paymentMethod: 'cash' }];
    await renderPage(Envelopes, { api: { envelopes, transactions } });
    expect(within(envCard('Cadeaux')).getByText(/12\s€ dépensés malgré le gel/)).toBeInTheDocument();
  });

  it('aucune enveloppe', async () => {
    await renderPage(Envelopes, { api: { envelopes: [] } });
    expect(screen.getByText('Aucune enveloppe')).toBeInTheDocument();
  });
});
