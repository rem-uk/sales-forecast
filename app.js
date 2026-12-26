import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY, SCHEMA } from './config.js?v=33';
import { parseReport } from './report-parser.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { db: { schema: SCHEMA } });

/* ---------- helpers ---------- */
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gbp = (v, dp = 0) => v == null || isNaN(v) ? '' : '£' + Number(v).toLocaleString('en-GB', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const num = (v, dp = 0) => v == null || isNaN(v) ? '' : Number(v).toLocaleString('en-GB', { maximumFractionDigits: dp });
const pct = v => v == null || !isFinite(v) ? '' : v.toFixed(1) + '%';
const MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const mLabel = m => MN[+m.slice(5, 7) - 1] + ' ' + m.slice(2, 4);
const fy = m => { const y = +m.slice(0, 4), mo = +m.slice(5, 7); const s = mo >= 4 ? y : y - 1; return 'FY' + String(s).slice(2) + '/' + String(s + 1).slice(2); };
const fmtD = d => d ? new Date(d + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
// Messages bar: shown only for errors and warnings. Confirmations (ok = true) are not shown; they just clear the bar.
const status = (t, ok) => {
  const s = $('#status');
  if (ok) t = '';
  s.textContent = t || ''; s.hidden = !t;
};
function fail(e) { console.error(e); status('Error: ' + (e?.message || e)); }
async function q(p) { const { data, error } = await p; if (error) throw error; return data; }
async function fetchAll(build) {
  const out = []; const size = 1000;
  for (let from = 0; ; from += size) {
    const rows = await q(build().range(from, from + size - 1));
    out.push(...rows);
    if (rows.length < size) return out;
  }
}

/* ---------- state ---------- */
const S = { groups: [], cats: [], products: [], lists: [], forecasts: [], season: [] };

/* ---------- routing ---------- */
const views = ['forecasts', 'chart', 'products', 'groups', 'prices', 'seasonality', 'load'];
function route() {
  const signedIn = !!S.user;
  $('#nav').hidden = !signedIn;
  $('#v-login').hidden = signedIn;
  const v = views.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'forecasts';
  for (const x of views) $('#v-' + x).hidden = !signedIn || x !== v;
  for (const a of document.querySelectorAll('#nav a')) a.classList.toggle('on', a.dataset.v === v);
  if (signedIn && !S.loaded?.[v]) loadView(v).catch(fail);
}
addEventListener('hashchange', route);

async function loadView(v) {
  S.loaded = S.loaded || {};
  S.loaded[v] = true;
  if (v === 'products') await loadProducts();
  if (v === 'groups') await loadGroupsView();
  if (v === 'seasonality') await loadSeason();
  if (v === 'prices') await loadPrices();
  if (v === 'forecasts') await loadForecasts();
  if (v === 'chart') await loadChart();
  if (v === 'load') await loadReports();
}

/* ---------- auth ---------- */
$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  status('');
  $('#sendLink').disabled = true;
  const { error } = await sb.auth.signInWithOtp({
    email: $('#email').value.trim().toLowerCase(),
    options: { emailRedirectTo: location.origin + location.pathname, shouldCreateUser: true }
  });
  $('#sendLink').disabled = false;
  $('#loginMsg').textContent = error ? 'Could not send the link: ' + error.message : 'Check your inbox for a link from Supabase and open it in this browser.';
});
sb.auth.onAuthStateChange((_e, session) => {
  const was = !!S.user;
  S.user = session?.user || null;
  $('#who').innerHTML = S.user ? `${esc(S.user.email)} <button id="out">Sign out</button>` : '';
  if (S.user) $('#out').onclick = () => sb.auth.signOut();
  if (was !== !!S.user) { S.loaded = {}; route(); if (S.user) checkAccess(); }
});
async function checkAccess() {
  const { data, error } = await sb.rpc('is_app_user');
  if (error || !data) status(`Signed in as ${S.user.email}, but this email is not in the app_user table, so no data will show. Ask an existing user to add it.`);
}

