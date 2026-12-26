# REM sales forecast

Screens for the unit sales forecast held in the `rem_forecast` schema of the **sales-forecast** Supabase project (organisation **rem**).
All data and all calculation rules live in Supabase, so everything the screens show can be checked in the
Table Editor or SQL Editor. The web page only reads and writes those tables and calls the functions below.

Live site: https://sales.rem-uk.com/ (custom domain on GitHub Pages; https://rem-uk.github.io/sales-forecast/ redirects to it)

It is a static site (plain HTML and JavaScript, no build step) served by GitHub Pages.
Users sign in with a link emailed by Supabase. Row level security only lets signed-in users whose email is in `app_user` read or write.

## Setup

1. **Expose the schema to the API.** Supabase dashboard → Project Settings → Data API → *Exposed schemas*: add `rem_forecast`.
2. **GitHub Pages.** Repository Settings → Pages → *Deploy from a branch*, branch `main`, folder `/ (root)`. Custom domain: `sales.rem-uk.com`, with a Cloudflare DNS record `CNAME sales → rem-uk.github.io` set to *DNS only*.
3. **Sign-in link.** Supabase → Authentication → URL Configuration: set *Site URL* to `https://sales.rem-uk.com/`.
4. **Who has access.** Add each person's lower-case email to the `app_user` table. The first time they request a link, Supabase creates their login.
5. **Sign-in email.** Supabase's built-in email only sends to members of the Supabase organisation. For anyone else, set up *Authentication → Emails → SMTP Settings* with an email service that sends from `rem-uk.com`.

## Tables (`rem_forecast`)

| Table | What it holds |
|---|---|
| `app_user` | Emails allowed to use the forecast (checked by `is_app_user()` in every row level security policy). |
| `product_category` | The level above groups (Groups page, Categories). `sort_order` = display order. A group joins one via `product_group.category_id`; a category still holding groups cannot be deleted. The Forecast shows a total row per category after its groups; deleted groups are always shown outside their category. `v_product.category_name` shows it per product. |
| `product_group` | Groups from the PGSA report. `is_deleted` = history only, never forecast. Deleted groups are named `z DELETION - …` so they sort last; their products can never have forecast lines (triggers remove and block them). `single_line` = forecast the whole group as one `ALL <group>` product. `report_name` = the group's old name in the report, when renamed here. `sort_order` = display order set on the Groups page (lowest first; NEW always first, deleted groups always last; ties go by name). |
| `product` | Product master: code, description, group, standard cost. `is_group_total` marks a line standing for a whole group the report only gives as a total (spares). |
| `sales_report` / `sales_report_line` | One row per report loaded, and the report's own 12-month units, sales and margin per product. |
| `sales_actual` | Units sold per product per month. A newer report overwrites months it shares with an older one. |
| `seasonality` | Global pattern: % of a year's units sold in each calendar month. Should total 100. |
| `price_list` / `price_list_item` | Annual price lists. A list applies from `effective_from` until the next list starts. `name` is typed when the list is created and can be changed with Rename. Delete removes a list and its items (on delete cascade). |
| `forecast` / `forecast_line` | Named forecast versions; units per product per month. `suggested_units` = calculated, `units` = the figure used (edit this). |

## Rules (functions and views)

| Name | Rule |
|---|---|
| `refresh_seasonality()` | Each month's share = active products' units in that calendar month ÷ their total units, over the latest 12 months loaded. |
| `refresh_combined_lines()` | For each `single_line` group, rebuilds its `ALL <group>` product (`product.is_combined`): monthly units, report totals and sales = sum of the group's products; std cost and each price list's price = units-weighted averages. Runs after every report load. |
| Triggers `group_changed` / `group_changed_del` on `product_group` (`drop_combined_line(group_id)`) | Keep the ALL line in step with the **Groups** page: a new or newly single-line group gets its `ALL <group>` product; renaming a group renames its ALL line (its history and forecast follow); turning single line off, or deleting the group, removes the ALL line and its rows. A group that still has products cannot be deleted. |
| `combine_products(code, description, members[])`, `split_combined(code)`, `product.combine_into`, view `v_combined_member` | **Combine** (Products page): two or more products in the same normal group are forecast as one new combined line in that group. Each member's `combine_into` holds the line's code; `refresh_combined_lines()` sums their sales onto it like an ALL line. Existing forecast figures for the members are added together onto the line. **Split** reverses it (the line and its forecast figures are removed). Moving a member to another group takes it out of the line. |
| `create_forecast(name, start, end)` | For every product in a non-deleted group that is not rolled into a combined line (combined lines are forecast instead): units sold in the latest 12 months × that month's `seasonality.share_pct` ÷ 100. |
| Avg column (Forecast page) | The 12-month total ÷ 12 for each row (units to 1 dp, £ to 0 dp). In the % view it shows the same share as the total. |
| Delete (Forecast page) | Deletes the selected `forecast` row; its `forecast_line` rows go with it (on delete cascade). Asks first; cannot be undone. |
| `price_on(code, date)` | Price from the newest price list on or before the date that prices the product. |
| `create_price_list_from_average(date, uplift %, round to)` | Price = sales ÷ units in the latest report, × (1 + uplift), rounded. |
| `copy_price_list(from date, new date, uplift %, round to)` | Every price in a list × (1 + uplift), rounded. |
| `start_report(...)`, `load_report_rows(...)` | Load a PGSA report. Product codes not seen before go into the group **NEW** (listed first), to be moved to their proper group on the Products page; the report's own group name is kept on `sales_report_line.group_name`. No groups are created. Existing products keep their group and description, only standard cost is refreshed. |
| `fin_year(date)` | Financial year, April to March, e.g. `FY26/27`. |
| `v_product` | Each product with group, today's price, last 12 months' units and `avg_sp`. |
| `v_trend` | Unit trend per product, seasonally adjusted: each month's units ÷ seasonal index (share_pct ÷ 8.33), then `regr_slope` (least-squares gradient) of the last 12 adjusted figures (missing month = 0) ÷ average adjusted month × 100 = `trend_pct` (% of an average month, per month). Blank under 12 units a year. With one year of history this is movement relative to the whole business. Shown on Products as Trend (3/6/9% bands). |
| `v_actual` | Each actual month (`sales_actual`) with `sp` = Avg SP (sales ÷ units) of the **first** report whose 12 months include that month. The Forecast and Chart value actual months with it, so past values stay fixed when newer reports load. |
| `v_avg_sp` | Average selling price per product: 12-month sales £ ÷ units in the latest report (a combined line uses the total of its members). |
| `v_forecast_value` | Each forecast line with price in force that month, sales value = units × price, margin = units × (price − std cost). |
| Forecast screen, Value £ | Actual months = actual units × `v_actual.sp` (first report's Avg SP for that month); forecast months = forecast units × today's price. The Chart uses the same rule. |
| `v_forecast_summary` | `v_forecast_value` totalled by forecast, financial year and group. |

## Files

- `index.html`, `styles.css`, `app.js`: the screens.
- `report-parser.js`: reads the PGSA Excel export in the browser.
- `config.js`: Supabase URL and publishable key (safe to publish; access is controlled by row level security).
