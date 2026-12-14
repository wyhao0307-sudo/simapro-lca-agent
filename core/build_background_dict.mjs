#!/usr/bin/env node
/**
 * 本机 SimaPro 背景库索引提取与字典维护工具（零第三方依赖）
 * 1) --from-csv <simapro_export.csv> --out <library_index.json>
 *    从 SimaPro 导出的 CSV 中自动提取过程名称、单位、地理、系统模型与来源库；
 * 2) --from-list <pasted_list.tsv|csv> --out <library_index.json>
 *    从 SimaPro "Show as list" 复制的 4 列清单 (Name, Unit, Waste type, Project) 提取索引；
 * 3) --add-mapping --dict <background_dict.csv> --alias <中文名> --exact <精确英文名> --unit <单位> [--library <来源库>]
 *    安全追加或更新背景库名称字典（校验纯 ASCII 与非空单位）。
 */

import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

function printUsage() {
  console.error(
    [
      "用法:",
      "  1) 从 SimaPro 导出 CSV 提取索引:",
      "     node build_background_dict.mjs --from-csv <export.csv> --out <library_index.json>",
      "  2) 从 SimaPro 界面 Ctrl+C 复制的剪贴板文本或 4 列 TSV/CSV 提取索引:",
      "     node build_background_dict.mjs --from-list <clipboard_or_list.txt> --out <library_index.json>",
      "     （支持别名 --from-clipboard）",
      "  3) 向 background_dict.csv 追加/更新一条映射:",
      "     node build_background_dict.mjs --add-mapping --dict <dict.csv> --alias <中文> --exact <精确英文名> --unit <单位> [--library <来源库>]",
    ].join("\n")
  );
}

function assertPrintableAscii(value, fieldPath) {
  const str = String(value ?? "");
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new Error(`字段 ${fieldPath} 包含非可打印 ASCII 字符 "${str[i]}"。`);
    }
  }
  return str;
}

function parseCsvLine(line, sep) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === sep) {
        result.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
  }
  result.push(current);
  return result;
}

function csvEscape(value, sep = ",") {
  const s = String(value ?? "");
  if (s.includes(sep) || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function extractMetaFromExactName(exactName) {
  let geography = "";
  const geoMatch = exactName.match(/\{([^}]+)\}/);
  if (geoMatch) geography = geoMatch[1].trim();

  let systemModel = "";
  const parts = exactName.split("|").map((p) => p.trim());
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    if (/(Cut-off|APOS|Consequential|U|S)\b/i.test(last)) {
      systemModel = last;
    }
  }
  return { geography, systemModel };
}

function isObsoleteEntry(exactName, category) {
  return (
    /\bobsolete\b/i.test(String(category || "")) ||
    /过期|废弃/.test(String(category || "")) ||
    /\bobsolete\b/i.test(String(exactName || ""))
  );
}

function makeEntry(exactName, unit, wasteType, sourceLibrary, processType, category = "") {
  const cleanName = exactName.trim();
  const cleanUnit = (unit || "").trim();
  const cleanCat = (category || "").trim();
  const { geography, systemModel } = extractMetaFromExactName(cleanName);
  return {
    simapro_exact_name: cleanName,
    unit: cleanUnit,
    unit_status: cleanUnit ? "verified" : "pending_unit",
    waste_type: (wasteType || "").trim(),
    geography,
    system_model: systemModel,
    source_library: (sourceLibrary || "").trim(),
    process_type: (processType || "").trim(),
    category: cleanCat,
    obsolete: isObsoleteEntry(cleanName, cleanCat),
  };
}

