/**
 * 科研论文级 5 图矢量 SVG 引擎 + 配套绘图/统计数据包生成器（零第三方依赖）
 * 1. Fig. 1 碳排放过程贡献排序图 (fig1_carbon_contribution.svg)
 * 2. Fig. 2 碳排放多方案/优化情景对比图 (fig2_carbon_comparison.svg)
 * 3. Fig. 3 减排率与单因素敏感性龙卷风图 (fig3_reduction_sensitivity.svg)
 * 4. Fig. 4 资源节约与负贡献分析图 (fig4_resource_saving.svg)
 * 5. Fig. 5 多维环境影响雷达图 (fig5_impact_radar.svg)
 *
 * v0.9.0 规范：
 * - 严格保留缺失值(null)、真实零值(0)与负值；
 * - 负值默认称“负贡献”，仅当存在回收/替代依据时称“回收/替代信用”；
 * - 区分“SimaPro 重算对比/敏感性”与“单基准线性推演探索预览”，未重算的推演图不得进入正式论文结论图。
 */

import { findCarbonCategoryIndex, findResourceCategoryIndices } from "./lca_result_parser.mjs";

const THEMES = {
  npg: {
    name: "Nature / NPG 经典学术配色",
    colors: ["#5E8FA8", "#759F90", "#3C5488", "#8491B4", "#C77B57", "#91D1C2", "#7E6148", "#4B5563"],
    negative: "#C77B57",
    positive: "#5E8FA8",
    accent: "#3C5488",
  },
  est: {
    name: "EST / Okabe-Ito 色盲友好",
    colors: ["#0072B2", "#009E73", "#56B4E9", "#CC79A7", "#D55E00", "#E69F00", "#666666", "#333333"],
    negative: "#D55E00",
    positive: "#0072B2",
    accent: "#009E73",
  },
  grayscale: {
    name: "期刊黑白印刷配色",
    colors: ["#111827", "#4B5563", "#6B7280", "#9CA3AF", "#D1D5DB", "#374151", "#1F2937", "#E5E7EB"],
    negative: "#6B7280",
    positive: "#111827",
    accent: "#374151",
  },
};

function escXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortLabel(str, maxLen = 28) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + "…";
}

