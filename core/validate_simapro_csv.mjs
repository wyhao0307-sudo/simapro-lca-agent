#!/usr/bin/env node
/**
 * SimaPro CSV 离线防炸校验器（零第三方依赖）
 * 检查编码/BOM、文件头、Process/End 配对、必填字段、必填单位、正参考产出、
 * Process identifier 规范、waste treatment 与 Products 匹配规则、各分段列数、
 * 重名、子室、逗号/点号小数往返、递归下降算术表达式语法、以及同文件内断开的上游引用。
 */

import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  normalizeCategoryTypeStrict,
  normalizeProcessTypeStrict,
  normalizeUncertaintyTypeStrict,
} from "./simapro_profiles.mjs";

const SECTION_COLUMNS = new Map([
  ["Products", 7],
  ["Waste treatment", 6],
  ["Materials/fuels", 8],
  ["Electricity/heat", 8],
  ["Waste to treatment", 8],
  ["Resources", 9],
  ["Emissions to air", 9],
  ["Emissions to water", 9],
  ["Emissions to soil", 9],
  ["Final waste flows", 9],
  ["Input parameters", 8],
  ["Calculated parameters", 3],
]);

const BIOSPHERE_SECTIONS = new Set([
  "Resources",
  "Emissions to air",
  "Emissions to water",
  "Emissions to soil",
  "Final waste flows",
]);

const TECHNOSPHERE_INPUT_SECTIONS = new Set([
  "Materials/fuels",
  "Electricity/heat",
  "Waste to treatment",
]);

const UNIT_COL_INDEX = new Map([
  ["Products", 1],
  ["Waste treatment", 1],
  ["Materials/fuels", 1],
  ["Electricity/heat", 1],
  ["Waste to treatment", 1],
  ["Resources", 2],
  ["Emissions to air", 2],
  ["Emissions to water", 2],
  ["Emissions to soil", 2],
  ["Final waste flows", 2],
]);

const AMOUNT_COL_INDEX = new Map([
  ["Products", 2],
  ["Waste treatment", 2],
  ["Materials/fuels", 2],
  ["Electricity/heat", 2],
  ["Waste to treatment", 2],
  ["Resources", 3],
  ["Emissions to air", 3],
  ["Emissions to water", 3],
  ["Emissions to soil", 3],
  ["Final waste flows", 3],
  ["Input parameters", 1],
  ["Calculated parameters", 1],
]);

const METADATA_KEYS = new Set([
  "Category type",
  "Process identifier",
  "Type",
  "Process name",
  "Status",
  "Geography",
  "Time period",
  "Comment",
  "Infrastructure",
  "Date",
  "Record",
  "Generator",
  "Literature references",
  "Collection method",
  "Data treatment",
  "Verification",
  "Allocation rules",
  "System description",
  "Cut off rules",
  "Capital goods",
  "Boundary with nature",
  "Technology",
  "Representativeness",
  "Data quality",
  "Version",
]);

const TOP_PARAM_BLOCKS = new Map([
  ["Database Input parameters", 8],
  ["Project Input parameters", 8],
  ["Database Calculated parameters", 3],
  ["Project Calculated parameters", 3],
]);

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

