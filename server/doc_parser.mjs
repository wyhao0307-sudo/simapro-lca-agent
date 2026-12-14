/**
 * 零第三方依赖办公文档解析器（支持 .xlsx / .docx / .csv / .tsv / .txt / .json）
 * 仅使用 Node.js 内置 node:zlib 与 Buffer。
 */

import path from "node:path";
import zlib from "node:zlib";

function decodeXmlEntities(str) {
  return String(str ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function stripXmlTags(xml) {
  return decodeXmlEntities(String(xml ?? "").replace(/<[^>]+>/g, ""));
}

/**
 * 轻量级 ZIP 读取器：从尾部查找 EOCD (0x06054b50)，遍历 Central Directory (0x02014b50)
 */
export function extractZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error("文件不是有效的 ZIP/Office 文档。");
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("未找到 ZIP 目录结束标记，文件可能已损坏或非 .xlsx/.docx 格式。");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compression = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const fileName = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith("/")) continue;
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);

    let raw;
    if (compression === 0) {
      raw = Buffer.from(compSlice);
    } else if (compression === 8) {
      raw = zlib.inflateRawSync(compSlice);
    } else {
      continue;
    }
    entries.set(fileName, raw);
  }
  return entries;
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseSharedStrings(xmlText) {
  if (!xmlText) return [];
  const list = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xmlText)) !== null) {
    const inner = m[1];
    const tParts = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(inner)) !== null) {
      tParts.push(decodeXmlEntities(tm[1]));
    }
    list.push(tParts.length > 0 ? tParts.join("") : stripXmlTags(inner));
  }
  return list;
}

function parseSheetNames(workbookXml) {
  if (!workbookXml) return [];
  const names = [];
  const sheetRe = /<sheet\b([^>]*)\/>/g;
  let m;
  while ((m = sheetRe.exec(workbookXml)) !== null) {
    const nameMatch = m[1].match(/\bname="([^"]+)"/);
    if (nameMatch) names.push(decodeXmlEntities(nameMatch[1]));
  }
  return names;
}

export function parseXlsxBuffer(buf) {
  const entries = extractZipEntries(buf);
  const sharedStrings = entries.has("xl/sharedStrings.xml")
    ? parseSharedStrings(entries.get("xl/sharedStrings.xml").toString("utf8"))
    : [];
  const sheetNames = entries.has("xl/workbook.xml")
    ? parseSheetNames(entries.get("xl/workbook.xml").toString("utf8"))
    : [];

  const sheetFiles = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)\.xml/i)[1]);
      const nb = Number(b.match(/sheet(\d+)\.xml/i)[1]);
      return na - nb;
    });

  if (sheetFiles.length === 0) {
    throw new Error("未在 .xlsx 文件中找到任何工作表 (xl/worksheets/sheet*.xml)。");
  }

  const outputBlocks = [];
  const parsedSheets = [];

  for (let sIdx = 0; sIdx < sheetFiles.length; sIdx++) {
    const sheetXml = entries.get(sheetFiles[sIdx]).toString("utf8");
    const sheetTitle = sheetNames[sIdx] || `Sheet${sIdx + 1}`;
    const rows = [];

    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(sheetXml)) !== null) {
      const rowXml = rm[1];
      const cellMap = new Map();
      let maxCol = -1;
      let seqCol = 0;

      const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm;
      while ((cm = cellRe.exec(rowXml)) !== null) {
        const attrs = cm[1] || "";
        const body = cm[2] || "";
        const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
        const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : seqCol;
        seqCol = colIdx + 1;
        if (colIdx > maxCol) maxCol = colIdx;

        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch ? typeMatch[1] : "";

        let val = "";
        if (cellType === "inlineStr") {
          const isMatch = body.match(/<is\b[^>]*>([\s\S]*?)<\/is>/);
          val = isMatch ? stripXmlTags(isMatch[1]) : stripXmlTags(body);
        } else {
          const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : "";
          if (cellType === "s" && rawV !== "") {
            val = sharedStrings[Number(rawV)] ?? rawV;
          } else if (cellType === "b") {
            val = rawV === "1" ? "TRUE" : "FALSE";
          } else {
            val = rawV;
          }
        }
        cellMap.set(colIdx, String(val).replace(/\r?\n/g, " ").trim());
      }

      if (maxCol >= 0) {
        const arr = [];
        for (let c = 0; c <= maxCol; c++) {
          arr.push(cellMap.get(c) ?? "");
        }
        if (arr.some((x) => x !== "")) {
          rows.push(arr.join("\t"));
        }
      }
    }

    parsedSheets.push({ name: sheetTitle, row_count: rows.length });
    if (rows.length > 0) {
      if (sheetFiles.length > 1) {
        outputBlocks.push(`【工作表: ${sheetTitle}】\n${rows.join("\n")}`);
      } else {
        outputBlocks.push(rows.join("\n"));
      }
    }
  }

  return {
    text: outputBlocks.join("\n\n"),
    sheets: parsedSheets,
  };
}