function fmtNum(num) {
  if (num === null || num === undefined || !Number.isFinite(num)) return "缺失";
  const abs = Math.abs(num);
  if (abs === 0) return "0";
  if (abs >= 1000 || abs < 0.01) return num.toExponential(2);
  if (abs >= 10) return num.toFixed(2);
  return num.toFixed(3);
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function describeNegativeContribution(name = "") {
  return /recycl|avoid|credit|substit|回收|替代|抵扣/i.test(String(name || ""))
    ? "回收/替代信用"
    : "负贡献";
}

/**
 * 确定性计算配套统计数据与绘图数据包
 */
export function buildPlottingAndStatsBundle(parsedResults, lciData = null, opts = {}) {
  const primary = parsedResults.primary;
  const comparison = parsedResults.comparison || null;
  const carbonIdx = findCarbonCategoryIndex(primary, opts.categoryIndex);
  const carbonCatName = primary.categories[carbonIdx] || "Global warming";
  const carbonUnit = (primary.units && primary.units[carbonIdx]) || "kg CO2 eq";
  const reportedTotal =
    primary.totals[carbonIdx] === null || primary.totals[carbonIdx] === undefined
      ? null
      : Number.isFinite(primary.totals[carbonIdx])
      ? primary.totals[carbonIdx]
      : null;

  const contribRows = (primary.series || [])
    .map((s) => {
      const rawV = s.values[carbonIdx];
      const val = rawV === null || rawV === undefined || !Number.isFinite(rawV) ? null : rawV;
      const pct = val !== null && reportedTotal !== null && reportedTotal !== 0 ? (val / reportedTotal) * 100 : null;
      return {
        name: s.name,
        value: val,
        pct,
        is_missing: val === null,
        cell_ref: Array.isArray(s.cell_refs) ? s.cell_refs[carbonIdx] || "" : "",
        negative_label: val !== null && val < 0 ? describeNegativeContribution(s.name) : "",
      };
    })
    .sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0));

  const validContrib = contribRows.filter((r) => r.value !== null);
  const missingContribCount = contribRows.length - validContrib.length;
  const sumItems = validContrib.reduce((acc, r) => acc + r.value, 0);
  const posSum = validContrib.filter((r) => r.value > 0).reduce((acc, r) => acc + r.value, 0);
  const negSum = validContrib.filter((r) => r.value < 0).reduce((acc, r) => acc + r.value, 0);
  const residual = reportedTotal !== null ? reportedTotal - sumItems : null;
  const cr3 =
    reportedTotal !== null && reportedTotal !== 0
      ? validContrib
          .filter((r) => r.value > 0)
          .slice(0, 3)
          .reduce((acc, r) => acc + (r.value / reportedTotal) * 100, 0)
      : 0;

  const absVals = validContrib.map((r) => Math.abs(r.value));
  const meanVal = absVals.length ? absVals.reduce((a, b) => a + b, 0) / absVals.length : 0;

  // 碳排放对比数据（真实对比表 vs 单方案线性情景推演探索预览）
  let comparisonItems = [];
  let comparisonMode = "exploratory_linear_projection";
  if (comparison && Array.isArray(comparison.series) && comparison.series.length >= 2) {
    comparisonMode = "multi_scenario_real";
    const cCompIdx = findCarbonCategoryIndex(comparison, -1);
    const baseVal = comparison.series[0].values[cCompIdx];
    comparisonItems = comparison.series.map((s) => {
      const v = s.values[cCompIdx];
      const hasVal = v !== null && v !== undefined && Number.isFinite(v);
      const hasBase = baseVal !== null && baseVal !== undefined && Number.isFinite(baseVal);
      const redPct = hasVal && hasBase && baseVal > 0 ? ((baseVal - v) / Math.abs(baseVal)) * 100 : null;
      return { scenario: s.name, value: hasVal ? v : null, reduction_pct: redPct };
    });
  } else {
    const baseForProj = reportedTotal ?? sumItems;
    comparisonItems = [{ scenario: "当前基准方案 (Baseline)", value: reportedTotal, reduction_pct: reportedTotal !== null ? 0 : null }];
    const topPos = validContrib.filter((r) => r.value > 0).slice(0, 3);
    for (const tp of topPos) {
      const newVal = baseForProj - tp.value * 0.2;
      const redPct = baseForProj > 0 ? ((baseForProj - newVal) / Math.abs(baseForProj)) * 100 : null;
      comparisonItems.push({
        scenario: `${shortLabel(tp.name, 18)} -20% (线性推演)`,
        value: newVal,
        reduction_pct: redPct,
      });
    }
    if (topPos.length >= 2) {
      const combinedDelta = topPos.reduce((a, x) => a + x.value * 0.2, 0);
      const newVal = baseForProj - combinedDelta;
      const redPct = baseForProj > 0 ? ((baseForProj - newVal) / Math.abs(baseForProj)) * 100 : null;
      comparisonItems.push({
        scenario: "综合热点协同降耗 -20% (线性推演)",
        value: newVal,
        reduction_pct: redPct,
      });
    }
  }

  // Top-5 过程单因素敏感性（区分真实 SimaPro 重算 vs 线性探索预览）
  const sensitivityMode = parsedResults.recalculated_sensitivity
    ? "simapro_recalculated"
    : "exploratory_linear_perturbation";
  const baseTotal = reportedTotal ?? 0;
  const sensitivityRows = validContrib.slice(0, 5).map((r) => {
    const base = baseTotal !== 0 ? Math.abs(baseTotal) : 1;
    const delta20 = r.value * 0.2;
    const delta10 = r.value * 0.1;
    return {
      factor: r.name,
      base_contrib: r.value,
      minus20_total: baseTotal - delta20,
      plus20_total: baseTotal + delta20,
      minus20_pct: (-delta20 / base) * 100,
      plus20_pct: (delta20 / base) * 100,
      minus10_pct: (-delta10 / base) * 100,
      plus10_pct: (delta10 / base) * 100,
    };
  });

  // 资源节约与负贡献汇总
  const resIndices = findResourceCategoryIndices(primary);
  const resourceRows = resIndices.map((idx) => {
    const cat = primary.categories[idx];
    const unit = primary.units[idx] || "-";
    const net = primary.totals[idx] ?? null;
    let grossLoad = 0;
    let avoidedCredit = 0;
    for (const s of primary.series || []) {
      const v = s.values[idx];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (v >= 0) grossLoad += v;
      else avoidedCredit += Math.abs(v);
    }
    const savingPct = grossLoad > 0 ? (avoidedCredit / grossLoad) * 100 : 0;
    return { category: cat, unit, gross_load: grossLoad, avoided_saving: avoidedCredit, net_total: net, saving_pct: savingPct };
  });

  // 雷达图数据（取前 7 个影响类别，单类别内相对最大值归一化到 0..100%）
  const radarCats = (primary.categories || []).slice(0, 7);
  const radarSeries = (primary.series || []).slice(0, 4).map((s) => ({
    name: s.name,
    raw_values: radarCats.map((_, idx) => (s.values[idx] === undefined ? null : s.values[idx])),
    rel_pcts: radarCats.map((_, idx) => {
      const v = s.values[idx];
      if (v === null || v === undefined || !Number.isFinite(v)) return 0;
      const maxAbs = Math.max(
        1e-12,
        ...(primary.series || []).map((x) => {
          const xv = x.values[idx];
          return xv !== null && xv !== undefined && Number.isFinite(xv) ? Math.abs(xv) : 0;
        })
      );
      return (Math.max(0, v) / maxAbs) * 100;
    }),
  }));

  const hasPartialDecomposition =
    missingContribCount > 0 || (residual !== null && Math.abs(residual) > 1e-6 * Math.max(1, Math.abs(reportedTotal || 0)));

  const statsSummary = {
    category_count: primary.categories.length,
    process_count: (primary.series || []).length,
    carbon_category: carbonCatName,
    carbon_unit: carbonUnit,
    carbon_net_total: reportedTotal,
    carbon_listed_sum: sumItems,
    carbon_positive_sum: posSum,
    carbon_negative_credit: negSum,
    carbon_residual: residual,
    missing_contrib_count: missingContribCount,
    has_partial_decomposition: hasPartialDecomposition,
    top1_hotspot: validContrib[0]?.name || "-",
    top1_pct: validContrib[0]?.pct ?? 0,
    cr3_concentration_pct: cr3,
    abs_mean: meanVal,
    abs_median: median(absVals),
    max_single_reduction_pct:
      sensitivityRows.length > 0
        ? Math.max(...sensitivityRows.map((s) => Math.abs(s.minus20_pct)))
        : 0,
    comparison_mode: comparisonMode,
    sensitivity_mode: sensitivityMode,
    data_provenance: parsedResults.is_demo ? "demo_illustrative" : parsedResults.data_provenance || "simapro_export",
  };

  const csvEsc = (v) => {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csvNum = (v, digits = null) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return "";
    return digits !== null ? v.toFixed(digits) : String(v);
  };
  const csvLines = [
    "# Section 1: Carbon Contribution (Fig. 1)",
    "Process,Value,Unit,Share_Pct,Cell_Ref",
    ...contribRows.map((r) =>
      [csvEsc(r.name), csvNum(r.value), csvEsc(carbonUnit), csvNum(r.pct, 2), csvEsc(r.cell_ref)].join(",")
    ),
    "",
    `# Section 2: Carbon Comparison & Reduction Rate (Fig. 2 | mode=${comparisonMode})`,
    "Scenario,Value,Unit,Reduction_Rate_Pct",
    ...comparisonItems.map((c) =>
      [csvEsc(c.scenario), csvNum(c.value, 4), csvEsc(carbonUnit), csvNum(c.reduction_pct, 2)].join(",")
    ),
    "",
    `# Section 3: One-at-a-Time Sensitivity Analysis (Fig. 3 | mode=${sensitivityMode})`,
    "Factor,Base_Contrib,Minus20_Total,Plus20_Total,Minus20_Change_Pct,Plus20_Change_Pct",
    ...sensitivityRows.map((s) =>
      [
        csvEsc(s.factor),
        csvNum(s.base_contrib),
        csvNum(s.minus20_total, 4),
        csvNum(s.plus20_total, 4),
        csvNum(s.minus20_pct, 2),
        csvNum(s.plus20_pct, 2),
      ].join(",")
    ),
    "",
    "# Section 4: Resource Saving Summary (Fig. 4)",
    "Resource_Category,Unit,Gross_Load,Negative_Contribution_Abs,Net_Total,Saving_Rate_Pct",
    ...resourceRows.map((r) =>
      [
        csvEsc(r.category),
        csvEsc(r.unit),
        csvNum(r.gross_load),
        csvNum(r.avoided_saving),
        csvNum(r.net_total),
        csvNum(r.saving_pct, 2),
      ].join(",")
    ),
    "",
    "# Section 5: Summary Statistics",
    "Metric,Value",
    `Carbon_Net_Total (${carbonUnit}),${csvNum(reportedTotal)}`,
    `Carbon_Listed_Sum (${carbonUnit}),${csvNum(sumItems)}`,
    `Carbon_Sum_Check_Residual,${csvNum(residual)}`,
    `Missing_Cells_In_Carbon,${missingContribCount}`,
    `Top1_Hotspot,${csvEsc(statsSummary.top1_hotspot)}`,
    `Top1_Share_Pct,${statsSummary.top1_pct.toFixed(2)}`,
    `CR3_Concentration_Pct,${cr3.toFixed(2)}`,
  ];

  const plottingCsv = "\uFEFF" + csvLines.join("\r\n");
  const plottingJson = JSON.stringify(
    {
      stats_summary: statsSummary,
      carbon_contributions: contribRows,
      carbon_comparison: comparisonItems,
      sensitivity_analysis: sensitivityRows,
      resource_savings: resourceRows,
      radar_profile: { categories: radarCats, series: radarSeries },
    },
    null,
    2
  );

  return {
    carbonCatName,
    carbonUnit,
    reportedTotal,
    contribRows,
    comparisonMode,
    sensitivityMode,
    comparisonItems,
    sensitivityRows,
    resourceRows,
    radarCats,
    radarSeries,
    statsSummary,
    plottingCsv,
    plottingJson,
  };
}

