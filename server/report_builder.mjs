/**
 * ISO 14040 / 14044 科研论文级 6 章 LCA 分析报告与 PDF 导出引擎（零第三方依赖）
 * 覆盖：研究范围与台账审计 -> 完整清单 -> 碳排放计算与对比 -> 全环境影响类别 -> 敏感性与资源节约 -> 统计汇总与结果分析
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { buildReportDocxBuffer } from "./docx_builder.mjs";
import {
  buildPlottingAndStatsBundle,
  buildSingleSampleOriginSnapshot,
  generateAllFigures,
  generateMatplotlibScript,
} from "./svg_charts.mjs";

function fmtVal(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "缺失";
  const abs = Math.abs(n);
  if (abs === 0) return "0";
  if (abs >= 1000 || abs < 0.001) return n.toExponential(3);
  return Number(n.toPrecision(4)).toString();
}

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildLciSummaryTable(lciData, tableNo) {
  if (!lciData || !Array.isArray(lciData.processes) || lciData.processes.length === 0) {
    return null;
  }
  const rows = [];
  for (const p of lciData.processes) {
    const pLabel = p.zh_name || p.simapro_name || "过程";
    for (const out of p.products || p.waste_treatment || []) {
      rows.push([pLabel, "产出/基准", out.simapro_name || "-", String(out.amount ?? "-"), out.unit || "-", "参考流"]);
    }
    for (const sec of [
      { key: "materials_fuels", label: "物料/药剂/运输" },
      { key: "electricity_heat", label: "电力/热力" },
      { key: "waste_to_treatment", label: "废物处置" },
      { key: "emissions_air", label: "废气直排" },
      { key: "emissions_water", label: "废水直排" },
    ]) {
      for (const it of p[sec.key] || []) {
        rows.push([
          pLabel,
          sec.label,
          it.zh_name || it.simapro_name || "-",
          String(it.amount ?? "-"),
          it.unit || "-",
          it.data_source || "未标注",
        ]);
      }
    }
  }
  if (rows.length === 0) return null;
  return {
    caption: `表 ${tableNo} 完整生命周期清单（LCI）输入输出汇总表`,
    headers: ["所属过程", "清单类别", "名称", "数量", "单位", "数据来源"],
    rows: rows.slice(0, 60),
  };
}

function buildLciaMatrixTable(table, tableNo, caption) {
  if (!table || !Array.isArray(table.categories) || table.categories.length === 0) return null;
  const maxCols = Math.min(4, (table.series || []).length);
  const shownSeries = (table.series || []).slice(0, maxCols);
  const headers = ["评价类别", "单位", "系统净总计", ...shownSeries.map((s) => s.name)];
  const rows = table.categories.map((cat, idx) => [
    cat,
    (table.units && table.units[idx]) || "-",
    fmtVal(table.totals[idx] || 0),
    ...shownSeries.map((s) => fmtVal(s.values[idx] || 0)),
  ]);
  return {
    caption: `表 ${tableNo} ${caption}`,
    headers,
    rows,
  };
}

export function evaluateReportEvidence({
  parsedResults,
  meta = {},
  lciData = null,
  ledgerAudit = null,
}) {
  const isDemo = Boolean(parsedResults?.is_demo);
  if (isDemo) {
    return {
      report_status: "demo_preview",
      can_publish_formal_figures: false,
      missing_evidence: [],
      draft_notice: "当前为内置教学模拟示例数据，仅用于排版与图型预览，严禁作为论文实测结论。",
    };
  }

  const missing = [];
  const methodVal = String(meta.method_name || parsedResults?.method_name || "").trim();
  if (!methodVal || /^SimaPro LCIA Method（请补充/.test(methodVal)) {
    missing.push({
      field: "method_name",
      label: "LCIA 评价方法与版本",
      action: "请填写完整方法名称、版本与视角（如 ReCiPe 2016 Midpoint (H) V1.03）",
    });
  }
  const fuVal = String(meta.functional_unit || parsedResults?.functional_unit || lciData?.functional_unit || "").trim();
  if (!fuVal || /^待补充/.test(fuVal)) {
    missing.push({
      field: "functional_unit",
      label: "功能单位与参考流",
      action: "请明确功能单位与参考流（如 1 kg 产品 或 1 m2 地砖）",
    });
  }
  const boundaryVal = String(meta.system_boundary || parsedResults?.system_boundary || lciData?.system_boundary || "").trim();
  if (!boundaryVal || /^待补充/.test(boundaryVal)) {
    missing.push({
      field: "system_boundary",
      label: "系统边界",
      action: "请明确摇篮到大门 / 摇篮到坟墓边界与截断规则",
    });
  }

  if (!ledgerAudit || !ledgerAudit.has_ledger) {
    missing.push({
      field: "research_ledger",
      label: "研究台账核对记录",
      action: "当前研究台账为空，尚未完成物料/单位/排除项核对；请先在对话或台账中登记并确认关键流",
    });
  } else {
    if (ledgerAudit.conflicts?.length > 0) {
      missing.push({
        field: "ledger_conflicts",
        label: "台账数量/单位/流向冲突",
        action: `请先解决 ${ledgerAudit.conflicts.length} 处冲突：${ledgerAudit.conflicts.map((c) => c.item_name).join("、")}`,
      });
    }
    if (ledgerAudit.omitted_items?.length > 0) {
      missing.push({
        field: "ledger_omitted",
        label: "台账遗漏项",
        action: `以下台账项尚未进入 LCI 清单：${ledgerAudit.omitted_items.map((x) => x.item_name).join("、")}`,
      });
    }
    if (ledgerAudit.pending_items?.length > 0) {
      missing.push({
        field: "ledger_pending",
        label: "待确认/缺排除理由项",
        action: `请补齐或确认：${ledgerAudit.pending_items.map((x) => x.item_name).join("、")}`,
      });
    }
  }

  const missingCellCount = parsedResults?.primary?.completeness?.missing_count || 0;
  if (missingCellCount > 0) {
    missing.push({
      field: "missing_result_cells",
      label: `结果表存在 ${missingCellCount} 个空值单元格`,
      action: "空值已保留为缺失(null)而非归零，请核对 SimaPro 导出原表是否完整",
    });
  }

  const isDraft = missing.length > 0;
  return {
    report_status: isDraft ? "draft_incomplete_evidence" : "publication_candidate",
    can_publish_formal_figures: !isDraft,
    missing_evidence: missing,
    draft_notice: isDraft
      ? `【草稿状态 — 关键证据缺失 (${missing.length} 项)】当前需补充：${missing
          .map((m) => `${m.label}（${m.action}）`)
          .join("；")}。补齐前暂不开放正式论文结论发布。`
      : "",
  };
}

export function buildReportBundle({
  parsedResults,
  lciData = null,
  meta = {},
  theme = "npg",
  categoryIndex = -1,
  aiNarrative = "",
  ledgerAudit = null,
  originExportRef = null,
}) {
  const isDemo = Boolean(parsedResults?.is_demo);
  const primary = parsedResults.primary;
  const secondary = parsedResults.secondary || null;

  const title =
    String(meta.title || "").trim() ||
    (lciData?.project ? `${lciData.project} — 生命周期评价（LCA）科研分析报告` : "生命周期评价（LCA）科研分析报告");
  const functionalUnit =
    String(meta.functional_unit || "").trim() ||
    parsedResults.functional_unit ||
    lciData?.functional_unit ||
    "待补充（请填写明确的功能单位与参考流）";
  const systemBoundary =
    String(meta.system_boundary || "").trim() ||
    parsedResults.system_boundary ||
    lciData?.system_boundary ||
    "待补充（请明确摇篮到大门 / 摇篮到坟墓边界与截断规则）";
  const methodName =
    String(meta.method_name || "").trim() ||
    parsedResults.method_name ||
    "SimaPro LCIA Method（请补充完整方法名称、版本与视角）";

  const evidenceEval = evaluateReportEvidence({ parsedResults, meta, lciData, ledgerAudit });
  const plottingBundle = buildPlottingAndStatsBundle(parsedResults, lciData, { categoryIndex });
  const figures = generateAllFigures(parsedResults, { theme, categoryIndex, plottingBundle });
  const formalFigures = figures.filter((f) => !f.is_exploratory_preview);
  const exploratoryFigures = figures.filter((f) => f.is_exploratory_preview);
  const unifiedChartSnapshot = buildSingleSampleOriginSnapshot(parsedResults, plottingBundle, figures, {
    title,
    functional_unit: functionalUnit,
    system_boundary: systemBoundary,
    method_name: methodName,
  });
  const pyScript = generateMatplotlibScript(parsedResults, { title }, { theme, plottingBundle });

  let releaseBanner = evidenceEval.draft_notice || "";
  if (!isDemo && !releaseBanner && ledgerAudit && (ledgerAudit.omitted_items?.length > 0 || ledgerAudit.pending_items?.length > 0)) {
    const parts = [];
    if (ledgerAudit.omitted_items?.length > 0) {
      parts.push(`未写入清单项：${ledgerAudit.omitted_items.map((x) => x.item_name).join("、")}`);
    }
    if (ledgerAudit.pending_items?.length > 0) {
      parts.push(`待确认口径项：${ledgerAudit.pending_items.map((x) => x.item_name).join("、")}`);
    }
    releaseBanner = `【条件化演练报告 — 含未核实或遗漏项】${parts.join("；")}。以下数值仅限当前已录入模型范围，补齐数据并复核前不可直接作为完整实测结论发布。`;
  }

  let tableNo = 1;
  const sections = [];

  // 1. 研究目标、范围与数据台账审计
  const scopeParas = [
    `本研究围绕“${title}”开展生命周期评价（依据 ISO 14040 / ISO 14044 框架）。研究确定的功能单位为：${functionalUnit}；系统边界设定为：${systemBoundary}；评价方法：${methodName}。`,
  ];
  if (releaseBanner) {
    scopeParas.push(releaseBanner);
  } else {
    scopeParas.push(
      "数据完整性说明：所有投入、产出、运输与废料去向均须保持同一批次与干/湿重口径一致；若涉及多联产品或副产品回用，应说明过程细分、系统扩展或物理/经济分配依据。"
    );
  }
  sections.push({
    heading: "1. 研究目标、范围与数据完整性审计（Goal, Scope & Integrity）",
    paragraphs: scopeParas,
  });

  // 2. 完整生命周期清单（LCI）
  const lciTable = buildLciSummaryTable(lciData, tableNo);
  if (lciTable) tableNo++;
  sections.push({
    heading: "2. 完整生命周期清单（LCI）",
    paragraphs: [
      lciTable
        ? `系统生命周期清单共汇总 ${lciTable.rows.length} 条输入输出流（见表 ${tableNo - 1}）。来源（一手/二手）与取得方式（实测/计算/估算）须分开标注，未接入实测数据前估算值不自动视作一手数据。`
        : "当前尚未同步工作台 LCI 表单明细；建议导出报告前在 Tab 2 核对原料、电耗、运输、直接排放与废料去向。",
    ],
    ...(lciTable ? { table: lciTable } : {}),
  });

  // 3. 碳排放计算、贡献核对与减排率对比
  const st = plottingBundle.statsSummary;
  const carbonTable = {
    caption: `表 ${tableNo++} ${plottingBundle.carbonCatName}（${plottingBundle.carbonUnit}）过程贡献核算与残差核对表`,
    headers: ["过程 / 阶段", `绝对贡献 (${plottingBundle.carbonUnit})`, "代码实算占比 (%)", "属性"],
    rows: [
      ...plottingBundle.contribRows.map((r) => [
        r.name,
        fmtVal(r.value),
        r.pct !== null ? `${r.pct.toFixed(2)}%` : "缺失",
        r.value === null ? "缺失（空值未填）" : r.value < 0 ? r.negative_label || "负贡献" : "正向排放负荷",
      ]),
      [
        "系统净总计 (Net Total) / 残差",
        `${fmtVal(plottingBundle.reportedTotal)} (残差 ${fmtVal(st.carbon_residual)})`,
        "100.00%",
        "总计校验",
      ],
    ],
  };
  const compTable = {
    caption: `表 ${tableNo++} 碳排放方案/优化情景对比与减排率汇总表`,
    headers: ["方案 / 优化情景", `碳排放 (${plottingBundle.carbonUnit})`, "相对基准减排率 (%)"],
    rows: plottingBundle.comparisonItems.map((c) => [
      c.scenario,
      fmtVal(c.value),
      c.reduction_pct !== null && Number.isFinite(c.reduction_pct) ? `${c.reduction_pct.toFixed(2)}%` : "仅绝对差",
    ]),
  };
  sections.push({
    heading: "3. 碳排放计算、分项贡献核对与减排率分析（Carbon Footprint）",
    paragraphs: [
      `针对核心碳排放指标“${plottingBundle.carbonCatName}”，系统净总计为 ${fmtVal(
        st.carbon_net_total
      )} ${plottingBundle.carbonUnit}（单位规范写作 ${plottingBundle.carbonUnit}，二氧化碳当量），其中正向总负荷 ${fmtVal(
        st.carbon_positive_sum
      )} ${plottingBundle.carbonUnit}，负贡献合计 ${fmtVal(
        st.carbon_negative_credit
      )} ${plottingBundle.carbonUnit}。主导热点为 ${st.top1_hotspot}（占比 ${st.top1_pct.toFixed(
        1
      )}%），前三大正向过程集中度 CR3 为 ${st.cr3_concentration_pct.toFixed(1)}%（见图 1 与表 ${
        tableNo - 2
      }）。`,
      `多方案/优化情景对比及减排率测算见图 2 与表 ${tableNo - 1}。请注意：该单指标仅反映气候变化维度，不能等同于全部环境影响总分。`,
    ],
    table: carbonTable,
  });
  sections.push({
    heading: "3.1 碳排放对比与减排潜力汇总",
    paragraphs: [
      plottingBundle.comparisonMode === "multi_scenario_real"
        ? "下表与图 2 基于上传的多方案实测对比结果计算相对基准的碳减排率 (%)。"
        : "当前上传为单方案矩阵，下表与图 2 基于各过程线性贡献给出 -20% 情景减排潜力推演（非实测竞品对比）。",
    ],
    table: compTable,
  });

  // 4. 全环境影响类别（LCIA）结果矩阵
  const primaryTableObj = buildLciaMatrixTable(
    primary,
    tableNo++,
    `全环境影响类别（${primary.result_type === "characterization" ? "特征化" : primary.title}）结果矩阵`
  );
  const secTableObj = secondary
    ? buildLciaMatrixTable(secondary, tableNo++, `辅助评价结果（${secondary.title}）汇总矩阵`)
    : null;
  sections.push({
    heading: "4. 全环境影响类别（LCIA）结果分析",
    paragraphs: [
      `系统在 ${st.category_count} 个环境影响类别的特征化结果见表 ${
        tableNo - (secTableObj ? 2 : 1)
      }，核心类别的跨过程相对剖面见图 5（多维环境影响雷达图）。不同中点类别量纲不同，严禁直接相加。`,
      ...(secTableObj
        ? [
            `辅助评价（${secondary.title}）见下表。归一化结果不可跨类别相加求科学总量；若含单分值 Pt，须依赖具体方法的归一化参照与权重，严禁直接解释为“全球人均年影响的若干倍”。`,
          ]
        : []),
    ],
    ...(primaryTableObj ? { table: primaryTableObj } : {}),
  });
  if (secTableObj) {
    sections.push({
      heading: "4.1 辅助评价（损伤 / 归一化 / 单分值）矩阵",
      paragraphs: ["仅作热点辅助参考，对外比较性声明须基于未加权中点指标并满足 ISO 14044 关键性评审。"],
      table: secTableObj,
    });
  }

  // 5. 单因素敏感性分析与资源节约评估
  const sensTable = {
    caption: `表 ${tableNo++} Top-5 关键因素单因素敏感性分析表（±10% / ±20% 扰动）`,
    headers: ["敏感性因素", `基准贡献 (${plottingBundle.carbonUnit})`, "-20% 变化率", "+20% 变化率", "-10% 变化率", "+10% 变化率"],
    rows: plottingBundle.sensitivityRows.map((r) => [
      r.factor,
      fmtVal(r.base_contrib),
      `${r.minus20_pct.toFixed(2)}%`,
      `+${r.plus20_pct.toFixed(2)}%`,
      `${r.minus10_pct.toFixed(2)}%`,
      `+${r.plus10_pct.toFixed(2)}%`,
    ]),
  };
  const resTable = {
    caption: `表 ${tableNo++} 资源消耗与回收节约评估表`,
    headers: ["资源类指标", "单位", "正向总负荷", "负贡献抵扣", "净负荷", "抵扣率 (%)"],
    rows: plottingBundle.resourceRows.map((r) => [
      r.category,
      r.unit,
      fmtVal(r.gross_load),
      fmtVal(r.avoided_saving),
      fmtVal(r.net_total),
      `${r.saving_pct.toFixed(2)}%`,
    ]),
  };
  sections.push({
    heading: "5. 敏感性分析与资源节约评估（Sensitivity & Resource Saving）",
    paragraphs: [
      `对碳排放贡献前五的过程实施 ±10% 与 ±20% 单因素扰动分析（见图 3 与表 ${
        tableNo - 2
      }），最大单因素 20% 降耗可带来 ${st.max_single_reduction_pct.toFixed(
        2
      )}% 的系统减排率。`,
      `化石能源、矿产资源与水资源等指标的负荷与回收节约情况见图 4 与表 ${tableNo - 1}。`,
    ],
    table: sensTable,
  });
  sections.push({
    heading: "5.1 资源节约明细表",
    paragraphs: ["下列指标定量反映了系统内再生料/回收信用对原生资源消耗的抵扣比例。"],
    table: resTable,
  });

  // 6. 统计汇总、综合结果分析与改进建议
  const statsTable = {
    caption: `表 ${tableNo++} 核心统计指标与模型核对汇总表`,
    headers: ["统计指标", "数值 / 内容", "说明"],
    rows: [
      ["影响类别总数 / 过程数", `${st.category_count} 类 / ${st.process_count} 项`, "SimaPro 导出矩阵规模"],
      ["碳排放净总计", `${fmtVal(st.carbon_net_total)} ${plottingBundle.carbonUnit}`, plottingBundle.carbonCatName],
      ["分项求和残差", `${fmtVal(st.carbon_residual)} ${plottingBundle.carbonUnit}`, "净总计与各过程之和差额"],
      ["主导热点 (Top-1)", `${st.top1_hotspot} (${st.top1_pct.toFixed(1)}%)`, "最大单一贡献源"],
      ["热点集中度 (CR3)", `${st.cr3_concentration_pct.toFixed(1)}%`, "前三大正向过程累计占比"],
      ["绝对贡献均值 / 中位数", `${fmtVal(st.abs_mean)} / ${fmtVal(st.abs_median)}`, plottingBundle.carbonUnit],
      ["单因素 20% 最大减排率", `${st.max_single_reduction_pct.toFixed(2)}%`, "针对 Top-1 热点降耗 20%"],
    ],
  };
  sections.push({
    heading: "6. 统计汇总、综合结果分析与改进建议",
    paragraphs: [
      aiNarrative
        ? aiNarrative
        : `综合表 ${tableNo - 1} 与图 1–5 可知，当前模型的环境负荷高度集中于少数关键过程（CR3 = ${st.cr3_concentration_pct.toFixed(
            1
          )}%），其中 ${st.top1_hotspot} 是最首要的降碳与节能抓手。建议优先从工艺能耗优化、绿电替代、高碳原料减量及再生信用提升四条路径开展工程改进，并对地区电网代理与运输距离补充情景敏感性核验。`,
      "【方法学与真实性声明】本报告全部表格、统计量与 5 张矢量图形均由代码直接解析 SimaPro 结果表确定性生成，无任何虚构数值；完整原始绘图数据已同步打包至 `plotting_and_stats_data.csv`。",
    ],
    table: statsTable,
  });

  const generatedDate = new Date().toISOString().slice(0, 10);
  const reportData = {
    title,
    functional_unit: functionalUnit,
    system_boundary: systemBoundary,
    method_name: methodName,
    generated_date: generatedDate,
    is_demo: isDemo,
    report_status: evidenceEval.report_status,
    can_publish_formal_figures: evidenceEval.can_publish_formal_figures,
    missing_evidence: evidenceEval.missing_evidence,
    release_banner: releaseBanner,
    origin_export_ref: originExportRef || null,
    stats_summary: st,
    sections,
  };

  const html = renderPrintableHtml(reportData, figures);
  return {
    ok: true,
    report_status: evidenceEval.report_status,
    can_publish_formal_figures: evidenceEval.can_publish_formal_figures,
    missing_evidence: evidenceEval.missing_evidence,
    draft_notice: releaseBanner,
    report: reportData,
    figures,
    formal_figures: formalFigures,
    exploratory_figures: exploratoryFigures,
    unified_chart_snapshot: unifiedChartSnapshot,
    stats_summary: st,
    plotting_csv: plottingBundle.plottingCsv,
    plotting_json: plottingBundle.plottingJson,
    py_script: pyScript,
    html,
  };
}

export function renderPrintableHtml(reportData, figures = []) {
  const renderTable = (tbl) => {
    if (!tbl) return "";
    return `
      <div class="table-block">
        <div class="table-caption">${escHtml(tbl.caption)}</div>
        <table class="three-line">
          <thead>
            <tr>${tbl.headers.map((h, i) => `<th class="${i > 0 ? "num" : ""}">${escHtml(h)}</th>`).join("")}</tr>
          </thead>
          <tbody>
            ${tbl.rows
              .map(
                (r) =>
                  `<tr>${r.map((c, i) => `<td class="${i > 0 ? "num" : ""}">${escHtml(c)}</td>`).join("")}</tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>`;
  };

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${escHtml(reportData.title)}</title>
<style>
  @page { size: A4; margin: 18mm 18mm 18mm 18mm; }
  body { font-family: "Times New Roman", "Microsoft YaHei", SimSun, serif; color: #111827; line-height: 1.65; max-width: 820px; margin: 0 auto; padding: 24px; background: #fff; }
  h1.doc-title { font-size: 19pt; text-align: center; margin: 0 0 8px; color: #0f172a; }
  .doc-meta { text-align: center; font-size: 9.5pt; color: #4b5563; border-bottom: 1.5px solid #111827; padding-bottom: 10px; margin-bottom: 16px; }
  .demo-banner { background: #fffbeb; border: 1px solid #f59e0b; color: #92400e; padding: 8px 12px; font-size: 9.5pt; border-radius: 4px; margin-bottom: 14px; text-align: center; font-weight: bold; }
  h2 { font-size: 12.5pt; color: #0f172a; margin: 18px 0 8px; border-left: 3px solid #0f766e; padding-left: 8px; page-break-after: avoid; }
  p { font-size: 10.5pt; margin: 6px 0 10px; text-align: justify; }
  .table-block { margin: 12px 0 16px; page-break-inside: avoid; }
  .table-caption { text-align: center; font-size: 9.8pt; font-weight: bold; margin-bottom: 6px; }
  table.three-line { width: 100%; border-collapse: collapse; font-size: 9pt; border-top: 1.5pt solid #111827; border-bottom: 1.5pt solid #111827; }
  table.three-line th { border-bottom: 0.75pt solid #111827; padding: 5px 8px; text-align: left; font-weight: bold; }
  table.three-line td { padding: 4px 8px; text-align: left; }
  table.three-line th.num, table.three-line td.num { text-align: right; }
  .fig-block { margin: 14px 0 20px; text-align: center; page-break-inside: avoid; }
  .fig-block svg { max-width: 100%; height: auto; border: 1px solid #e5e7eb; }
  .fig-caption { font-size: 9.6pt; font-weight: bold; color: #374151; margin-top: 6px; }
  @media print { body { padding: 0; max-width: none; } }
</style>
</head>
<body>
  <h1 class="doc-title">${escHtml(reportData.title)}</h1>
  <div class="doc-meta">
    功能单位：${escHtml(reportData.functional_unit)} &nbsp;|&nbsp;
    方法学：${escHtml(reportData.method_name)} &nbsp;|&nbsp;
    生成日期：${escHtml(reportData.generated_date)}
  </div>
  ${
    reportData.is_demo
      ? '<div class="demo-banner">【声明】当前报告基于内置“教学模拟示例数据”生成，仅供排版与图表样式预览。</div>'
      : reportData.release_banner
      ? `<div class="demo-banner">${escHtml(reportData.release_banner)}</div>`
      : ""
  }
  ${(reportData.sections || [])
    .map(
      (s) => `
    <section>
      <h2>${escHtml(s.heading)}</h2>
      ${(s.paragraphs || []).map((p) => `<p>${escHtml(p)}</p>`).join("")}
      ${renderTable(s.table)}
    </section>`
    )
    .join("")}
  ${
    figures.length > 0
      ? `<section>
      <h2>附图：科研论文级可视化图表（共 ${figures.length} 张）</h2>
      ${figures
        .map(
          (f) => `<div class="fig-block">${f.svg}<div class="fig-caption">${escHtml(f.caption)}</div></div>`
        )
        .join("")}
    </section>`
      : ""
  }
</body>
</html>`;
}

export async function findHeadlessBrowserExe() {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ];

  for (const p of candidates) {
    try {
      await fs.access(p);
      return p;
    } catch {
      // continue
    }
  }
  return null;
}

export async function exportReportToPdf({ htmlPath, outPdfPath }) {
  const browserExe = await findHeadlessBrowserExe();
  if (!browserExe) {
    return { ok: false, fallback_print: true, reason: "未在本机检测到 Edge 或 Chrome 浏览器，将唤起浏览器打印视图保存 PDF。" };
  }

  const fileUrl = new URL(`file:///${path.resolve(htmlPath).replace(/\\/g, "/")}`).href;
  return new Promise((resolve) => {
    const child = spawn(
      browserExe,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-pdf-header-footer",
        `--print-to-pdf=${path.resolve(outPdfPath)}`,
        fileUrl,
      ],
      { windowsHide: true }
    );

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ ok: false, fallback_print: true, reason: "PDF 后台渲染超时（30秒），将改为浏览器打印保存。" });
    }, 30000);

    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, fallback_print: true, reason: err.message });
    });

    child.on("close", async (code) => {
      clearTimeout(timer);
      try {
        const st = await fs.stat(outPdfPath);
        if (st.size > 100) {
          resolve({ ok: true, pdf_path: outPdfPath, size: st.size, browser: path.basename(browserExe) });
          return;
        }
      } catch {
        // ignore
      }
      resolve({
        ok: false,
        fallback_print: true,
        reason: stderr.slice(0, 200) || `浏览器退出码 ${code}`,
      });
    });
  });
}

export function buildDocxReportFile(reportData, figurePngs = []) {
  return buildReportDocxBuffer(reportData, figurePngs);
}
