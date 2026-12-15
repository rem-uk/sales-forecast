// Reads a Product Group Sales Analysis (PGSA) report exported to Excel.
// Layout: blocks per product group. Each block starts with a header row containing "Std Cost",
// the month dates, "Total", "Sales" and "Margin". Product rows have the code in column A.
// Groups whose names start "DELETION" are renamed "z DELETION - ..." so they sort last and are
// treated as deleted (history only). A group with a subtotal but no product lines (spares)
// becomes one line coded "GROUP: <group>".
// Returns { title, months[], groups[], rows[], summary, salesTotal } where rows match the
// rem_forecast.load_report_rows format: [code, description, group_index, std_cost, [units x12], sales, margin, is_group_total].

const MN = ['January','February','March','April','May','June','July','August','September','October','November','December'];

export function parseReport(XLSX, wb) {
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
  const isNum = v => typeof v === 'number' && isFinite(v);
  const str = v => v == null ? '' : String(v).trim();
  let title = '', group = null, cols = null, gCount = 0, summary = null;
  const items = new Map(), groups = [], warn = [];

  for (const r of rows) {
    if (!title && r.some(v => /SALES ANALYSIS/i.test(str(v)))) {
      const i = r.findIndex(v => /SALES ANALYSIS/i.test(str(v)));
      const rest = str(r[i]).replace(/^.*?REPORT/i, '').trim();
      const nx = r.slice(i + 1).find(v => str(v));
      title = rest || (typeof nx === 'number' ? (d => MN[d.m - 1] + ' ' + d.y)(XLSX.SSF.parse_date_code(nx)) : str(nx));
    }
    const sc = r.findIndex(v => /std\s*cost/i.test(str(v)));
    if (sc >= 0) {
      const gi = r.findIndex((v, i) => i < sc && str(v));
      group = gi >= 0 ? str(r[gi]) : '(no group)';
      if (/^DELETION/i.test(group)) group = 'z ' + group;
      gCount = 0;
      if (!groups.includes(group)) groups.push(group);
      const mc = [];
      r.forEach((v, i) => {
        if (i > sc && isNum(v) && v > 20000 && v < 80000) {
          const d = XLSX.SSF.parse_date_code(v);
          mc.push({ i, m: d.y + '-' + String(d.m).padStart(2, '0') });
        }
      });
      const f = l => r.findIndex(v => str(v).toLowerCase() === l);
      cols = { mc, tot: f('total'), sal: f('sales'), mar: f('margin') };
      continue;
    }
    if (r.some(v => /SUMMARY OF/i.test(str(v)))) { summary = r.filter(isNum)[0]; continue; }
    if (!cols || !group || !cols.mc.length) continue;
    const first = cols.mc[0].i;
    const code = str(r[0]);
    const units = cols.mc.map(c => isNum(r[c.i]) ? r[c.i] : 0);
    const sales = isNum(r[cols.sal]) ? r[cols.sal] : 0, margin = isNum(r[cols.mar]) ? r[cols.mar] : 0;
    const total = isNum(r[cols.tot]) ? r[cols.tot] : units.reduce((a, b) => a + b, 0);
    if (code) {
      let desc = '', cost = null;
      for (let i = 1; i < first; i++) {
        if (!desc && typeof r[i] === 'string' && r[i].trim()) desc = r[i].trim();
        else if (cost == null && isNum(r[i])) cost = r[i];
      }
      if (items.has(code)) warn.push(`Product ${code} appears more than once; the later row was used.`);
      items.set(code, [code, desc, groups.indexOf(group), cost, units, round(sales, 2), round(margin, 2), 0]);
      gCount++;
    } else if (r.some((v, i) => i >= first && isNum(v)) && gCount === 0 && (sales || total)) {
      const c = 'GROUP: ' + group;
      items.set(c, [c, group + ' (group total)', groups.indexOf(group), total ? round((sales - margin) / total, 4) : null, units, round(sales, 2), round(margin, 2), 1]);
      gCount = -1;
    }
  }
  const months = cols ? cols.mc.map(c => c.m) : [];
  const out = [...items.values()];
  const salesTotal = out.reduce((s, x) => s + x[5], 0);
  return { title, months, groups, rows: out, summary, salesTotal, warn };
}

function round(v, dp) { const f = 10 ** dp; return Math.round(v * f) / f; }