/**
 * Fig. 1: 碳排放过程贡献排序图
 */
export function buildCarbonContributionSvg(bundle, opts = {}) {
  const theme = THEMES[opts.theme] || THEMES.npg;
  const isDemo = Boolean(opts.isDemo);
  const rows = bundle.contribRows.slice(0, 10);
  const W = 900;
  const H = Math.max(360, 120 + rows.length * 32);
  const padL = 250;
  const padR = 145;
  const padT = 62;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const validVals = rows.filter((r) => r.value !== null).map((r) => r.value);
  const minVal = Math.min(0, ...validVals);
  const maxVal = Math.max(0, ...validVals);
  const span = maxVal - minVal || 1;
  const xToPx = (v) => padL + ((v - minVal) / span) * plotW;
  const zeroX = xToPx(0);
  const rowStep = plotH / Math.max(1, rows.length);
  const barH = Math.min(20, rowStep * 0.65);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;
  svg += `<text x="24" y="28" font-size="14.5" font-weight="bold" fill="#0F172A">Fig. 1 Carbon Footprint / Hotspot Contribution: ${escXml(
    shortLabel(bundle.carbonCatName, 40)
  )}</text>`;
  svg += `<text x="24" y="45" font-size="11" fill="#475569">Net Total: ${fmtNum(bundle.reportedTotal)} ${escXml(
    bundle.carbonUnit
  )}${bundle.statsSummary?.has_partial_decomposition ? ` | Listed Sum: ${fmtNum(bundle.statsSummary.carbon_listed_sum)}` : ""}${
    isDemo ? " [教学模拟示例数据]" : ""
  }</text>`;

  for (let i = 0; i <= 4; i++) {
    const v = minVal + (span * i) / 4;
    const px = xToPx(v);
    svg += `<line x1="${px.toFixed(1)}" y1="${padT}" x2="${px.toFixed(1)}" y2="${
      padT + plotH
    }" stroke="#E5E7EB" stroke-width="0.8" stroke-dasharray="3,3"/>`;
    svg += `<text x="${px.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" font-size="10" fill="#475569">${fmtNum(
      v
    )}</text>`;
  }

  svg += `<line x1="${zeroX.toFixed(1)}" y1="${padT}" x2="${zeroX.toFixed(1)}" y2="${
    padT + plotH
  }" stroke="#0F172A" stroke-width="1.2"/>`;
  svg += `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${
    padT + plotH
  }" stroke="#0F172A" stroke-width="1.2"/>`;
  svg += `<text x="${padL + plotW / 2}" y="${H - 10}" text-anchor="middle" font-size="11" font-weight="bold" fill="#0F172A">${escXml(
    `Contribution (${bundle.carbonUnit})`
  )}</text>`;

  rows.forEach((r, idx) => {
    const cy = padT + rowStep * (idx + 0.5);
    const y = cy - barH / 2;
    svg += `<text x="${padL - 10}" y="${(cy + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#1F2937">${escXml(
      shortLabel(r.name, 34)
    )}</text>`;
    if (r.value === null) {
      svg += `<text x="${(zeroX + 8).toFixed(1)}" y="${(cy + 4).toFixed(1)}" text-anchor="start" font-size="10" fill="#B45309">缺失 (空值未填)</text>`;
      return;
    }
    const xEnd = xToPx(r.value);
    const xStart = Math.min(zeroX, xEnd);
    const w = r.value === 0 ? 1.5 : Math.max(1.5, Math.abs(xEnd - zeroX));
    const fill = r.value >= 0 ? theme.positive : theme.negative;
    svg += `<rect x="${xStart.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${barH.toFixed(
      1
    )}" fill="${fill}" rx="1"/>`;
    const labelX = r.value >= 0 ? xEnd + 6 : padL + plotW + 6;
    const pctStr = r.pct !== null ? `${r.pct.toFixed(1)}%` : "-";
    svg += `<text x="${labelX.toFixed(1)}" y="${(cy + 4).toFixed(
      1
    )}" text-anchor="start" font-size="10" fill="#0F172A">${fmtNum(r.value)} (${pctStr})</text>`;
  });
  svg += `</svg>`;
  return svg;
}