function looksLikeExternalLibraryName(name) {
  if (name.includes("{") && name.includes("}") && name.includes("|")) return true;
  if (/\/[A-Z0-9-]+\s+(Mass|Economic|Energy)\b/i.test(name)) return true;
  if (/System\s*-\s*Copied from\b/i.test(name)) return true;
  if (/\b(EU-27|RER|GLO|US|CN)\s+[US]\b/.test(name)) return true;
  return false;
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
  if (inQuotes) {
    return { error: "存在未闭合的双引号" };
  }
  result.push(current);
  return { fields: result };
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

function validateAmountOrExpr(raw, decimalSep, definedParams, requirePositive = false) {
  const s = raw.trim();
  if (!s) {
    return { ok: false, reason: "数量或参数值不能为空" };
  }

  if (decimalSep === ".") {
    if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) {
      return { ok: false, reason: `存在千分位逗号 "${s}"` };
    }
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) {
      const num = Number(s);
      if (requirePositive && num <= 0) {
        return { ok: false, reason: `参考产出数量必须大于 0，当前值: "${s}"` };
      }
      return { ok: true };
    }
  } else {
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
      return { ok: false, reason: `存在千分位点号 "${s}"` };
    }
    if (/^-?\d+(,\d+)?([eE][+-]?\d+)?$/.test(s)) {
      const num = Number(s.replace(",", "."));
      if (requirePositive && num <= 0) {
        return { ok: false, reason: `参考产出数量必须大于 0，当前值: "${s}"` };
      }
      return { ok: true };
    }
  }

  const exprForCheck = decimalSep === "," ? s.replace(/(\d),(\d)/g, "$1.$2") : s;
  const tokRes = tokenizeExpression(exprForCheck);
  if (tokRes.error) {
    return { ok: false, reason: `数量/表达式 "${s}" 无效：${tokRes.error}` };
  }
  const tokens = tokRes.tokens;
  if (tokens.length === 0) {
    return { ok: false, reason: "表达式不能为空" };
  }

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
    return { ok: false, reason: `表达式 "${s}" 语法不完整或括号/运算符不匹配` };
  }

  const unknown = tokens
    .filter((t) => t.type === "ID")
    .map((t) => t.value)
    .filter((id) => !MATH_BUILTINS.has(id.toLowerCase()) && !definedParams.has(id));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `表达式 "${s}" 引用了未定义的参数: ${[...new Set(unknown)].join(", ")}`,
    };
  }
  return { ok: true };
}

async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: "string" },
    },
    strict: true,
  });

  if (!values.file) {
    console.error("用法: node validate_simapro_csv.mjs --file <target.csv>");
    process.exit(1);
  }

  const buf = await fs.readFile(values.file);
  const errors = [];
  const warnings = [];

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    errors.push("第 1 行：检测到 UTF-8 BOM 头，SimaPro Desktop 导入时应使用无 BOM 的 ASCII/Windows-1252 文件。");
  }

  const text = buf.toString("latin1");
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const code = line.charCodeAt(j);
      if (code !== 0x09 && (code < 0x20 || code > 0x7e)) {
        errors.push(
          `第 ${i + 1} 行：检测到非 ASCII 字符或控制字符 (字节 0x${code
            .toString(16)
            .toUpperCase()})，片段: "${line.slice(0, 60)}"`
        );
        break;
      }
    }
  }

const KNOWN_CSV_FORMAT_VERSIONS = new Set(["8.0.5", "8.0.4", "8.0.3", "8.0.2", "7.0.0", "9.0.0"]);
const VERIFIED_CSV_FORMAT_VERSIONS = new Set(["8.0.5"]);