/* ---------- shared lookups ---------- */
// Group order everywhere: NEW (codes waiting to be allocated) first and deleted groups last; in between, by the
// Order number set on the Groups page (product_group.sort_order), then single-line groups after normal ones, then name.
// Groups in a category (product_category, the level above groups) sit together, categories in their own Order;
// groups with no category come after them. A deleted group is always shown outside its category.
const tierOf = g => g?.name === 'NEW' ? -1 : g?.is_deleted ? 1 : 0;
const catOf = g => g && !g.is_deleted && g.category_id ? S.cats.find(c => c.id === g.category_id) || null : null;
const catCmp = (a, b) => !a || !b ? (!a) - (!b) : (a.sort_order || 0) - (b.sort_order || 0) || a.name.localeCompare(b.name);
const groupCmp = (a, b) => tierOf(a) - tierOf(b) || catCmp(catOf(a), catOf(b)) || (a.sort_order || 0) - (b.sort_order || 0) || (a.single_line ? 1 : 0) - (b.single_line ? 1 : 0) || a.name.localeCompare(b.name);
async function loadGroups() {
  // product(count) counts each group's products, including its ALL line if it is a single-line group; g.n = real products.
  // Every group can be chosen in a product's Group dropdown; the filters only list groups that have products.
  S.cats = (await q(sb.from('product_category').select('id,name,sort_order').order('name'))).sort(catCmp);
  S.groups = (await q(sb.from('product_group').select('id,name,is_deleted,single_line,sort_order,category_id,product(count)').order('name')))
    .map(g => ({ ...g, n: Math.max(0, (g.product?.[0]?.count ?? 0) - (g.single_line ? 1 : 0)) }))
    .sort(groupCmp);
  // Rebuild the group filters but keep whatever is selected (a selected group stays listed even once it is empty).
  for (const id of ['#fGroup', '#fcGroup']) {
    const el = $(id), keep = el.value;
    el.innerHTML = '<option value="">All groups</option>' + S.groups.filter(g => g.n > 0 || String(g.id) === keep).map(g => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
    el.value = S.groups.some(g => String(g.id) === keep) ? keep : '';
  }
}
async function loadProductBase() {
  if (!S.groups.length) await loadGroups();
  S.products = await fetchAll(() => sb.from('v_product').select('code,description,group_name,is_deleted,std_cost,current_price,avg_sp,trend_pct,units_last_12m,is_group_total,is_combined,rolled_up,combine_into').order('group_name').order('code'));
}

/* ---------- sorting product lists (Products and Price lists pages) ---------- */
// Click Group, Code or Description in the header to sort; click again to reverse. Group sorts by group, then code.
const listSort = { tProducts: { by: 'group', dir: 1 }, tPrices: { by: 'group', dir: 1 } };
function sortProducts(list, tableId) {
  const st = listSort[tableId], cmp = (a, b) => (a || '').localeCompare(b || '', 'en-GB', { numeric: true });
  const key = { code: p => p.code, desc: p => p.description };
  const num = { margin: marginPct, trend: p => p.trend_pct == null ? null : +p.trend_pct };
  const byMargin = (x, y) => { const a = num[st.by](x), b = num[st.by](y); // blanks always sort last
    return a == null || b == null ? (a == null) - (b == null) : st.dir * (a - b) || cmp(x.code, y.code); };
  const out = [...list].sort((x, y) => num[st.by] ? byMargin(x, y) : st.dir * (st.by === 'group' ? (groupRank(x.group_name) - groupRank(y.group_name) || cmp(x.group_name, y.group_name) || cmp(x.code, y.code)) : cmp(key[st.by](x), key[st.by](y)) || cmp(x.code, y.code)));
  for (const th of document.querySelectorAll(`#${tableId} th[data-lsort]`))
    th.querySelector('.arr').textContent = th.dataset.lsort === st.by ? (st.dir > 0 ? ' ▲' : ' ▼') : '';
  return out;
}
for (const [tableId, render] of [['tProducts', () => renderProducts()], ['tPrices', () => renderPrices()]])
  $('#' + tableId + ' thead').addEventListener('click', e => {
    const th = e.target.closest('th[data-lsort]'); if (!th) return;
    const st = listSort[tableId];
    listSort[tableId] = th.dataset.lsort === st.by ? { by: st.by, dir: -st.dir } : { by: th.dataset.lsort, dir: 1 };
    render();
  });

/* ---------- groups ---------- */
// Table product_group. Database triggers keep each group's ALL line in step (see README).
async function loadGroupsView() { await loadGroups(); renderGroups(); }
function renderGroups() {
  const used = id => S.groups.filter(g => g.category_id === id).length;
  $('#tCats tbody').innerHTML = S.cats.map(c => `<tr>
    <td><input data-c="${c.id}" data-f="name" value="${esc(c.name)}" aria-label="Name of category ${esc(c.name)}" class="gname"></td>
    <td class="n"><input type="number" step="1" class="gord" data-c="${c.id}" data-f="sort_order" value="${c.sort_order || 0}" aria-label="Display order of ${esc(c.name)}"></td>
    <td class="n">${used(c.id)}</td>
    <td>${used(c.id) ? '' : `<button type="button" data-c="${c.id}" data-f="del">Delete</button>`}</td></tr>`).join('')
    || '<tr><td colspan="4" class="note">No categories yet. Use New category to add one.</td></tr>';
  const cOpts = id => '<option value="">(none)</option>' + S.cats.map(c => `<option value="${c.id}"${c.id === id ? ' selected' : ''}>${esc(c.name)}</option>`).join('');
  $('#tGroups tbody').innerHTML = S.groups.map(g => `<tr class="${g.is_deleted ? 'del' : ''}">
    <td><input data-g="${g.id}" data-f="name" value="${esc(g.name)}" aria-label="Name of group ${esc(g.name)}" class="gname"></td>
    <td><select data-g="${g.id}" data-f="category_id" aria-label="Category of ${esc(g.name)}">${cOpts(g.category_id)}</select></td>
    <td class="n"><input type="number" step="1" class="gord" data-g="${g.id}" data-f="sort_order" value="${g.sort_order || 0}" aria-label="Display order of ${esc(g.name)}"></td>
    <td class="n">${g.n}</td>
    <td class="c"><input type="checkbox" data-g="${g.id}" data-f="single_line"${g.single_line ? ' checked' : ''} aria-label="${esc(g.name)} forecast as one line"></td>
    <td class="c"><input type="checkbox" data-g="${g.id}" data-f="is_deleted"${g.is_deleted ? ' checked' : ''} aria-label="${esc(g.name)} deleted"></td>
    <td>${g.n ? '' : `<button type="button" data-g="${g.id}" data-f="del">Delete</button>`}</td></tr>`).join('')
    || '<tr><td colspan="7" class="note">No groups yet. Use New group to add one.</td></tr>';
  $('#gCount').textContent = `${S.groups.length} groups.`;
}
// After any group change, other pages reload their data the next time they are opened.
const groupsChanged = async () => { S.loaded = { groups: true }; S.products = []; S.lines = null; S.actuals = null; await loadGroups(); renderGroups(); };
$('#tGroups').addEventListener('change', async e => {
  const el = e.target.closest('input[data-g],select[data-g]'); if (!el) return;
  const g = S.groups.find(x => x.id == el.dataset.g), f = el.dataset.f;
  try {
    if (f === 'sort_order') {
      const v = Math.round(+el.value || 0);
      await q(sb.from('product_group').update({ sort_order: v }).eq('id', g.id));
    } else if (f === 'category_id') {
      await q(sb.from('product_group').update({ category_id: el.value ? +el.value : null }).eq('id', g.id));
    } else if (f === 'name') {
      const v = el.value.trim();
      if (!v) { el.value = g.name; return; }
      await q(sb.from('product_group').update({ name: v }).eq('id', g.id));
      status(`Group renamed to ${v}.`, true);
    } else if (f === 'is_deleted') {
      if (el.checked && !confirm(`Mark ${g.name} as deleted? Its products keep their history but are taken out of every forecast.`)) { el.checked = false; return; }
      await q(sb.from('product_group').update({ is_deleted: el.checked }).eq('id', g.id));
      status(`${g.name} ${el.checked ? 'marked deleted' : 'is active again'}.`, true);
    } else if (f === 'single_line') {
      if (!el.checked && !confirm(`Stop forecasting ${g.name} as one line? Its ALL line and that line's forecast figures are removed.`)) { el.checked = true; return; }
      await q(sb.from('product_group').update({ single_line: el.checked }).eq('id', g.id));
      status(`${g.name} ${el.checked ? 'is now forecast as one ALL line' : 'is forecast product by product'}.`, true);
    }
    await groupsChanged();
  } catch (err) { fail(err); await groupsChanged(); }
});
$('#tGroups').addEventListener('click', async e => {
  const b = e.target.closest('button[data-f="del"]'); if (!b) return;
  const g = S.groups.find(x => x.id == b.dataset.g);
  if (!confirm(`Delete the empty group ${g.name}?`)) return;
  try { await q(sb.from('product_group').delete().eq('id', g.id)); status(`${g.name} deleted.`, true); await groupsChanged(); } catch (err) { fail(err); }
});
// Categories (table product_category): name, Order, and Delete while no group uses it.
$('#tCats').addEventListener('change', async e => {
  const el = e.target.closest('input[data-c]'); if (!el) return;
  const c = S.cats.find(x => x.id == el.dataset.c);
  try {
    if (el.dataset.f === 'sort_order') await q(sb.from('product_category').update({ sort_order: Math.round(+el.value || 0) }).eq('id', c.id));
    else { const v = el.value.trim(); if (!v) { el.value = c.name; return; } await q(sb.from('product_category').update({ name: v }).eq('id', c.id)); }
    await groupsChanged();
  } catch (err) { fail(err); await groupsChanged(); }
});
$('#tCats').addEventListener('click', async e => {
  const b = e.target.closest('button[data-f="del"]'); if (!b) return;
  const c = S.cats.find(x => x.id == b.dataset.c);
  if (!confirm(`Delete the empty category ${c.name}?`)) return;
  try { await q(sb.from('product_category').delete().eq('id', c.id)); await groupsChanged(); } catch (err) { fail(err); }
});
$('#cNew').addEventListener('click', () => dialog('New category', `<label>Name<input id="d1" required maxlength="80"></label>`, async () => {
  const name = $('#d1').value.trim(); if (!name) throw new Error('Enter a name.');
  await q(sb.from('product_category').insert({ name, sort_order: Math.max(0, ...S.cats.map(c => c.sort_order || 0)) + 10 }));
  await groupsChanged();
}));
$('#gNew').addEventListener('click', () => dialog('New group', `
  <label>Name<input id="d1" required maxlength="80"></label>
  <label class="chk"><input type="checkbox" id="d2"> Forecast as one ALL line (like spares)</label>
  <label class="chk"><input type="checkbox" id="d3"> Deleted (history only, never forecast)</label>`, async () => {
  const name = $('#d1').value.trim(); if (!name) throw new Error('Enter a name.');
  await q(sb.from('product_group').insert({ name, single_line: $('#d2').checked, is_deleted: $('#d3').checked }));
  await groupsChanged();
}));

/* ---------- products ---------- */
async function loadProducts() {
  await loadProductBase();
  renderProducts();
}
const marginPct = p => p.avg_sp > 0 && p.std_cost != null ? (p.avg_sp - p.std_cost) / p.avg_sp * 100 : null; // margin on the 12-month Avg SP
// Trend (view v_trend): gradient of the best-fit line through the last 12 monthly unit figures, as % of an average month.
// Bands are highlighted: 3–6%, 6–9%, 9%+ up in green; the same bands down in red.
const trendBand = t => t == null ? '' : (t >= 0 ? 'up' : 'dn') + (Math.abs(t) >= 9 ? 3 : Math.abs(t) >= 6 ? 2 : Math.abs(t) >= 3 ? 1 : 0);
const trendCell = t => t == null ? '<td class="n"></td>' : `<td class="n trend ${trendBand(+t)}" title="Seasonally adjusted best-fit line gradient: % of an average month, per month">${+t > 0 ? '+' : ''}${(+t).toFixed(1)}%</td>`;
function renderProducts() {
  const g = $('#fGroup').value, st = $('#fStatus').value, s = $('#q').value.trim().toLowerCase();
  const gname = g ? S.groups.find(x => x.id == g)?.name : null;
  const list = S.products.filter(p => (!gname || p.group_name === gname) && (st === 'all' || (st === 'deleted') === p.is_deleted)
    && (!s || (p.code + ' ' + p.description + ' ' + p.group_name).toLowerCase().includes(s)));
  const gOpts = sel => S.groups.map(x => `<option value="${x.id}"${x.name === sel ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
  const custom = p => p.is_combined && p.code !== 'ALL ' + p.group_name; // made with Combine, not a group's ALL line
  $('#tProducts tbody').innerHTML = sortProducts(list, 'tProducts').map(p => `<tr class="${p.is_deleted ? 'del' : ''}">
    <td class="c">${p.is_combined || p.is_group_total ? '' : `<input type="checkbox" data-sel="${esc(p.code)}"${S.sel.has(p.code) ? ' checked' : ''} aria-label="Select ${esc(p.code)}">`}</td>
    <td class="code" title="${esc(p.code)}">${esc(p.code)}</td><td><input class="desc" data-code="${esc(p.code)}" data-f="desc" maxlength="200" value="${esc(p.description || '')}" title="${esc(p.description || '')}" aria-label="Description for ${esc(p.code)}"></td>
    <td><select data-code="${esc(p.code)}" data-f="group"${p.is_combined ? ' disabled title="A combined line stays in its group"' : ''} aria-label="Group for ${esc(p.code)}">${gOpts(p.group_name)}</select></td>
    <td class="n"><input data-code="${esc(p.code)}" data-f="cost" type="number" step="0.01" value="${p.std_cost == null ? '' : (+p.std_cost).toFixed(2)}" aria-label="Std cost for ${esc(p.code)}"></td>
    <td class="n" title="12-month sales ÷ units in the latest report">${gbp(p.avg_sp, 0)}</td><td class="n" data-margin="${esc(p.code)}">${pct(marginPct(p))}</td>${trendCell(p.trend_pct)}
    <td>${p.is_group_total ? '<span class="tag">group total</span>' : ''}${p.is_combined ? '<span class="tag">combined line</span>' : ''}${custom(p) ? ` <button type="button" class="sm" data-split="${esc(p.code)}">Split</button>` : ''}${p.rolled_up ? `<span class="tag">in ${p.combine_into ? esc(p.combine_into) : 'ALL line'}</span>` : ''}</td></tr>`).join('');
  $('#pCount').textContent = `${list.length} of ${S.products.length} products shown.`;
  $('#pMoveTo').innerHTML = '<option value="">Move selected to group…</option>' + S.groups.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
  const shown = new Set(list.map(p => p.code)); for (const c of [...S.sel]) if (!shown.has(c)) S.sel.delete(c); // only products on screen stay ticked
  const boxes = [...document.querySelectorAll('#tProducts tbody input[data-sel]')];
  $('#pSelAll').checked = boxes.length > 0 && boxes.every(b => b.checked);
  selUpdate();
}
S.sel = new Set(); // products ticked for Combine
function selUpdate() {
  $('#pMoveTo').disabled = !S.sel.size;
  $('#pMoveTo').options[0].text = S.sel.size ? `Move ${S.sel.size} selected to group…` : 'Move selected to group…';
  $('#pCombine').disabled = S.sel.size < 2;
  $('#pCombine').textContent = S.sel.size ? `Combine ${S.sel.size} selected into one line` : 'Combine selected into one line';
}
const productsChanged = async () => { S.sel.clear(); S.loaded = { products: true }; S.lines = null; S.actuals = null; S.groups = []; await loadProductBase(); renderProducts(); };
// Tick or untick every product currently shown
$('#pSelAll').addEventListener('change', e => {
  for (const b of document.querySelectorAll('#tProducts tbody input[data-sel]')) { b.checked = e.target.checked; e.target.checked ? S.sel.add(b.dataset.sel) : S.sel.delete(b.dataset.sel); }
  selUpdate();
});
// Move every ticked product to the chosen group in one go
$('#pMoveTo').addEventListener('change', async e => {
  const gid = +e.target.value, codes = [...S.sel]; if (!gid || !codes.length) return;
  try {
    await q(sb.from('product').update({ group_id: gid }).in('code', codes));
    await q(sb.rpc('refresh_combined_lines'));
    await productsChanged();
  } catch (err) { fail(err); await productsChanged(); }
});
$('#pCombine').addEventListener('click', () => {
  const codes = [...S.sel], first = S.products.find(p => p.code === codes[0]);
  dialog('Combine into one line', `
    <p class="note">${codes.length} products: ${codes.map(esc).join(', ')}. They must all be in the same group. The new line is forecast instead of them; their sales are added together onto it, and in existing forecasts their figures are added together onto it.</p>
    <label>Code for the combined line<input id="d1" required maxlength="40" value="${esc((first?.code || '') + ' ALL')}"></label>
    <label>Description<input id="d2" maxlength="120" value="${esc(first?.description || '')} (combined)"></label>`, async () => {
    await q(sb.rpc('combine_products', { p_code: $('#d1').value, p_description: $('#d2').value, p_members: codes }));
    await productsChanged();
  });
});
for (const id of ['#q']) $(id).addEventListener('input', renderProducts);
for (const id of ['#fGroup', '#fStatus']) $(id).addEventListener('change', renderProducts);
$('#tProducts').addEventListener('click', async e => {
  const b = e.target.closest('button[data-split]'); if (!b) return;
  const code = b.dataset.split;
  if (!confirm(`Split ${code}? Its products are forecast one by one again. The combined line and its figures in existing forecasts are removed, so create a new forecast to give the products their own figures.`)) return;
  try { await q(sb.rpc('split_combined', { p_code: code })); status(`${code} split.`, true); await productsChanged(); } catch (err) { fail(err); }
});
$('#tProducts').addEventListener('change', async e => {
  const sel = e.target.closest('input[data-sel]');
  if (sel) { sel.checked ? S.sel.add(sel.dataset.sel) : S.sel.delete(sel.dataset.sel); selUpdate(); return; }
  const el = e.target.closest('[data-code]'); if (!el) return;
  const code = el.dataset.code;
  try {
    if (el.dataset.f === 'group') {
      await q(sb.from('product').update({ group_id: +el.value }).eq('code', code));
      const p = S.products.find(x => x.code === code), g = S.groups.find(x => x.id == el.value);
      // moving a product changes ALL lines and takes it out of any combined line, so rebuild combined lines and reload
      await q(sb.rpc('refresh_combined_lines'));
      status(`${code} moved to ${g.name}.`, true);
      await productsChanged();
    } else if (el.dataset.f === 'desc') {
      // uploads never overwrite a description, so edits here are kept
      const p = S.products.find(x => x.code === code), v = el.value.trim();
      if (!v) { el.value = p.description || ''; return; }
      await q(sb.from('product').update({ description: v }).eq('code', code));
      p.description = v; el.title = v;
    } else {
      const v = el.value === '' ? null : +el.value;
      await q(sb.from('product').update({ std_cost: v }).eq('code', code));
      const p = S.products.find(x => x.code === code); p.std_cost = v;
      el.closest('tr').querySelector('[data-margin]').textContent = pct(marginPct(p));
      status(`${code} standard cost saved.`, true);
    }
  } catch (err) { fail(err); }
});

/* ---------- seasonality ---------- */
async function loadSeason() {
  S.season = await q(sb.from('seasonality').select('*').order('month'));
  renderSeason();
}
function renderSeason() {
  const max = Math.max(...S.season.map(s => +s.share_pct), 1);
  $('#tSeason tbody').innerHTML = S.season.map(s => `<tr><td>${['January','February','March','April','May','June','July','August','September','October','November','December'][s.month - 1]}</td>
    <td class="n"><input type="number" step="0.1" data-m="${s.month}" data-full="${+s.share_pct}" value="${(+s.share_pct).toFixed(1)}" aria-label="Share for month ${s.month}"></td>
    <td><div class="sbar" style="width:${(+s.share_pct / max * 100).toFixed(1)}%"></div></td></tr>`).join('');
  sumSeason();
  $('#sBasis').textContent = S.season[0]?.basis ? 'Basis: ' + S.season[0].basis : '';
}
// Shares show to 1 dp; a month left unchanged keeps its full stored value, so saving doesn't round it.
const seasonVal = i => i.value === (+i.dataset.full).toFixed(1) ? +i.dataset.full : (+i.value || 0);
function sumSeason() {
  const t = [...document.querySelectorAll('#tSeason input')].reduce((a, i) => a + seasonVal(i), 0);
  $('#sTotal').textContent = t.toFixed(1) + '%';
  $('#sTotal').style.color = Math.abs(t - 100) > 0.05 ? 'var(--acc)' : '';
}
$('#tSeason').addEventListener('input', sumSeason);
$('#sSave').onclick = async () => {
  try {
    const rows = [...document.querySelectorAll('#tSeason input')].map(i => ({ month: +i.dataset.m, share_pct: seasonVal(i), basis: 'Edited by hand' }));
    await q(sb.from('seasonality').upsert(rows));
    status('Seasonality saved. New forecasts will use it.', true);
    await loadSeason();
  } catch (e) { fail(e); }
};
$('#sRefresh').onclick = async () => {
  try { await q(sb.rpc('refresh_seasonality')); status('Seasonality recalculated from actuals.', true); await loadSeason(); } catch (e) { fail(e); }
};

/* ---------- price lists ---------- */
async function loadPrices(selectId) {
  if (!S.products.length) await loadProductBase();
  S.lists = await q(sb.from('price_list').select('id,effective_from,name,notes').order('effective_from', { ascending: false }));
  $('#plSel').innerHTML = S.lists.length ? S.lists.map(l => `<option value="${l.id}">${esc(l.name || 'From ' + fmtD(l.effective_from))} (from ${fmtD(l.effective_from)})</option>`).join('') : '<option value="">No price lists yet</option>';
  if (selectId) $('#plSel').value = selectId;
  $('#plCopy').disabled = $('#plPaste').disabled = $('#plRename').disabled = $('#plDel').disabled = !S.lists.length;
  await loadListItems();
}
async function loadListItems() {
  const id = +$('#plSel').value;
  S.items = new Map();
  if (id) for (const r of await fetchAll(() => sb.from('price_list_item').select('product_code,price').eq('price_list_id', id))) S.items.set(r.product_code, +r.price);
  renderPrices();
}
function renderPrices() {
  const L = S.lists.find(l => l.id == $('#plSel').value);
  const s = $('#pq').value.trim().toLowerCase();
  const act = S.products.filter(p => !p.is_deleted);
  const list = act.filter(p => !s || (p.code + ' ' + p.description + ' ' + p.group_name).toLowerCase().includes(s));
  const priced = act.filter(p => S.items.has(p.code)).length, missing = act.length - priced;
  $('#plInfo').textContent = L ? `${priced} active products priced${missing ? ` (${missing} without a price)` : ''}. ${L.notes || ''}` : 'Create a price list to start.';
  $('#tPrices tbody').innerHTML = L ? sortProducts(list, 'tPrices').map(p => {
    const v = S.items.get(p.code); const m = v && p.std_cost != null ? (v - p.std_cost) / v * 100 : null;
    return `<tr><td>${esc(p.group_name)}</td><td>${esc(p.code)}</td><td class="pdesc" title="${esc(p.description)}">${esc(p.description)}</td>
      <td class="n"><input type="number" step="0.01" data-code="${esc(p.code)}" value="${v == null ? '' : v.toFixed(2)}" aria-label="Price for ${esc(p.code)}"></td>
      <td class="n">${gbp(p.std_cost, 2)}</td><td class="n">${pct(m)}</td></tr>`;
  }).join('') : '';
}
$('#plSel').addEventListener('change', () => loadListItems().catch(fail));
$('#pq').addEventListener('input', renderPrices);
$('#tPrices').addEventListener('change', async e => {
  const el = e.target.closest('input[data-code]'); if (!el) return;
  const id = +$('#plSel').value, code = el.dataset.code;
  try {
    if (el.value === '') { await q(sb.from('price_list_item').delete().eq('price_list_id', id).eq('product_code', code)); S.items.delete(code); }
    else { const v = Math.round(+el.value * 100) / 100; await q(sb.from('price_list_item').upsert({ price_list_id: id, product_code: code, price: v })); S.items.set(code, v); }
    el.classList.remove('bad');
  } catch (err) { el.classList.add('bad'); fail(err); }
});
const roundOpts = '<option value="0.01">Nearest penny</option><option value="0.05">Nearest 5p</option><option value="0.5">Nearest 50p</option><option value="1">Nearest £1</option>';
// Saves the name typed in a New list dialog (blank keeps whatever the function set).
async function nameList(id, name) { name = name.trim(); if (id && name) await q(sb.from('price_list').update({ name }).eq('id', id)); }
$('#plRename').onclick = () => {
  const L = S.lists.find(l => l.id == $('#plSel').value); if (!L) return;
  dialog('Rename price list', `<label>Name<input id="dn" maxlength="80" required value="${esc(L.name || '')}"></label>`, async () => {
    const name = $('#dn').value.trim(); if (!name) throw new Error('Enter a name.');
    await q(sb.from('price_list').update({ name }).eq('id', L.id));
    await loadPrices(L.id);
  });
};
$('#plDel').onclick = async () => {
  const L = S.lists.find(l => l.id == $('#plSel').value); if (!L) return;
  if (!confirm(`Delete the price list "${L.name || 'From ' + fmtD(L.effective_from)}" (from ${fmtD(L.effective_from)})? All its prices are removed and this cannot be undone. Forecast values then use the list in force before it.`)) return;
  try { await q(sb.from('price_list').delete().eq('id', L.id)); await loadPrices(); await loadProductBase(); renderProducts(); } catch (err) { fail(err); }
};
$('#plFromAvg').onclick = () => dialog('New price list from average selling price', `
  <p class="note">Runs <code>create_price_list_from_average()</code>: price = sales ÷ units for each product in the latest report, plus any uplift, rounded.</p>
  <label>Name<input id="dn" maxlength="80" placeholder="Prices 2027"></label>
  <label>Effective from<input type="date" id="d1" value="2026-04-01" required></label>
  <label>Uplift %<input type="number" id="d2" value="0" step="0.1"></label>
  <label>Round to<select id="d3">${roundOpts}</select></label>`, async () => {
  const id = await q(sb.rpc('create_price_list_from_average', { p_effective_from: $('#d1').value, p_uplift_pct: +$('#d2').value || 0, p_round_to: +$('#d3').value }));
  await nameList(id, $('#dn').value);
  await loadPrices(id); await loadProductBase(); renderProducts();
});
$('#plCopy').onclick = () => {
  const L = S.lists.find(l => l.id == $('#plSel').value); if (!L) return;
  const next = (+L.effective_from.slice(0, 4) + 1) + L.effective_from.slice(4);
  dialog('New price list from ' + fmtD(L.effective_from) + ' + uplift', `
    <p class="note">Runs <code>copy_price_list()</code>: every price in this list × (1 + uplift %), rounded.</p>
    <label>Name<input id="dn" maxlength="80" placeholder="Prices ${next.slice(0, 4)}"></label>
    <label>Effective from<input type="date" id="d1" value="${next}" required></label>
    <label>Uplift %<input type="number" id="d2" value="3" step="0.1"></label>
    <label>Round to<select id="d3">${roundOpts}</select></label>`, async () => {
    const id = await q(sb.rpc('copy_price_list', { p_from_effective: L.effective_from, p_new_effective: $('#d1').value, p_uplift_pct: +$('#d2').value || 0, p_round_to: +$('#d3').value }));
    await nameList(id, $('#dn').value);
    await loadPrices(id);
  });
};
$('#plPaste').onclick = () => {
  const id = +$('#plSel').value; if (!id) return;
  dialog('Paste prices', `<p class="note">Copy two columns from Excel, product code then price. Codes not found are listed afterwards.</p><textarea id="d1" aria-label="Pasted prices"></textarea>`, async () => {
    const codes = new Map(S.products.map(p => [p.code.toUpperCase(), p.code]));
    const rows = [], miss = [];
    for (const line of $('#d1').value.split(/\r?\n/)) {
      const parts = line.split('\t').map(x => x.trim()).filter(Boolean);
      if (parts.length < 2) continue;
      const v = parseFloat(parts[parts.length - 1].replace(/[£,\s]/g, ''));
      if (!isFinite(v)) continue;
      const c = codes.get(parts[0].toUpperCase());
      if (c) rows.push({ price_list_id: id, product_code: c, price: Math.round(v * 100) / 100 }); else miss.push(parts[0]);
    }
    if (!rows.length) throw new Error('No matching code and price pairs found.');
    for (let i = 0; i < rows.length; i += 500) await q(sb.from('price_list_item').upsert(rows.slice(i, i + 500)));
    await loadListItems();
    status(`${rows.length} prices saved.${miss.length ? ' Not found: ' + miss.slice(0, 40).join(', ') + (miss.length > 40 ? '…' : '') : ''}`, true);
  });
};

/* ---------- forecasts ---------- */
async function loadForecasts(selectId) {
  if (!S.groups.length) await loadGroups();
  S.forecasts = await q(sb.from('forecast').select('*').order('created_at', { ascending: false }));
  $('#fcSel').innerHTML = S.forecasts.length ? S.forecasts.map(f => `<option value="${f.id}">${esc(f.name)}</option>`).join('') : '<option value="">No forecasts yet</option>';
  if (selectId) $('#fcSel').value = selectId;
  $('#fcDel').disabled = !S.forecasts.length;
  await loadLines();
}
async function loadLines() {
  const id = +$('#fcSel').value;
  const [lines] = await Promise.all([
    id ? fetchAll(() => sb.from('forecast_line').select('product_code,month,suggested_units,units').eq('forecast_id', id).order('product_code').order('month')) : [],
    S.products.length ? null : loadProductBase(),
    S.actuals ? null : fetchAll(() => sb.from('v_actual').select('product_code,month,units,sp').order('product_code').order('month')).then(a => { S.actuals = a; })
  ]);
  S.lines = lines;
  renderForecast();
}
// 12-month window. S.winStart counts months from April 2025 (0 = Apr 2025 to Mar 2026); the arrows move it one month.
S.winStart = null; // set on first show: the window starts at the first month with actual sales (Oct 2025 today)
const addMonths = (ym, k) => { const t = +ym.slice(0, 4) * 12 + (+ym.slice(5, 7) - 1) + k; return `${Math.floor(t / 12)}-${String(t % 12 + 1).padStart(2, '0')}`; };
const winMonths = k => Array.from({ length: 12 }, (_, i) => addMonths('2025-04', k + i));
// Sort order of groups on the forecast and chart: normal groups, then single-line (ALL) groups, then deleted groups.
const groupRank = name => { const i = S.groups.findIndex(x => x.name === name); return i < 0 ? 1e6 : i; }; // position in S.groups
const byGroup = (ga, gb) => groupRank(ga) - groupRank(gb) || (ga || '').localeCompare(gb || '');
// Value £: an actual month uses its units × the Avg SP of the first report that covered that month
// (view v_actual.sp), so past values don't move when newer reports load; if that is missing, the latest Avg SP.
// Forecast months use forecast units × today's price list price.
const actPrice = (p, sp) => sp != null ? +sp : p?.avg_sp == null ? null : +p.avg_sp;
const fcPrice = p => p?.current_price == null ? null : +p.current_price;
function renderForecast() {
  if (S.winStart == null) {
    const first = (S.actuals || []).reduce((mn, x) => !mn || x.month.slice(0, 7) < mn ? x.month.slice(0, 7) : mn, '');
    S.winStart = first ? (+first.slice(0, 4) - 2025) * 12 + (+first.slice(5, 7) - 4) : 0;
  }
  const mode = $('#fcMode').value, months = winMonths(S.winStart), val = mode === 'value' || mode === 'vpct';
  const isFY = months[0].endsWith('-04'), totLbl = isFY ? fy(months[0]) : '12m total';
  $('#fyLbl').textContent = mLabel(months[0]) + ' – ' + mLabel(months[11]) + (isFY ? ' (' + fy(months[0]) + ')' : '');
  const g = $('#fcGroup').value, gname = g ? S.groups.find(x => x.id == g)?.name : null, s = $('#fq').value.trim().toLowerCase();
  const pmap = new Map(S.products.map(p => [p.code, p]));
  const inYear = new Set(months), rows = new Map();
  const row = code => {
    const p = pmap.get(code);
    if (p?.is_group_total || p?.rolled_up) return null; // rolled_up products are carried by their group's ALL line
    if (gname && p?.group_name !== gname) return null;
    if (s && !(code + ' ' + (p?.description || '')).toLowerCase().includes(s)) return null;
    if (!rows.has(code)) rows.set(code, { p, code, a: {}, sp: {}, f: {} });
    return rows.get(code);
  };
  // A month is an actual month for every product once any report covers it (up to the latest month with actuals);
  // a product with no actual row in such a month counts as 0 sold, and its forecast for that month is ignored.
  const lastAct = (S.actuals || []).reduce((mx, a) => a.month.slice(0, 7) > mx ? a.month.slice(0, 7) : mx, '');
  const isAct = m => m <= lastAct;
  for (const a of S.actuals || []) { const m = a.month.slice(0, 7); if (inYear.has(m)) { const r = row(a.product_code); if (r) { r.a[m] = +a.units || 0; r.sp[m] = a.sp; } } }
  for (const l of S.lines || []) { const m = l.month.slice(0, 7); if (inYear.has(m)) { const r = row(l.product_code); if (r) r.f[m] = l; } }
  // Denominator for the % view: total sales value of ALL products in each month (ignores the group and search filters),
  // using the same rule as the cells: actual units × Avg SP if the month has actuals, otherwise forecast units × today's price.
  const tot = {}, hasAct = {};
  const ok = code => { const p = pmap.get(code); return p && !p.is_group_total && !p.rolled_up ? p : null; };
  for (const x of S.actuals || []) { const m = x.month.slice(0, 7), p = inYear.has(m) && ok(x.product_code); if (!p) continue; (hasAct[x.product_code] ||= {})[m] = 1; if (actPrice(p, x.sp) != null) tot[m] = (tot[m] || 0) + (+x.units || 0) * actPrice(p, x.sp); }
  for (const l of S.lines || []) { const m = l.month.slice(0, 7), p = inYear.has(m) && ok(l.product_code); if (!p || isAct(m) || hasAct[l.product_code]?.[m] || fcPrice(p) == null) continue; tot[m] = (tot[m] || 0) + (+l.units || 0) * fcPrice(p); }
  S.fcDenom = months.map(m => tot[m] || 0); S.fcDenom.push(S.fcDenom.reduce((x, y) => x + y, 0));
  // Group order always comes first; within a group, sort by S.fcSort (code or description), dir 1 = A–Z, -1 = Z–A.
  const key = r => S.fcSort.by === 'desc' ? (r.p?.description || '') : r.code;
  const sorted = [...rows.values()].sort((x, y) => byGroup(x.p?.group_name, y.p?.group_name) || S.fcSort.dir * key(x).localeCompare(key(y), 'en-GB', { numeric: true }) || x.code.localeCompare(y.code));
  const arrow = by => S.fcSort.by === by ? (S.fcSort.dir > 0 ? ' ▲' : ' ▼') : '';
  $('#tFc thead').innerHTML = `<tr><th>Group</th><th class="sort" data-sort="code" title="Sort by code within each group">Code${arrow('code')}</th><th class="sort" data-sort="desc" title="Sort by description within each group">Description${arrow('desc')}</th>` + months.map(m => `<th class="n">${mLabel(m)}</th>`).join('') + `<th class="n fy">${totLbl}</th><th class="n avg" title="Average month: the 12-month total ÷ 12">Avg</th></tr>`;
  // Each month cell carries data-v (the figure shown, units or £) so subtotals and totals can be summed from the table.
  const body = [];
  sorted.forEach(({ p, code, a, sp, f }, i) => {
    const grp = p?.group_name || '';
    const fPrice = fcPrice(p);
    const fig = (u, price) => val ? (price == null ? null : u * price) : u;
    const cells = months.map(m => {
      if (m in a || isAct(m)) { const v = fig(a[m] || 0, actPrice(p, sp[m])); return v == null ? '<td></td>' : `<td class="n act" data-v="${v}">${num(v)}</td>`; }
      const l = f[m]; if (!l) return '<td></td>';
      const chg = Math.abs((+l.units) - (+l.suggested_units)) > 0.001;
      if (mode !== 'units') { const v = fig(+l.units || 0, fPrice); return v == null ? '<td></td>' : `<td class="n fcv${chg ? ' chg' : ''}" data-v="${v}" title="Forecast ${num(l.units)} units">${num(v)}</td>`; }
      return `<td class="n"><input type="number" step="1" data-code="${esc(code)}" data-month="${l.month}" value="${+l.units}" class="fc${chg ? ' chg' : ''}" title="Forecast. Suggested ${num(l.suggested_units, 2)}" aria-label="${esc(code)} ${mLabel(m)}"></td>`;
    }).join('');
    const cat = catOf(S.groups.find(x => x.name === grp))?.name || '';
    body.push(`<tr class="pr" data-g="${esc(grp)}" data-c="${esc(cat)}"><td class="one">${esc(grp)}</td><td class="one code" title="${esc(code)}">${esc(code)}</td><td class="one desc" title="${esc(p?.description)}">${esc(p?.description)}</td>${cells}<td class="n fy" data-fy="1"></td><td class="n avg"></td></tr>`);
    const next = sorted[i + 1];
    if (!next || (next.p?.group_name || '') !== grp) body.push(`<tr class="sub" data-g="${esc(grp)}"><td class="one" colspan="3">${esc(grp)} total</td>${'<td class="n"></td>'.repeat(12)}<td class="n fy"></td><td class="n avg"></td></tr>`);
    const nextCat = next ? catOf(S.groups.find(x => x.name === next.p?.group_name))?.name || '' : null;
    if (cat && nextCat !== cat) body.push(`<tr class="csub" data-c="${esc(cat)}"><td class="one" colspan="3">${esc(cat)} total</td>${'<td class="n"></td>'.repeat(12)}<td class="n fy"></td><td class="n avg"></td></tr>`);
  });
  $('#tFc tbody').innerHTML = body.join('') || `<tr><td colspan="17" class="note">${S.forecasts.length ? 'Nothing in this year for this selection.' : 'Create a forecast to start.'}</td></tr>`;
  $('#tFc tfoot').innerHTML = sorted.length ? `<tr class="gt"><td colspan="3">Grand total</td>${'<td class="n"></td>'.repeat(12)}<td class="n fy"></td><td class="n avg"></td></tr>` : '';
  fcTotals();
}
// Sums the table: each product's year total, each group subtotal row, and the grand total row.
const fmtPct = p => { const t = p.toFixed(1); return t === '0.0' || t === '-0.0' ? '-' : t + '%'; }; // anything that rounds to 0.0% shows as -
function fcTotals() {
  // Sums each product row, each group subtotal row and the grand total row from the table's cells.
  // In the % view every figure is shown as a share of the whole business's sales value for that column (month, or the 12-month total), to 1 dp.
  const pct = $('#fcMode').value.endsWith('pct');
  const cellV = td => { const i = td.querySelector('input'); if (i) return i.value === '' ? null : +i.value; return td.dataset.v == null ? null : +td.dataset.v; };
  const blank = () => ({ v: Array(13).fill(0), has: Array(13).fill(false) });
  const grand = blank(), groups = {}, cats = {}, rowsT = [];
  const add = (t, k, v) => { t.v[k] += v; t.has[k] = true; };
  for (const tr of $('#tFc tbody').querySelectorAll('tr.pr')) {
    const g = groups[tr.dataset.g] ||= blank(), c = cats[tr.dataset.c] ||= blank(), r = blank();
    for (let k = 0; k < 12; k++) { const v = cellV(tr.children[3 + k]); if (v == null) continue; add(r, k, v); add(r, 12, v); add(g, k, v); add(c, k, v); add(grand, k, v); }
    if (r.has[12]) { add(g, 12, r.v[12]); add(c, 12, r.v[12]); add(grand, 12, r.v[12]); }
    rowsT.push([tr, r]);
  }
  const den = k => S.fcDenom?.[k] || 0; // whole-business total for that column (see renderForecast)
  const show = (t, k) => !t.has[k] ? '' : pct ? (den(k) ? fmtPct(t.v[k] / den(k) * 100) : '') : num(t.v[k]);
  // Avg column: the 12-month total ÷ 12 (units to 1 dp, £ to 0 dp). As a % of the business it is the same share as the total.
  const showAvg = t => !t.has[12] ? '' : pct ? show(t, 12) : num(t.v[12] / 12, $('#fcMode').value === 'units' ? 1 : 0);
  for (const [tr, r] of rowsT) {
    tr.children[15].textContent = show(r, 12);
    tr.children[16].textContent = showAvg(r);
    if (pct) for (let k = 0; k < 12; k++) { const td = tr.children[3 + k]; if (td.dataset.v != null) td.textContent = show(r, k); }
  }
  const fill = (tr, t) => { for (let k = 0; k < 13; k++) tr.children[1 + k].textContent = show(t, k); tr.children[14].textContent = showAvg(t); };
  for (const tr of $('#tFc tbody').querySelectorAll('tr.sub')) fill(tr, groups[tr.dataset.g] || blank());
  for (const tr of $('#tFc tbody').querySelectorAll('tr.csub')) fill(tr, cats[tr.dataset.c] || blank());
  const gt = $('#tFc tfoot tr'); if (gt) fill(gt, grand);
}
S.fcSort = { by: 'code', dir: 1 };
$('#tFc thead').addEventListener('click', e => {
  const th = e.target.closest('th[data-sort]'); if (!th) return;
  S.fcSort = th.dataset.sort === S.fcSort.by ? { by: S.fcSort.by, dir: -S.fcSort.dir } : { by: th.dataset.sort, dir: 1 };
  renderForecast();
});
$('#fyPrev').onclick = () => { S.winStart--; renderForecast(); };
$('#fyNext').onclick = () => { S.winStart++; renderForecast(); };
$('#fcMode').addEventListener('change', renderForecast);
$('#fcSub').addEventListener('change', () => $('#tFc').classList.toggle('collapsed', $('#fcSub').checked));
$('#fcSel').addEventListener('change', () => loadLines().catch(fail));
$('#fcGroup').addEventListener('change', renderForecast);
$('#fq').addEventListener('input', renderForecast);
$('#tFc').addEventListener('change', async e => {
  const el = e.target.closest('input[data-code]'); if (!el) return;
  const id = +$('#fcSel').value, code = el.dataset.code, month = el.dataset.month, v = el.value === '' ? 0 : Math.round(+el.value); el.value = v;
  try {
    await q(sb.from('forecast_line').update({ units: v }).eq('forecast_id', id).eq('product_code', code).eq('month', month));
    const l = S.lines.find(x => x.product_code === code && x.month === month); l.units = v;
    el.classList.toggle('chg', Math.abs(v - (+l.suggested_units)) > 0.001); el.classList.remove('bad');
    fcTotals();
  } catch (err) { el.classList.add('bad'); fail(err); }
});
$('#fcNew').onclick = () => dialog('New forecast', `
  <p class="note">Runs <code>create_forecast()</code>: for every active product, units sold in the latest 12 months × the seasonality share for each month.</p>
  <label>Name<input id="d1" required placeholder="Budget FY27/28 v1"></label>
  <label>First month<input type="month" id="d2" value="2026-10" required></label>
  <label>Last month<input type="month" id="d3" value="2028-03" required></label>`, async () => {
  const id = await q(sb.rpc('create_forecast', { p_name: $('#d1').value.trim(), p_start: $('#d2').value + '-01', p_end: $('#d3').value + '-01' }));
  await loadForecasts(id);
});

$('#fcDel').onclick = async () => {
  const id = +$('#fcSel').value, f = S.forecasts.find(x => x.id === id);
  if (!f) return;
  if (!confirm(`Delete the forecast "${f.name}"? All its lines are removed and this cannot be undone.`)) return;
  try {
    await q(sb.from('forecast').delete().eq('id', id));
    S.forecasts = [];
    await loadForecasts();
  } catch (err) { fail(err); }
};

/* ---------- chart ---------- */
// Categorical slots in fixed order (validated palette); a group keeps its colour while the page is open.
const SLOTS = { light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#8a8a8a'],
                dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#9c9c9c'] };
async function loadChart() {
  if (!S.groups.length) await loadGroups();
  if (!S.forecasts.length) S.forecasts = await q(sb.from('forecast').select('*').order('created_at', { ascending: false }));
  $('#chFc').innerHTML = S.forecasts.map(f => `<option value="${f.id}">${esc(f.name)}</option>`).join('') || '<option value="">No forecasts yet</option>';
  if ($('#fcSel').value) $('#chFc').value = $('#fcSel').value;
  $('#chGroup').innerHTML = '<option value="">All groups (largest 7 + other)</option>' + S.groups.filter(g => !g.is_deleted && g.n > 0).map(g => `<option value="${esc(g.name)}">${esc(g.name)}</option>`).join('');
  await loadChartLines();
}
async function loadChartLines() {
  const id = +$('#chFc').value;
  const [lines] = await Promise.all([
    id ? (id === +$('#fcSel').value && S.lines?.length ? S.lines : fetchAll(() => sb.from('forecast_line').select('product_code,month,suggested_units,units').eq('forecast_id', id).order('product_code').order('month'))) : [],
    S.products.length ? null : loadProductBase(),
    S.actuals ? null : fetchAll(() => sb.from('v_actual').select('product_code,month,units,sp').order('product_code').order('month')).then(a => { S.actuals = a; })
  ]);
  S.chLines = lines;
  renderChart();
}
function renderChart() {
  const pmap = new Map(S.products.map(p => [p.code, p]));
  const val = {}, monthsSet = new Set(), fcMonths = new Set(), actMonths = new Set();
  const add = (code, ym, units, isFc, sp) => {
    const p = pmap.get(code); if (!p || p.is_group_total || p.rolled_up) return;
    monthsSet.add(ym); (isFc ? fcMonths : actMonths).add(ym);
    const price = isFc ? fcPrice(p) : actPrice(p, sp); if (price == null) return;
    const g = p.group_name; (val[g] ||= {}); val[g][ym] = (val[g][ym] || 0) + units * price;
  };
  for (const a of S.actuals || []) add(a.product_code, a.month.slice(0, 7), +a.units || 0, false, a.sp);
  for (const l of S.chLines || []) { const ym = l.month.slice(0, 7); if (!actMonths.has(ym)) add(l.product_code, ym, +l.units || 0, true); }
  const months = [...monthsSet].sort();
  const groups = Object.keys(val).sort(byGroup);
  const tot = g => months.reduce((t, m) => t + (val[g][m] || 0), 0);
  // Series: one chosen group, or the 7 largest groups by total value plus "Other"
  const pick = $('#chGroup').value;
  let series;
  if (pick) series = [{ name: pick, groups: [pick] }];
  else {
    const big = [...groups].sort((a, b) => tot(b) - tot(a)).slice(0, 7);
    series = big.sort(byGroup).map(g => ({ name: g, groups: [g] }));
    const rest = groups.filter(g => !big.includes(g));
    if (rest.length) series.push({ name: 'Other groups', groups: rest });
  }
  const dark = matchMedia('(prefers-color-scheme: dark)').matches, pal = SLOTS[dark ? 'dark' : 'light'];
  S.chColour ||= {};
  series.forEach((s, i) => { s.colour = s.name === 'Other groups' ? pal[7] : (S.chColour[s.name] ||= pal[Object.keys(S.chColour).length % 7]); });
  const data = s => months.map(m => s.groups.reduce((t, g) => t + (val[g]?.[m] || 0), 0));
  const isFc = m => !actMonths.has(m);
  const muted = dark ? '#a39d94' : '#5f5a53', grid = dark ? '#3a3531' : '#e3dfd8';
  const cfg = {
    type: 'bar',
    data: { labels: months.map(mLabel), datasets: series.map(s => ({
      label: s.name, data: data(s), stack: 's', borderRadius: 2, borderSkipped: false,
      backgroundColor: months.map(m => isFc(m) ? s.colour + '80' : s.colour),
      borderColor: dark ? '#221f1c' : '#ffffff', borderWidth: { top: 2 } })) },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: muted } },
        y: { stacked: true, grid: { color: grid }, border: { display: false }, ticks: { color: muted, callback: v => '£' + (v >= 1000 ? Math.round(v / 1000) + 'k' : v) } }
      },
      plugins: {
        legend: { display: false },
        tooltip: { itemSort: (a, b) => b.raw - a.raw, callbacks: {
          title: it => it[0].label + (isFc(months[it[0].dataIndex]) ? ' (forecast)' : ' (actual)'),
          label: c => ` ${c.dataset.label}: £${num(c.raw)}`,
          footer: it => 'Total: £' + num(it.reduce((t, x) => t + x.raw, 0)) } }
      }
    }
  };
  if (window.Chart) { S.chart?.destroy(); S.chart = new Chart($('#chCanvas'), cfg); }
  $('#chLegend').innerHTML = series.map(s => `<span><i style="background:${s.colour}"></i>${esc(s.name)}</span>`).join('') + '<span><i class="fcsw"></i>Forecast months (faded)</span>';
  // Table view: every group, subtotal per month, grand total
  $('#tCh thead').innerHTML = '<tr><th>Group</th>' + months.map(m => `<th class="n${isFc(m) ? ' fcm' : ''}">${mLabel(m)}</th>`).join('') + '</tr>';
  // Green heat map across every group-month value in the table: palest at the lowest value, darkest at the highest.
  // The grand total row and deleted groups (e.g. Discontinued) are left unshaded and out of the scale.
  const live = g => !S.groups.find(x => x.name === g)?.is_deleted;
  const all = groups.filter(live).flatMap(g => months.map(m => val[g][m] || 0)).filter(v => v > 0), lo = Math.min(...all), hi = Math.max(...all);
  const shade = v => v > 0 ? ` style="background:rgba(22,140,70,${(0.06 + (hi > lo ? (v - lo) / (hi - lo) : 1) * 0.6).toFixed(2)})"` : '';
  const cell = (m, v, h) => `<td class="n${isFc(m) ? ' fcm' : ''}"${h ? shade(v) : ''}>${v ? num(v) : ''}</td>`;
  $('#tCh tbody').innerHTML = groups.map(g => `<tr><td class="one">${esc(g)}</td>` + months.map(m => cell(m, val[g][m] || 0, live(g))).join('') + '</tr>').join('');
  $('#tCh tfoot').innerHTML = '<tr><td>Grand total</td>' + months.map(m => cell(m, groups.reduce((t, g) => t + (val[g][m] || 0), 0), false)).join('') + '</tr>';
}
$('#chFc').addEventListener('change', () => loadChartLines().catch(fail));
$('#chGroup').addEventListener('change', renderChart);

/* ---------- load report ---------- */
async function loadReports() {
  const r = await q(sb.from('sales_report').select('*').order('report_month', { ascending: false }));
  $('#tReports tbody').innerHTML = r.map(x => `<tr><td>${esc(mLabel(x.report_month))}</td><td>${esc(x.title)}</td><td class="n">${gbp(x.total_sales)}</td><td class="n">${gbp(x.total_margin)}</td><td>${esc(fmtD(x.loaded_at?.slice(0, 10)))}</td></tr>`).join('');
}
$('#file').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  const pv = $('#preview');
  try {
    if (typeof XLSX === 'undefined') throw new Error('The spreadsheet reader did not load. Reload the page.');
    const rep = parseReport(XLSX, XLSX.read(await f.arrayBuffer(), { type: 'array' }));
    if (!rep.months.length || !rep.rows.length) throw new Error('No product groups found. Is this a PGSA report?');
    const latest = rep.months[rep.months.length - 1];
    if (!S.products.length) await loadProductBase();
    const known = new Set(S.products.map(p => p.code));
    const newCodes = rep.rows.filter(r => !known.has(r[0]));
    const diff = rep.summary ? Math.abs(rep.summary - rep.salesTotal) : 0;
    pv.innerHTML = `<div class="panel pad top-gap"><h3 style="margin-top:0">${esc(rep.title || f.name)}</h3><ul>
      <li>${rep.months.length} months, ${mLabel(rep.months[0])} to ${mLabel(latest)}</li>
      <li>${rep.rows.length} product lines in ${rep.groups.length} groups, ${gbp(rep.salesTotal)} sales${rep.summary ? (diff < 1 ? ', matches the report summary' : `, differs from the report summary ${gbp(rep.summary)} by ${gbp(diff)}`) : ''}</li>
      <li>${newCodes.length} new product codes${newCodes.length ? ': ' + newCodes.slice(0, 15).map(r => esc(r[0])).join(', ') + (newCodes.length > 15 ? '…' : '') : ''}</li>
      ${rep.warn.slice(0, 5).map(w => `<li>${esc(w)}</li>`).join('')}</ul>
      <button class="pri" id="doLoad">Load into Supabase</button> <span id="loadMsg" class="note"></span></div>`;
    $('#doLoad').onclick = async () => {
      $('#doLoad').disabled = true;
      try {
        const month = latest + '-01';
        await q(sb.rpc('start_report', { p_report_month: month, p_title: (rep.title || f.name) + ' PGSA', p_file: f.name, p_total_sales: Math.round(rep.salesTotal * 100) / 100 }));
        for (let i = 0; i < rep.rows.length; i += 150) {
          $('#loadMsg').textContent = `Loading lines ${i + 1}–${Math.min(i + 150, rep.rows.length)}…`;
          await q(sb.rpc('load_report_rows', { p_report_month: month, p_groups: rep.groups, p_rows: rep.rows.slice(i, i + 150) }));
        }
        pv.innerHTML = '<div class="msg">Report loaded.</div>';
        S.loaded = { load: true }; S.groups = []; S.products = [];
        await loadReports(); await loadGroups();
      } catch (err) { $('#doLoad').disabled = false; fail(err); }
    };
  } catch (err) { pv.innerHTML = `<div class="msg">${esc(err.message || err)}</div>`; }
});

/* ---------- generic dialog ---------- */
let dFn = null;
function dialog(title, body, fn) {
  dFn = fn; $('#dTitle').textContent = title; $('#dBody').innerHTML = body; $('#dErr').hidden = true; $('#dOk').disabled = false;
  $('#dlg').showModal();
}
const closeD = () => { $('#dlg').close(); dFn = null; };
$('#dX').onclick = closeD; $('#dCancel').onclick = closeD;
$('#dForm').addEventListener('submit', async e => {
  e.preventDefault(); if (!dFn) return;
  $('#dOk').disabled = true;
  try { await dFn(); closeD(); }
  catch (err) { $('#dErr').textContent = err.message || String(err); $('#dErr').hidden = false; $('#dOk').disabled = false; }
});

route();
