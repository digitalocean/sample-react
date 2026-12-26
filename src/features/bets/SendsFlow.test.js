import React from 'react';
import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../App';
import { allMarkets } from './markets';
import { easternBetDay } from './BetFilters';
import { easternInstant } from './scheduleTime';
const today = easternBetDay(new Date());
const relativeDay = days => new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
const game = { sport: 'lol', match_id: '11', game_id: '101', team_a: 'Alpha', team_b: 'Bravo', league: 'LCK', begin_at: `${today} 19:00:00`, series_format: 'BO3', xgb_map1: -150, bo3_price: -184, islastlineup: 1 };
const hockey = { id: 'h1', dateTime: `${relativeDay(1)}T01:00:00+0300`, leagueName: 'NHL', homeTeamName: 'Boston Bruins', visitingTeamName: 'Toronto', winoddsfulltime: -150, away_winoddsfulltime: 150, goalie_team: 'Home goalie', goalie_opp: 'Away goalie' };
const columns = [
  { key: 'series_format', label: 'Format' }, { key: 'begin_at', label: 'Start time (ET)', type: 'date' },
  { key: 'league', label: 'League' }, { key: 'team_a', label: 'Team A' }, { key: 'team_b', label: 'Team B' },
  { key: 'xgb_map1', label: 'XGB Map1', type: 'odds' }, { key: 'bo3_price', label: 'BO3 Price', type: 'odds' },
];
let saved;
let failSave;
function response(data, ok = true) { return { ok, json: async () => data }; }
beforeEach(() => {
  window.history.replaceState(null, '', '/#/sports/lol');
  window.scrollTo = jest.fn();
  window.localStorage.clear();
  window.localStorage.setItem('betting-hub.partner-names.v1', JSON.stringify([{ id: 'sam', name: 'Sam', telegramChannel: '-100123' }]));
  saved = []; failSave = false;
  global.fetch = jest.fn(async (url, options = {}) => {
    if (url === '/api/send-groups') return response({ groups: [] });
    if (url === '/api/partners/import') return response({ imported: true });
    if (url === '/api/partners') return response({ partners: [
      { id: 'sam', name: 'Sam', telegramChannel: '-100123', revision: 1 },
      { id: 'alex', name: 'Alex', telegramChannel: '-100456', revision: 1 },
    ] });
    if (url === '/api/hockey/future-games') return response({ games: [hockey], columns: [{ key: 'homeTeamName', label: 'Home', type: 'text' }, { key: 'visitingTeamName', label: 'Away', type: 'text' }], source: { updatedAt: '2026-11-04 12:00:00' } });
    if (url === '/api/lol/upcoming-games') return response({ games: [game], columns, source: { updatedAt: '2026-11-04 12:00:00' } });
    const body = options.body && JSON.parse(options.body);
    if (url.endsWith('/send')) {
      if (failSave) return response({ message: 'Unable to confirm delivery. Check the partner chat.' }, false);
      saved = [{ ...saved[0], ...body, revision: body.revision + 2, deliveries: [{ key: 'delivery-1', name: 'Sam', channel: '-100123', status: 'sent', sentAt: '2026-11-04T19:00:00Z' }] }];
      return response({ draft: saved[0] });
    }
    if (options.method === 'POST') {
      if (failSave) return response({ message: 'Storage unavailable. Try again.' }, false);
      if (body.manualText) {
        const draft = { id: 'manual-1', betId: 'CHI145', manualText: body.manualText,
          game: { sport: 'other' }, markets: [], recipients: [], notes: '', revision: 1, createdAt: new Date().toISOString() };
        saved = [draft, ...saved];
        return response({ draft });
      }
      const markets = allMarkets(body.game).filter(market => body.marketIds.includes(market.id)).map(market => ({ ...market, line: market.line || '', playTo: '' }));
      const existing = saved[0];
      saved = [{ ...(existing || { id: 'draft-1', betId: 'ALP145', game: body.game, markets: [], recipients: [], notes: '', revision: 0 }), revision: (existing?.revision || 0) + 1, markets: [...(existing?.markets || []), ...markets.filter(market => !existing?.markets.some(old => old.id === market.id))] }];
      return response({ draft: saved[0] });
    }
    if (options.method === 'PATCH') {
      saved = [{ ...saved[0], ...body, revision: body.revision + 1 }];
      return response({ draft: saved[0] });
    }
    if (options.method === 'DELETE') { saved = []; return response({ removed: true }); }
    return response({ drafts: saved });
  });
});
afterEach(() => { delete global.fetch; window.localStorage.clear(); });