/**
 * Fig. 2: 碳排放多方案 / 优化情景对比图
 */
export function buildCarbonComparisonSvg(bundle, opts = {}) {
  const theme = THEMES[opts.theme] || THEMES.npg;
  const isDemo = Boolean(opts.isDemo);
  const items = bundle.comparisonItems || [];
  const isExploratory = bundle.comparisonMode !== "multi_scenario_real";
  const W = 900;
  const H = 430;
  const padL = 82;
  const padR = 45;
  const padT = 62;
  const padB = 100;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const validVals = items.filter((x) => x.value !== null).map((x) => x.value);
  const maxV = Math.max(1e-9, ...validVals.map((v) => Math.max(0, v))) * 1.18;
  const minV = Math.min(0, ...validVals) * 1.15;
  const span = maxV - minV || 1;
  const yToPx = (v) => padT + ((maxV - v) / span) * plotH;
  const zeroY = yToPx(0);
  const step = plotW / Math.max(1, items.length);
  const barW = Math.min(54, step * 0.56);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;
  svg += `<text x="${padL}" y="28" font-size="14.5" font-weight="bold" fill="#0F172A">Fig. 2 Carbon Footprint Scenario Comparison &amp; Reduction Potential</text>`;
  svg += `<text x="${padL}" y="45" font-size="11" fill="${isExploratory ? "#B45309" : "#475569"}">${
    !isExploratory
      ? "Multi-Scenario Comparison from SimaPro Export"
      : "[探索性线性推演预览 — 非 SimaPro 重算结果] Baseline vs -20% Linear Projection"
  }${isDemo ? " [教学模拟示例数据]" : ""}</text>`;

  for (let i = 0; i <= 4; i++) {
    const v = minV + (span * i) / 4;
    const py = yToPx(v);
    svg += `<line x1="${padL}" y1="${py.toFixed(1)}" x2="${padL + plotW}" y2="${py.toFixed(
      1
    )}" stroke="#E5E7EB" stroke-width="0.8" stroke-dasharray="3,3"/>`;
    svg += `<text x="${padL - 8}" y="${(py + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#475569">${fmtNum(
      v
    )}</text>`;
  }

  svg += `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${padL + plotW}" y2="${zeroY.toFixed(
    1
  )}" stroke="#0F172A" stroke-width="1.1"/>`;
  svg += `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#0F172A" stroke-width="1.2"/>`;
  svg += `<text x="20" y="${padT + plotH / 2}" transform="rotate(-90 20 ${
    padT + plotH / 2
  })" text-anchor="middle" font-size="11" font-weight="bold" fill="#0F172A">${escXml(bundle.carbonUnit)}</text>`;

  items.forEach((it, idx) => {
    const cx = padL + step * (idx + 0.5);
    const ly = padT + plotH + 14;
    svg += `<text x="${cx.toFixed(1)}" y="${ly}" transform="rotate(-22 ${cx.toFixed(
      1
    )} ${ly})" text-anchor="end" font-size="10.2" fill="#1F2937">${escXml(shortLabel(it.scenario, 24))}</text>`;
    if (it.value === null) {
      svg += `<text x="${cx.toFixed(1)}" y="${(zeroY - 8).toFixed(1)}" text-anchor="middle" font-size="10" fill="#B45309">缺失</text>`;
      return;
    }
    const x = cx - barW / 2;
    const yTop = yToPx(Math.max(0, it.value));
    const yBot = yToPx(Math.min(0, it.value));
    const h = Math.max(2, yBot - yTop);
    const fill = idx === 0 ? theme.accent : theme.colors[(idx + 1) % theme.colors.length];
    svg += `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(
      1
    )}" fill="${fill}" rx="2" ${isExploratory && idx > 0 ? 'fill-opacity="0.78" stroke-dasharray="3,2"' : ""}/>`;
    const redLabel = it.reduction_pct !== null && it.reduction_pct > 0 ? ` (-${it.reduction_pct.toFixed(1)}%)` : "";
    svg += `<text x="${cx.toFixed(1)}" y="${(yTop - 6).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="bold" fill="#0F172A">${fmtNum(
      it.value
    )}${redLabel}</text>`;
  });
  svg += `</svg>`;
  return svg;
}

/**
 * Fig. 3: 减排率与单因素敏感性龙卷风图 (±20% 扰动)
 */
