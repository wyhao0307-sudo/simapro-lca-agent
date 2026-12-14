/**
 * 独立多样品 / 多方案 LCA 对比引擎（零第三方依赖）
 * 支持：
 * 1) 一份多方案/多列导出表（Mode A）与多份单样品导出文件（Mode B）归一化为统一样品对象；
 * 2) 比较前 8 项口径一致性核对（功能等效性、功能单位、系统边界、LCIA 方法与版本、结果层级、单位、数据库/模型、分配口径）；
 * 3) 单指标单位冲突仅拦截冲突指标，其余通过检查的指标允许继续比较；
 * 4) 保留空值(null)、真实零值(0)与负贡献；零/近零/负基准默认仅展示绝对差，不强行算误导性百分比。
 */

import crypto from "node:crypto";
import path from "node:path";
import { findCarbonCategoryIndex, parseSimaProResultsInput } from "./lca_result_parser.mjs";

function normMeta(val) {
  return String(val ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function makeSampleId(name, idx) {
  const hash = crypto.createHash("sha256").update(`${name}_${idx}_${Date.now()}`).digest("hex").slice(0, 6);
  return `smp_${idx + 1}_${hash}`;
}

function buildSampleFromParsedSingle(parsed, { sampleName = "", sourceFile = "" } = {}, idx = 0) {
  const primary = parsed.primary;
  const fallbackName = sourceFile
    ? path.basename(sourceFile, path.extname(sourceFile))
    : primary.title && primary.title !== "Sheet1"
    ? primary.title
    : `Sample_${idx + 1}`;
  const finalName = String(sampleName || fallbackName).trim();

  const processSeries = (primary.series || []).map((s) => ({
    name: s.name,
    stage: s.stage || "",
    values: [...(s.values || [])],
    cell_refs: [...(s.cell_refs || [])],
  }));

  const stageMap = {};
  for (const ps of processSeries) {
    if (ps.stage) stageMap[ps.name] = ps.stage;
  }

  return {
    sample_id: makeSampleId(finalName, idx),
    sample_name: finalName,
    source_file: sourceFile || parsed.file_name || "pasted_table.tsv",
    source_column: "Total",
    file_sha256: parsed.file_sha256 || "",
    sheet_name: primary.title || "Sheet1",
    result_level: parsed.result_level || primary.result_type || "characterization",
    method_name: parsed.method_name || "",
    method_version: "",
    functional_unit: parsed.functional_unit || "",
    reference_flow: parsed.functional_unit || "",
    system_boundary: parsed.system_boundary || "",
    database: parsed.database || "",
    system_model: parsed.system_model || "",
    allocation_assumption: parsed.allocation_assumption || "",
    design_change_note: "",
    categories: [...(primary.categories || [])],
    units: [...(primary.units || [])],
    totals: [...(primary.totals || [])],
    total_sources: [...(primary.total_sources || [])],
    process_series: processSeries,
    stage_map: stageMap,
    completeness: primary.completeness || { total_cells: 0, missing_count: 0, zero_count: 0, negative_count: 0, has_missing: false },
    data_provenance: parsed.is_demo ? "demo_illustrative" : "simapro_export",
    is_demo: Boolean(parsed.is_demo),
  };
}

function buildSamplesFromComparisonTable(parsed, table, { sourceFile = "" } = {}, startIdx = 0) {
  const out = [];
  for (let i = 0; i < (table.series || []).length; i++) {
    const col = table.series[i];
    const finalName = String(col.name || `Scenario_${i + 1}`).trim();
    const values = [...(col.values || [])];
    const missingCount = values.filter((v) => v === null).length;
    const zeroCount = values.filter((v) => v === 0).length;
    const negativeCount = values.filter((v) => v !== null && v < 0).length;
    out.push({
      sample_id: makeSampleId(finalName, startIdx + i),
      sample_name: finalName,
      source_file: sourceFile || parsed.file_name || "pasted_table.tsv",
      source_column: col.name,
      file_sha256: parsed.file_sha256 || "",
      sheet_name: table.title || "Sheet1",
      result_level: parsed.result_level || table.result_type || "characterization",
      method_name: parsed.method_name || "",
      method_version: "",
      functional_unit: parsed.functional_unit || "",
      reference_flow: (parsed.product_flows && parsed.product_flows[i]) || parsed.functional_unit || "",
      system_boundary: parsed.system_boundary || "",
      database: parsed.database || "",
      system_model: parsed.system_model || "",
      allocation_assumption: parsed.allocation_assumption || "",
      design_change_note: "",
      categories: [...(table.categories || [])],
      units: [...(table.units || [])],
      totals: values,
      total_sources: values.map((v) => (v === null ? "all_missing" : "reported_column")),
      process_series: [],
      stage_map: {},
      completeness: {
        total_cells: values.length,
        missing_count: missingCount,
        zero_count: zeroCount,
        negative_count: negativeCount,
        has_missing: missingCount > 0,
      },
      data_provenance: parsed.is_demo ? "demo_illustrative" : "simapro_export",
      is_demo: Boolean(parsed.is_demo),
    });
  }
  return out;
}

export function detectDuplicateSampleNames(samples = []) {
  const byName = new Map();
  for (const s of samples) {
    const key = normMeta(s.sample_name);
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(s);
  }
  const ambiguities = [];
  for (const [, list] of byName.entries()) {
    if (list.length > 1) {
      ambiguities.push({
        kind: "duplicate_sample_name",
        sample_name: list[0].sample_name,
        sample_ids: list.map((x) => x.sample_id),
        message: `检测到同名样品/方案「${list[0].sample_name}」（共 ${list.length} 份），请确认重命名或移除重复项后再比较。`,
      });
    }
  }
  return ambiguities;
}

/**
 * 解析并归一化多样品输入：支持多份单样品文件 (Mode B) 与单份多方案导出 (Mode A)
 */
export function parseMultiSampleInputs({
  files = [],
  text = "",
  existingSamples = [],
  uploadMode = "auto",
  parsedResult = null,
}) {
  const newSamples = [];
  const baseCount = Array.isArray(existingSamples) ? existingSamples.length : 0;

  if (parsedResult && parsedResult.primary) {
    if (parsedResult.comparison && parsedResult.comparison.series?.length >= 2) {
      newSamples.push(
        ...buildSamplesFromComparisonTable(
          parsedResult,
          parsedResult.comparison,
          { sourceFile: parsedResult.file_name || "report_import" },
          baseCount + newSamples.length
        )
      );
    } else {
      newSamples.push(
        buildSampleFromParsedSingle(
          parsedResult,
          { sampleName: parsedResult.functional_unit || parsedResult.file_name || "当前样品" },
          baseCount + newSamples.length
        )
      );
    }
  }

  const inputItems = [];
  if (Array.isArray(files) && files.length > 0) {
    for (const f of files) {
      inputItems.push({
        fileName: f.fileName || f.name || `upload_${inputItems.length + 1}.tsv`,
        base64: f.base64 || "",
        content: f.content || "",
        sampleName: f.sample_name || "",
      });
    }
  } else if (String(text || "").trim()) {
    inputItems.push({
      fileName: "pasted_multi_sample.tsv",
      base64: "",
      content: String(text || ""),
      sampleName: "",
    });
  }

  const isMultiFileBatch = inputItems.length > 1 || uploadMode === "single_sample_files";
  for (const item of inputItems) {
    const parsed = parseSimaProResultsInput({
      content: item.content,
      fileName: item.fileName,
      base64: item.base64,
    });

    if (isMultiFileBatch) {
      newSamples.push(
        buildSampleFromParsedSingle(
          parsed,
          { sampleName: item.sampleName, sourceFile: item.fileName },
          baseCount + newSamples.length
        )
      );
    } else if (parsed.comparison && parsed.comparison.series?.length >= 2) {
      newSamples.push(
        ...buildSamplesFromComparisonTable(
          parsed,
          parsed.comparison,
          { sourceFile: item.fileName },
          baseCount + newSamples.length
        )
      );
    } else if (
      uploadMode === "multi_scenario" ||
      parsed.is_comparison_export ||
      parsed.primary.result_type === "comparison" ||
      (parsed.primary.series?.length >= 2 && !parsed.primary.headers?.some((h) => /^total$/i.test(String(h || "").trim())))
    ) {
      newSamples.push(
        ...buildSamplesFromComparisonTable(
          parsed,
          parsed.primary,
          { sourceFile: item.fileName },
          baseCount + newSamples.length
        )
      );
    } else {
      newSamples.push(
        buildSampleFromParsedSingle(
          parsed,
          { sampleName: item.sampleName, sourceFile: item.fileName },
          baseCount + newSamples.length
        )
      );
    }
  }

  const allSamples = [...(Array.isArray(existingSamples) ? existingSamples : []), ...newSamples];
  const ambiguities = detectDuplicateSampleNames(allSamples);

  return {
    ok: true,
    added_count: newSamples.length,
    samples: allSamples,
    ambiguities,
  };
}

/**
 * 与 Word 图 1 及 LCA_MultiSample_Demo.opju 一致的 3 方案教学示例（显式标记 demo_illustrative）
 */
export function getDemoMultiSampleDataset() {
  const categories = ["Climate change", "Freshwater eutrophication"];
  const units = ["kg CO2-eq per m2", "g P-eq per m2"];

  const makeDemoSample = (id, name, ccStages, ccNet, feVal, designNote) => {
    const processSeries = [
      { name: "Glass preparation > Glass crushing", stage: "Glass preparation", values: [ccStages.crushing, null] },
      { name: "Glass preparation > Transport", stage: "Glass preparation", values: [ccStages.transport, null] },
      { name: "Tile production > Firing electricity", stage: "Tile production", values: [ccStages.firing, null] },
      { name: "Tile production > Binder", stage: "Tile production", values: [ccStages.binder, null] },
      { name: "Recycling credit", stage: "Recycling credit", values: [ccStages.credit, null] },
    ];
    const stageMap = {};
    for (const ps of processSeries) stageMap[ps.name] = ps.stage;

    return {
      sample_id: id,
      sample_name: name,
      source_file: "LCA_MultiSample_Demo.opju (教学演示数据)",
      source_column: name,
      file_sha256: "demo_tile_v1",
      sheet_name: "Summary",
      result_level: "characterization",
      method_name: "ReCiPe 2016 Midpoint (H)",
      method_version: "V1.03",
      functional_unit: "1 m2 of floor tile",
      reference_flow: "1 m2 of floor tile",
      system_boundary: "Cradle-to-Gate",
      database: "Ecoinvent 3.8",
      system_model: "Cut-off, U",
      allocation_assumption: "Cut-off / avoided recycling credit",
      design_change_note: designNote,
      categories,
      units,
      totals: [ccNet, feVal],
      total_sources: ["reported_column", "reported_column"],
      process_series: processSeries,
      stage_map: stageMap,
      completeness: { total_cells: 2, missing_count: 0, zero_count: 0, negative_count: 1, has_missing: false },
      data_provenance: "demo_illustrative",
      is_demo: true,
    };
  };

  return {
    ok: true,
    is_demo: true,
    data_provenance: "demo_illustrative",
    samples: [
      makeDemoSample(
        "demo_baseline",
        "Baseline",
        { crushing: 2.1, transport: 1.3, firing: 8.1, binder: 4.0, credit: -1.5 },
        14.0,
        2.0,
        "基准常规电力方案"
      ),
      makeDemoSample(
        "demo_low_carbon",
        "Lower-carbon power",
        { crushing: 2.1, transport: 1.3, firing: 5.0, binder: 4.0, credit: -1.5 },
        10.9,
        2.3,
        "研究设计变更：烧成阶段切换低碳电力"
      ),
      makeDemoSample(
        "demo_low_firing",
        "Lower firing demand",
        { crushing: 2.1, transport: 1.3, firing: 6.0, binder: 3.7, credit: -1.5 },
        11.6,
        1.9,
        "研究设计变更：降低烧成能耗与粘结剂用量"
      ),
    ],
  };
}

/**
 * 比较前口径一致性核对（功能等效性、功能单位、边界、方法与版本、结果层级、单位、数据库、分配）
 */
export function auditMultiSampleComparability({ samples = [], config = {} } = {}) {
  const intended = new Set(Array.isArray(config.intended_design_changes) ? config.intended_design_changes : []);
  const globalChecks = [];
  const blockingReasons = [];
  const ambiguities = detectDuplicateSampleNames(samples);

  const addCheck = (key, label, status, detail, hardBlock = false) => {
    globalChecks.push({ key, label, status, detail, hard_block: hardBlock });
    if (status === "blocked" && hardBlock) {
      blockingReasons.push(`${label}：${detail}`);
    }
  };

  if (samples.length < 2) {
    addCheck("sample_count", "样品/方案数量", "blocked", "至少需要 2 个样品或方案才可进行对比。", true);
  } else {
    addCheck("sample_count", "样品/方案数量", "pass", `已载入 ${samples.length} 个样品/方案`, false);
  }

  if (ambiguities.length > 0) {
    addCheck("duplicate_names", "样品名称唯一性", "blocked", ambiguities.map((a) => a.message).join("；"), true);
  } else {
    addCheck("duplicate_names", "样品名称唯一性", "pass", "所有样品名称唯一", false);
  }

  if (config.functional_equivalence === false) {
    addCheck(
      "functional_equivalence",
      "功能等效性",
      "blocked",
      "用户标明各方案功能不等效（不可直接比较），请调整参考流或补充性能折算。",
      true
    );
  } else if (config.functional_equivalence === true) {
    addCheck("functional_equivalence", "功能等效性", "pass", "已确认各方案服务功能等效", false);
  } else {
    addCheck(
      "functional_equivalence",
      "功能等效性",
      "warning",
      "尚未显式勾选确认功能等效性，建议核对后再对外引用。",
      false
    );
  }

  const checkConsistentField = (key, label, getter, { hardBlock = true, allowIntended = false } = {}) => {
    const vals = samples.map((s) => ({ name: s.sample_name, raw: String(getter(s) || "").trim() }));
    const missing = vals.filter((v) => !v.raw);
    const nonEmptyNorms = new Set(vals.filter((v) => v.raw).map((v) => normMeta(v.raw)));
    if (allowIntended && intended.has(key)) {
      addCheck(key, label, "intended_change", `研究设计有意改变条件：${vals.map((v) => `${v.name}=${v.raw || "未填"}`).join(" | ")}`, false);
      return;
    }
    if (missing.length > 0) {
      addCheck(
        key,
        label,
        "blocked",
        `以下样品缺少${label}：${missing.map((m) => m.name).join("、")}`,
        hardBlock
      );
    } else if (nonEmptyNorms.size > 1) {
      addCheck(
        key,
        label,
        "blocked",
        `${label}不一致（${vals.map((v) => `${v.name}: ${v.raw}`).join(" vs ")}）`,
        hardBlock
      );
    } else {
      addCheck(key, label, "pass", vals[0]?.raw || "-", false);
    }
  };

  checkConsistentField("functional_unit", "功能单位与参考流", (s) => s.functional_unit, { hardBlock: true });
  checkConsistentField("system_boundary", "系统边界", (s) => s.system_boundary, { hardBlock: true });
  checkConsistentField(
    "method_version",
    "LCIA 方法与版本",
    (s) => [s.method_name, s.method_version].filter(Boolean).join(" "),
    { hardBlock: true }
  );
  checkConsistentField("result_level", "结果层级", (s) => s.result_level, { hardBlock: true });
  checkConsistentField(
    "database_model",
    "背景库与系统模型",
    (s) => [s.database, s.system_model].filter(Boolean).join(" / "),
    { hardBlock: false, allowIntended: true }
  );
  checkConsistentField("allocation_substitution", "分配与替代口径", (s) => s.allocation_assumption, {
    hardBlock: false,
    allowIntended: true,
  });

  // 逐指标检查单位一致性与缺失情况
  const catOrder = [];
  const catSeen = new Set();
  for (const s of samples) {
    for (const c of s.categories || []) {
      const k = normMeta(c);
      if (!catSeen.has(k)) {
        catSeen.add(k);
        catOrder.push(c);
      }
    }
  }

  const indicatorChecks = [];
  const comparableIndicators = [];
  const blockedIndicators = [];

  for (const catName of catOrder) {
    const catKey = normMeta(catName);
    const perSample = samples.map((s) => {
      const idx = (s.categories || []).findIndex((c) => normMeta(c) === catKey);
      return {
        sample_id: s.sample_id,
        sample_name: s.sample_name,
        found: idx >= 0,
        unit: idx >= 0 ? String(s.units?.[idx] || "").trim() : "",
        value: idx >= 0 ? s.totals?.[idx] ?? null : null,
      };
    });

    const unitsSet = new Set(perSample.filter((x) => x.found && x.unit && x.unit !== "-").map((x) => normMeta(x.unit)));
    const missingSamples = perSample.filter((x) => !x.found || x.value === null).map((x) => x.sample_name);
    const displayUnit = perSample.find((x) => x.unit && x.unit !== "-")?.unit || "-";

    if (unitsSet.size > 1) {
      const unitDesc = perSample.map((x) => `${x.sample_name}: ${x.unit || "缺失"}`).join(" vs ");
      const item = {
        category: catName,
        unit: displayUnit,
        status: "conflict_blocked",
        has_missing: missingSamples.length > 0,
        missing_samples: missingSamples,
        reason: `指标「${catName}」单位不一致（${unitDesc}），已拦截该指标对比`,
      };
      indicatorChecks.push(item);
      blockedIndicators.push(item);
    } else {
      const status = missingSamples.length > 0 ? "partial_missing" : "comparable";
      const item = {
        category: catName,
        unit: displayUnit,
        status,
        has_missing: missingSamples.length > 0,
        missing_samples: missingSamples,
        reason:
          missingSamples.length > 0
            ? `单位一致 (${displayUnit})，但 ${missingSamples.join("、")} 存在空值/缺失，已保留缺失不归零`
            : `可比 (${displayUnit})`,
      };
      indicatorChecks.push(item);
      comparableIndicators.push(item);
    }
  }

  const hasGlobalBlock = blockingReasons.length > 0;
  let overallStatus = "comparable";
  if (hasGlobalBlock || comparableIndicators.length === 0) {
    overallStatus = "blocked";
  } else if (blockedIndicators.length > 0 || globalChecks.some((g) => g.status === "warning")) {
    overallStatus = "partial_comparable";
  }

  return {
    overall_status: overallStatus,
    global_checks: globalChecks,
    blocking_reasons: blockingReasons,
    ambiguities,
    indicator_checks: indicatorChecks,
    comparable_indicators: comparableIndicators,
    blocked_indicators: blockedIndicators,
  };
}

/**
 * 计算多样品对比结果表与图型推荐元数据
 */
export function computeMultiSampleComparison({ samples = [], config = {} } = {}) {
  const audit = auditMultiSampleComparability({ samples, config });
  const baselineId = config.baseline_sample_id === "none" ? null : config.baseline_sample_id || samples[0]?.sample_id || null;
  const baselineSample = baselineId ? samples.find((s) => s.sample_id === baselineId) || null : null;

  const comparableSet = new Set(audit.comparable_indicators.map((i) => normMeta(i.category)));
  const primaryCandidate =
    config.primary_indicator ||
    audit.comparable_indicators.find((i) => /global\s*warming|climate\s*change|\bgwp\b|碳排放/i.test(i.category))?.category ||
    audit.comparable_indicators[0]?.category ||
    samples[0]?.categories?.[0] ||
    "Global warming";

  const auxIndicators = Array.isArray(config.auxiliary_indicators) && config.auxiliary_indicators.length > 0
    ? config.auxiliary_indicators.filter((c) => comparableSet.has(normMeta(c)) && normMeta(c) !== normMeta(primaryCandidate))
    : audit.comparable_indicators
        .filter((i) => normMeta(i.category) !== normMeta(primaryCandidate))
        .slice(0, 3)
        .map((i) => i.category);

  // 为每个可比指标计算各样品数值、绝对差、以及条件允许时的相对差(%)
  const indicatorTables = audit.comparable_indicators.map((ind) => {
    const catKey = normMeta(ind.category);
    const getSampleVal = (s) => {
      if (!s) return null;
      const idx = (s.categories || []).findIndex((c) => normMeta(c) === catKey);
      return idx >= 0 ? s.totals?.[idx] ?? null : null;
    };
    const baseVal = baselineSample ? getSampleVal(baselineSample) : null;
    const rows = samples.map((s) => {
      const val = getSampleVal(s);
      const absDiff = val !== null && baseVal !== null ? val - baseVal : null;
      const canRelPct = val !== null && baseVal !== null && baseVal > 0 && Math.abs(baseVal) > 1e-9;
      const relDiffPct = canRelPct ? ((val - baseVal) / baseVal) * 100 : null;
      const relNote =
        baselineSample && val !== null && baseVal !== null && !canRelPct
          ? "基准为零、近零或负值，默认展示绝对差"
          : "";
      return {
        sample_id: s.sample_id,
        sample_name: s.sample_name,
        is_baseline: baselineSample ? s.sample_id === baselineSample.sample_id : false,
        value: val,
        abs_diff: absDiff,
        relative_diff_pct: relDiffPct,
        rel_note: relNote,
      };
    });
    return {
      category: ind.category,
      unit: ind.unit,
      has_missing: ind.has_missing,
      baseline_sample_name: baselineSample?.sample_name || null,
      rows,
    };
  });

  // 检验主指标是否具备可靠的工序层级（至少 2 个样品具备 process_series）
  const primaryKey = normMeta(primaryCandidate);
  const stageBreakdownBySample = samples.map((s) => {
    const catIdx = (s.categories || []).findIndex((c) => normMeta(c) === primaryKey);
    const items = (s.process_series || [])
      .map((ps) => {
        const v = catIdx >= 0 ? ps.values?.[catIdx] ?? null : null;
        if (v === null) return null;
        const stageName = (s.stage_map && s.stage_map[ps.name]) || ps.stage || "Direct / Other";
        return { process: ps.name, stage: stageName, value: v };
      })
      .filter(Boolean);
    const totalVal = catIdx >= 0 ? s.totals?.[catIdx] ?? null : null;
    const grossLoad = items.filter((x) => x.value >= 0).reduce((a, x) => a + x.value, 0);
    const negTotal = items.filter((x) => x.value < 0).reduce((a, x) => a + x.value, 0);
    return {
      sample_id: s.sample_id,
      sample_name: s.sample_name,
      net_total: totalVal,
      gross_load: grossLoad,
      negative_total: negTotal,
      items,
      has_hierarchy: items.length >= 2,
    };
  });

  const samplesWithHierarchy = stageBreakdownBySample.filter((x) => x.has_hierarchy).length;
  const hasReliableHierarchy = samplesWithHierarchy >= 2 && samples.length <= 4;
  const hasStageBreakdown = samplesWithHierarchy >= 2;
  const primaryUnit =
    audit.comparable_indicators.find((i) => normMeta(i.category) === primaryKey)?.unit ||
    samples[0]?.units?.[findCarbonCategoryIndex(samples[0])] ||
    "kg CO2 eq";

  return {
    ok: true,
    is_demo: samples.every((s) => s.is_demo),
    data_provenance: samples.every((s) => s.is_demo) ? "demo_illustrative" : "simapro_export",
    baseline_sample_id: baselineSample?.sample_id || null,
    baseline_sample_name: baselineSample?.sample_name || null,
    primary_indicator: primaryCandidate,
    primary_unit: primaryUnit,
    auxiliary_indicators: auxIndicators,
    audit,
    indicator_tables: indicatorTables,
    stage_breakdown: stageBreakdownBySample,
    chart_evidence: {
      has_reliable_hierarchy: hasReliableHierarchy,
      has_stage_breakdown: hasStageBreakdown,
      recommended_main_chart: hasReliableHierarchy
        ? "hotspot_combo"
        : hasStageBreakdown
        ? "stage_stacked_net"
        : "totals_bar",
      has_multi_indicator_panels: indicatorTables.length >= 2,
    },
  };
}