function parseStrictAllocationPct(raw) {
  const s = String(raw ?? "").trim();
  const m = s.match(/^(-?\d+(?:[.,]\d+)?)\s*%?$/);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

  let hasFormatVersion = false;
  let csvFormatVersion = "";
  let sep = null;
  let decimalSep = null;
  for (const line of lines) {
    const t = line.trim();
    if (t === "Process" || TOP_PARAM_BLOCKS.has(t)) break;
    const fmtMatch = t.match(/^\{CSV Format version:\s*([^}]+)\s*\}$/i);
    if (fmtMatch) {
      hasFormatVersion = true;
      csvFormatVersion = fmtMatch[1].trim();
    }
    const sepMatch = t.match(/^\{CSV separator:\s*(Semicolon|Comma)\s*\}$/i);
    if (sepMatch) {
      sep = sepMatch[1].toLowerCase() === "comma" ? "," : ";";
    }
    const decMatch = t.match(/^\{Decimal separator:\s*([.,])\s*\}$/i);
    if (decMatch) {
      decimalSep = decMatch[1];
    }
  }

  if (!hasFormatVersion) {
    errors.push("文件头缺少 {CSV Format version: ...} 声明。");
  } else if (!/^\d+\.\d+(\.\d+)?$/.test(csvFormatVersion)) {
    errors.push(`文件头 {CSV Format version: ${csvFormatVersion}} 格式无效。`);
  } else if (!KNOWN_CSV_FORMAT_VERSIONS.has(csvFormatVersion)) {
    errors.push(
      `CSV Format version "${csvFormatVersion}" 不在受支持白名单 (${[
        ...KNOWN_CSV_FORMAT_VERSIONS,
      ].join(", ")}) 内，拒绝通过校验。`
    );
  } else if (!VERIFIED_CSV_FORMAT_VERSIONS.has(csvFormatVersion)) {
    warnings.push(
      `CSV Format version "${csvFormatVersion}" 尚未在本机 SimaPro 实机验证（当前仅 8.0.5 已于 SimaPro 9.0.0.48 实机验证）。`
    );
  }
  if (!sep) {
    errors.push("文件头缺少或无法识别 {CSV separator: Semicolon|Comma} 声明。");
    sep = ";";
  }
  if (!decimalSep) {
    errors.push("文件头缺少或无法识别 {Decimal separator: .|,} 声明。");
    decimalSep = ".";
  }

  let inProcess = false;
  let inTopParam = null;
  let currentSection = null;
  let expectingMetaKey = null;
  let currentProcess = null;

  const processes = [];
  const seenProcessNames = new Set();
  const globalParams = new Set();
  const placeholders = new Set();
  const allOutputNames = new Set();
  const outputOwners = new Map();
  const technosphereRefs = [];
  const pendingAmountChecks = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (expectingMetaKey !== null) {
      if (expectingMetaKey === "Category type") currentProcess.categoryType = trimmed;
      if (expectingMetaKey === "Type") currentProcess.processType = trimmed;
      if (expectingMetaKey === "Process name") currentProcess.processName = trimmed;
      if (expectingMetaKey === "Process identifier") {
        currentProcess.processIdentifier = trimmed;
        if (trimmed && !/^[A-Za-z0-9]+$/.test(trimmed)) {
          errors.push(
            `第 ${lineNum} 行 (Process identifier)："${trimmed}" 无效，SimaPro 仅允许纯英文字母与数字（禁止下划线 _ 或空格）。`
          );
        }
      }
      expectingMetaKey = null;
      continue;
    }

    if (!trimmed) continue;
    if (!inProcess && !inTopParam && /^\{.*\}$/.test(trimmed)) continue;

    if (trimmed === "End") {
      if (!inProcess && !inTopParam) {
        errors.push(`第 ${lineNum} 行：出现多余的 "End"，当前不在任何数据块内。`);
      } else if (inProcess) {
        if (!currentProcess.categoryType) {
          errors.push(`第 ${currentProcess.startLine} 行起的 Process 缺少必填的 Category type。`);
        } else {
          const catCheck = normalizeCategoryTypeStrict(currentProcess.categoryType);
          if (!catCheck.ok) {
            errors.push(`第 ${currentProcess.startLine} 行：${catCheck.error}`);
          }
        }
        if (currentProcess.processType) {
          const typeCheck = normalizeProcessTypeStrict(currentProcess.processType);
          if (!typeCheck.ok) {
            errors.push(`第 ${currentProcess.startLine} 行：${typeCheck.error}`);
          }
        }
        if (!currentProcess.processName) {
          errors.push(`第 ${currentProcess.startLine} 行起的 Process 缺少必填的 Process name。`);
        } else {
          if (seenProcessNames.has(currentProcess.processName)) {
            errors.push(
              `第 ${currentProcess.startLine} 行：Process name "${currentProcess.processName}" 重复，导入会导致覆盖。`
            );
          }
          seenProcessNames.add(currentProcess.processName);
        }

        const isWasteCat = currentProcess.categoryType.toLowerCase() === "waste treatment";
        if (isWasteCat) {
          if (currentProcess.productCount > 0) {
            errors.push(
              `第 ${currentProcess.startLine} 行：Process "${
                currentProcess.processName || "未命名"
              }" 的 Category type 为 "waste treatment"，不允许使用 "Products" 分段，请改用 "Waste treatment"。`
            );
          }
          if (currentProcess.wasteTreatmentCount === 0) {
            errors.push(
              `第 ${currentProcess.startLine} 行：Process "${
                currentProcess.processName || "未命名"
              }" 缺少 Waste treatment 输出行。`
            );
          }
        } else {
          if (currentProcess.productCount === 0) {
            errors.push(
              `第 ${currentProcess.startLine} 行：Process "${
                currentProcess.processName || "未命名"
              }" 缺少 Products 输出行。`
            );
          } else if (currentProcess.productCount === 1) {
            const rawAlloc = String(currentProcess.productAllocations[0] ?? "").trim();
            if (!rawAlloc) {
              errors.push(
                `第 ${currentProcess.startLine} 行：Process "${currentProcess.processName}" 单产品分配比例不能为空。`
              );
            } else {
              const n = parseStrictAllocationPct(rawAlloc);
              if (n === null || n < 99.9 || n > 100.1) {
                errors.push(
                  `第 ${currentProcess.startLine} 行：Process "${currentProcess.processName}" 单输出产品分配比例 "${rawAlloc}" 无效，无其他联产品可分摊时必须为 100%。`
                );
              }
            }
          } else if (currentProcess.productCount > 1) {
            let sumPct = 0;
            let allValid = true;
            for (const rawAlloc of currentProcess.productAllocations) {
              const n = parseStrictAllocationPct(rawAlloc);
              if (n === null) {
                allValid = false;
                errors.push(
                  `第 ${currentProcess.startLine} 行：Process "${currentProcess.processName}" 存在多联产品，但分配比例 "${rawAlloc}" 为空或包含非数字文本（禁止绕过合计校验）。`
                );
              } else {
                if (n <= 0 || n > 100) {
                  errors.push(
                    `第 ${currentProcess.startLine} 行：Process "${currentProcess.processName}" 联产品分配比例 "${rawAlloc}" 超出 (0, 100%]。`
                  );
                }
                sumPct += n;
              }
            }
            if (allValid && (sumPct < 99.9 || sumPct > 100.1)) {
              errors.push(
                `第 ${currentProcess.startLine} 行：Process "${currentProcess.processName}" 多联产品分配比例合计为 ${sumPct.toFixed(
                  2
                )}%（必须接近 100%，禁止多个 100% 重复计算）。`
              );
            }
          }
        }

        for (const chk of pendingAmountChecks) {
          const allParams = new Set([...globalParams, ...currentProcess.localParams]);
          const res = validateAmountOrExpr(chk.raw, decimalSep, allParams, chk.requirePositive);
          if (!res.ok) {
            errors.push(`第 ${chk.lineNum} 行 (${chk.section})：${res.reason}`);
          }
        }
        pendingAmountChecks.length = 0;
        processes.push(currentProcess);
        inProcess = false;
        currentProcess = null;
        currentSection = null;
      } else if (inTopParam) {
        inTopParam = null;
      }
      continue;
    }

    if (!inProcess && !inTopParam) {
      if (trimmed === "Process") {
        inProcess = true;
        currentSection = null;
        currentProcess = {
          startLine: lineNum,
          categoryType: "",
          processType: "",
          processName: "",
          processIdentifier: "",
          productCount: 0,
          wasteTreatmentCount: 0,
          productAllocations: [],
          localParams: new Set(),
        };
      } else if (TOP_PARAM_BLOCKS.has(trimmed)) {
        inTopParam = trimmed;
      } else {
        errors.push(`第 ${lineNum} 行：块外出现未识别内容 "${trimmed}"。`);
      }
      continue;
    }

    if (inTopParam) {
      const parsed = parseCsvLine(rawLine, sep);
      if (parsed.error) {
        errors.push(`第 ${lineNum} 行 (${inTopParam})：${parsed.error}`);
        continue;
      }
      const expectedCols = TOP_PARAM_BLOCKS.get(inTopParam);
      if (parsed.fields.length !== expectedCols) {
        errors.push(
          `第 ${lineNum} 行 (${inTopParam})：期望 ${expectedCols} 列，实际 ${parsed.fields.length} 列。`
        );
      } else if (parsed.fields[0].trim()) {
        globalParams.add(parsed.fields[0].trim());
      }
      continue;
    }

    if (METADATA_KEYS.has(trimmed)) {
      currentSection = null;
      expectingMetaKey = trimmed;
      continue;
    }

    if (SECTION_COLUMNS.has(trimmed)) {
      currentSection = trimmed;
      continue;
    }

    if (!currentSection) {
      errors.push(`第 ${lineNum} 行：在 Process 块内出现未知标记或脱离分段的文本 "${trimmed}"。`);
      continue;
    }

    const parsed = parseCsvLine(rawLine, sep);
    if (parsed.error) {
      errors.push(`第 ${lineNum} 行 (${currentSection})：${parsed.error}`);
      continue;
    }

    const expectedCols = SECTION_COLUMNS.get(currentSection);
    if (parsed.fields.length !== expectedCols) {
      errors.push(
        `第 ${lineNum} 行 (${currentSection})：期望 ${expectedCols} 列，实际 ${parsed.fields.length} 列。`
      );
      continue;
    }

    if (UNIT_COL_INDEX.has(currentSection)) {
      const uIdx = UNIT_COL_INDEX.get(currentSection);
      if (!parsed.fields[uIdx].trim()) {
        errors.push(`第 ${lineNum} 行 (${currentSection})：单位不能为空。`);
      }
    }

    const firstCol = parsed.fields[0].trim();
    if (!firstCol) {
      errors.push(`第 ${lineNum} 行 (${currentSection})：第 1 列（产品/物质/参数名称）不能为空，导入 SimaPro 会失败。`);
    }
    if (currentSection === "Products") {
      currentProcess.productCount++;
      currentProcess.productAllocations.push((parsed.fields[3] ?? "").trim());
      if (!(parsed.fields[5] ?? "").trim()) {
        errors.push(`第 ${lineNum} 行 (Products)：第 6 列（Category/Location）不能为空，SimaPro 导入会报“缺少标题/Location”，建议填 "Others"。`);
      }
      if (firstCol) {
        if (
          !firstCol.startsWith("TODO_LINK__") &&
          outputOwners.has(firstCol) &&
          outputOwners.get(firstCol) !== currentProcess.startLine
        ) {
          errors.push(
            `第 ${lineNum} 行：检测到多个 Process 声明同名输出 "${firstCol}"（首次出现在第 ${outputOwners.get(
              firstCol
            )} 行），会导致内部引用歧义。`
          );
        }
        outputOwners.set(firstCol, currentProcess.startLine);
        allOutputNames.add(firstCol);
      }
    }
    if (currentSection === "Waste treatment") {
      currentProcess.wasteTreatmentCount++;
      if (!(parsed.fields[4] ?? "").trim()) {
        errors.push(`第 ${lineNum} 行 (Waste treatment)：第 5 列（Category/Location）不能为空，建议填 "Others"。`);
      }
      if (firstCol) {
        if (
          !firstCol.startsWith("TODO_LINK__") &&
          outputOwners.has(firstCol) &&
          outputOwners.get(firstCol) !== currentProcess.startLine
        ) {
          errors.push(
            `第 ${lineNum} 行：检测到多个 Process 声明同名输出 "${firstCol}"（首次出现在第 ${outputOwners.get(
              firstCol
            )} 行），会导致内部引用歧义。`
          );
        }
        outputOwners.set(firstCol, currentProcess.startLine);
        allOutputNames.add(firstCol);
      }
    }

    if (TECHNOSPHERE_INPUT_SECTIONS.has(currentSection) && firstCol) {
      technosphereRefs.push({ lineNum, section: currentSection, name: firstCol });
      const uTypeRes = normalizeUncertaintyTypeStrict(parsed.fields[3] || "Undefined");
      if (!uTypeRes.ok) {
        errors.push(`第 ${lineNum} 行 (${currentSection})：${uTypeRes.error}`);
      }
    }
    if (BIOSPHERE_SECTIONS.has(currentSection) && firstCol) {
      const uTypeRes = normalizeUncertaintyTypeStrict(parsed.fields[4] || "Undefined");
      if (!uTypeRes.ok) {
        errors.push(`第 ${lineNum} 行 (${currentSection})：${uTypeRes.error}`);
      }
    }

    if (
      BIOSPHERE_SECTIONS.has(currentSection) &&
      parsed.fields[1].trim().toLowerCase() === "unspecified"
    ) {
      errors.push(
        `第 ${lineNum} 行 (${currentSection})：子室 (sub-compartment) 不应填 "unspecified"，未指定子室请留空 ""。`
      );
    }

    if (
      (currentSection === "Input parameters" || currentSection === "Calculated parameters") &&
      firstCol
    ) {
      currentProcess.localParams.add(firstCol);
    }

    if (firstCol.startsWith("TODO_LINK__")) {
      placeholders.add(firstCol);
    }

    if (AMOUNT_COL_INDEX.has(currentSection)) {
      const idx = AMOUNT_COL_INDEX.get(currentSection);
      pendingAmountChecks.push({
        lineNum,
        section: currentSection,
        raw: parsed.fields[idx],
        requirePositive: currentSection === "Products" || currentSection === "Waste treatment",
      });
    }
  }

  const outputList = [...allOutputNames];
  for (const ref of technosphereRefs) {
    if (allOutputNames.has(ref.name) || looksLikeExternalLibraryName(ref.name)) continue;
    const { best } = findClosestName(ref.name, outputList);
    errors.push(
      `第 ${ref.lineNum} 行 (${ref.section})：未找到内部过程输出 "${ref.name}"（且不含外部库特征 "{地理}|..."）。${
        best ? `疑似拼错，最接近的内部产品名为 "${best}"。` : ""
      }`
    );
  }

  if (inProcess) {
    errors.push(`第 ${currentProcess.startLine} 行起的 Process 块未找到闭合的 "End"。`);
  }
  if (inTopParam) {
    errors.push(`文件级参数块 "${inTopParam}" 未找到闭合的 "End"。`);
  }
  if (processes.length === 0 && errors.length === 0) {
    errors.push("文件中未包含任何有效的 Process 数据块。");
  }

  if (placeholders.size > 0) {
    warnings.push(
      `检测到 ${placeholders.size} 个待手动链接占位符 (TODO_LINK__...)，导入 SimaPro 后请对照中文映射核对单逐项替换。`
    );
  }

  console.log("=== SimaPro CSV 离线校验报告 ===");
  console.log(`目标文件: ${values.file}`);
  console.log(`分隔符: ${sep === ";" ? "Semicolon (;)" : "Comma (,)"} | 小数点: ${decimalSep}`);
  console.log(`识别过程数: ${processes.length}`);
  if (processes.length > 0) {
    console.log(`过程列表: ${processes.map((p) => p.processName).join(", ")}`);
  }

  if (warnings.length > 0) {
    console.log(`\n⚠️ 警告 (${warnings.length}):`);
    for (const w of warnings) console.log(`  - ${w}`);
  }

  if (errors.length > 0) {
    console.error(`\n❌ 错误 (${errors.length}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  console.log("\n✅ 校验通过，未发现格式或结构错误。");
}

main().catch((err) => {
  console.error(`❌ 校验脚本执行异常: ${err.message}`);
  process.exit(1);
});