export function buildSensitivityTornadoSvg(bundle, opts = {}) {
  const theme = THEMES[opts.theme] || THEMES.npg;
  const isDemo = Boolean(opts.isDemo);
  const rows = bundle.sensitivityRows || [];
  const isExploratory = bundle.sensitivityMode !== "simapro_recalculated";
  const W = 900;
  const H = Math.max(340, 120 + rows.length * 42);
  const padL = 250;
  const padR = 75;
  const padT = 62;
  const padB = 50;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxPct = Math.max(
    5,
    ...rows.map((r) => Math.max(Math.abs(r.minus20_pct), Math.abs(r.plus20_pct)))
  );
  const bound = Math.ceil(maxPct / 5) * 5;
  const xToPx = (pct) => padL + ((pct + bound) / (2 * bound)) * plotW;
  const zeroX = xToPx(0);
  const rowStep = plotH / Math.max(1, rows.length);
  const barH = Math.min(22, rowStep * 0.6);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;
  svg += `<text x="24" y="28" font-size="14.5" font-weight="bold" fill="#0F172A">Fig. 3 Sensitivity Analysis &amp; Carbon Reduction Rate (±20% Perturbation)</text>`;
  svg += `<text x="24" y="45" font-size="11" fill="${isExploratory ? "#B45309" : "#475569"}">${
    isExploratory
      ? "[探索性线性推演预览 — 非 SimaPro 重算结果] Relative Change in Net "
      : "Relative Change in Net "
  }${escXml(bundle.carbonCatName)} (%)${isDemo ? " [教学模拟示例数据]" : ""}</text>`;

  for (let i = -2; i <= 2; i++) {
    const p = (bound * i) / 2;
    const px = xToPx(p);
    svg += `<line x1="${px.toFixed(1)}" y1="${padT}" x2="${px.toFixed(1)}" y2="${
      padT + plotH
    }" stroke="${p === 0 ? "#0F172A" : "#E5E7EB"}" stroke-width="${p === 0 ? 1.2 : 0.8}" ${
      p === 0 ? "" : 'stroke-dasharray="3,3"'
    }/>`;
    svg += `<text x="${px.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" font-size="10" fill="#475569">${
      p > 0 ? `+${p.toFixed(0)}%` : `${p.toFixed(0)}%`
    }</text>`;
  }

  svg += `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${
    padT + plotH
  }" stroke="#0F172A" stroke-width="1.2"/>`;
  svg += `<text x="${padL + plotW / 2}" y="${H - 10}" text-anchor="middle" font-size="11" font-weight="bold" fill="#0F172A">Carbon Emission Change / Reduction Rate (%)</text>`;

  rows.forEach((r, idx) => {
    const cy = padT + rowStep * (idx + 0.5);
    const y = cy - barH / 2;
    const xLow = xToPx(Math.min(0, r.minus20_pct, r.plus20_pct));
    const xHigh = xToPx(Math.max(0, r.minus20_pct, r.plus20_pct));
    svg += `<text x="${padL - 10}" y="${(cy + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#1F2937">${escXml(
      shortLabel(r.factor, 34)
    )}</text>`;
    svg += `<rect x="${xLow.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(
      1,
      zeroX - xLow
    ).toFixed(1)}" height="${barH.toFixed(1)}" fill="${theme.accent}"/>`;
    svg += `<rect x="${zeroX.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(
      1,
      xHigh - zeroX
    ).toFixed(1)}" height="${barH.toFixed(1)}" fill="${theme.negative}"/>`;
    svg += `<text x="${(xLow - 4).toFixed(1)}" y="${(cy + 4).toFixed(
      1
    )}" text-anchor="end" font-size="9.5" fill="#0F172A">${Math.min(r.minus20_pct, r.plus20_pct).toFixed(
      1
    )}%</text>`;
    svg += `<text x="${(xHigh + 4).toFixed(1)}" y="${(cy + 4).toFixed(
      1
    )}" text-anchor="start" font-size="9.5" fill="#9A3412">+${Math.max(r.minus20_pct, r.plus20_pct).toFixed(
      1
    )}%</text>`;
  });
  svg += `</svg>`;
  return svg;
}

/**
 * Fig. 4: 资源节约与负贡献分析图
 */
export function buildResourceSavingSvg(bundle, opts = {}) {
  const theme = THEMES[opts.theme] || THEMES.npg;
  const isDemo = Boolean(opts.isDemo);
  const rows = (bundle.resourceRows || []).slice(0, 6);
  const W = 900;
  const H = 400;
  const padL = 78;
  const padR = 200;
  const padT = 62;
  const padB = 90;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const yToPx = (pct) => padT + ((100 - Math.min(100, Math.max(0, pct))) / 100) * plotH;
  const step = plotW / Math.max(1, rows.length);
  const barW = Math.min(36, step * 0.34);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;
  svg += `<text x="${padL}" y="28" font-size="14.5" font-weight="bold" fill="#0F172A">Fig. 4 Resource Consumption &amp; Negative Contribution Profile</text>`;
  svg += `<text x="${padL}" y="45" font-size="11" fill="#475569">Normalized to Gross Resource Load = 100% per Category${
    isDemo ? " [教学模拟示例数据]" : ""
  }</text>`;

  [0, 25, 50, 75, 100].forEach((t) => {
    const py = yToPx(t);
    svg += `<line x1="${padL}" y1="${py.toFixed(1)}" x2="${padL + plotW}" y2="${py.toFixed(
      1
    )}" stroke="#E5E7EB" stroke-width="0.8" stroke-dasharray="3,3"/>`;
    svg += `<text x="${padL - 8}" y="${(py + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#475569">${t}%</text>`;
  });
  svg += `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#0F172A" stroke-width="1.2"/>`;
  svg += `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${
    padT + plotH
  }" stroke="#0F172A" stroke-width="1.2"/>`;

  rows.forEach((r, idx) => {
    const cx = padL + step * (idx + 0.5);
    const netPct = r.gross_load > 0 && r.net_total !== null ? Math.max(0, (r.net_total / r.gross_load) * 100) : 100;
    const savPct = Math.min(100, Math.max(0, r.saving_pct));

    const x1 = cx - barW - 2;
    const x2 = cx + 2;
    const yNet = yToPx(netPct);
    const ySav = yToPx(savPct);
    svg += `<rect x="${x1.toFixed(1)}" y="${yNet.toFixed(1)}" width="${barW.toFixed(1)}" height="${(
      padT + plotH - yNet
    ).toFixed(1)}" fill="${theme.accent}"/>`;
    svg += `<rect x="${x2.toFixed(1)}" y="${ySav.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(
      2,
      padT + plotH - ySav
    ).toFixed(1)}" fill="${theme.negative}"/>`;
    svg += `<text x="${(x2 + barW / 2).toFixed(1)}" y="${(ySav - 5).toFixed(
      1
    )}" text-anchor="middle" font-size="9.5" font-weight="bold" fill="#9A3412">-${savPct.toFixed(1)}%</text>`;
    const ly = padT + plotH + 14;
    svg += `<text x="${cx.toFixed(1)}" y="${ly}" transform="rotate(-20 ${cx.toFixed(
      1
    )} ${ly})" text-anchor="end" font-size="10" fill="#1F2937">${escXml(shortLabel(r.category, 24))}</text>`;
  });

  const legX = padL + plotW + 18;
  svg += `<rect x="${legX}" y="${padT + 20}" width="12" height="12" fill="${theme.accent}"/><text x="${
    legX + 18
  }" y="${padT + 30}" font-size="10.5" fill="#1F2937">Net Load (%)</text>`;
  svg += `<rect x="${legX}" y="${padT + 46}" width="12" height="12" fill="${theme.negative}"/><text x="${
    legX + 18
  }" y="${padT + 56}" font-size="10.5" fill="#1F2937">Negative / Offset (%)</text>`;
  svg += `</svg>`;
  return svg;
}