function batchFixtures() {
  window.history.replaceState(null, '', '/#/bets');
  const manual = { id: 'manual-1', betId: 'CHI145', manualText: 'Chiefs -3.5 at -110', game: { sport: 'other' },
    markets: [], recipients: [], notes: '', revision: 1, createdAt: new Date().toISOString() };
  const model = { id: 'model-1', betId: 'ALP145', game, markets: allMarkets(game).filter(market => market.id === 'a:ml').map(market => ({ ...market, playTo: '', line: '' })),
    recipients: [], notes: '', revision: 2 };
  const untouched = { ...manual, id: 'manual-2', betId: 'OTH123', manualText: 'Unselected bet -110' };
  saved = [manual, model, untouched];
  const group = { id: 'g1', name: 'Early', revision: 3, partnerIds: ['sam'] };
  const fallback = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => {
    if (url === '/api/send-groups') return response({ groups: [group] });
    if (url === '/api/send-drafts/schedule-batch') {
      if (failSave) return response({ message: 'Batch not scheduled: a bet changed. Refresh Sends.' }, false);
      const body = JSON.parse(options.body);
      const drafts = body.drafts.map(input => ({ ...saved.find(draft => draft.id === input.id), ...input, revision: input.revision + 1,
        recipients: [{ id: 'sam', name: 'Sam', telegramChannel: '-100123' }],
        schedules: [{ id: `s-${input.id}`, groupName: group.name, status: 'pending', scheduledAt: easternInstant(body.scheduledLocal),
          snapshot: { ...input, recipients: [{ id: 'sam', name: 'Sam', telegramChannel: '-100123' }] } }],
      }));
      saved = saved.map(draft => drafts.find(item => item.id === draft.id) || draft);
      return response({ drafts });
    }
    return fallback(url, options);
  });
  return { group, manual, model, untouched };
}