async function extractFromSimaProCsv(csvPath) {
  const buf = await fs.readFile(csvPath);
  const text = buf.toString("latin1");
  const lines = text.split(/\r?\n/);

  let sep = ";";
  for (const line of lines) {
    const t = line.trim();
    if (t === "Process") break;
    const m = t.match(/^\{CSV separator:\s*(Semicolon|Comma|Tab)\s*\}$/i);
    if (m) {
      const k = m[1].toLowerCase();
      sep = k === "comma" ? "," : k === "tab" ? "\t" : ";";
    }
  }

  const seen = new Map();
  let inProcess = false;
  let expectingKey = null;
  let currentCat = "";
  let currentSection = null;
  let currentSysDesc = "";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();

    if (expectingKey !== null) {
      if (expectingKey === "Category type") currentCat = t;
      if (expectingKey === "System description") currentSysDesc = t.replace(/;+$/, "");
      expectingKey = null;
      continue;
    }

    if (!t) continue;
    if (t === "Process") {
      inProcess = true;
      currentCat = "";
      currentSection = null;
      currentSysDesc = "";
      continue;
    }
    if (!inProcess) continue;
    if (t === "End") {
      inProcess = false;
      currentSection = null;
      continue;
    }

    if (
      t === "Category type" ||
      t === "System description" ||
      t === "Process name" ||
      t === "Type" ||
      t === "Process identifier"
    ) {
      currentSection = null;
      expectingKey = t;
      continue;
    }

    if (t === "Products" || t === "Waste treatment") {
      currentSection = t;
      continue;
    }

    if (
      t === "Avoided products" ||
      t === "Resources" ||
      t === "Materials/fuels" ||
      t === "Electricity/heat" ||
      t === "Waste to treatment" ||
      t === "Emissions to air" ||
      t === "Emissions to water" ||
      t === "Emissions to soil" ||
      t === "Final waste flows" ||
      t === "Input parameters" ||
      t === "Calculated parameters"
    ) {
      currentSection = null;
      continue;
    }

    if (currentSection === "Products" || currentSection === "Waste treatment") {
      const cols = parseCsvLine(raw, sep);
      const name = (cols[0] ?? "").trim();
      const unit = (cols[1] ?? "").trim();
      const wasteType = currentSection === "Waste treatment" ? (cols[3] ?? "") : (cols[4] ?? "");
      if (name && unit) {
        const key = `${name}||${unit}`;
        if (!seen.has(key)) {
          seen.set(
            key,
            makeEntry(name, unit, wasteType, currentSysDesc || "SimaPro CSV Export", currentCat)
          );
        }
      }
    }
  }

  return [...seen.values()];
}

function extractFromSimaProClipboard(lines) {
  const seen = new Map();
  let currentCat = "";
  let currentSysDesc = "";
  let currentSection = null;

  const NON_EXTRACT_SECTIONS = new Set([
    "Avoided products",
    "Resources",
    "Emissions to air",
    "Emissions to water",
    "Emissions to soil",
    "Final waste flows",
    "Non material emissions",
    "Social issues",
    "Economic issues",
    "Input parameters",
    "Calculated parameters",
    "Database Input parameters",
    "Database Calculated parameters",
    "Project Input parameters",
    "Project Calculated parameters",
  ]);

  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;

    if (t === "Process") {
      currentCat = "";
      currentSysDesc = "";
      currentSection = null;
      continue;
    }

    if (
      t === "Products" ||
      t === "Waste treatment" ||
      t === "Materials/fuels" ||
      t === "Electricity/heat" ||
      t === "Waste to treatment"
    ) {
      currentSection = t;
      continue;
    }

    if (NON_EXTRACT_SECTIONS.has(t)) {
      currentSection = null;
      continue;
    }

    const cols = raw.split("\t");
    if (!currentSection) {
      const k = (cols[0] ?? "").trim();
      const v = (cols[1] ?? "").trim();
      if (k === "Category type") currentCat = v;
      if (k === "System description") currentSysDesc = v;
      continue;
    }

    const name = (cols[0] ?? "").trim();
    if (!name) continue; // skip comment continuation lines

    let unit = "";
    let wasteType = "";
    if (currentSection === "Products") {
      unit = (cols[2] ?? "").trim();
      wasteType = (cols[4] ?? "").trim();
    } else if (currentSection === "Waste treatment") {
      unit = (cols[2] ?? "").trim();
      wasteType = (cols[3] ?? "").trim();
    } else {
      // Materials/fuels, Electricity/heat, Waste to treatment: Name\tAmount\tDist\tP1\tP2\tP3\tUnit\tComment
      unit = (cols[6] ?? "").trim();
    }

    if (name && unit) {
      const key = `${name}||${unit}`;
      if (!seen.has(key)) {
        seen.set(
          key,
          makeEntry(name, unit, wasteType, currentSysDesc || "SimaPro Clipboard", currentCat)
        );
      }
    }
  }

  return [...seen.values()];
}

