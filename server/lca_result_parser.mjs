/**
 * SimaPro 计算结果表零依赖解析器
 * 支持 .xlsx / .csv / .tsv / .txt（包含 SimaPro 英文/中文导出结果、Copy Chart to Excel 导出表、粘贴表格）
 * 严格保留空值(null)、真实零值(0)与负值，记录单元格来源与元数据口径，绝不编造数据；
 * 演示样例显式标记 is_demo: true 与 data_provenance: "demo_illustrative"。
 */

import crypto from "node:crypto";
import { parseUploadedDocument } from "./doc_parser.mjs";

function colIdxToLetter(idx) {
  let n = idx;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function parseCellValue(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s === "-" || s === "--" || s === "—" || /^(n\/a|na|null|nan)$/i.test(s)) {
    return { value: null, state: "missing", raw: s };
  }
  let cleaned = s.replace(/%$/, "").trim();
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(cleaned)) {
    cleaned = cleaned.replace(/,/g, "");
  } else if (/^-?\d+,\d+([eE][+-]?\d+)?$/.test(cleaned)) {
    cleaned = cleaned.replace(",", ".");
  }
  const n = Number(cleaned);
  if (!Number.isFinite(n)) {
    return { value: null, state: "missing", raw: s };
  }
  const normalized = Object.is(n, -0) ? 0 : n;
  const state = normalized === 0 ? "zero" : normalized < 0 ? "negative" : "positive";
  return { value: normalized, state, raw: s };
}

function parseNum(raw) {
  return parseCellValue(raw).value;
}

function splitDelimitedLine(line, sep) {
  const res = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        q = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      q = true;
    } else if (ch === sep) {
      res.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  res.push(cur.trim());
  return res;
}

function detectDelimiter(lines) {
  let tabCount = 0;
  let semiCount = 0;
  let commaCount = 0;
  for (const l of lines.slice(0, 15)) {
    tabCount += (l.match(/\t/g) || []).length;
    semiCount += (l.match(/;/g) || []).length;
    commaCount += (l.match(/,/g) || []).length;
  }
  if (tabCount >= semiCount && tabCount >= commaCount && tabCount > 0) return "\t";
  if (semiCount >= commaCount && semiCount > 0) return ";";
  return ",";
}

