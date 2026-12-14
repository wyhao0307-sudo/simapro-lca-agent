/**
 * SimaPro CSV 官方规范枚举与版本校准档案（对照 GreenDelta/olca-simapro-csv 与 SimaPro 8/9/9.5/10 规范）
 * 零第三方依赖。
 */

export const VALID_CATEGORY_TYPES = new Set([
  "material",
  "energy",
  "transport",
  "processing",
  "use",
  "waste treatment",
]);

export const VALID_PROCESS_TYPES = new Map([
  ["unit process", "Unit process"],
  ["system", "System"],
]);

export const VALID_STATUS_VALUES = new Map([
  ["", ""],
  ["draft", "Draft"],
  ["finished", "Finished"],
  ["to be reviewed", "To be reviewed"],
  ["temporary", "Temporary"],
  ["in progress", "In progress"],
]);

export const VALID_UNCERTAINTY_TYPES = new Map([
  ["undefined", "Undefined"],
  ["lognormal", "Lognormal"],
  ["normal", "Normal"],
  ["triangle", "Triangle"],
  ["uniform", "Uniform"],
]);

export const SIMAPRO_VERSION_PROFILES = {
  "9.0.0.48": {
    id: "9.0.0.48",
    label: "SimaPro 9.0.0.48 (已实机验证)",
    simapro_version: "9.0.0.48",
    csv_format_version: "8.0.5",
    delimiter: "semicolon",
    decimal: "dot",
    date_separator: "-",
    short_date_format: "yyyy-MM-dd",
    verified: true,
  },
  "9.5.0.0": {
    id: "9.5.0.0",
    label: "SimaPro 9.4–9.6",
    simapro_version: "9.5.0.0",
    csv_format_version: "9.0.0",
    delimiter: "semicolon",
    decimal: "dot",
    date_separator: "-",
    short_date_format: "yyyy-MM-dd",
    verified: false,
  },
  "10.0.0.0": {
    id: "10.0.0.0",
    label: "SimaPro 10.x",
    simapro_version: "10.0.0.0",
    csv_format_version: "9.0.0",
    delimiter: "semicolon",
    decimal: "dot",
    date_separator: "-",
    short_date_format: "yyyy-MM-dd",
    verified: false,
  },
  "8.5.2.0": {
    id: "8.5.2.0",
    label: "SimaPro 8.x",
    simapro_version: "8.5.2.0",
    csv_format_version: "8.0.5",
    delimiter: "semicolon",
    decimal: "dot",
    date_separator: "-",
    short_date_format: "yyyy-MM-dd",
    verified: false,
  },
};

/**
 * 校验并规范化 Category type
 */
export function normalizeCategoryTypeStrict(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (VALID_CATEGORY_TYPES.has(clean)) {
    return { ok: true, value: clean };
  }
  const extraHint =
    clean === "unit process" || clean === "system" || clean === "system process"
      ? `注意："${raw}" 是 Type（过程类型）的取值，不能填在 Category type（目录类型）中！`
      : "";
  return {
    ok: false,
    error: `Category type "${raw}" 无效（SimaPro 会报错“未知目录”）。${extraHint}仅允许：${[
      ...VALID_CATEGORY_TYPES,
    ].join(" / ")}`,
  };
}

/**
 * 校验并规范化 Type
 */
export function normalizeProcessTypeStrict(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (VALID_PROCESS_TYPES.has(clean)) {
    return { ok: true, value: VALID_PROCESS_TYPES.get(clean) };
  }
  return {
    ok: false,
    error: `Process Type "${raw}" 无效，SimaPro 仅允许：Unit process 或 System。`,
  };
}

/**
 * 校验并规范化 Uncertainty type
 */
export function normalizeUncertaintyTypeStrict(raw) {
  const clean = String(raw ?? "Undefined").trim().toLowerCase() || "undefined";
  if (VALID_UNCERTAINTY_TYPES.has(clean)) {
    return { ok: true, value: VALID_UNCERTAINTY_TYPES.get(clean) };
  }
  return {
    ok: false,
    error: `Uncertainty type "${raw}" 无效，仅允许：Undefined / Lognormal / Normal / Triangle / Uniform。`,
  };
}

/**
 * 从目标电脑 SimaPro 导出的样本 CSV 中自动提取头部格式档案
 */
export function parseSimaProCsvHeaderProfile(rawBufferOrText) {
  const text = Buffer.isBuffer(rawBufferOrText)
    ? rawBufferOrText.toString("latin1")
    : String(rawBufferOrText || "");
  const clean = text.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/);

  const profile = {
    simapro_version: "",
    csv_format_version: "",
    delimiter: "",
    decimal: "",
    date_separator: "-",
    short_date_format: "yyyy-MM-dd",
    raw_headers: [],
  };

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (
      t === "Process" ||
      t === "Database Input parameters" ||
      t === "Project Input parameters"
    ) {
      break;
    }
    if (!t.startsWith("{") || !t.endsWith("}")) continue;
    profile.raw_headers.push(t);

    const spMatch = t.match(/^\{SimaPro\s+([^}]+)\}$/i);
    if (spMatch) {
      profile.simapro_version = spMatch[1].trim();
      continue;
    }
    const fmtMatch = t.match(/^\{CSV Format version:\s*([^}]+)\}$/i);
    if (fmtMatch) {
      profile.csv_format_version = fmtMatch[1].trim();
      continue;
    }
    const sepMatch = t.match(/^\{CSV separator:\s*(Semicolon|Comma)\s*\}$/i);
    if (sepMatch) {
      profile.delimiter = sepMatch[1].toLowerCase() === "comma" ? "comma" : "semicolon";
      continue;
    }
    const decMatch = t.match(/^\{Decimal separator:\s*([.,])\s*\}$/i);
    if (decMatch) {
      profile.decimal = decMatch[1] === "," ? "comma" : "dot";
      continue;
    }
    const dateSepMatch = t.match(/^\{Date separator:\s*([^}]+)\}$/i);
    if (dateSepMatch) {
      profile.date_separator = dateSepMatch[1].trim();
      continue;
    }
    const dateFmtMatch = t.match(/^\{Short date format:\s*([^}]+)\}$/i);
    if (dateFmtMatch) {
      profile.short_date_format = dateFmtMatch[1].trim();
    }
  }

  if (!profile.simapro_version && !profile.csv_format_version) {
    throw new Error(
      "未在上传文件中识别到 SimaPro CSV 文件头（如 {SimaPro ...} 或 {CSV Format version: ...}）。请确认是从 SimaPro 导出的 .csv 文件。"
    );
  }

  return {
    simapro_version: profile.simapro_version || "9.0.0.48",
    csv_format_version: profile.csv_format_version || "8.0.5",
    delimiter: profile.delimiter || "semicolon",
    decimal: profile.decimal || "dot",
    date_separator: profile.date_separator || "-",
    short_date_format: profile.short_date_format || "yyyy-MM-dd",
    raw_headers: profile.raw_headers,
    calibrated_at: new Date().toISOString(),
  };
}
