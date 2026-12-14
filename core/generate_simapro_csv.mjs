#!/usr/bin/env node
/**
 * SimaPro CSV 生成器（零第三方依赖）
 * 将结构化中文/双语 LCI JSON 转换为严格纯 ASCII 的 SimaPro 8.0.5 CSV，
 * 支持单过程与多过程内部引用校验、量纲校验、逗号小数、递归下降表达式语法检查，
 * 并同步生成带 4 级验收状态与数据来源追踪的纯中文映射核对单（*_mapping_checklist.md）。
 */

import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  normalizeCategoryTypeStrict,
  normalizeProcessTypeStrict,
  normalizeUncertaintyTypeStrict,
} from "./simapro_profiles.mjs";

const ALLOWED_TOP_KEYS = new Set([
  "project",
  "processes",
  "metadata",
  "notes",
  "functional_unit",
  "system_boundary",
  "assumptions",
]);

const ALLOWED_PROCESS_KEYS = new Set([
  "zh_name",
  "simapro_name",
  "category_type",
  "process_identifier",
  "type",
  "status",
  "geography",
  "time_period",
  "comment",
  "products",
  "waste_treatment",
  "materials_fuels",
  "electricity_heat",
  "waste_to_treatment",
  "resources",
  "emissions_air",
  "emissions_water",
  "emissions_soil",
  "final_waste_flows",
  "input_parameters",
  "calculated_parameters",
  "allocation_rules",
  "data_quality",
  "assumptions",
]);

const SUPPORTED_CSV_FORMAT_VERSIONS = new Set(["8.0.5", "8.0.4", "8.0.3", "8.0.2", "7.0.0", "9.0.0"]);
const VERIFIED_CSV_FORMAT_VERSIONS = new Set(["8.0.5"]);

const MATH_BUILTINS = new Set([
  "abs",
  "sqrt",
  "exp",
  "ln",
  "log",
  "min",
  "max",
  "round",
  "if",
  "sin",
  "cos",
  "tan",
  "pi",
  "e",
]);

const UNIT_DIMENSIONS = new Map([
  ["mg", { dim: "mass", factor: 1e-6 }],
  ["g", { dim: "mass", factor: 1e-3 }],
  ["kg", { dim: "mass", factor: 1 }],
  ["t", { dim: "mass", factor: 1000 }],
  ["J", { dim: "energy", factor: 1e-6 }],
  ["kJ", { dim: "energy", factor: 1e-3 }],
  ["MJ", { dim: "energy", factor: 1 }],
  ["GJ", { dim: "energy", factor: 1000 }],
  ["Wh", { dim: "energy", factor: 0.0036 }],
  ["kWh", { dim: "energy", factor: 3.6 }],
  ["MWh", { dim: "energy", factor: 3600 }],
  ["mL", { dim: "volume", factor: 1e-6 }],
  ["L", { dim: "volume", factor: 1e-3 }],
  ["l", { dim: "volume", factor: 1e-3 }],
  ["m3", { dim: "volume", factor: 1 }],
  ["kgkm", { dim: "transport", factor: 1e-3 }],
  ["tkm", { dim: "transport", factor: 1 }],
  ["cm2", { dim: "area", factor: 1e-4 }],
  ["m2", { dim: "area", factor: 1 }],
  ["ha", { dim: "area", factor: 1e4 }],
  ["km2", { dim: "area", factor: 1e6 }],
  ["mm", { dim: "length", factor: 1e-3 }],
  ["cm", { dim: "length", factor: 1e-2 }],
  ["m", { dim: "length", factor: 1 }],
  ["km", { dim: "length", factor: 1000 }],
  ["p", { dim: "count", factor: 1 }],
  ["item", { dim: "count", factor: 1 }],
  ["unit", { dim: "count", factor: 1 }],
]);

function printUsage() {
  console.error(
    [
      "用法:",
      "  node generate_simapro_csv.mjs --input <lci.json> --out <output.csv> [选项]",
      "",
      "选项:",
      "  --checklist <path>         映射核对单输出路径（默认：<out>_mapping_checklist.md）",
      "  --dict <path>              背景库名称字典 CSV（UTF-8: alias_zh,simapro_exact_name,unit,source_library）",
      "  --project <name>           覆盖 JSON 中的项目名称",
      "  --simapro-version <ver>    文件头 SimaPro 版本号（默认：9.5.0.0）",
      "  --delimiter <type>         semicolon（默认）或 comma",
      "  --decimal <type>           dot（默认）或 comma",
    ].join("\n")
  );
}

function assertPrintableAscii(value, fieldPath) {
  const str = String(value ?? "");
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      const ch = str[i];
      throw new Error(
        `字段 ${fieldPath} 包含非可打印 ASCII 字符 "${ch}" (U+${code
          .toString(16)
          .toUpperCase()
          .padStart(4, "0")})。为防止 SimaPro 导入乱码，CSV 内严禁包含中文、全角符号或换行符。`
      );
    }
  }
  return str;
}

function assertNonEmptyUnit(value, fieldPath) {
  const unit = assertPrintableAscii(String(value ?? "").trim(), fieldPath);
  if (!unit) {
    throw new Error(`字段 ${fieldPath}（单位）为必填项，不能为空。`);
  }
  return unit;
}

function assertNonEmptyAscii(value, fieldPath, label = "名称") {
  const s = assertPrintableAscii(String(value ?? "").trim(), fieldPath);
  if (!s) {
    throw new Error(`字段 ${fieldPath}（${label}）为必填项，不能为空（禁止生成空首列导致 SimaPro 导入失败）。`);
  }
  return s;
}