test('selects several bets and schedules their current edits together for a group and Eastern time', async () => {
  const { untouched } = batchFixtures();
  const user = userEvent.setup(); render(<App />);
  const model = await screen.findByRole('article', { name: 'Alpha vs Bravo' });
  const manual = screen.getAllByRole('article', { name: 'Manual bet' }).find(card => within(card).queryByLabelText('Bet ID CHI145'));
  const bar = screen.getByRole('form', { name: 'Schedule selected bets' });
  const submit = within(bar).getByRole('button', { name: 'Schedule selected bets' });
  expect(submit).toBeDisabled();
  fireEvent.change(within(manual).getByLabelText('Bet instructions'), { target: { value: 'Chiefs -3.5 at -105' } });
  await user.type(within(model).getByLabelText('Play-to price for Alpha ML'), '-120');
  await user.type(within(model).getByLabelText('Notes'), 'Include these edits');
  await user.click(screen.getByRole('checkbox', { name: 'Select bet CHI145' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select bet ALP145' }));
  expect(within(bar).getByText('2 bets selected')).toBeInTheDocument();
  await user.selectOptions(within(bar).getByLabelText('Send group'), 'g1');
  expect(submit).toBeDisabled();
  fireEvent.change(within(bar).getByLabelText('Batch send at (Eastern time)'), { target: { value: `${relativeDay(1)}T17:00` } });
  await user.click(submit);
  expect(await screen.findByText(/2 bets scheduled for Early at/)).toBeInTheDocument();
  expect(screen.getAllByRole('region', { name: 'Scheduled sends' })).toHaveLength(2);
  expect(within(bar).getByText('0 bets selected')).toBeInTheDocument();
  const calls = fetch.mock.calls.filter(([url]) => url === '/api/send-drafts/schedule-batch');
  expect(calls).toHaveLength(1);
  const input = JSON.parse(calls[0][1].body);
  expect(input).toMatchObject({ groupId: 'g1', groupRevision: 3, scheduledLocal: `${relativeDay(1)}T17:00` });
  expect(input.drafts).toHaveLength(2);
  expect(input.drafts.find(draft => draft.id === 'manual-1')).toMatchObject({ manualText: 'Chiefs -3.5 at -105', revision: 1 });
  expect(input.drafts.find(draft => draft.id === 'model-1')).toMatchObject({ notes: 'Include these edits', revision: 2, markets: [{ playTo: '-120' }] });
  expect(saved.find(draft => draft.id === untouched.id)).toEqual(untouched);
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/send') || url.endsWith('/schedule'))).toBe(false);
});

test('a failed batch keeps selections and edits for retry; past times never reach the API', async () => {
  batchFixtures(); failSave = true;
  const user = userEvent.setup(); render(<App />);
  await screen.findByRole('article', { name: 'Alpha vs Bravo' });
  const bar = screen.getByRole('form', { name: 'Schedule selected bets' });
  const submit = within(bar).getByRole('button', { name: 'Schedule selected bets' });
  await user.click(screen.getByRole('checkbox', { name: 'Select bet CHI145' }));
  const instructions = screen.getAllByLabelText('Bet instructions')[0];
  fireEvent.change(instructions, { target: { value: 'Keep my edited bet -105' } });
  await user.selectOptions(within(bar).getByLabelText('Send group'), 'g1');
  fireEvent.change(within(bar).getByLabelText('Batch send at (Eastern time)'), { target: { value: `${relativeDay(-1)}T17:00` } });
  fireEvent.submit(bar);
  expect(await screen.findByRole('alert')).toHaveTextContent('Choose a future send time');
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/schedule-batch'))).toHaveLength(0);
  fireEvent.change(within(bar).getByLabelText('Batch send at (Eastern time)'), { target: { value: `${relativeDay(1)}T17:00` } });
  await user.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('Batch not scheduled');
  expect(screen.getByRole('checkbox', { name: 'Select bet CHI145' })).toBeChecked();
  expect(instructions).toHaveValue('Keep my edited bet -105');
  expect(saved.every(draft => !draft.schedules)).toBe(true);
  failSave = false;
  await user.click(submit);
  expect(await screen.findByText(/1 bet scheduled for Early at/)).toBeInTheDocument();
  expect(saved.find(draft => draft.id === 'manual-1').manualText).toBe('Keep my edited bet -105');
});

test('select all is scoped to visible bets and filtering removes hidden bets from the batch', async () => {
  batchFixtures();
  const user = userEvent.setup(); render(<App />);
  await screen.findByRole('article', { name: 'Alpha vs Bravo' });
  const bar = screen.getByRole('form', { name: 'Schedule selected bets' });
  await user.click(within(bar).getByRole('checkbox', { name: 'Select all visible bets' }));
  expect(within(bar).getByText('3 bets selected')).toBeInTheDocument();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Sport' }), 'lol');
  expect(within(bar).getByText('1 bet selected')).toBeInTheDocument();
  await user.selectOptions(within(bar).getByLabelText('Send group'), 'g1');
  fireEvent.change(within(bar).getByLabelText('Batch send at (Eastern time)'), { target: { value: `${relativeDay(1)}T17:00` } });
  fireEvent.change(screen.getByLabelText('Play-to price for Alpha ML'), { target: { value: '-110' } });
  await user.click(within(bar).getByRole('button', { name: 'Schedule selected bets' }));
  expect(await screen.findByText(/1 bet scheduled for Early at/)).toBeInTheDocument();
  const input = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('/schedule-batch'))[1].body);
  expect(input.drafts.map(draft => draft.id)).toEqual(['model-1']);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Sport' }), 'all');
  expect(screen.getByRole('checkbox', { name: 'Select bet CHI145' })).not.toBeChecked();
});

test('scheduling a batch locks card edits and prevents another submission until it finishes', async () => {
  batchFixtures();
  const fallback = fetch.getMockImplementation();
  let finish;
  fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/schedule-batch')) await new Promise(resolve => { finish = resolve; });
    return fallback(url, options);
  });
  const user = userEvent.setup(); render(<App />);
  await screen.findByRole('article', { name: 'Alpha vs Bravo' });
  const bar = screen.getByRole('form', { name: 'Schedule selected bets' });
  await user.click(screen.getByRole('checkbox', { name: 'Select bet CHI145' }));
  await user.selectOptions(within(bar).getByLabelText('Send group'), 'g1');
  fireEvent.change(within(bar).getByLabelText('Batch send at (Eastern time)'), { target: { value: `${relativeDay(1)}T17:00` } });
  await user.click(within(bar).getByRole('button', { name: 'Schedule selected bets' }));
  const pending = within(bar).getByRole('button', { name: 'Scheduling…' });
  expect(pending).toBeDisabled();
  expect(screen.getByRole('checkbox', { name: 'Select bet CHI145' })).toBeDisabled();
  expect(screen.getByLabelText('Play-to price for Alpha ML')).toBeDisabled();
  await user.click(pending);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/schedule-batch'))).toHaveLength(1);
  finish();
  expect(await screen.findByText(/1 bet scheduled for Early at/)).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Select bet CHI145' })).toBeEnabled();
});