/**
 * Fig. 5: 多维环境影响雷达图
 */
export function buildImpactRadarSvg(bundle, opts = {}) {
  const theme = THEMES[opts.theme] || THEMES.npg;
  const isDemo = Boolean(opts.isDemo);
  const cats = bundle.radarCats || [];
  const series = bundle.radarSeries || [];
  const W = 900;
  const H = 460;
  const cx = 310;
  const cy = 245;
  const R = 148;
  const n = Math.max(3, cats.length);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;
  svg += `<text x="24" y="28" font-size="14.5" font-weight="bold" fill="#0F172A">Fig. 5 Multi-Category Environmental Impact Radar Profile</text>`;
  svg += `<text x="24" y="45" font-size="11" fill="#475569">Within-category relative scale (0–100%); categories are not summed across dimensions${
    isDemo ? " [教学模拟示例数据]" : ""
  }</text>`;

  [0.25, 0.5, 0.75, 1.0].forEach((ratio) => {
    const pts = [];
    for (let i = 0; i < n; i++) {
      const ang = -Math.PI / 2 + (2 * Math.PI * i) / n;
      pts.push(`${(cx + R * ratio * Math.cos(ang)).toFixed(1)},${(cy + R * ratio * Math.sin(ang)).toFixed(1)}`);
    }
    svg += `<polygon points="${pts.join(" ")}" fill="none" stroke="#D1D5DB" stroke-width="0.9"/>`;
  });

  cats.forEach((cat, i) => {
    const ang = -Math.PI / 2 + (2 * Math.PI * i) / n;
    const x2 = cx + R * Math.cos(ang);
    const y2 = cy + R * Math.sin(ang);
    svg += `<line x1="${cx}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(
      1
    )}" stroke="#E5E7EB" stroke-width="0.9"/>`;
    const lx = cx + (R + 22) * Math.cos(ang);
    const ly = cy + (R + 18) * Math.sin(ang);
    const anchor = Math.cos(ang) > 0.2 ? "start" : Math.cos(ang) < -0.2 ? "end" : "middle";
    svg += `<text x="${lx.toFixed(1)}" y="${(ly + 3).toFixed(
      1
    )}" text-anchor="${anchor}" font-size="10" fill="#1F2937">${escXml(shortLabel(cat, 22))}</text>`;
  });

  series.forEach((s, sIdx) => {
    const col = theme.colors[sIdx % theme.colors.length];
    const pts = cats.map((_, i) => {
      const ratio = Math.min(1, Math.max(0, (s.rel_pcts[i] || 0) / 100));
      const ang = -Math.PI / 2 + (2 * Math.PI * i) / n;
      return `${(cx + R * ratio * Math.cos(ang)).toFixed(1)},${(cy + R * ratio * Math.sin(ang)).toFixed(1)}`;
    });
    svg += `<polygon points="${pts.join(" ")}" fill="${col}" fill-opacity="0.14" stroke="${col}" stroke-width="2"/>`;
  });

  const legX = 590;
  svg += `<text x="${legX}" y="95" font-size="11.5" font-weight="bold" fill="#0F172A">Processes / Stages</text>`;
  series.forEach((s, idx) => {
    const ly = 120 + idx * 28;
    const col = theme.colors[idx % theme.colors.length];
    svg += `<rect x="${legX}" y="${ly - 10}" width="14" height="14" rx="2" fill="${col}"/>`;
    svg += `<text x="${legX + 20}" y="${ly + 1}" font-size="10.5" fill="#1F2937">${escXml(
      shortLabel(s.name, 30)
    )}</text>`;
  });

  svg += `</svg>`;
  return svg;
}