function assertValidProcessIdentifier(value, fieldPath) {
  const str = assertPrintableAscii(String(value ?? "").trim(), fieldPath);
  if (!/^[A-Za-z0-9]+$/.test(str)) {
    throw new Error(
      `字段 ${fieldPath} ("${str}") 无效：SimaPro Process identifier 仅允许纯英文字母与数字（禁止下划线 _、连字符 - 或空格）。`
    );
  }
  return str;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function findClosestName(target, candidates) {
  let best = null;
  let bestDist = Infinity;
  const tLower = target.toLowerCase();
  for (const c of candidates) {
    const d = levenshtein(tLower, c.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return { best, dist: bestDist };
}

function tokenizeExpression(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const match = expr.slice(i).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
      if (!match) return { error: `无法解析数字片段 "${expr.slice(i, i + 10)}"` };
      tokens.push({ type: "NUM", value: match[0] });
      i += match[0].length;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const match = expr.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
      tokens.push({ type: "ID", value: match[0] });
      i += match[0].length;
      continue;
    }
    if ("+-*/^(),".includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
    return { error: `表达式包含非法字符 "${ch}"` };
  }
  return { tokens };
}

function validateExpressionSyntax(rawExpr, decimalSep, definedParams) {
  const exprForCheck = decimalSep === "," ? rawExpr.replace(/(\d),(\d)/g, "$1.$2") : rawExpr;
  const tokRes = tokenizeExpression(exprForCheck);
  if (tokRes.error) return { ok: false, reason: tokRes.error };
  const tokens = tokRes.tokens;
  if (tokens.length === 0) return { ok: false, reason: "表达式不能为空" };

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpr() {
    if (!parseTerm()) return false;
    while (peek() && (peek().type === "+" || peek().type === "-")) {
      consume();
      if (!parseTerm()) return false;
    }
    return true;
  }

  function parseTerm() {
    if (!parsePower()) return false;
    while (peek() && (peek().type === "*" || peek().type === "/")) {
      consume();
      if (!parsePower()) return false;
    }
    return true;
  }

  function parsePower() {
    if (!parseUnary()) return false;
    while (peek() && peek().type === "^") {
      consume();
      if (!parseUnary()) return false;
    }
    return true;
  }

  function parseUnary() {
    if (peek() && (peek().type === "+" || peek().type === "-")) {
      consume();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const t = peek();
    if (!t) return false;
    if (t.type === "NUM") {
      consume();
      return true;
    }
    if (t.type === "ID") {
      consume();
      if (peek() && peek().type === "(") {
        consume();
        if (peek() && peek().type !== ")") {
          if (!parseExpr()) return false;
          while (peek() && peek().type === ",") {
            consume();
            if (!parseExpr()) return false;
          }
        }
        if (!peek() || peek().type !== ")") return false;
        consume();
      }
      return true;
    }
    if (t.type === "(") {
      consume();
      if (!parseExpr()) return false;
      if (!peek() || peek().type !== ")") return false;
      consume();
      return true;
    }
    return false;
  }

  if (!parseExpr() || pos !== tokens.length) {
    return { ok: false, reason: `表达式 "${rawExpr}" 语法不完整或括号/运算符不匹配` };
  }

  if (definedParams) {
    const unknown = tokens
      .filter((t) => t.type === "ID")
      .map((t) => t.value)
      .filter((id) => !MATH_BUILTINS.has(id.toLowerCase()) && !definedParams.has(id));
    if (unknown.length > 0) {
      return {
        ok: false,
        reason: `表达式 "${rawExpr}" 引用了未定义的参数: ${[...new Set(unknown)].join(", ")}`,
      };
    }
  }
  return { ok: true };
}

function csvEscape(value, sep) {
  const s = String(value ?? "");
  if (s.includes(sep) || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function formatRow(fields, sep, fieldContext) {
  return fields
    .map((f, idx) => csvEscape(assertPrintableAscii(f, `${fieldContext}[${idx}]`), sep))
    .join(sep);
}

function formatAmount(val, decimalSep, fieldPath, opts = {}) {
  const { requirePositive = false, definedParams = null } = opts;
  if (val === null || val === undefined || val === "") {
    throw new Error(`字段 ${fieldPath} 不能为空。`);
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      throw new Error(`字段 ${fieldPath} 不是有效有限数字: ${val}`);
    }
    if (requirePositive && val <= 0) {
      throw new Error(`字段 ${fieldPath}（参考产出数量）必须大于 0，当前值: ${val}`);
    }
    const s = String(val);
    return decimalSep === "," ? s.replace(".", ",") : s;
  }
  const str = assertPrintableAscii(String(val).trim(), fieldPath);
  if (!str) {
    throw new Error(`字段 ${fieldPath} 不能为空。`);
  }

  if (decimalSep === ".") {
    if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(str)) {
      throw new Error(`字段 ${fieldPath} 包含千分位逗号 "${str}"，请改为纯数字。`);
    }
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(str)) {
      const num = Number(str);
      if (requirePositive && num <= 0) {
        throw new Error(`字段 ${fieldPath}（参考产出数量）必须大于 0，当前值: ${str}`);
      }
      return str;
    }
  } else {
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(str)) {
      throw new Error(`字段 ${fieldPath} 包含千分位点号 "${str}"，请改为纯数字。`);
    }
    if (/^-?\d+(,\d+)?([eE][+-]?\d+)?$/.test(str)) {
      const num = Number(str.replace(",", "."));
      if (requirePositive && num <= 0) {
        throw new Error(`字段 ${fieldPath}（参考产出数量）必须大于 0，当前值: ${str}`);
      }
      return str;
    }
    if (/^-?\d+\.\d+([eE][+-]?\d+)?$/.test(str)) {
      const num = Number(str);
      if (requirePositive && num <= 0) {
        throw new Error(`字段 ${fieldPath}（参考产出数量）必须大于 0，当前值: ${str}`);
      }
      return str.replace(".", ",");
    }
  }

  const exprRes = validateExpressionSyntax(str, decimalSep, definedParams);
  if (!exprRes.ok) {
    throw new Error(`字段 ${fieldPath} 无效：${exprRes.reason}`);
  }
  return str;
}

function parseCsvLine(line, sep = ",") {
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
  if (inQuotes) {
    throw new Error(`CSV 行存在未闭合的双引号: ${line}`);
  }
  result.push(current);
  return result;
}

async function loadDictionary(dictPath) {
  const raw = await fs.readFile(dictPath, "utf8");
  const clean = raw.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw new Error(`字典文件为空: ${dictPath}`);
  }
  const header = parseCsvLine(lines[0], ",").map((h) => h.trim());
  const expected = ["alias_zh", "simapro_exact_name", "unit", "source_library"];
  for (const col of expected) {
    if (!header.includes(col)) {
      throw new Error(`字典文件缺少必要列 "${col}"，实际表头: ${header.join(", ")}`);
    }
  }
  const idxAlias = header.indexOf("alias_zh");
  const idxExact = header.indexOf("simapro_exact_name");
  const idxUnit = header.indexOf("unit");
  const idxLib = header.indexOf("source_library");
  const idxStale = header.indexOf("stale");

  const map = new Map();
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i], ",");
    const alias = (cols[idxAlias] ?? "").trim();
    const exact = (cols[idxExact] ?? "").trim();
    const unit = (cols[idxUnit] ?? "").trim();
    const lib = (cols[idxLib] ?? "").trim();
    const stale = idxStale >= 0 && String(cols[idxStale] ?? "").trim().toLowerCase() === "true";
    if (!alias || !exact) continue;
    assertPrintableAscii(exact, `dict[${i + 1}].simapro_exact_name`);
    assertNonEmptyUnit(unit, `dict[${i + 1}].unit`);
    map.set(alias, {
      alias_zh: alias,
      simapro_exact_name: exact,
      unit,
      source_library: lib,
      stale,
    });
  }
  return map;
}