test('creates reusable groups, selects exactly their partners, queues different Eastern times, and cancels a send', async () => {
  window.history.replaceState(null, '', '/#/bets?tab=groups');
  saved = [{ id: 'draft-1', betId: 'CHI145', manualText: 'Chiefs -3.5 at -110', game: { sport: 'other' },
    markets: [], recipients: [], notes: '', revision: 1, createdAt: new Date().toISOString() }];
  let groups = [];
  const fallback = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => {
    const body = options.body && JSON.parse(options.body);
    if (url === '/api/send-groups') {
      if (options.method === 'POST') { const group = { ...body, id: `g${groups.length + 1}`, revision: 1 }; groups.push(group); return response({ group }); }
      return response({ groups });
    }
    if (url.endsWith('/cancel-schedule')) {
      saved = [{ ...saved[0], revision: saved[0].revision + 1, schedules: saved[0].schedules.map(item => item.id === body.scheduleId ? { ...item, status: 'cancelled' } : item) }];
      return response({ draft: saved[0] });
    }
    if (url.endsWith('/schedule')) {
      const group = groups.find(item => item.id === body.groupId);
      saved = [{ ...saved[0], ...body, revision: saved[0].revision + 1, schedules: [...(saved[0].schedules || []), {
        id: `s${saved[0].schedules?.length || 0}`, groupName: group.name, status: 'pending', scheduledAt: easternInstant(body.scheduledLocal),
        snapshot: { ...body },
      }] }];
      return response({ draft: saved[0] });
    }
    return fallback(url, options);
  });
  const user = userEvent.setup(); render(<App />);
  const create = screen.getByRole('button', { name: 'Create group' });
  await waitFor(() => expect(create).toBeEnabled());
  for (const [name, partner] of [['Early', 'Sam'], ['Later', 'Alex']]) {
    await user.click(create);
    await user.type(screen.getByLabelText('Group name'), name);
    await user.click(screen.getByRole('checkbox', { name: new RegExp(partner) }));
    await user.click(screen.getByRole('button', { name: 'Save group' }));
    await screen.findByRole('article', { name: `Send group ${name}` });
  }
  expect(groups.map(group => group.partnerIds)).toEqual([['sam'], ['alex']]);
  await user.click(screen.getByRole('tab', { name: 'Sends', exact: true }));
  const card = await screen.findByRole('article', { name: 'Manual bet' });
  const early = await within(card).findByRole('button', { name: 'Early', exact: true });
  const late = within(card).getByRole('button', { name: 'Later', exact: true });
  await user.click(within(card).getByRole('button', { name: 'Select all partners' }));
  await user.click(early);
  expect(early).toHaveAttribute('aria-pressed', 'true');
  expect(within(card).getByRole('checkbox', { name: /Sam/ })).toBeChecked();
  expect(within(card).getByRole('checkbox', { name: /Alex/ })).not.toBeChecked();
  fireEvent.change(within(card).getByLabelText('Send at (Eastern time)'), { target: { value: `${relativeDay(1)}T17:00` } });
  await user.click(within(card).getByRole('button', { name: 'Schedule send' }));
  await within(card).findByRole('region', { name: 'Scheduled sends' });
  expect(saved[0].schedules[0].snapshot.groupId).toBe('g1');
  expect(saved[0].schedules[0].snapshot.recipients.map(partner => partner.id)).toEqual(['sam']);
  await user.click(late);
  expect(within(card).getByRole('checkbox', { name: /Sam/ })).not.toBeChecked();
  expect(within(card).getByRole('checkbox', { name: /Alex/ })).toBeChecked();
  fireEvent.change(within(card).getByLabelText('Send at (Eastern time)'), { target: { value: `${relativeDay(1)}T17:30` } });
  await user.click(within(card).getByRole('button', { name: 'Schedule send' }));
  await waitFor(() => expect(within(card).getAllByRole('button', { name: 'Cancel scheduled send' })).toHaveLength(2));
  expect(saved[0].schedules.map(item => item.snapshot.scheduledLocal)).toEqual([`${relativeDay(1)}T17:00`, `${relativeDay(1)}T17:30`]);
  expect(saved[0].schedules[1].snapshot.recipients.map(partner => partner.id)).toEqual(['alex']);
  const calls = fetch.mock.calls.filter(([url]) => url.endsWith('/schedule'));
  expect(calls).toHaveLength(2);
  expect(JSON.parse(calls[1][1].body)).not.toHaveProperty('schedules');
  await user.click(within(card).getAllByRole('button', { name: 'Cancel scheduled send' })[0]);
  expect(await within(card).findByText('Cancelled', { selector: 'strong' })).toBeInTheDocument();
  expect(saved[0].schedules[0].status).toBe('cancelled');
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/send'))).toBe(false);
});

