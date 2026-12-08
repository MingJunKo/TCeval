// Benchmark spec + engine tests for TCeval.
// Run: node tests/benchmark-spec.test.mjs   (no dependencies)
//
// 1. The BCI 180 / BCI 182 index ships coded in index.html must match the Baltic Exchange
//    vessel descriptions. If the Baltic changes a description, update BALTIC below and the
//    constants in index.html together.
//    Sources: Baltic Exchange dry services page (BCI 182) and Circular 21/24;
//             Baltic Capesize 2014 description (BCI 180).
// 2. Engine sanity checks on the functions the rest of the tool relies on.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const slice = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); if (a < 0 || b < 0) throw new Error(`Can't find ${from} … ${to} in index.html`); return html.slice(a, b); };
const fn = (name) => { const a = html.indexOf(`function ${name}(`); if (a < 0) throw new Error(`function ${name} not found`);
  let i = html.indexOf('{', a), depth = 0; do { if (html[i] === '{') depth++; else if (html[i] === '}') depth--; i++; } while (depth); return html.slice(a, i) + '\n'; };
const src = slice('const BCI180 = {', 'const FFA_DEF') + slice("// CP 'about' allowance", 'function dailyScrubPrem') + fn('impliedFreight')
  + '\nthis.BCI180=BCI180; this.BCI182=BCI182;';
const ctx = {}; vm.createContext(ctx); vm.runInContext(src, ctx);
const { BCI180, BCI182, lift, voyDays, tce, bestTce, buildMatrix, modelCoeff, impliedFreight, applyPerf } = ctx;

// Baltic published descriptions. ladder = { knots: [laden mt/d, ballast mt/d] }
const BALTIC = {
  BCI182: { dwt: 182000, draft: 18.2, tpc: 123, ladder: { 14: [52, 44], 13: [44, 36], 12: [36, 29], 11: [29, 23] } },
  BCI180: { dwt: 180000, draft: 18.2, tpc: 121, laden: { 14: 62, 12: 43 }, ballast: { 15: 62, 13: 43 } },
};
const consFor = (b, leg, kn) => b.ladder ? b.ladder[kn]?.[leg === 'l' ? 0 : 1] : b[leg === 'l' ? 'laden' : 'ballast'][kn];

let fails = 0, passes = 0;
const check = (name, ok, detail = '') => { if (ok) { passes++; console.log('  ✓ ' + name); } else { fails++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); } };
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

for (const [key, v] of [['BCI182', BCI182], ['BCI180', BCI180]]) {
  const b = BALTIC[key];
  console.log(`\n${key} vs Baltic description`);
  check('DWT', v.dwt === b.dwt, `coded ${v.dwt}, Baltic ${b.dwt}`);
  check('SSW draft', v.draft === b.draft, `coded ${v.draft}, Baltic ${b.draft}`);
  check('TPC', v.tpc === b.tpc, `coded ${v.tpc}, Baltic ${b.tpc}`);
  for (const [mode, m] of [['Full', 'w'], ['Eco', 'e']]) for (const [legName, leg] of [['laden', 'l'], ['ballast', 'b']]) {
    const kn = v[`spd_${m}_${leg}`], mt = v[`con_${m}_${leg}`], want = consFor(b, leg, kn);
    check(`${mode} ${legName}: ${kn} kn on ${mt} mt/d`, want !== undefined && mt === want,
      want === undefined ? `${kn} kn ${legName} is not a speed in the Baltic description` : `Baltic says ${want} mt/d at ${kn} kn ${legName}`);
  }
  check('No diesel at sea', ['lgo_w_b', 'lgo_w_l', 'lgo_e_b', 'lgo_e_l'].every(k => !v[k]));
}

console.log('\nEngine');
const t = { dist: 3541, loadRate: 80000, disRate: 30000, turnLoad: 0.5, turnDis: 1.0, comm: 0.0375, weather: 0.05, misc: 10000, loadDraft: 18 };
const ship = { dwt: 180967, draft: 18.235, tpc: 123.5, constants: 800, spd_w_b: 14, spd_w_l: 14, spd_e_b: 13, spd_e_l: 12.5,
  con_w_b: 52, con_w_l: 52, con_e_b: 33, con_e_l: 36, con_pw: 7, lgo_w_b: .1, lgo_w_l: .1, lgo_e_b: .1, lgo_e_l: .1, lgo_pw: .1 };