function checkUnitCompatibility(inputUnit, targetUnit, contextDesc) {
  if (!targetUnit || inputUnit === targetUnit) {
    return { ok: true, sameDim: false, ratio: 1, warning: null };
  }
  const dIn = UNIT_DIMENSIONS.get(inputUnit);
  const dOut = UNIT_DIMENSIONS.get(targetUnit);
  if (dIn && dOut) {
    if (dIn.dim !== dOut.dim) {
      return {
        ok: false,
        sameDim: false,
        ratio: null,
        error: `[量纲不符] ${contextDesc}：输入单位 "${inputUnit}" (${dIn.dim}) 与目标参考单位 "${targetUnit}" (${dOut.dim}) 量纲不同，已阻断生成！`,
      };
    }
    const ratio = dIn.factor / dOut.factor;
    return {
      ok: true,
      sameDim: true,
      ratio,
      warning: `[同量纲单位不一致] ${contextDesc}：输入单位 "${inputUnit}"，目标参考单位 "${targetUnit}"（换算参考：1 ${inputUnit} = ${ratio} ${targetUnit}），请核实换算！`,
    };
  }
  return {
    ok: true,
    sameDim: false,
    ratio: null,
    warning: `[单位不一致] ${contextDesc}：输入单位 "${inputUnit}"，目标参考单位 "${targetUnit}"，请核实量纲与换算！`,
  };
}