const NON_UNIT_TYPE_LABELS = new Set([
  "material", "energy", "transport", "processing", "use", "waste treatment",
  "unit process", "system", "system process",
  "原料", "能源", "运输", "处理", "使用", "废物处置", "单元过程", "系统过程",
]);

function detectListHeaderSchema(cols) {
  const lower = cols.map((c) => c.trim().toLowerCase());
  const idxName = lower.findIndex((c) => /^(name|process\s*name|名称|过程名称)$/.test(c));
  if (idxName < 0) return null;
  const idxUnit = lower.findIndex((c) => /^(unit|参考单位|单位)$/.test(c));
  const idxType = lower.findIndex((c) => /^(type|process\s*type|类型|过程类型)$/.test(c));
  const idxCat = lower.findIndex((c) => /^(category|目录|分类)$/.test(c));
  const idxWaste = lower.findIndex((c) => /^(waste\s*type|废物类型)$/.test(c));
  const idxProj = lower.findIndex((c) => /^(project|library|source|项目|来源库)$/.test(c));
  return { idxName, idxUnit, idxType, idxCat, idxWaste, idxProj };
}

async function extractFromPastedList(listPath) {
  const raw = await fs.readFile(listPath, "utf8");
  const clean = raw.replace(/^\uFEFF/, "");
  const allLines = clean.split(/\r?\n/);
  const lines = allLines.filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error("列表文件为空。");

  // 自动识别 SimaPro Ctrl+C 完整过程剪贴板格式
  const hasProcessBlock = lines.some((l) => l.trim() === "Process");
  const hasClipboardSection = lines.some((l) => {
    const t = l.trim();
    return t === "Products" || t === "Materials/fuels" || t === "Waste to treatment";
  });
  if (hasProcessBlock && hasClipboardSection) {
    return extractFromSimaProClipboard(allLines);
  }

  const first = lines[0];
  const sep = first.includes("\t") ? "\t" : first.includes(";") ? ";" : ",";
  const firstCols = parseCsvLine(first, sep).map((c) => c.trim());
  const schema = detectListHeaderSchema(firstCols);

  const seen = new Map();
  if (schema) {
    // 严格按表头语义解析（如 Name/Type/Category/Project 或 Name/Unit/...）
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i], sep).map((c) => c.trim());
      if (cols.length < 2) continue;
      const name = cols[schema.idxName] || "";
      if (!name) continue;
      const unit = schema.idxUnit >= 0 ? cols[schema.idxUnit] || "" : "";
      const pType = schema.idxType >= 0 ? cols[schema.idxType] || "" : "";
      const cat = schema.idxCat >= 0 ? cols[schema.idxCat] || "" : "";
      const waste = schema.idxWaste >= 0 ? cols[schema.idxWaste] || "" : "";
      const proj = schema.idxProj >= 0 ? cols[schema.idxProj] || "SimaPro List" : "SimaPro List";

      const key = `${name}||${unit}`;
      if (!seen.has(key)) {
        seen.set(key, makeEntry(name, unit, waste, proj, pType, cat));
      }
    }
  } else {
    // 无表头兼容：仅接受至少 2 列且第 2 列不是 Type/Category 标签的 Name\tUnit 行
    for (let i = 0; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i], sep).map((c) => c.trim());
      if (cols.length < 2) continue;
      const name = cols[0];
      const maybeUnit = cols[1];
      if (!name || !maybeUnit) continue;
      if (NON_UNIT_TYPE_LABELS.has(maybeUnit.toLowerCase())) {
        throw new Error(
          `检测到无表头列表第 2 列为过程类型 "${maybeUnit}" 而非参考单位。请保留 SimaPro 原生表头（如 Name\\tType\\tCategory\\tProject 或 Name\\tUnit），或复制完整过程（含 Products 行）后再提取。`
        );
      }
      const wasteType = cols.length >= 3 ? cols[2] : "";
      const project = cols.length >= 4 ? cols[3] : "SimaPro List";
      const key = `${name}||${maybeUnit}`;
      if (!seen.has(key)) {
        seen.set(key, makeEntry(name, maybeUnit, wasteType, project, "", ""));
      }
    }
  }

  const entries = [...seen.values()];
  if (entries.length === 0) {
    throw new Error(
      "未能从输入文本中提取到有效 SimaPro 过程条目（请勿粘贴纯说明文字或文献段落）。支持格式示例：① SimaPro 完整过程文本（含 Process / Products）；② 带表头列表（Name\\tUnit 或 Name\\tType\\tCategory\\tProject）；③ 无表头 4 列 Tab 分隔列表（过程名\\t单位\\t废物类型\\t来源库）。"
    );
  }
  return entries;
}