function textToGrid(rawText) {
  const lines = String(rawText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const sep = detectDelimiter(lines);
  return lines.map((l) => splitDelimitedLine(l, sep));
}

function extractSectionsFromDocText(docText) {
  const text = String(docText || "").trim();
  const sheetBlocks = [];
  const lines = text.split(/\r?\n/);
  let curTitle = "Sheet1";
  let curLines = [];
  for (const l of lines) {
    const m = l.match(/^\[Sheet:\s*(.+?)\]$/);
    if (m) {
      if (curLines.length > 0) {
        sheetBlocks.push({ title: curTitle, grid: textToGrid(curLines.join("\n")) });
      }
      curTitle = m[1].trim();
      curLines = [];
    } else {
      curLines.push(l);
    }
  }
  if (curLines.length > 0) {
    sheetBlocks.push({ title: curTitle, grid: textToGrid(curLines.join("\n")) });
  }
  return sheetBlocks;
}

function detectResultType(headers, metaText = "") {
  const joined = `${headers.join(" ")} ${metaText}`.toLowerCase();
  if (/single\s*score|单分值|加权|\bpt\b|\bmpt\b/.test(joined)) return "single_score";
  if (/normali[sz]ation|归一化/.test(joined)) return "normalization";
  if (/damage\s*assessment|损伤|endpoint/.test(joined)) return "damage";
  if (/process\s*contribution|过程贡献|contribution/.test(joined)) return "process_contribution";
  if (/compar|对比|scenario|方案/.test(joined)) return "comparison";
  return "characterization";
}

function extractStageFromLabel(label) {
  const s = String(label || "").trim();
  const arrow = s.match(/^([^>|/]+?)\s*(?:>|::|\/)\s*(.+)$/);
  if (arrow) {
    return { stage: arrow[1].trim(), process: arrow[2].trim() };
  }
  return { stage: "", process: s };
}

function parseMatrixGrid(grid, title = "Sheet1") {
  let headerIdx = -1;
  const metaLines = [];
  for (let i = 0; i < Math.min(grid.length, 25); i++) {
    const row = grid[i].map((c) => String(c || "").trim());
    const first = (row[0] || "").toLowerCase();
    if (
      /^(impact\s*category|damage\s*category|category|影响类别|损伤类别|评价指标|process|过程)$/i.test(first) ||
      (row.length >= 3 && /unit|单位/i.test(row[1] || ""))
    ) {
      headerIdx = i;
      break;
    }
    metaLines.push(row.filter(Boolean).join(" "));
  }
  if (headerIdx < 0) {
    for (let i = 1; i < Math.min(grid.length, 20); i++) {
      const nums = grid[i].slice(1).filter((c) => parseNum(c) !== null);
      if (nums.length >= 1) {
        headerIdx = i - 1;
        break;
      }
    }
  }
  if (headerIdx < 0 || headerIdx >= grid.length - 1) return null;

  const headers = grid[headerIdx].map((h, idx) => String(h || `Col_${idx + 1}`).trim());
  const metaJoined = metaLines.join("\n");
  const resultType = detectResultType(headers, `${title}\n${metaJoined}`);

  const unitCol = headers.findIndex((h) => /^(unit|单位)$/i.test(h));
  const totalCol = headers.findIndex((h) => /^(total|总计|合计|sum)$/i.test(h));
  const stageCol = headers.findIndex((h) => /^(stage|phase|工序|阶段)$/i.test(h));

  const dataRows = [];
  for (let r = headerIdx + 1; r < grid.length; r++) {
    const row = grid[r];
    const cat = String(row[0] || "").trim();
    if (!cat || /^(note|注|skip|method|方法|analyzing)/i.test(cat)) continue;
    const hasAnyNum = row.slice(1).some((c) => parseNum(c) !== null);
    if (!hasAnyNum) continue;
    dataRows.push({ row, gridRowNumber: r + 1 });
  }
  if (dataRows.length === 0) return null;

  const rawRows = dataRows.map((d) => d.row);

  // Process contribution 明细表
  if (resultType === "process_contribution" && headers.length <= 6) {
    const categories = ["Selected Indicator"];
    const unitVal = unitCol >= 0 ? String(rawRows[0][unitCol] || "") : "";
    const units = [unitVal || "-"];
    const valCol =
      totalCol >= 0
        ? totalCol
        : headers.findIndex((h, idx) => idx > 0 && idx !== unitCol && idx !== stageCol && !/%|share|占比/i.test(h));
    const useCol = valCol >= 0 ? valCol : 1;
    const series = [];
    const missingCells = [];
    const zeroCells = [];
    const negativeCells = [];
    const cellSources = [];
    const stageHierarchy = {};
    let sumTotal = 0;
    let validCount = 0;

    for (const item of dataRows) {
      const pName = String(item.row[0] || "").trim();
      const parsedCell = parseCellValue(item.row[useCol]);
      const cellRef = `${title}!${colIdxToLetter(useCol)}${item.gridRowNumber}`;
      cellSources.push({ row_label: pName, column: headers[useCol] || "Value", cell_ref: cellRef, state: parsedCell.state });
      if (parsedCell.value === null) {
        missingCells.push({ row_label: pName, column: headers[useCol] || "Value", cell_ref: cellRef });
      } else {
        validCount++;
        sumTotal += parsedCell.value;
        if (parsedCell.state === "zero") zeroCells.push({ row_label: pName, column: headers[useCol] || "Value", cell_ref: cellRef });
        if (parsedCell.state === "negative") negativeCells.push({ row_label: pName, column: headers[useCol] || "Value", cell_ref: cellRef, value: parsedCell.value });
      }
      const stInfo = stageCol >= 0 ? { stage: String(item.row[stageCol] || "").trim(), process: pName } : extractStageFromLabel(pName);
      if (stInfo.stage) stageHierarchy[pName] = stInfo.stage;
      series.push({
        name: pName,
        stage: stInfo.stage || "",
        values: [parsedCell.value],
        cell_refs: [cellRef],
      });
    }
    if (series.length === 0 || validCount === 0) return null;
    const finalTotal = validCount > 0 ? sumTotal : null;
    for (const s of series) {
      const v = s.values[0];
      s.pcts = [v !== null && finalTotal !== null && finalTotal !== 0 ? (v / finalTotal) * 100 : null];
    }
    return {
      title,
      result_type: "process_contribution",
      categories,
      units,
      totals: [finalTotal],
      total_sources: [missingCells.length > 0 ? "partial_sum_missing_cells" : "sum_of_series"],
      series,
      stage_hierarchy: Object.keys(stageHierarchy).length > 0 ? stageHierarchy : null,
      headers,
      rows: rawRows,
      meta_text: metaJoined,
      cell_sources: cellSources,
      missing_cells: missingCells,
      zero_cells: zeroCells,
      negative_cells: negativeCells,
      completeness: {
        total_cells: series.length,
        missing_count: missingCells.length,
        zero_count: zeroCells.length,
        negative_count: negativeCells.length,
        has_missing: missingCells.length > 0,
      },
    };
  }

  // 标准矩阵表
  const numericCols = [];
  for (let c = 1; c < headers.length; c++) {
    if (c === unitCol || c === stageCol) continue;
    const validCount = rawRows.filter((r) => parseNum(r[c]) !== null).length;
    if (validCount > 0) numericCols.push(c);
  }
  if (numericCols.length === 0) return null;

  const seriesCols = numericCols.filter((c) => c !== totalCol);
  const chosenCols = seriesCols.length > 0 ? seriesCols : numericCols;
  const categories = rawRows.map((r) => String(r[0] || "").trim());
  const units = rawRows.map((r) => (unitCol >= 0 ? String(r[unitCol] || "-").trim() : "-"));

  const missingCells = [];
  const zeroCells = [];
  const negativeCells = [];
  const cellSources = [];
  const stageHierarchy = {};

  const series = chosenCols.map((cIdx) => {
    const colName = headers[cIdx] || `Series_${cIdx}`;
    const stInfo = extractStageFromLabel(colName);
    if (stInfo.stage) stageHierarchy[colName] = stInfo.stage;
    const cellRefs = [];
    const values = dataRows.map((d, rIdx) => {
      const parsedCell = parseCellValue(d.row[cIdx]);
      const cellRef = `${title}!${colIdxToLetter(cIdx)}${d.gridRowNumber}`;
      cellRefs.push(cellRef);
      cellSources.push({
        row_label: categories[rIdx],
        column: colName,
        cell_ref: cellRef,
        state: parsedCell.state,
      });
      if (parsedCell.value === null) {
        missingCells.push({ row_label: categories[rIdx], column: colName, cell_ref: cellRef });
      } else if (parsedCell.state === "zero") {
        zeroCells.push({ row_label: categories[rIdx], column: colName, cell_ref: cellRef });
      } else if (parsedCell.state === "negative") {
        negativeCells.push({ row_label: categories[rIdx], column: colName, cell_ref: cellRef, value: parsedCell.value });
      }
      return parsedCell.value;
    });
    return {
      name: colName,
      stage: stInfo.stage || "",
      values,
      cell_refs: cellRefs,
    };
  });

  const totalSources = [];
  const totals = dataRows.map((d, rIdx) => {
    if (totalCol >= 0) {
      const tCell = parseCellValue(d.row[totalCol]);
      if (tCell.value !== null) {
        totalSources.push("reported_column");
        return tCell.value;
      }
    }
    const vals = series.map((s) => s.values[rIdx]);
    const nonNull = vals.filter((v) => v !== null);
    if (nonNull.length === 0) {
      totalSources.push("all_missing");
      return null;
    }
    totalSources.push(nonNull.length < vals.length ? "partial_sum_missing_cells" : "sum_of_series");
    return Number(nonNull.reduce((acc, v) => acc + v, 0).toPrecision(10));
  });

  for (const s of series) {
    s.pcts = s.values.map((v, rIdx) => {
      const tot = totals[rIdx];
      if (v === null || tot === null || tot === 0) return null;
      return (v / tot) * 100;
    });
  }

  return {
    title,
    result_type: resultType,
    categories,
    units,
    totals,
    total_sources: totalSources,
    series,
    stage_hierarchy: Object.keys(stageHierarchy).length > 0 ? stageHierarchy : null,
    headers,
    rows: rawRows,
    meta_text: metaJoined,
    cell_sources: cellSources,
    missing_cells: missingCells,
    zero_cells: zeroCells,
    negative_cells: negativeCells,
    completeness: {
      total_cells: categories.length * series.length,
      missing_count: missingCells.length,
      zero_count: zeroCells.length,
      negative_count: negativeCells.length,
      has_missing: missingCells.length > 0,
    },
  };
}

function extractMetaField(metaText, patterns) {
  for (const re of patterns) {
    const m = metaText.match(re);
    if (m && m[1]) return m[1].trim();
  }
  return "";
}

export function parseSimaProResultsInput({ content = "", fileName = "", base64 = "" }) {
  let text = String(content || "").trim();
  let fileSha256 = "";
  if (base64 && fileName) {
    fileSha256 = crypto.createHash("sha256").update(Buffer.from(String(base64), "base64")).digest("hex").slice(0, 12);
    const parsedDoc = parseUploadedDocument({ file_name: fileName, content_base64: base64, max_chars: 250000 });
    text = parsedDoc.text || "";
  } else if (text) {
    fileSha256 = crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
  }
  if (!text) {
    throw new Error("请上传 SimaPro 导出的结果文件（.xlsx/.csv/.tsv/.txt）或粘贴结果表格。");
  }

  const blocks = extractSectionsFromDocText(text);
  const tables = [];
  for (const blk of blocks) {
    const parsed = parseMatrixGrid(blk.grid, blk.title);
    if (parsed) tables.push(parsed);
  }

  if (tables.length === 0) {
    throw new Error(
      "未能从上传或粘贴的内容中识别到标准 SimaPro 结果矩阵（需包含影响类别/过程列及数值列）。请确认是从 SimaPro 结果窗口导出的 Characterization / Damage / Normalization / Single score / Process contribution 表。"
    );
  }

  const primary = tables.find((t) => t.result_type === "characterization") || tables[0];
  const secondary =
    tables.find(
      (t) => t !== primary && ["single_score", "damage", "comparison", "normalization"].includes(t.result_type)
    ) || null;
  const comparison = tables.find((t) => t.result_type === "comparison") || null;

  const allMeta = tables.map((t) => t.meta_text || "").join("\n");
  const methodName = extractMetaField(allMeta, [/Method:\s*(.+)/i, /评价方法[:：]\s*(.+)/i]);
  const calcKind = extractMetaField(allMeta, [/Calculation:\s*(.+)/i]);
  const isComparisonExport = /^(比较|compar)/i.test(calcKind);
  const productFlows = [...allMeta.matchAll(/Product\s*\d+\s*[:：]\s*(.+)/gi)].map((m) => m[1].trim());
  let fuText = extractMetaField(allMeta, [/Analyzing\s+(.+)/i, /Functional\s*unit[:：]\s*(.+)/i, /功能单位[:：]\s*(.+)/i]);
  if (!fuText && productFlows.length > 0) {
    const qtyUnits = productFlows
      .map((pf) => {
        const m = pf.match(/^([0-9]+(?:\.[0-9]+)?\s+[A-Za-z0-9²³°µ\-\/]+)\b/);
        return m ? m[1].trim() : "";
      })
      .filter(Boolean);
    if (qtyUnits.length > 0 && new Set(qtyUnits).size === 1) {
      fuText = qtyUnits[0];
    } else {
      fuText = productFlows[0];
    }
  }
  const boundaryText = extractMetaField(allMeta, [/System\s*boundary[:：]\s*(.+)/i, /系统边界[:：]\s*(.+)/i]);
  const simaproVersion = extractMetaField(allMeta, [/SimaPro\s*([0-9]+\.[0-9]+(?:\.[0-9]+)*)/i]);
  const dbText = extractMetaField(allMeta, [/Database[:：]\s*(.+)/i, /Library[:：]\s*(.+)/i, /背景库[:：]\s*(.+)/i]);
  const modelText = extractMetaField(allMeta, [/System\s*model[:：]\s*(.+)/i, /模型[:：]\s*(.+)/i]);
  const allocText = extractMetaField(allMeta, [/Allocation[:：]\s*(.+)/i, /分配[:：]\s*(.+)/i]);

  return {
    ok: true,
    is_demo: false,
    is_comparison_export: isComparisonExport,
    product_flows: productFlows,
    data_provenance: "simapro_export",
    file_name: fileName || "pasted_table.tsv",
    file_sha256: fileSha256,
    sheet_name: primary.title || "Sheet1",
    simapro_version: simaproVersion,
    method_name: methodName,
    functional_unit: fuText,
    system_boundary: boundaryText,
    database: dbText,
    system_model: modelText,
    allocation_assumption: allocText,
    result_level: primary.result_type,
    primary,
    secondary,
    comparison: comparison || (isComparisonExport ? primary : null),
    tables,
  };
}

export function findCarbonCategoryIndex(table, preferredIdx = -1) {
  const cats = table?.categories || [];
  if (Number.isInteger(preferredIdx) && preferredIdx >= 0 && preferredIdx < cats.length) {
    return preferredIdx;
  }
  const idx = cats.findIndex((c) => /global\s*warming|climate\s*change|\bgwp\b|碳排放|温室/i.test(c));
  return idx >= 0 ? idx : 0;
}

export function findResourceCategoryIndices(table) {
  const cats = table?.categories || [];
  const hits = [];
  cats.forEach((c, idx) => {
    if (/fossil|mineral|resource|water|land|energy|abiotic|化石|矿产|水|资源|土地/i.test(c)) {
      hits.push(idx);
    }
  });
  return hits.length > 0 ? hits : cats.map((_, idx) => idx).slice(0, 4);
}

export function getDemoLcaResults() {
  const categories = [
    "Global warming",
    "Stratospheric ozone depletion",
    "Ionizing radiation",
    "Fine particulate matter formation",
    "Terrestrial acidification",
    "Freshwater eutrophication",
    "Terrestrial ecotoxicity",
    "Mineral resource scarcity",
    "Fossil resource scarcity",
    "Water consumption",
  ];
  const units = [
    "kg CO2 eq",
    "kg CFC11 eq",
    "kBq Co-60 eq",
    "kg PM2.5 eq",
    "kg SO2 eq",
    "kg P eq",
    "kg 1,4-DCB",
    "kg Cu eq",
    "kg oil eq",
    "m3",
  ];
  const series = [
    {
      name: "Electricity, medium voltage {CN}",
      values: [5.42, 2.1e-6, 0.18, 0.0082, 0.024, 0.0014, 4.1, 0.009, 1.52, 0.041],
    },
    {
      name: "Cement, Portland {RoW}",
      values: [3.15, 0.6e-6, 0.04, 0.0031, 0.009, 0.0004, 1.8, 0.015, 0.42, 0.018],
    },
    {
      name: "Transport, freight lorry {GLO}",
      values: [0.96, 0.4e-6, 0.01, 0.0014, 0.004, 0.0001, 2.5, 0.004, 0.34, 0.005],
    },
    {
      name: "Sodium hypochlorite {GLO}",
      values: [0.68, 0.9e-6, 0.03, 0.0011, 0.003, 0.0005, 1.1, 0.006, 0.19, 0.014],
    },
    {
      name: "Cullet recycling credit (Avoided)",
      values: [-1.18, -0.3e-6, -0.02, -0.0015, -0.004, -0.0002, -0.9, -0.007, -0.31, -0.008],
    },
  ];
  const totals = categories.map((_, rIdx) =>
    Number(series.reduce((sum, s) => sum + s.values[rIdx], 0).toPrecision(6))
  );
  for (const s of series) {
    s.pcts = s.values.map((v, rIdx) => (totals[rIdx] ? (v / totals[rIdx]) * 100 : null));
  }

  const singleCategories = ["Human health", "Ecosystems", "Resources"];
  const singleSeries = [
    { name: "Electricity, medium voltage {CN}", values: [0.312, 0.084, 0.068] },
    { name: "Cement, Portland {RoW}", values: [0.165, 0.042, 0.024] },
    { name: "Transport, freight lorry {GLO}", values: [0.058, 0.018, 0.021] },
    { name: "Sodium hypochlorite {GLO}", values: [0.041, 0.012, 0.011] },
    { name: "Cullet recycling credit (Avoided)", values: [-0.062, -0.016, -0.018] },
  ];
  const singleTotals = singleCategories.map((_, i) =>
    Number(singleSeries.reduce((a, s) => a + s.values[i], 0).toPrecision(4))
  );
  for (const s of singleSeries) {
    s.pcts = s.values.map((v, i) => (singleTotals[i] ? (v / singleTotals[i]) * 100 : null));
  }

  const comparisonSeries = [
    {
      name: "Baseline Traditional Tile (传统工艺基准)",
      values: [11.85, 4.4e-6, 0.31, 0.0158, 0.045, 0.0029, 9.6, 0.036, 2.74, 0.088],
    },
    {
      name: "Recycled Glass Tile (再生玻璃砖方案)",
      values: totals,
    },
  ];
  const compTotals = categories.map((_, i) => comparisonSeries[0].values[i]);
  for (const s of comparisonSeries) {
    s.pcts = s.values.map((v, i) => (compTotals[i] ? (v / compTotals[i]) * 100 : null));
  }

  return {
    ok: true,
    is_demo: true,
    data_provenance: "demo_illustrative",
    file_name: "builtin_demo_lca.json",
    method_name: "ReCiPe 2016 Endpoint / Midpoint (H) [教学模拟示例]",
    functional_unit: "1 m2 Recycled Glass Tile (教学模拟示例数据)",
    system_boundary: "摇篮到大门 (Cradle-to-Gate) [教学模拟示例]",
    result_level: "characterization",
    primary: {
      title: "Characterization (教学模拟示例)",
      result_type: "characterization",
      categories,
      units,
      totals,
      total_sources: categories.map(() => "sum_of_series"),
      series,
      headers: ["Impact category", "Unit", "Total", ...series.map((s) => s.name)],
      rows: categories.map((cat, idx) => [
        cat,
        units[idx],
        String(totals[idx]),
        ...series.map((s) => String(s.values[idx])),
      ]),
      completeness: {
        total_cells: categories.length * series.length,
        missing_count: 0,
        zero_count: 0,
        negative_count: 10,
        has_missing: false,
      },
    },
    secondary: {
      title: "Single score (Pt, 教学模拟示例)",
      result_type: "single_score",
      categories: singleCategories,
      units: ["Pt", "Pt", "Pt"],
      totals: singleTotals,
      total_sources: singleCategories.map(() => "sum_of_series"),
      series: singleSeries,
      headers: ["Damage category", "Unit", "Total", ...singleSeries.map((s) => s.name)],
      rows: singleCategories.map((cat, idx) => [
        cat,
        "Pt",
        String(singleTotals[idx]),
        ...singleSeries.map((s) => String(s.values[idx])),
      ]),
      completeness: {
        total_cells: singleCategories.length * singleSeries.length,
        missing_count: 0,
        zero_count: 0,
        negative_count: 3,
        has_missing: false,
      },
    },
    comparison: {
      title: "Scenario Comparison (教学模拟示例)",
      result_type: "comparison",
      categories,
      units,
      totals: compTotals,
      total_sources: categories.map(() => "reported_column"),
      series: comparisonSeries,
      headers: ["Impact category", "Unit", ...comparisonSeries.map((s) => s.name)],
      rows: categories.map((cat, idx) => [
        cat,
        units[idx],
        ...comparisonSeries.map((s) => String(s.values[idx])),
      ]),
      completeness: {
        total_cells: categories.length * comparisonSeries.length,
        missing_count: 0,
        zero_count: 0,
        negative_count: 0,
        has_missing: false,
      },
    },
    tables: [],
  };
}