export function parseDocxBuffer(buf) {
  const entries = extractZipEntries(buf);
  const docEntry = entries.get("word/document.xml");
  if (!docEntry) {
    throw new Error("未在 .docx 文件中找到 word/document.xml 正文。");
  }
  const xml = docEntry.toString("utf8");
  const lines = [];

  // 先提取表格，避免与普通段落混淆；按文档顺序处理 tbl 与顶层 p
  const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let bm;
  while ((bm = blockRe.exec(xml)) !== null) {
    const chunk = bm[0];
    if (chunk.startsWith("<w:tbl")) {
      const trRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
      let trm;
      while ((trm = trRe.exec(chunk)) !== null) {
        const cells = [];
        const tcRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
        let tcm;
        while ((tcm = tcRe.exec(trm[0])) !== null) {
          const text = stripXmlTags(tcm[0].replace(/<\/w:p>/g, " ")).replace(/\s+/g, " ").trim();
          cells.push(text);
        }
        if (cells.some((c) => c !== "")) {
          lines.push(cells.join("\t"));
        }
      }
    } else {
      const pText = stripXmlTags(chunk).trim();
      if (pText) lines.push(pText);
    }
  }

  return {
    text: lines.join("\n"),
    sheets: [],
  };
}

export function parseUploadedDocument({ file_name, fileName, content_base64, base64, max_chars = 16000 }) {
  const safeName = String(file_name || fileName || "uploaded").trim();
  const ext = path.extname(safeName).toLowerCase();
  const rawB64 = content_base64 ?? base64 ?? "";
  const buf = Buffer.from(String(rawB64), "base64");
  if (buf.length === 0) {
    throw new Error("上传的文件内容为空。");
  }

  // 检测老版二进制 OLE2 (.xls / .doc)
  if (
    buf.length >= 8 &&
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0
  ) {
    throw new Error(
      `文件 "${safeName}" 是老版二进制 Office 格式（.xls / .doc），请先在 Excel/Word 中点“另存为 .xlsx / .docx”后再上传。`
    );
  }

  let fullText = "";
  let kind = "text";
  let sheets = [];

  if (ext === ".xlsx") {
    kind = "xlsx";
    const res = parseXlsxBuffer(buf);
    fullText = res.text;
    sheets = res.sheets;
  } else if (ext === ".docx") {
    kind = "docx";
    const res = parseDocxBuffer(buf);
    fullText = res.text;
  } else if ([".csv", ".tsv", ".txt", ".json", ".md"].includes(ext) || ext === "") {
    kind = ext.slice(1) || "text";
    fullText = buf.toString("utf8").replace(/^\uFEFF/, "");
  } else {
    throw new Error(
      `暂不支持解析 "${ext}" 格式。请上传 .xlsx、.docx、.csv、.tsv、.txt 或截图 (.png/.jpg)。`
    );
  }

  const allLines = fullText.split(/\r?\n/);
  const totalLines = allLines.length;
  const truncated = fullText.length > max_chars;
  let keptText = fullText;
  if (truncated) {
    const slice = fullText.slice(0, max_chars);
    const lastNl = slice.lastIndexOf("\n");
    keptText = lastNl > 0 ? slice.slice(0, lastNl) : slice;
  }
  const keptLines = keptText ? keptText.split(/\r?\n/).length : 0;

  return {
    ok: true,
    kind,
    file_name: safeName,
    total_lines: totalLines,
    kept_lines: keptLines,
    dropped_lines: Math.max(0, totalLines - keptLines),
    total_chars: fullText.length,
    truncated,
    sheets,
    text: keptText,
  };
}