function parseAllocationPct(raw) {
  const s = String(raw ?? "").trim();
  const m = s.match(/^(-?\d+(?:[.,]\d+)?)\s*%?$/);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function hasNonUndefinedDistribution(item) {
  const uType = String(item?.uncertainty_type || "Undefined").trim();
  if (uType && uType.toLowerCase() !== "undefined") return true;
  for (const k of ["param1", "param2", "param3"]) {
    const raw = item?.[k];
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const n = Number(String(raw).replace(",", "."));
    if (!Number.isFinite(n) || n !== 0) return true;
  }
  return false;
}

function makePlaceholderSlug(item, fallbackLabel) {
  const raw = item.ascii_slug || item.slug || item.search_hint || item.zh_name || item.name || "";
  const asciiPart = String(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `TODO_LINK__${asciiPart || String(fallbackLabel || "item")}`;
}

function looksLikeExternalLibraryName(name) {
  if (name.includes("{") && name.includes("}") && name.includes("|")) return true;
  if (/\/[A-Z0-9-]+\s+(Mass|Economic|Energy)\b/i.test(name)) return true;
  if (/System\s*-\s*Copied from\b/i.test(name)) return true;
  if (/\b(EU-27|RER|GLO|US|CN)\s+[US]\b/.test(name)) return true;
  return false;
}

function buildStubProcessLines(stub, idx, sep, decimalSep) {
  const lines = [];
  const isWaste = stub.categoryType === "waste treatment";

  lines.push("Process");
  lines.push("Category type", stub.categoryType);
  lines.push("Type", "Unit process");
  lines.push("Process name", stub.name);
  lines.push("Status", "To be reviewed");
  lines.push("Geography", "GLO");
  lines.push("Comment", "Auto-generated placeholder stub; replace in SimaPro using mapping checklist");
  lines.push("");

  if (isWaste) {
    lines.push("Waste treatment");
    lines.push(
      formatRow(
        [
          stub.name,
          stub.unit,
          formatAmount(1, decimalSep, `stub[${idx}].amount`, { requirePositive: true }),
          "All waste types",
          "Others",
          "Placeholder",
        ],
        sep,
        `stub[${idx}].waste_treatment`
      )
    );
  } else {
    lines.push("Products");
    lines.push(
      formatRow(
        [
          stub.name,
          stub.unit,
          formatAmount(1, decimalSep, `stub[${idx}].amount`, { requirePositive: true }),
          "100%",
          "not defined",
          "Others",
          "Placeholder",
        ],
        sep,
        `stub[${idx}].products`
      )
    );
  }

  lines.push("");
  lines.push("End");
  lines.push("");
  return lines;
}

function checkUnknownKeys(obj, allowedSet, pathLabel) {
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      let hint = "";
      if (key.toLowerCase() === "transport") {
        hint = '提示：SimaPro CSV 没有独立的 "transport" 块，请将运输项写入 "materials_fuels"（单位通常为 tkm 或 kgkm）。';
      }
      throw new Error(
        `${pathLabel} 包含不受支持的未知字段 "${key}"。${hint} 支持的字段为: ${[...allowedSet].join(", ")}`
      );
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      out: { type: "string" },
      checklist: { type: "string" },
      dict: { type: "string" },
      project: { type: "string" },
      "simapro-version": { type: "string", default: "9.5.0.0" },
      "csv-format-version": { type: "string", default: "8.0.5" },
      "unit-mismatch-mode": { type: "string", default: "warn" },
      delimiter: { type: "string", default: "semicolon" },
      decimal: { type: "string", default: "dot" },
      "date-separator": { type: "string", default: "-" },
      "short-date-format": { type: "string", default: "yyyy-MM-dd" },
    },
    strict: true,
  });

  if (!values.input || !values.out) {
    printUsage();
    process.exit(1);
  }

  const sep = values.delimiter === "comma" ? "," : ";";
  const sepLabel = values.delimiter === "comma" ? "Comma" : "Semicolon";
  const decimalSep = values.decimal === "comma" ? "," : ".";
  const simaproVer = assertPrintableAscii(values["simapro-version"], "--simapro-version");
  const csvFormatVer = assertPrintableAscii(values["csv-format-version"], "--csv-format-version");
  if (!SUPPORTED_CSV_FORMAT_VERSIONS.has(csvFormatVer)) {
    throw new Error(
      `--csv-format-version "${csvFormatVer}" 不在受支持格式白名单 (${[
        ...SUPPORTED_CSV_FORMAT_VERSIONS,
      ].join(", ")}) 内，已阻断生成。`
    );
  }
  const unitMismatchMode = String(values["unit-mismatch-mode"] || "warn").trim().toLowerCase();
  if (!["warn", "convert", "block"].includes(unitMismatchMode)) {
    throw new Error(`--unit-mismatch-mode 无效 ("${unitMismatchMode}")，仅支持 warn / convert / block。`);
  }

  const inputRaw = await fs.readFile(values.input, "utf8");
  const data = JSON.parse(inputRaw.replace(/^\uFEFF/, ""));
  checkUnknownKeys(data, ALLOWED_TOP_KEYS, "顶层 JSON");

  const processes = data.processes;
  if (!Array.isArray(processes) || processes.length === 0) {
    throw new Error("输入 JSON 必须包含非空的 processes 数组。");
  }

  const dictMap = values.dict ? await loadDictionary(values.dict) : null;
  const projectName = values.project || data.project || "Unnamed Project";

  const seenPrecheckNames = new Set();
  const internalOutputs = new Map();
  for (let pIdx = 0; pIdx < processes.length; pIdx++) {
    const proc = processes[pIdx];
    checkUnknownKeys(proc, ALLOWED_PROCESS_KEYS, `processes[${pIdx}]`);
    const pNameTrim = String(proc.simapro_name || "").trim();
    if (pNameTrim) {
      if (seenPrecheckNames.has(pNameTrim)) {
        throw new Error(`检测到重复的 Process 名称 "${pNameTrim}"，这会导致 SimaPro 导入时互相覆盖。`);
      }
      seenPrecheckNames.add(pNameTrim);
    }
    const categoryType = String(proc.category_type || "material");
    const isWaste = categoryType.toLowerCase() === "waste treatment";
    const outList = isWaste ? proc.waste_treatment || proc.products : proc.products;
    if (Array.isArray(outList)) {
      for (const o of outList) {
        if (o && o.simapro_name && String(o.simapro_name).trim()) {
          const outKey = String(o.simapro_name).trim();
          const curProcName = proc.simapro_name || `processes[${pIdx}]`;
          if (internalOutputs.has(outKey)) {
            const prev = internalOutputs.get(outKey);
            throw new Error(
              `检测到多个过程声明了同名输出 "${outKey}"（"${prev.processName}" 与 "${curProcName}"），会导致内部连接歧义与静默覆盖，请区分产品输出名。`
            );
          }
          internalOutputs.set(outKey, {
            processName: curProcName,
            unit: String(o.unit ?? "").trim(),
            categoryType,
          });
        }
      }
    }
  }
  const internalOutputNames = [...internalOutputs.keys()];

  const seenProcessNames = new Set();
  const mainCsvLines = [];
  const stubMap = new Map();

  const matchedItems = [];
  const staleMatchedItems = [];
  const unverifiedExternalItems = [];
  const placeholderItems = [];
  const directEmissions = [];
  const massBalanceSummary = [];
  const warnings = [];
  if (!VERIFIED_CSV_FORMAT_VERSIONS.has(csvFormatVer)) {
    warnings.push(
      `CSV Format version "${csvFormatVer}" 尚未在本机 SimaPro 实机验证（当前仅 8.0.5 已于 SimaPro 9.0.0.48 实机验证），导入前请先在测试项目预览。`
    );
  }
  const processSummary = [];
  const paramSummary = [];

  for (let pIdx = 0; pIdx < processes.length; pIdx++) {
    const proc = processes[pIdx];
    const pPrefix = `processes[${pIdx}]`;

    if (!proc.simapro_name || !String(proc.simapro_name).trim()) {
      throw new Error(`${pPrefix}.simapro_name 不能为空（且必须为纯 ASCII）。`);
    }
    const procName = assertPrintableAscii(String(proc.simapro_name).trim(), `${pPrefix}.simapro_name`);
    if (seenProcessNames.has(procName)) {
      throw new Error(`检测到重复的 Process 名称 "${procName}"，这会导致 SimaPro 导入时互相覆盖。`);
    }
    seenProcessNames.add(procName);

    const rawCat = assertPrintableAscii(proc.category_type || "material", `${pPrefix}.category_type`);
    const catCheck = normalizeCategoryTypeStrict(rawCat);
    if (!catCheck.ok) {
      throw new Error(`${pPrefix}.category_type 无效：${catCheck.error}`);
    }
    const categoryType = catCheck.value;
    const isWasteTreatment = categoryType === "waste treatment";
    const procId = proc.process_identifier
      ? assertValidProcessIdentifier(proc.process_identifier, `${pPrefix}.process_identifier`)
      : "";
    const rawType = assertPrintableAscii(proc.type || "Unit process", `${pPrefix}.type`);
    const typeCheck = normalizeProcessTypeStrict(rawType);
    if (!typeCheck.ok) {
      throw new Error(`${pPrefix}.type 无效：${typeCheck.error}`);
    }
    const procType = typeCheck.value;
    const status = assertPrintableAscii(proc.status || "To be reviewed", `${pPrefix}.status`);
    const geography = assertPrintableAscii(proc.geography || "CN", `${pPrefix}.geography`);
    const timePeriod = assertPrintableAscii(proc.time_period || "", `${pPrefix}.time_period`);
    const comment = assertPrintableAscii(proc.comment || "Generated by simapro-lca-assistant", `${pPrefix}.comment`);

    const localParams = new Set();
    if (Array.isArray(proc.input_parameters)) {
      for (const p of proc.input_parameters) {
        if (p && p.name) localParams.add(String(p.name).trim());
      }
    }
    if (Array.isArray(proc.calculated_parameters)) {
      for (const p of proc.calculated_parameters) {
        if (p && p.name) localParams.add(String(p.name).trim());
      }
    }

    const outputList = isWasteTreatment ? proc.waste_treatment || proc.products : proc.products;
    if (!Array.isArray(outputList) || outputList.length === 0) {
      throw new Error(
        `${pPrefix} 必须包含至少一个输出项（${isWasteTreatment ? "waste_treatment / products" : "products"}）。`
      );
    }

    processSummary.push({
      zh_name: proc.zh_name || procName,
      simapro_name: procName,
      category_type: categoryType,
      geography,
    });

    mainCsvLines.push("Process");
    mainCsvLines.push("Category type", categoryType);
    if (procId) mainCsvLines.push("Process identifier", procId);
    mainCsvLines.push("Type", procType);
    mainCsvLines.push("Process name", procName);
    mainCsvLines.push("Status", status);
    mainCsvLines.push("Geography", geography);
    if (timePeriod) mainCsvLines.push("Time period", timePeriod);
    if (proc.allocation_rules && String(proc.allocation_rules).trim()) {
      mainCsvLines.push(
        "Allocation rules",
        assertPrintableAscii(String(proc.allocation_rules).trim(), `${pPrefix}.allocation_rules`)
      );
    }
    if (comment) mainCsvLines.push("Comment", comment);
    mainCsvLines.push("");

    if (isWasteTreatment) {
      mainCsvLines.push("Waste treatment");
      for (let i = 0; i < outputList.length; i++) {
        const wt = outputList[i];
        const fCtx = `${pPrefix}.waste_treatment[${i}]`;
        const row = [
          assertNonEmptyAscii(wt.simapro_name, `${fCtx}.simapro_name`, "废物处置参考流名称"),
          assertNonEmptyUnit(wt.unit, `${fCtx}.unit`),
          formatAmount(wt.amount, decimalSep, `${fCtx}.amount`, {
            requirePositive: true,
            definedParams: localParams,
          }),
          assertPrintableAscii(wt.waste_type || "All waste types", `${fCtx}.waste_type`),
          assertPrintableAscii(wt.category || "Others", `${fCtx}.category`),
          assertPrintableAscii(wt.comment || "", `${fCtx}.comment`),
        ];
        mainCsvLines.push(formatRow(row, sep, fCtx));
      }
    } else {
      if (outputList.length === 1) {
        const rawAlloc = String(outputList[0].allocation ?? "").trim();
        if (rawAlloc) {
          const pct = parseAllocationPct(rawAlloc);
          if (pct === null || pct < 99.9 || pct > 100.1) {
            throw new Error(
              `${pPrefix}.products[0].allocation ("${rawAlloc}") 无效：单输出产品无其他联产品可分摊，分配比例必须为 100%。`
            );
          }
        }
      } else if (outputList.length > 1) {
        let sumPct = 0;
        for (let i = 0; i < outputList.length; i++) {
          const rawAlloc = String(outputList[i].allocation ?? "").trim();
          if (!rawAlloc) {
            throw new Error(
              `${pPrefix}.products[${i}] 存在多个联产品输出时必须显式填写 allocation（禁止静默默认 100%）。`
            );
          }
          const pct = parseAllocationPct(rawAlloc);
          if (pct === null) {
            throw new Error(
              `${pPrefix}.products[${i}].allocation ("${rawAlloc}") 不是合法数字百分比（多联产品模式下禁止填入非数字文本绕过合计校验）。`
            );
          }
          if (pct <= 0 || pct > 100) {
            throw new Error(
              `${pPrefix}.products[${i}].allocation ("${rawAlloc}") 超出合理范围 (0, 100%]。`
            );
          }
          sumPct += pct;
        }
        if (sumPct < 99.9 || sumPct > 100.1) {
          throw new Error(
            `${pPrefix}.products 多联产品分配比例合计为 ${sumPct.toFixed(2)}%（必须接近 100%，禁止多个 100% 重复计算）。`
          );
        }
        if (!proc.allocation_rules || !String(proc.allocation_rules).trim()) {
          warnings.push(
            `过程 "${proc.zh_name || procName}" 存在 ${outputList.length} 个联产品但未填写分配依据 (allocation_rules)，正式研究须说明避免分配或分配依据。`
          );
        }
      }
      mainCsvLines.push("Products");
      for (let i = 0; i < outputList.length; i++) {
        const prod = outputList[i];
        const fCtx = `${pPrefix}.products[${i}]`;
        const allocStr =
          outputList.length === 1 ? String(prod.allocation ?? "").trim() || "100%" : prod.allocation;
        const row = [
          assertNonEmptyAscii(prod.simapro_name, `${fCtx}.simapro_name`, "产品输出名称"),
          assertNonEmptyUnit(prod.unit, `${fCtx}.unit`),
          formatAmount(prod.amount, decimalSep, `${fCtx}.amount`, {
            requirePositive: true,
            definedParams: localParams,
          }),
          assertPrintableAscii(allocStr, `${fCtx}.allocation`),
          assertPrintableAscii(prod.waste_type || "not defined", `${fCtx}.waste_type`),
          assertPrintableAscii(String(prod.category || "").trim() || "Others", `${fCtx}.category`),
          assertPrintableAscii(prod.comment || "", `${fCtx}.comment`),
        ];
        mainCsvLines.push(formatRow(row, sep, fCtx));
      }
    }
    mainCsvLines.push("");

    const techSections = [
      { key: "materials_fuels", title: "Materials/fuels", stubCategory: "material" },
      { key: "electricity_heat", title: "Electricity/heat", stubCategory: "energy" },
      { key: "waste_to_treatment", title: "Waste to treatment", stubCategory: "waste treatment" },
    ];

    for (const sec of techSections) {
      const items = proc[sec.key];
      if (!Array.isArray(items) || items.length === 0) continue;
      mainCsvLines.push(sec.title);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const fCtx = `${pPrefix}.${sec.key}[${i}]`;
        const zhName = item.zh_name || item.name || item.simapro_name || `项_${i + 1}`;
        const unit = assertNonEmptyUnit(item.unit, `${fCtx}.unit`);
        let finalUnit = unit;
        let amountStr = formatAmount(item.amount, decimalSep, `${fCtx}.amount`, {
          definedParams: localParams,
        });
        const dataSource = item.data_source || "未标注";

        const applyUnitCheck = (unitCheck, labelDesc) => {
          if (!unitCheck.ok) throw new Error(unitCheck.error);
          if (unitCheck.sameDim) {
            if (unitMismatchMode === "block") {
              throw new Error(
                `[同量纲单位未统一] ${labelDesc}：输入 "${unit}" 与目标 "${unitCheck.targetUnit}" 不一致。请开启“按标准系数自动换算”或在草稿模式显式放行。`
              );
            }
            if (unitMismatchMode === "convert" && Number.isFinite(unitCheck.ratio)) {
              if (hasNonUndefinedDistribution(item)) {
                throw new Error(
                  `[含分布参数阻断自动换算] ${labelDesc}：该行设置了不确定性分布 (${
                    item.uncertainty_type || "param1..3"
                  })，自动换算不会同步缩放分布参数，已阻断以防量级错位！请手工统一为 "${unitCheck.targetUnit}" 后再导出。`
                );
              }
              const rawAmt = String(item.amount ?? "").trim();
              const numVal = Number(rawAmt.replace(",", "."));
              const isPlainNum = /^-?\d+([.,]\d+)?([eE][+-]?\d+)?$/.test(rawAmt) && Number.isFinite(numVal);
              const ratioStr =
                decimalSep === "," ? String(unitCheck.ratio).replace(".", ",") : String(unitCheck.ratio);
              const rawExpr = isPlainNum
                ? formatAmount(Number((numVal * unitCheck.ratio).toPrecision(12)), decimalSep, `${fCtx}.amount`)
                : `(${amountStr}) * ${ratioStr}`;
              const converted = formatAmount(rawExpr, decimalSep, `${fCtx}.amount`, {
                definedParams: localParams,
              });
              const convNote = `[已自动换算] ${labelDesc}：${amountStr} ${unit} -> ${converted} ${unitCheck.targetUnit} (系数 *${ratioStr})`;
              warnings.push(convNote);
              amountStr = converted;
              finalUnit = unitCheck.targetUnit;
              return `${dataSource}（原 ${rawAmt} ${unit} * ${ratioStr}）`;
            }
            if (unitCheck.warning) warnings.push(unitCheck.warning);
          } else if (unitCheck.warning) {
            if (unitMismatchMode === "block" || unitMismatchMode === "convert") {
              throw new Error(
                `[未知单位不匹配阻断] ${labelDesc}：输入 "${unit}" 与目标 "${unitCheck.targetUnit || "未知"}" 无法确认可换算量纲，已阻断！请统一单位或切换草稿模式。`
              );
            }
            warnings.push(unitCheck.warning);
          }
          return dataSource;
        };

        let targetName = "";
        let isPlaceholder = false;
        const explicitInternal = item.ref_type === "internal" || item.internal_ref === true;
        const explicitExternal = item.ref_type === "external";
        const explicitSimaProName =
          item.simapro_name && String(item.simapro_name).trim()
            ? assertPrintableAscii(String(item.simapro_name).trim(), `${fCtx}.simapro_name`)
            : "";

        if (explicitInternal && !explicitSimaProName) {
          throw new Error(
            `字段 ${fCtx} 声明为 ref_type="internal"（内部引用），但未填写目标过程输出名称 simapro_name。`
          );
        }

        if (explicitSimaProName && !explicitSimaProName.startsWith("TODO_LINK__")) {
          targetName = explicitSimaProName;
          if (!explicitExternal && internalOutputs.has(targetName)) {
            const upstream = internalOutputs.get(targetName);
            const unitCheck = checkUnitCompatibility(
              unit,
              upstream.unit,
              `内部引用 "${proc.zh_name || procName}" -> "${targetName}"`
            );
            unitCheck.targetUnit = upstream.unit;
            const traceSource = applyUnitCheck(unitCheck, `内部引用 "${targetName}"`);
            matchedItems.push({
              process: proc.zh_name || procName,
              zh_name: zhName,
              simapro_exact_name: targetName,
              amount: amountStr,
              unit: finalUnit,
              source_library: `内部上游过程 (${upstream.processName})`,
              data_source: traceSource,
            });
          } else if (explicitInternal) {
            const { best } = findClosestName(targetName, internalOutputNames);
            throw new Error(
              `字段 ${fCtx}.simapro_name 声明为内部引用 "${targetName}"，但未在任何上游过程的输出中找到。${
                best ? `最接近的上游产品名为 "${best}"。` : ""
              }`
            );
          } else if (explicitExternal || looksLikeExternalLibraryName(targetName)) {
            const extNote = `外部过程未经本机库核验（需核实版本/地理/模型/单位）："${targetName}"`;
            warnings.push(extNote);
            unverifiedExternalItems.push({
              process: proc.zh_name || procName,
              zh_name: zhName,
              simapro_exact_name: targetName,
              amount: amountStr,
              unit: finalUnit,
              data_source: dataSource,
            });
            matchedItems.push({
              process: proc.zh_name || procName,
              zh_name: zhName,
              simapro_exact_name: targetName,
              amount: amountStr,
              unit: finalUnit,
              source_library: "未经本机库核验的外部过程（待核实）",
              data_source: dataSource,
            });
          } else {
            const { best } = findClosestName(targetName, internalOutputNames);
            throw new Error(
              `字段 ${fCtx}.simapro_name ("${targetName}") 既不匹配同文件内任何上游过程输出，也不含外部库特征且未通过 --dict 匹配。${
                best ? `如果你要引用上游过程，请确认是否拼错（最接近的产品名："${best}"）；` : ""
              }如果是背景库过程，请使用 --dict 字典或留空改用 TODO_LINK__ 占位符。`
            );
          }
        } else if (explicitSimaProName && explicitSimaProName.startsWith("TODO_LINK__")) {
          targetName = explicitSimaProName;
          isPlaceholder = true;
          placeholderItems.push({
            process: proc.zh_name || procName,
            zh_name: zhName,
            placeholder: targetName,
            amount: amountStr,
            unit: finalUnit,
            search_hint: item.search_hint || "-",
            data_source: dataSource,
          });
        } else if (dictMap && dictMap.has(zhName) && !explicitInternal) {
          const hit = dictMap.get(zhName);
          targetName = hit.simapro_exact_name;
          const unitCheck = checkUnitCompatibility(
            unit,
            hit.unit,
            `过程 "${proc.zh_name || procName}" 中的 "${zhName}"`
          );
          unitCheck.targetUnit = hit.unit;
          const traceSource = applyUnitCheck(unitCheck, `字典匹配 "${zhName}"`);
          if (hit.stale) {
            warnings.push(
              `[过期映射待重核] 过程 "${proc.zh_name || procName}" 中的 "${zhName}" 沿用了过期字典 "${targetName}"（原索引已清空/变更），须重新核实！`
            );
            staleMatchedItems.push({
              process: proc.zh_name || procName,
              zh_name: zhName,
              simapro_exact_name: targetName,
              unit: finalUnit,
            });
          }
          matchedItems.push({
            process: proc.zh_name || procName,
            zh_name: zhName,
            simapro_exact_name: targetName,
            amount: amountStr,
            unit: finalUnit,
            source_library: hit.stale
              ? `${hit.source_library || "-"}（⚠️ 过期映射·待重核）`
              : hit.source_library || "-",
            data_source: traceSource,
          });
        } else {
          const secTag = sec.stubCategory.replace(/[^a-z0-9]+/g, "_");
          targetName = makePlaceholderSlug(item, `p${pIdx + 1}_${secTag}_${i + 1}`);
          isPlaceholder = true;
          placeholderItems.push({
            process: proc.zh_name || procName,
            zh_name: zhName,
            placeholder: targetName,
            amount: amountStr,
            unit: finalUnit,
            search_hint: item.search_hint || "-",
            data_source: dataSource,
          });
        }

        if (isPlaceholder) {
          if (seenProcessNames.has(targetName)) {
            throw new Error(`占位符名称 "${targetName}" 与主过程名冲突。`);
          }
          if (stubMap.has(targetName)) {
            const existing = stubMap.get(targetName);
            if (existing.categoryType !== sec.stubCategory || existing.unit !== finalUnit) {
              throw new Error(
                `占位符 "${targetName}" 发生冲突：此前在 ${existing.sourceCtx} 中定义为 (${existing.categoryType}, ${existing.unit})，而 ${fCtx} 中为 (${sec.stubCategory}, ${finalUnit})。请使用不同的 ascii_slug 或 simapro_name 区分！`
              );
            }
          } else {
            stubMap.set(targetName, {
              name: targetName,
              unit: finalUnit,
              categoryType: sec.stubCategory,
              sourceCtx: fCtx,
            });
          }
        }

        const uTypeCheck = normalizeUncertaintyTypeStrict(item.uncertainty_type || "Undefined");
        if (!uTypeCheck.ok) {
          throw new Error(`${fCtx}.uncertainty_type 无效：${uTypeCheck.error}`);
        }
        const row = [
          targetName,
          finalUnit,
          amountStr,
          uTypeCheck.value,
          formatAmount(item.param1 ?? 0, decimalSep, `${fCtx}.param1`),
          formatAmount(item.param2 ?? 0, decimalSep, `${fCtx}.param2`),
          formatAmount(item.param3 ?? 0, decimalSep, `${fCtx}.param3`),
          assertPrintableAscii(item.comment || "", `${fCtx}.comment`),
        ];
        mainCsvLines.push(formatRow(row, sep, fCtx));
      }
      mainCsvLines.push("");
    }

    const bioSections = [
      { key: "resources", title: "Resources" },
      { key: "emissions_air", title: "Emissions to air" },
      { key: "emissions_water", title: "Emissions to water" },
      { key: "emissions_soil", title: "Emissions to soil" },
      { key: "final_waste_flows", title: "Final waste flows" },
    ];

    for (const sec of bioSections) {
      const items = proc[sec.key];
      if (!Array.isArray(items) || items.length === 0) continue;
      mainCsvLines.push(sec.title);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const fCtx = `${pPrefix}.${sec.key}[${i}]`;
        const rawSub = String(item.sub_compartment ?? "").trim();
        const subCompartment =
          rawSub.toLowerCase() === "unspecified"
            ? ""
            : assertPrintableAscii(rawSub, `${fCtx}.sub_compartment`);
        const bioUTypeCheck = normalizeUncertaintyTypeStrict(item.uncertainty_type || "Undefined");
        if (!bioUTypeCheck.ok) {
          throw new Error(`${fCtx}.uncertainty_type 无效：${bioUTypeCheck.error}`);
        }
        const row = [
          assertNonEmptyAscii(item.simapro_name, `${fCtx}.simapro_name`, "物质/排放名称"),
          subCompartment,
          assertNonEmptyUnit(item.unit, `${fCtx}.unit`),
          formatAmount(item.amount, decimalSep, `${fCtx}.amount`, { definedParams: localParams }),
          bioUTypeCheck.value,
          formatAmount(item.param1 ?? 0, decimalSep, `${fCtx}.param1`),
          formatAmount(item.param2 ?? 0, decimalSep, `${fCtx}.param2`),
          formatAmount(item.param3 ?? 0, decimalSep, `${fCtx}.param3`),
          assertPrintableAscii(item.comment || "", `${fCtx}.comment`),
        ];
        mainCsvLines.push(formatRow(row, sep, fCtx));
        directEmissions.push({
          process: proc.zh_name || procName,
          section: sec.title,
          name: item.simapro_name,
          sub_compartment: subCompartment || "(未指定)",
          unit: item.unit,
          data_source: item.data_source || "未标注",
        });
      }
      mainCsvLines.push("");
    }

    if (Array.isArray(proc.input_parameters) && proc.input_parameters.length > 0) {
      mainCsvLines.push("Input parameters");
      for (let i = 0; i < proc.input_parameters.length; i++) {
        const param = proc.input_parameters[i];
        const fCtx = `${pPrefix}.input_parameters[${i}]`;
        const pName = assertNonEmptyAscii(param.name, `${fCtx}.name`, "参数名");
        const pVal = formatAmount(param.value, decimalSep, `${fCtx}.value`, {
          definedParams: localParams,
        });
        const row = [
          pName,
          pVal,
          assertPrintableAscii(param.uncertainty_type || "Undefined", `${fCtx}.uncertainty_type`),
          formatAmount(param.param1 ?? 0, decimalSep, `${fCtx}.param1`),
          formatAmount(param.param2 ?? 0, decimalSep, `${fCtx}.param2`),
          formatAmount(param.param3 ?? 0, decimalSep, `${fCtx}.param3`),
          assertPrintableAscii(param.hidden || "No", `${fCtx}.hidden`),
          assertPrintableAscii(param.comment || "", `${fCtx}.comment`),
        ];
        mainCsvLines.push(formatRow(row, sep, fCtx));
        paramSummary.push({
          process: proc.zh_name || procName,
          kind: "输入参数",
          name: pName,
          exprOrVal: pVal,
          zh_desc: param.zh_desc || param.comment || "-",
        });
      }
      mainCsvLines.push("");
    }

    if (Array.isArray(proc.calculated_parameters) && proc.calculated_parameters.length > 0) {
      mainCsvLines.push("Calculated parameters");
      for (let i = 0; i < proc.calculated_parameters.length; i++) {
        const param = proc.calculated_parameters[i];
        const fCtx = `${pPrefix}.calculated_parameters[${i}]`;
        const pName = assertNonEmptyAscii(param.name, `${fCtx}.name`, "计算参数名");
        const pExpr = formatAmount(param.expression, decimalSep, `${fCtx}.expression`, {
          definedParams: localParams,
        });
        const row = [
          pName,
          pExpr,
          assertPrintableAscii(param.comment || "", `${fCtx}.comment`),
        ];
        mainCsvLines.push(formatRow(row, sep, fCtx));
        paramSummary.push({
          process: proc.zh_name || procName,
          kind: "计算参数",
          name: pName,
          exprOrVal: pExpr,
          zh_desc: param.zh_desc || param.comment || "-",
        });
      }
      mainCsvLines.push("");
    }

    mainCsvLines.push("End");
    mainCsvLines.push("");

    // 非阻断式参考质量流汇总（仅当输出与输入含纯数值质量项时统计）
    const toKg = (amtRaw, unitStr) => {
      const dimInfo = UNIT_DIMENSIONS.get(String(unitStr || "").trim());
      if (!dimInfo || dimInfo.dim !== "mass") return null;
      const s = String(amtRaw ?? "").trim().replace(",", ".");
      if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return null;
      const n = Number(s);
      return Number.isFinite(n) ? n * dimInfo.factor : null;
    };
    let massOutKg = 0;
    let hasMassOut = false;
    for (const o of outputList) {
      const kg = toKg(o.amount, o.unit);
      if (kg !== null) {
        massOutKg += kg;
        hasMassOut = true;
      }
    }
    let massInKg = 0;
    let hasMassIn = false;
    for (const key of ["materials_fuels", "waste_to_treatment"]) {
      for (const it of proc[key] || []) {
        const kg = toKg(it.amount, it.unit);
        if (kg !== null) {
          massInKg += kg;
          hasMassIn = true;
        }
      }
    }
    if (hasMassOut && hasMassIn) {
      massBalanceSummary.push({
        process: proc.zh_name || procName,
        massInKg: Number(massInKg.toPrecision(6)),
        massOutKg: Number(massOutKg.toPrecision(6)),
        diffKg: Number((massInKg - massOutKg).toPrecision(6)),
      });
    }
  }

  const dateSep = assertPrintableAscii(values["date-separator"] || "-", "--date-separator");
  const shortDateFmt = assertPrintableAscii(values["short-date-format"] || "yyyy-MM-dd", "--short-date-format");
  const csvLines = [
    `{SimaPro ${simaproVer}}`,
    `{CSV Format version: ${csvFormatVer}}`,
    `{CSV separator: ${sepLabel}}`,
    `{Decimal separator: ${decimalSep}}`,
    `{Date separator: ${dateSep}}`,
    `{Short date format: ${shortDateFmt}}`,
    "",
  ];

  const stubList = [...stubMap.values()];
  for (let i = 0; i < stubList.length; i++) {
    csvLines.push(...buildStubProcessLines(stubList[i], i, sep, decimalSep));
  }
  csvLines.push(...mainCsvLines);

  const outCsvPath = path.resolve(values.out);
  await fs.mkdir(path.dirname(outCsvPath), { recursive: true });
  await fs.writeFile(outCsvPath, csvLines.join("\r\n"), "latin1");

  const defaultChecklistPath = outCsvPath.replace(/\.csv$/i, "") + "_mapping_checklist.md";
  const checklistPath = path.resolve(values.checklist || defaultChecklistPath);
  await fs.mkdir(path.dirname(checklistPath), { recursive: true });

  const md = [
    `# SimaPro 导入映射核对单：${projectName}`,
    "",
    `- **生成时间**：${new Date().toISOString()}`,
    `- **CSV 输出文件**：\`${path.basename(outCsvPath)}\``,
    `- **CSV 格式版本**：${csvFormatVer}（${
      VERIFIED_CSV_FORMAT_VERSIONS.has(csvFormatVer) ? "已于 9.0.0.48 实机验证" : "待实机验证"
    }）`,
    `- **主过程数量**：${processSummary.length}`,
    `- **已核验/内部链接项**：${matchedItems.length - unverifiedExternalItems.length - staleMatchedItems.length}`,
    `- **过期映射（待重核）项**：${staleMatchedItems.length}`,
    `- **未经本机库核验的外链项**：${unverifiedExternalItems.length}`,
    `- **待手动链接占位项**：${placeholderItems.length}（已自动附带 ${stubList.length} 个占位 Process 块）`,
    "",
    "## 验收状态追踪（4 级状态）",
    "",
    "- [ ] **1. 离线通过（待校验脚本确认）**：已由脚本生成，需通过 `validate_simapro_csv.mjs` 结构、编码、公式、分配与引用校验",
    "- [ ] **2. 实机导入**：已在 SimaPro 测试项目中完成 `File -> Import` 预览与写入",
    "- [ ] **3. 模型连接已核实**：所有 `TODO_LINK__` 占位项已替换为已核对版本/地理/单位的背景过程，且内部上游连接无断链",
    "- [ ] **4. 结果已复核**：已完成评价方法计算，并用“主要投入量 × 对应背景因子”复算确认该项贡献无量级错误",
    "",
    "---",
    "",
    "## 1. 导入前必查：同名过程覆盖预警",
    "",
    "SimaPro 导入遇到同名 Process 时会**直接覆盖而非合并**。导入前请在目标项目中搜索以下过程名称，确认无冲突：",
    "",
    "| 中文名称 | SimaPro 过程名 (`Process name`) | 分类 | 地理 |",
    "| :--- | :--- | :--- | :--- |",
    ...processSummary.map(
      (p) => `| ${p.zh_name} | \`${p.simapro_name}\` | ${p.category_type} | ${p.geography} |`
    ),
    "",
  ];

  let secNo = 2;
  if (warnings.length > 0) {
    md.push(`## ${secNo++}. 警告信息（务必在导入前核实）`, "");
    for (const w of warnings) md.push(`- ⚠️ ${w}`);
    md.push("");
  }

  md.push(`## ${secNo++}. 待手动链接的占位符清单`, "");
  if (placeholderItems.length === 0) {
    if (unverifiedExternalItems.length === 0 && staleMatchedItems.length === 0) {
      md.push("无 `TODO_LINK__` 占位项，所有技术圈输入均已匹配（仍须实机导入核实）。", "");
    } else {
      const notes = [];
      if (staleMatchedItems.length > 0) notes.push(`${staleMatchedItems.length} 项过期字典映射待重核`);
      if (unverifiedExternalItems.length > 0) {
        notes.push(`${unverifiedExternalItems.length} 项未经本机库核验的外部过程名`);
      }
      md.push(`无 \`TODO_LINK__\` 占位项，但存在 **${notes.join("、")}**，导入前须逐项确认（见下文明细）。`, "");
    }
  } else {
    md.push(
      "导入 SimaPro 后，请在对应过程的 `Materials/fuels`、`Electricity/heat` 或 `Waste to treatment` 表中，将下列 `TODO_LINK__...` 占位项替换为实际背景库过程：",
      "",
      "| 所属过程 | 中文物质/能源 | CSV 占位符 | 数量 | 单位 | 数据来源 | 建议检索关键词 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
      ...placeholderItems.map(
        (x) =>
          `| ${x.process} | ${x.zh_name} | \`${x.placeholder}\` | ${x.amount} | ${x.unit} | ${x.data_source} | ${x.search_hint} |`
      ),
      ""
    );
  }

  md.push(`## ${secNo++}. 已匹配背景过程与内部链接明细`, "");
  if (matchedItems.length === 0) {
    md.push("无自动匹配项（当前为纯占位符模式）。", "");
  } else {
    md.push(
      "| 所属过程 | 中文名称 | 匹配的 SimaPro 精确名称 | 数量 | 单位 | 数据来源 | 来源库 / 内部过程 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
      ...matchedItems.map(
        (x) =>
          `| ${x.process} | ${x.zh_name} | \`${x.simapro_exact_name}\` | ${x.amount} | ${x.unit} | ${x.data_source} | ${x.source_library} |`
      ),
      ""
    );
  }

  if (paramSummary.length > 0) {
    md.push(
      `## ${secNo++}. 参数汇总`,
      "",
      "| 所属过程 | 类型 | 参数名 | 数值 / 表达式 | 中文说明 |",
      "| :--- | :--- | :--- | :--- | :--- |",
      ...paramSummary.map(
        (p) => `| ${p.process} | ${p.kind} | \`${p.name}\` | \`${p.exprOrVal}\` | ${p.zh_desc} |`
      ),
      ""
    );
  }

  if (directEmissions.length > 0) {
    md.push(
      `## ${secNo++}. 直接排放与资源流清单（导入后须核对 SimaPro 物质库及所选 LCIA 方法覆盖）`,
      "",
      "| 所属过程 | 分类 | 英文物质名 | 子室 | 单位 | 数据来源 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- |",
      ...directEmissions.map(
        (d) => `| ${d.process} | ${d.section} | \`${d.name}\` | ${d.sub_compartment} | ${d.unit} | ${d.data_source} |`
      ),
      ""
    );
  }

  if (massBalanceSummary.length > 0) {
    md.push(
      `## ${secNo++}. 参考质量流汇总（非阻断，用于核对废料/损耗/回用去向）`,
      "",
      "> 仅统计同一过程内可识别为质量单位（mg/g/kg/t）且为纯数值的输入与输出；若存在非零差额，请确认是否已计入废料处理、回用、水分蒸发或漏项。",
      "",
      "| 所属过程 | 质量输入汇总 (kg) | 质量输出汇总 (kg) | 差额 输入-输出 (kg) |",
      "| :--- | ---: | ---: | ---: |",
      ...massBalanceSummary.map(
        (m) => `| ${m.process} | ${m.massInKg} | ${m.massOutKg} | ${m.diffKg} |`
      ),
      ""
    );
  }

  await fs.writeFile(checklistPath, md.join("\n"), "utf8");

  console.log(`✅ 已生成 SimaPro CSV: ${outCsvPath}`);
  console.log(`✅ 已生成中文映射核对单: ${checklistPath}`);
  console.log(`UNVERIFIED_EXTERNAL_COUNT=${unverifiedExternalItems.length}`);
  console.log(`STALE_MATCHED_COUNT=${staleMatchedItems.length}`);
  console.log(`DIRECT_EMISSION_COUNT=${directEmissions.length}`);
  if (warnings.length > 0) {
    console.log(`⚠️ 共 ${warnings.length} 条警告：`);
    for (const w of warnings) console.log(`   - ${w}`);
  }
}

main().catch((err) => {
  console.error(`❌ 生成失败: ${err.message}`);
  process.exit(1);
});