export function generateAllFigures(parsedResults, opts = {}) {
  const themeKey = THEMES[opts.theme] ? opts.theme : "npg";
  const isDemo = Boolean(parsedResults.is_demo);
  const bundle = opts.plottingBundle || buildPlottingAndStatsBundle(parsedResults, null, opts);
  const isRealComparison = bundle.comparisonMode === "multi_scenario_real";
  const isRealSensitivity = bundle.sensitivityMode === "simapro_recalculated";

  return [
    {
      id: "fig1",
      file_name: "fig1_carbon_contribution.svg",
      title: "Fig. 1 碳排放过程贡献排序图",
      caption: `图 1 ${bundle.carbonCatName} (${bundle.carbonUnit}) 各过程绝对贡献及占比排序（${
        isDemo ? "教学模拟示例数据" : "SimaPro 计算结果"
      }）。`,
      evidence_tier: isDemo ? "demo_illustrative" : "simapro_primary",
      publication_ready: !isDemo,
      is_exploratory_preview: false,
      chart_type: "contribution_bar",
      width_preset: "double_column_180mm",
      origin_page_name: "Fig1_Contrib",
      origin_sheet_name: "Contrib",
      svg: buildCarbonContributionSvg(bundle, { theme: themeKey, isDemo }),
    },
    {
      id: "fig2",
      file_name: "fig2_carbon_comparison.svg",
      title: isRealComparison ? "Fig. 2 碳排放多方案对比图" : "Fig. 2 碳排放情景推演（探索性预览）",
      caption: `图 2 碳排放方案对比及减排潜力（${
        isRealComparison ? "多方案 SimaPro 计算对比" : "单基准线性 -20% 探索性推演预览，非 SimaPro 重算结果"
      }）。`,
      evidence_tier: isRealComparison
        ? isDemo
          ? "demo_illustrative"
          : "simapro_recalculated_comparison"
        : "exploratory_linear_projection",
      publication_ready: isRealComparison && !isDemo,
      is_exploratory_preview: !isRealComparison,
      chart_type: "scenario_comparison",
      width_preset: "double_column_180mm",
      origin_page_name: "Fig2_Compare",
      origin_sheet_name: "Comparison",
      svg: buildCarbonComparisonSvg(bundle, { theme: themeKey, isDemo }),
    },
    {
      id: "fig3",
      file_name: "fig3_reduction_sensitivity.svg",
      title: isRealSensitivity ? "Fig. 3 减排率与单因素敏感性龙卷风图" : "Fig. 3 敏感性线性扰动（探索性预览）",
      caption: isRealSensitivity
        ? "图 3 Top-5 关键过程 ±20% SimaPro 重算敏感性分析。"
        : "图 3 Top-5 关键过程 ±20% 线性扰动探索性预览（非 SimaPro 模型重算结果）。",
      evidence_tier: isRealSensitivity
        ? isDemo
          ? "demo_illustrative"
          : "simapro_recalculated_sensitivity"
        : "exploratory_linear_perturbation",
      publication_ready: isRealSensitivity && !isDemo,
      is_exploratory_preview: !isRealSensitivity,
      chart_type: "sensitivity_tornado",
      width_preset: "double_column_180mm",
      origin_page_name: "Fig3_Sensitivity",
      origin_sheet_name: "Sensitivity",
      svg: buildSensitivityTornadoSvg(bundle, { theme: themeKey, isDemo }),
    },
    {
      id: "fig4",
      file_name: "fig4_resource_saving.svg",
      title: "Fig. 4 资源节约与负贡献分析图",
      caption: "图 4 化石能源、矿产资源与水耗等指标的净负荷及负贡献抵扣比例 (%)。",
      evidence_tier: isDemo ? "demo_illustrative" : "simapro_primary",
      publication_ready: !isDemo,
      is_exploratory_preview: false,
      chart_type: "resource_saving",
      width_preset: "single_column_90mm",
      origin_page_name: "Fig4_Resource",
      origin_sheet_name: "Resource",
      svg: buildResourceSavingSvg(bundle, { theme: themeKey, isDemo }),
    },
    {
      id: "fig5",
      file_name: "fig5_impact_radar.svg",
      title: "Fig. 5 多维环境影响雷达图",
      caption: "图 5 核心环境影响类别的过程剖面雷达图（按单类别内相对标度 0–100%，不跨类别相加）。",
      evidence_tier: isDemo ? "demo_illustrative" : "simapro_primary",
      publication_ready: !isDemo,
      is_exploratory_preview: false,
      chart_type: "impact_radar",
      width_preset: "single_column_90mm",
      origin_page_name: "Fig5_Radar",
      origin_sheet_name: "Radar",
      svg: buildImpactRadarSvg(bundle, { theme: themeKey, isDemo }),
    },
  ];
}

export function buildSingleSampleOriginSnapshot(parsedResults, bundle, figures, meta = {}) {
  const formalFigures = figures.filter((f) => !f.is_exploratory_preview);
  return {
    source_entry: "single_sample",
    data_provenance: parsedResults?.is_demo ? "demo_illustrative" : "simapro_export",
    is_demo: Boolean(parsedResults?.is_demo),
    title: meta.title || "SimaPro LCA 单样品科研分析图表",
    functional_unit: meta.functional_unit || parsedResults?.functional_unit || "",
    system_boundary: meta.system_boundary || parsedResults?.system_boundary || "",
    method_name: meta.method_name || parsedResults?.method_name || "",
    primary_indicator: bundle.carbonCatName,
    primary_unit: bundle.carbonUnit,
    has_exploratory_excluded: formalFigures.length < figures.length,
    summary_rows: bundle.contribRows.map((r) => ({
      Sample: r.name,
      Value: r.value,
      Unit: bundle.carbonUnit,
      Share_Pct: r.pct,
      Cell_Ref: r.cell_ref,
    })),
    worksheets: [
      {
        name: "Contrib",
        long_name: "Carbon Contribution",
        columns: [
          { name: "A", long_name: "Process / Stage", units: "", type: "X", values: bundle.contribRows.map((r) => r.name) },
          { name: "B", long_name: bundle.carbonCatName, units: bundle.carbonUnit, type: "Y", values: bundle.contribRows.map((r) => r.value) },
          { name: "C", long_name: "Share", units: "%", type: "Y", values: bundle.contribRows.map((r) => r.pct) },
        ],
      },
      {
        name: "Resource",
        long_name: "Resource Profile",
        columns: [
          { name: "A", long_name: "Category", units: "", type: "X", values: bundle.resourceRows.map((r) => r.category) },
          { name: "B", long_name: "Gross Load", units: "", type: "Y", values: bundle.resourceRows.map((r) => r.gross_load) },
          { name: "C", long_name: "Net Total", units: "", type: "Y", values: bundle.resourceRows.map((r) => r.net_total) },
          { name: "D", long_name: "Saving Rate", units: "%", type: "Y", values: bundle.resourceRows.map((r) => r.saving_pct) },
        ],
      },
    ],
    graphs: formalFigures.map((f) => ({
      page_name: f.origin_page_name,
      sheet_name: f.origin_sheet_name,
      title: f.title,
      caption: f.caption,
      chart_type: f.chart_type,
      x_col: "A",
      y_cols: f.id === "fig4" ? ["B", "C"] : ["B"],
    })),
  };
}