const tOff = { ...t, robMode: 'off' };
check('Lift = DWT − draft loss − constants (bunkers off)', near(lift(ship, tOff), 180967 - 0.235 * 123.5 * 100 - 800, 1e-6), String(lift(ship, tOff)));
check('No draft loss when load draft ≥ SSW draft', lift(BCI182, { ...tOff, loadDraft: 18.5 }) === 182000 - 800);
{ // Auto bunkers on board = laden passage + 3 days reserve at laden consumption (+ LSGO), + idle fuel for discharge waiting
  const tw = { ...t, robMode: 'auto', robReserve: 3, waitDis: 2 };
  const sl = 3541 / (12.5 * 24) * 1.05, want = (36 + 0.1) * (sl + 3) + (ship.con_pi ?? 7) * 2;
  check('Auto bunkers on board (eco)', near(ctx.bunkersOnBoard(ship, tw, 'eco'), want, 1e-9), `${ctx.bunkersOnBoard(ship, tw, 'eco')} vs ${want}`);
  check('Lift deducts bunkers on board', near(lift(ship, tw, 'eco'), lift(ship, tOff) - want, 1e-9));
  check('Fixed bunkers on board', lift(ship, { ...t, robMode: 'fixed', robFixed: 650 }) === lift(ship, tOff) - 650);
  const d0 = voyDays(ship, tOff, 'eco'), d1 = voyDays(ship, { ...tOff, waitLoad: 1.5, waitDis: 2 }, 'eco');
  check('Waiting days add to voyage days', near(d1.tot - d0.tot, 3.5, 1e-9));
  const f = ctx.fuelMt({ ...ship, con_pi: 4.5 }, d1, 'eco');
  check('Waiting burns idle consumption', near(f.w, 4.5 * 3.5, 1e-9)); }
const M = (v) => buildMatrix({ ...v, loadDA: 175000, disDA: 120000 }, t, 10.5, 550, 1, 40, 175000, 120000, 900);
check('A benchmark against itself scores 100%', near(modelCoeff(M(BCI182), M(BCI182)), 1, 1e-12));
{ const vm = M(ship), bm = M(BCI180); let sv = 0, sb = 0;
  vm.fs.forEach(f => vm.bs.forEach(b => { const x = vm.m[f][b].tce, y = bm.m[f][b].tce; if (x > 0 && y > 0) { sv += x; sb += y; } }));
  check('Coefficient = Σ vessel TCE ÷ Σ benchmark TCE', near(modelCoeff(vm, bm), sv / sb, 1e-12));
  let sr = 0, n = 0; vm.fs.forEach(f => vm.bs.forEach(b => { const x = vm.m[f][b].tce, y = bm.m[f][b].tce; if (x > 0 && y > 0) { sr += x / y; n++; } }));
  check('Classic coefficient = average of cell ratios', near(modelCoeff(vm, bm, 'classic'), sr / n, 1e-12)); }
{ const tb = { ...t, robMode: 'auto', robReserve: 3, robBallast: true }, ta = { ...tb, robBallast: false };
  const sb = 3541 / (13 * 24) * 1.05, pre = 180967 - 0.235 * 123.5 * 100 - 800, dd = pre / 30000 + 1.0;
  const extra = (33 + 0.1) * sb + (7 + 0.1) * dd;
  check('Return ballast bunkers add discharge port + ballast passage fuel', near(ctx.bunkersOnBoard(ship, tb, 'eco') - ctx.bunkersOnBoard(ship, ta, 'eco'), extra, 1e-9)); }
for (const mode of ['warranted', 'eco']) {
  const hire = 26000, fr = impliedFreight(hire, ship, t, 550, mode, 175000, 120000, 900);
  const back = tce(ship, t, fr, 550, mode, 175000, 120000, 900).tce;
  check(`Implied freight round-trips to the same hire (${mode})`, near(back, hire, 0.01), `${back} vs ${hire}`);
}
const best = bestTce(ship, t, 10.5, 550, 175000, 120000, 900);
check('Best TCE is the higher of full and eco', near(best.tce, Math.max(...['warranted', 'eco'].map(m => tce(ship, t, 10.5, 550, m, 175000, 120000, 900).tce)), 1e-6));
const p = applyPerf(ship, { on: true, kn: 0.5, pct: 5 });
check('CP allowance: −0.5 kn and +5% sea consumption', p.spd_e_l === 12 && near(p.con_w_b, 54.6) && p.con_pw === 7);
check('CP allowance off leaves specs unchanged', applyPerf(ship, { on: false, kn: 0.5, pct: 5 }) === ship);

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