test('webhook-enabled partners show both delivery outcomes when sending a bet', async () => {
  window.history.replaceState(null, '', '/#/bets');
  saved = [{ id: 'draft-1', betId: 'CHI145', manualText: 'Chiefs -3.5 at -110', game: { sport: 'other' },
    markets: [], recipients: [], notes: '', revision: 1, createdAt: new Date().toISOString() }];
  const fallback = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => {
    if (url === '/api/partners') return response({ partners: [{ id: 'sam', name: 'Sam', telegramChannel: '-100123', revision: 1,
      webhook: { enabled: true, url: 'https://partner.example/bets' } }] });
    if (url.endsWith('/send')) {
      const body = JSON.parse(options.body);
      return response({ draft: { ...saved[0], ...body, revision: 2, deliveries: [
        { key: 'telegram', name: 'Sam', channel: '-100123', status: 'sent', sentAt: new Date().toISOString() },
        { key: 'webhook', transport: 'webhook', name: 'Sam', channel: 'https://partner.example/bets', status: 'failed', error: 'Webhook returned HTTP 503.', attempts: [
          { attemptedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), status: 'failed', error: 'Webhook DNS lookup failed (ENOTFOUND).',
            diagnostic: { stage: 'dns', code: 'ENOTFOUND', hostname: 'partner.example', syscall: 'getaddrinfo', errno: -3008, elapsedMs: 25, dnsElapsedMs: 25 } },
          { attemptedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), status: 'failed', error: 'Webhook returned HTTP 503.',
            diagnostic: { stage: 'http', code: 'HTTP_503', hostname: 'partner.example', httpStatus: 503, selectedAddress: '8.8.8.8', elapsedMs: 110 } },
        ] },
      ] } });
    }
    return fallback(url, options);
  });
  const user = userEvent.setup();
  render(<App />);
  const card = await screen.findByRole('article', { name: 'Manual bet' });
  await user.click(await within(card).findByRole('checkbox', { name: /Sam/ }));
  await user.click(within(card).getByRole('button', { name: 'Send bet' }));
  expect(await within(card).findByText('Check delivery status below.')).toBeInTheDocument();
  const deliveries = within(card).getByRole('list', { name: 'Delivery status' });
  expect(deliveries).toHaveTextContent('Sam (-100123) · Sent');
  expect(deliveries).toHaveTextContent('Sam · Webhook (partner.example) · Failed: Webhook returned HTTP 503.');
  const summary = within(deliveries).getByText('Webhook attempt log (2)');
  await user.click(summary);
  expect(summary.closest('details')).toHaveAttribute('open');
  const records = within(summary.closest('details')).getAllByText(/"deliveryId": "webhook"/, { selector: 'pre' });
  expect(records).toHaveLength(2);
  expect(records[0]).toHaveTextContent('"httpStatus": 503');
  expect(records[1]).toHaveTextContent('"code": "ENOTFOUND"');
  expect(records[1]).toHaveTextContent('"syscall": "getaddrinfo"');
  expect(records[1]).toHaveTextContent('"errno": -3008');
  expect(records[1]).toHaveTextContent('"elapsedMs": 25');
});

test('creates and sends a manual bet with an assigned ID and edited instructions', async () => {
  window.history.replaceState(null, '', '/#/bets');
  const user = userEvent.setup();
  render(<App />);
  const add = screen.getByRole('button', { name: 'Add manual bet' });
  await waitFor(() => expect(add).toBeEnabled());
  await user.selectOptions(screen.getByRole('combobox', { name: 'Sport' }), 'hockey');
  await user.click(add);
  const create = screen.getByRole('button', { name: 'Create draft & Bet ID' });
  expect(create).toBeDisabled();
  await user.type(screen.getByLabelText('Bet instructions'), 'Chiefs -3.5. Play to -110.');
  await user.click(create);
  const card = await screen.findByRole('article', { name: 'Manual bet' });
  expect(within(card).getByLabelText('Bet ID CHI145')).toHaveTextContent('CHI145');
  const send = within(card).getByRole('button', { name: 'Send to Telegram' });
  expect(send).toBeDisabled();
  const instructions = within(card).getByLabelText('Bet instructions');
  expect(instructions).toHaveValue('Chiefs -3.5. Play to -110.');
  fireEvent.change(instructions, { target: { value: 'Chiefs -3.5. Play to -105.' } });
  await user.click(within(card).getByRole('checkbox', { name: /Sam/ }));
  await user.click(send);
  await within(card).findByText('Sent to selected Telegram channels.');
  expect(saved[0]).toMatchObject({ betId: 'CHI145', manualText: 'Chiefs -3.5. Play to -105.', markets: [],
    recipients: [{ id: 'sam', telegramChannel: '-100123' }] });
});