export function generateMatplotlibScript(parsedResults, meta = {}, opts = {}) {
  const bundle = opts.plottingBundle || buildPlottingAndStatsBundle(parsedResults, null, opts);
  const theme = THEMES[opts.theme] || THEMES.npg;
  const pyData = {
    title: meta.title || "SimaPro LCA Publication Figures",
    carbon_unit: bundle.carbonUnit,
    contrib: bundle.contribRows.filter((r) => r.value !== null).slice(0, 8),
    comparison: bundle.comparisonItems.filter((c) => c.value !== null),
    sensitivity: bundle.sensitivityRows,
    resources: bundle.resourceRows.slice(0, 6),
    radar_cats: bundle.radarCats,
    radar_series: bundle.radarSeries,
    colors: theme.colors,
  };

  return `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SimaPro LCA Agent 自动生成的 SCI 论文级 5 图出图源码 (300 DPI PNG / SVG)
依赖: pip install matplotlib numpy
"""
import json
import numpy as np
import matplotlib.pyplot as plt

plt.rcParams["font.sans-serif"] = ["Arial", "Microsoft YaHei", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False

DATA = json.loads(r'''${JSON.stringify(pyData)}''')

def plot_all_five_figures():
    colors = DATA["colors"]
    fig, ax = plt.subplots(figsize=(8.5, 4.5), dpi=300)
    names = [r["name"][:32] for r in DATA["contrib"]]
    vals = [r["value"] for r in DATA["contrib"]]
    bar_cols = [colors[0] if v >= 0 else "#C77B57" for v in vals]
    ax.barh(names[::-1], vals[::-1], color=bar_cols[::-1])
    ax.axvline(0, color="#111827", linewidth=1)
    ax.set_xlabel(f"Contribution ({DATA['carbon_unit']})")
    ax.set_title("Fig. 1 Carbon Emission Contribution")
    plt.tight_layout()
    plt.savefig("fig1_carbon_contribution.png", dpi=300)
    plt.close()

    fig, ax = plt.subplots(figsize=(8.5, 4.5), dpi=300)
    scens = [c["scenario"][:22] for c in DATA["comparison"]]
    svals = [c["value"] for c in DATA["comparison"]]
    ax.bar(scens, svals, color=colors[:len(scens)])
    ax.set_ylabel(DATA["carbon_unit"])
    ax.set_title("Fig. 2 Carbon Footprint Comparison")
    plt.xticks(rotation=20, ha="right")
    plt.tight_layout()
    plt.savefig("fig2_carbon_comparison.png", dpi=300)
    plt.close()

    fig, ax = plt.subplots(figsize=(8.5, 4.2), dpi=300)
    srows = DATA["sensitivity"]
    snames = [r["factor"][:30] for r in srows][::-1]
    m20 = [r["minus20_pct"] for r in srows][::-1]
    p20 = [r["plus20_pct"] for r in srows][::-1]
    ax.barh(snames, m20, color=colors[2], label="-20%")
    ax.barh(snames, p20, color="#C77B57", label="+20%")
    ax.axvline(0, color="#111827", linewidth=1)
    ax.set_xlabel("Relative Change (%)")
    ax.set_title("Fig. 3 Sensitivity Analysis (±20%)")
    ax.legend()
    plt.tight_layout()
    plt.savefig("fig3_sensitivity_tornado.png", dpi=300)
    plt.close()

    fig, ax = plt.subplots(figsize=(8.5, 4.2), dpi=300)
    rcats = [r["category"][:22] for r in DATA["resources"]]
    rsav = [r["saving_pct"] for r in DATA["resources"]]
    ax.bar(rcats, rsav, color="#C77B57")
    ax.set_ylabel("Negative / Saving Rate (%)")
    ax.set_title("Fig. 4 Resource Saving Profile")
    plt.xticks(rotation=20, ha="right")
    plt.tight_layout()
    plt.savefig("fig4_resource_saving.png", dpi=300)
    plt.close()

    cats = DATA["radar_cats"]
    if len(cats) >= 3:
        angles = np.linspace(0, 2 * np.pi, len(cats), endpoint=False).tolist()
        angles += angles[:1]
        fig, ax = plt.subplots(figsize=(6.8, 6.2), subplot_kw=dict(polar=True), dpi=300)
        for idx, s in enumerate(DATA["radar_series"]):
            vals_r = s["rel_pcts"] + s["rel_pcts"][:1]
            ax.plot(angles, vals_r, linewidth=1.8, label=s["name"][:24], color=colors[idx % len(colors)])
            ax.fill(angles, vals_r, alpha=0.12, color=colors[idx % len(colors)])
        ax.set_xticks(angles[:-1])
        ax.set_xticklabels([c[:18] for c in cats], fontsize=8)
        ax.set_title("Fig. 5 Multi-Category Impact Radar", pad=16)
        ax.legend(bbox_to_anchor=(1.25, 1.05), fontsize=8)
        plt.tight_layout()
        plt.savefig("fig5_impact_radar.png", dpi=300)
        plt.close()
    print("Generated all 5 publication figures (300 DPI PNG).")

if __name__ == "__main__":
    plot_all_five_figures()
`;
}