async function addMappingToDict(dictPath, aliasZh, exactName, unit, library) {
  const cleanAlias = String(aliasZh ?? "").trim();
  if (!cleanAlias) throw new Error("--alias 不能为空。");
  const cleanExact = assertPrintableAscii(String(exactName ?? "").trim(), "--exact");
  if (!cleanExact) throw new Error("--exact 不能为空。");
  const cleanUnit = assertPrintableAscii(String(unit ?? "").trim(), "--unit");
  if (!cleanUnit) throw new Error("--unit 不能为空。");
  const cleanLib = String(library ?? "").trim() || "本机 SimaPro 库";

  const rows = [];
  let exists = false;
  try {
    const raw = await fs.readFile(dictPath, "utf8");
    const clean = raw.replace(/^\uFEFF/, "");
    const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i], ",");
      if ((cols[0] ?? "").trim() === cleanAlias) {
        rows.push([cleanAlias, cleanExact, cleanUnit, cleanLib]);
        exists = true;
      } else if ((cols[0] ?? "").trim()) {
        rows.push([
          (cols[0] ?? "").trim(),
          (cols[1] ?? "").trim(),
          (cols[2] ?? "").trim(),
          (cols[3] ?? "").trim(),
        ]);
      }
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  if (!exists) {
    rows.push([cleanAlias, cleanExact, cleanUnit, cleanLib]);
  }

  const outLines = [
    "alias_zh,simapro_exact_name,unit,source_library",
    ...rows.map((r) => r.map((c) => csvEscape(c, ",")).join(",")),
  ];
  await fs.mkdir(path.dirname(path.resolve(dictPath)), { recursive: true });
  await fs.writeFile(dictPath, outLines.join("\n") + "\n", "utf8");
  console.log(
    `✅ 已${exists ? "更新" : "新增"}字典映射: "${cleanAlias}" -> "${cleanExact}" (${cleanUnit})，保存至 ${dictPath}`
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      "from-csv": { type: "string" },
      "from-list": { type: "string" },
      "from-clipboard": { type: "string" },
      out: { type: "string" },
      "add-mapping": { type: "boolean", default: false },
      dict: { type: "string" },
      alias: { type: "string" },
      exact: { type: "string" },
      unit: { type: "string" },
      library: { type: "string" },
    },
    strict: true,
  });

  if (values["add-mapping"]) {
    if (!values.dict || !values.alias || !values.exact || !values.unit) {
      printUsage();
      process.exit(1);
    }
    await addMappingToDict(values.dict, values.alias, values.exact, values.unit, values.library);
    return;
  }

  const listInput = values["from-list"] || values["from-clipboard"];
  if ((!values["from-csv"] && !listInput) || !values.out) {
    printUsage();
    process.exit(1);
  }

  const entries = values["from-csv"]
    ? await extractFromSimaProCsv(values["from-csv"])
    : await extractFromPastedList(listInput);

  if (entries.length === 0) {
    throw new Error("未从输入文件中提取到任何有效的背景过程条目。");
  }

  const payload = {
    generated_at: new Date().toISOString(),
    source_type: values["from-csv"] ? "simapro_csv" : "simapro_list_or_clipboard",
    count: entries.length,
    entries,
  };

  const outPath = path.resolve(values.out);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(payload, null, 2), "utf8");
  console.log(`✅ 成功提取 ${entries.length} 条本机背景过程，已生成索引: ${outPath}`);
}

main().catch((err) => {
  console.error(`❌ 背景库索引构建失败: ${err.message}`);
  process.exit(1);
});