test('filters Sends by sport, league, and Eastern game date while preserving edits', async () => {
  window.history.replaceState(null, '', '/#/bets');
  const draft = (id, sport, league, begin_at) => ({
    id, game: { ...game, sport, league, begin_at, team_a: id }, revision: 1, markets: [], recipients: [], notes: '',
  });
  saved = [
    draft('LoL match', 'lol', 'LCK', game.begin_at),
    draft('Yesterday hockey', 'hockey', 'NHL', `${today}T01:00:00Z`),
    draft('Tomorrow hockey', 'hockey', 'NHL', `${relativeDay(1)}T19:00:00Z`),
    draft('Other hockey', 'hockey', 'AHL', `${today}T19:00:00Z`),
  ];
  const user = userEvent.setup();
  render(<App />);
  const card = await screen.findByRole('article', { name: 'LoL match vs Bravo' });
  const cardOrder = () => screen.getAllByRole('article').map(item => item.getAttribute('aria-label'));
  const sport = screen.getByRole('combobox', { name: 'Sport' });
  const league = screen.getByRole('combobox', { name: 'League' });
  expect(within(league).getAllByRole('option').map(option => option.textContent)).toEqual(['All leagues', 'AHL', 'LCK', 'NHL']);
  expect(cardOrder()).toEqual(['Tomorrow hockey vs Bravo', 'LoL match vs Bravo', 'Other hockey vs Bravo']);
  await user.type(within(card).getByLabelText('Notes'), 'Keep this note');
  await user.selectOptions(league, 'LCK');
  expect(cardOrder()).toEqual(['LoL match vs Bravo']);
  expect(sport).toHaveValue('all');
  await user.selectOptions(sport, 'hockey');
  expect(league).toHaveValue('');
  expect(within(league).getAllByRole('option').map(option => option.textContent)).toEqual(['All leagues', 'AHL', 'NHL']);
  expect(cardOrder()).toEqual(['Tomorrow hockey vs Bravo', 'Other hockey vs Bravo']);
  await user.selectOptions(league, 'NHL');
  expect(cardOrder()).toEqual(['Tomorrow hockey vs Bravo']);
  await user.click(screen.getByText('Game dates (ET) · Today onward'));
  fireEvent.change(screen.getByLabelText('From (ET)'), { target: { value: relativeDay(-1) } });
  fireEvent.change(screen.getByLabelText('Through (ET)'), { target: { value: relativeDay(-1) } });
  expect(cardOrder()).toEqual(['Yesterday hockey vs Bravo']);
  await user.click(screen.getByRole('button', { name: 'All dates' }));
  expect(cardOrder()).toEqual(['Tomorrow hockey vs Bravo', 'Yesterday hockey vs Bravo']);
  await user.click(screen.getByRole('button', { name: 'Reset dates' }));
  expect(cardOrder()).toEqual(['Tomorrow hockey vs Bravo']);
  await user.selectOptions(sport, 'all');
  expect(league).toHaveValue('NHL');
  expect(cardOrder()).toEqual(['Tomorrow hockey vs Bravo']);
  await user.selectOptions(league, '');
  expect(within(card).getByLabelText('Notes')).toHaveValue('Keep this note');
});

test('creating a manual bet clears league filtering so the new draft is visible', async () => {
  window.history.replaceState(null, '', '/#/bets');
  saved = [{ id: 'draft-1', game, revision: 1, markets: [], recipients: [], notes: '' }];
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('article', { name: 'Alpha vs Bravo' });
  const league = screen.getByRole('combobox', { name: 'League' });
  await user.selectOptions(league, 'LCK');
  await user.click(screen.getByRole('button', { name: 'Add manual bet' }));
  await user.type(screen.getByLabelText('Bet instructions'), 'Chiefs -3.5');
  await user.click(screen.getByRole('button', { name: 'Create draft & Bet ID' }));
  expect(await screen.findByRole('article', { name: 'Manual bet' })).toBeVisible();
  expect(league).toHaveValue('');
});

test('selects markets, edits independent play-to prices and total lines, and persists across page changes', async () => {
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Select markets for Alpha vs Bravo' }));
  const picker = screen.getByRole('dialog', { name: 'Markets · Alpha vs Bravo' });
  expect(within(picker).getByRole('button', { name: 'Add to Sends' })).toBeDisabled();
  expect(within(picker).getByRole('checkbox', { name: /Alpha Map 4/ })).toBeDisabled();
  expect(within(picker).getByRole('checkbox', { name: 'Alpha -1.5 maps' })).toBeEnabled();
  expect(within(picker).getByRole('checkbox', { name: /Alpha -2.5 maps/ })).toBeDisabled();
  await user.click(within(picker).getByRole('checkbox', { name: 'Alpha ML' }));
  await user.click(within(picker).getByRole('checkbox', { name: 'Kill total over · Map 1', exact: true }));
  await user.click(within(picker).getByRole('button', { name: 'Add to Sends' }));
  await screen.findByText('Markets saved to Sends.');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await user.click(screen.getByRole('link', { name: 'Active Bets', exact: true }));
  const card = await screen.findByRole('article', { name: 'Alpha vs Bravo' });
  expect(within(card).getByLabelText('Bet ID ALP145')).toHaveTextContent('ALP145');
  expect(screen.getByRole('tab', { name: 'Sends' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tab', { name: 'Confirms' })).toBeEnabled();
  await user.type(within(card).getByLabelText('Play-to price for Alpha ML'), '-160');
  await user.type(within(card).getByLabelText('Line for Kill total over · Map 1'), '25.5');
  await user.type(within(card).getByLabelText('Play-to price for Kill total over · Map 1'), '+105');
  await user.click(within(card).getByRole('checkbox', { name: /Sam/ }));
  await user.click(within(card).getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(saved[0].markets[0].playTo).toBe('-160'));
  expect(saved[0].markets[1].line).toBe('25.5');
  expect(saved[0].markets[1].playTo).toBe('+105');
  expect(saved[0].recipients[0].telegramChannel).toBe('-100123');
  await user.click(screen.getByRole('link', { name: 'Trading Dashboard', exact: true }));
  await user.click(await screen.findByRole('button', { name: 'Select markets for Alpha vs Bravo' }));
  await user.click(screen.getByRole('checkbox', { name: 'Bravo Map 1', exact: true }));
  await user.click(screen.getByRole('button', { name: 'Add to Sends' }));
  await screen.findByText('Markets saved to Sends.');
  await user.click(screen.getByRole('link', { name: 'Active Bets', exact: true }));
  await screen.findByLabelText('Play-to price for Bravo Map 1');
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByLabelText('Bet ID ALP145')).toBeInTheDocument();
  expect(screen.getByLabelText('Play-to price for Alpha ML')).toHaveValue('-160');
  expect(screen.getByLabelText('Line for Kill total over · Map 1')).toHaveValue('25.5');
  await user.click(screen.getByRole('button', { name: 'Remove card' }));
  await screen.findByText('No Sends drafts yet');
  expect(saved).toHaveLength(0);
  expect(fetch.mock.calls.every(([url]) => !url.includes('telegram.org'))).toBe(true);
});

test('failed saves keep market selection open for retry and do not create a draft', async () => {
  const user = userEvent.setup(); failSave = true;
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Select markets for Alpha vs Bravo' }));
  await user.click(screen.getByRole('checkbox', { name: 'Bravo ML' }));
  await user.click(screen.getByRole('button', { name: 'Add to Sends' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Storage unavailable');
  expect(screen.getByRole('checkbox', { name: 'Bravo ML' })).toBeChecked();
  expect(saved).toHaveLength(0);
  failSave = false;
  await user.click(screen.getByRole('button', { name: 'Add to Sends' }));
  await screen.findByText('Markets saved to Sends.');
  expect(saved[0].markets).toHaveLength(1);
});

test('send button saves current fields, reports delivery and keeps failed edits available', async () => {
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Select markets for Alpha vs Bravo' }));
  await user.click(screen.getByRole('checkbox', { name: 'Alpha ML' }));
  await user.click(screen.getByRole('button', { name: 'Add to Sends' }));
  await screen.findByText('Markets saved to Sends.');
  await user.click(screen.getByRole('link', { name: 'Active Bets', exact: true }));
  const card = await screen.findByRole('article', { name: 'Alpha vs Bravo' });
  const send = within(card).getByRole('button', { name: 'Send to Telegram' });
  const sam = within(card).getByRole('checkbox', { name: /Sam/ });
  const alex = within(card).getByRole('checkbox', { name: /Alex/ });
  expect(sam.closest('label')).toHaveAttribute('data-delivery', 'unsent');
  expect(sam).not.toBeChecked();
  expect(send).toBeDisabled();
  const rows = within(card).getAllByRole('row');
  expect(rows[rows.length - 1]).toHaveTextContent('Notes');
  await user.type(within(card).getByLabelText('Play-to price for Alpha ML'), '+150');
  await user.type(within(card).getByLabelText('Notes'), 'Line might move');
  await user.click(within(card).getByText('Sam', { exact: false, selector: 'label span' }));
  expect(sam).toBeChecked();
  expect(send).toBeEnabled();
  failSave = true;
  await user.click(send);
  expect(await within(card).findByRole('alert')).toHaveTextContent('Unable to confirm delivery');
  expect(sam.closest('label')).toHaveAttribute('data-delivery', 'unsent');
  expect(within(card).getByLabelText('Notes')).toHaveValue('Line might move');
  expect(within(card).getByRole('button', { name: 'Save changes' })).toBeEnabled();
  failSave = false;
  await user.click(send);
  await within(card).findByText('Sent to selected Telegram channels.');
  expect(within(card).getByRole('list', { name: 'Telegram delivery status' })).toHaveTextContent('Sam (-100123) · Sent');
  expect(saved[0].notes).toBe('Line might move');
  expect(saved[0].markets[0].playTo).toBe('+150');
  const requests = fetch.mock.calls.filter(([url]) => url.endsWith('/send'));
  expect(requests).toHaveLength(2);
  expect(requests[1][1].headers['X-Betting-Hub']).toBe('sends');
  expect(within(card).getByRole('button', { name: 'Save changes' })).toBeDisabled();
  expect(sam.closest('label')).toHaveAttribute('data-delivery', 'sent');
  expect(alex.closest('label')).toHaveAttribute('data-delivery', 'unsent');
  await user.click(sam);
  expect(sam).not.toBeChecked();
  expect(sam.closest('label')).toHaveAttribute('data-delivery', 'sent');
});


test('clicking a hockey row offers hockey markets and saves playable Sends with the selected scenario', async () => {
  window.history.replaceState(null, '', '/#/sports/hockey');
  const user = userEvent.setup();
  render(<App />);
  const nhl = await screen.findByRole('option', { name: 'NHL' });
  await user.selectOptions(screen.getByLabelText('League'), nhl);
  // A click on any ordinary table cell opens the same picker as the team button.
  await user.click(await screen.findByText('Toronto'));
  const picker = screen.getByRole('dialog', { name: 'Markets · Boston Bruins vs Toronto' });
  expect(within(picker).getByText(/Home goalie: Home goalie · Away goalie: Away goalie/)).toBeInTheDocument();
  expect(within(picker).getAllByRole('checkbox')).toHaveLength(67);
  expect(within(picker).queryByText(/Map 1/)).not.toBeInTheDocument();
  const labels = ['Boston Bruins ML (Home, incl OT/SO)', 'Toronto +3.5 goals (incl OT/SO)', 'Total goals over 4 (incl OT/SO)', 'Total goals under 4.5 (regulation only)', 'Draw (1X2, regulation only)', 'Toronto ML (regulation only, draw = void)',
    ...['Boston Bruins', 'Toronto'].flatMap(team => ['-5.5', '-4.5', '+4.5', '+5.5'].map(line => `${team} ${line} goals (incl OT/SO)`)),
  ];
  for (const name of labels) await user.click(within(picker).getByRole('checkbox', { name, exact: true }));
  await user.click(within(picker).getByRole('button', { name: 'Add to Sends' }));
  await screen.findByText('Markets saved to Sends.');
  expect(saved[0].game).toMatchObject({ sport: 'hockey', game_id: 'h1', team_a: 'Boston Bruins', team_b: 'Toronto', goalie_team: 'Home goalie', goalie_opp: 'Away goalie' });
  expect(saved[0].markets).toHaveLength(labels.length);
  await user.click(screen.getByRole('link', { name: 'Active Bets', exact: true }));
  const card = await screen.findByRole('article', { name: 'Boston Bruins vs Toronto' });
  expect(within(card).getByText(/Hockey · NHL/)).toBeInTheDocument();
  expect(within(card).queryByText(/Home goalie|Away goalie/)).not.toBeInTheDocument();
  expect(within(card).queryByText(/League of Legends/)).not.toBeInTheDocument();
  await user.type(within(card).getByLabelText(`Play-to price for ${labels[0]}`), '-160');
  await user.click(within(card).getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(saved[0].markets[0].playTo).toBe('-160'));
  expect(within(card).getByRole('table')).toHaveTextContent('-150');
});
