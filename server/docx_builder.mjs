/**
 * 零第三方依赖原生 Word (.docx) 打包器
 * 基于 Node.js 内置 node:zlib 与标准 CRC32 构造严格合规的 OOXML ZIP 容器，
 * 支持：学术三线表（顶线 1.5pt、表头分隔线 0.75pt、底线 1.5pt、无竖线）、
 * 高清 PNG 嵌图（EMU 精确缩放）与中英文混排字体。
 */

import zlib from "node:zlib";

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 标准 ZIP 打包器（支持 Deflate 压缩）
 */
export function buildZipBuffer(fileEntries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of fileEntries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
    const crc = crc32(rawBuf);
    const compBuf = zlib.deflateRawSync(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHdr.writeUInt16LE(20, 4); // version needed
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0); // central file header signature
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0x0800, 8);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt16LE(0, 12);
    cdHdr.writeUInt16LE(0, 14);
    cdHdr.writeUInt32LE(crc, 16);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt16LE(0, 30);
    cdHdr.writeUInt16LE(0, 32);
    cdHdr.writeUInt16LE(0, 34);
    cdHdr.writeUInt16LE(0, 36);
    cdHdr.writeUInt32LE(0, 38);
    cdHdr.writeUInt32LE(offset, 42);

    centralParts.push(cdHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(fileEntries.length, 8);
  eocd.writeUInt16LE(fileEntries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function escXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function readPngDimensions(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 24) return { width: 900, height: 480 };
  if (pngBuf[0] === 0x89 && pngBuf[1] === 0x50 && pngBuf[2] === 0x4e && pngBuf[3] === 0x47) {
    const width = pngBuf.readUInt32BE(16);
    const height = pngBuf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  return { width: 900, height: 480 };
}

function buildParagraphXml(text, opts = {}) {
  const {
    bold = false,
    italic = false,
    sizeHalfPt = 21, // 10.5pt
    color = "1F2937",
    align = "left",
    spaceBefore = 60,
    spaceAfter = 100,
  } = opts;
  const jc = align === "center" ? "center" : align === "right" ? "right" : "left";
  return `<w:p>
    <w:pPr>
      <w:spacing w:before="${spaceBefore}" w:after="${spaceAfter}" w:line="320" w:lineRule="auto"/>
      <w:jc w:val="${jc}"/>
    </w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体"/>
        ${bold ? "<w:b/>" : ""}
        ${italic ? "<w:i/>" : ""}
        <w:color w:val="${color}"/>
        <w:sz w:val="${sizeHalfPt}"/>
        <w:szCs w:val="${sizeHalfPt}"/>
      </w:rPr>
      <w:t xml:space="preserve">${escXml(text)}</w:t>
    </w:r>
  </w:p>`;
}

function buildHeadingXml(text, level = 1) {
  const sizeHalfPt = level === 1 ? 30 : 24;
  const spaceBefore = level === 1 ? 240 : 160;
  return buildParagraphXml(text, {
    bold: true,
    sizeHalfPt,
    color: "0F172A",
    spaceBefore,
    spaceAfter: 100,
  });
}

/**
 * 严格学术三线表 XML（顶线 1.5pt、表头下分隔线 0.75pt、底线 1.5pt、无竖线）
 */
function buildThreeLineTableXml(headers, rows, caption = "") {
  const parts = [];
  if (caption) {
    parts.push(
      buildParagraphXml(caption, {
        bold: true,
        sizeHalfPt: 20,
        color: "111827",
        align: "center",
        spaceBefore: 160,
        spaceAfter: 80,
      })
    );
  }

  const colCount = headers.length;
  const colWidth = Math.floor(9000 / Math.max(1, colCount));

  const renderRow = (cells, rowType) => {
    const isHeader = rowType === "header";
    const isLast = rowType === "last";
    const topBorder = isHeader
      ? '<w:top w:val="single" w:sz="12" w:space="0" w:color="111827"/>'
      : '<w:top w:val="nil"/>';
    const bottomBorder = isHeader
      ? '<w:bottom w:val="single" w:sz="6" w:space="0" w:color="111827"/>'
      : isLast
      ? '<w:bottom w:val="single" w:sz="12" w:space="0" w:color="111827"/>'
      : '<w:bottom w:val="nil"/>';

    const cellsXml = cells
      .map((c, idx) => {
        const align = idx === 0 ? "left" : "right";
        return `<w:tc>
          <w:tcPr>
            <w:tcW w:w="${colWidth}" w:type="dxa"/>
            <w:tcBorders>
              ${topBorder}
              <w:left w:val="nil"/>
              ${bottomBorder}
              <w:right w:val="nil"/>
            </w:tcBorders>
            <w:tcMar>
              <w:top w:w="70" w:type="dxa"/>
              <w:bottom w:w="70" w:type="dxa"/>
              <w:left w:w="90" w:type="dxa"/>
              <w:right w:w="90" w:type="dxa"/>
            </w:tcMar>
          </w:tcPr>
          ${buildParagraphXml(String(c ?? ""), {
            bold: isHeader,
            sizeHalfPt: 18,
            color: "111827",
            align: isHeader && idx > 0 ? "right" : align,
            spaceBefore: 0,
            spaceAfter: 0,
          })}
        </w:tc>`;
      })
      .join("");
    return `<w:tr>${cellsXml}</w:tr>`;
  };

  const rowsXml = [
    renderRow(headers, "header"),
    ...rows.map((r, i) => renderRow(r, i === rows.length - 1 ? "last" : "body")),
  ].join("");

  parts.push(`<w:tbl>
    <w:tblPr>
      <w:tblW w:w="9000" w:type="dxa"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="12" w:space="0" w:color="111827"/>
        <w:bottom w:val="single" w:sz="12" w:space="0" w:color="111827"/>
        <w:left w:val="nil"/>
        <w:right w:val="nil"/>
        <w:insideH w:val="nil"/>
        <w:insideV w:val="nil"/>
      </w:tblBorders>
    </w:tblPr>
    ${rowsXml}
  </w:tbl>`);

  return parts.join("\n");
}

function buildImageParagraphXml(rId, docPrId, widthPx, heightPx, caption) {
  // 最大页面内容宽度 ~ 6.2 inch = 5669280 EMU
  const maxWidthEmu = 5669280;
  const cx = maxWidthEmu;
  const cy = Math.round((maxWidthEmu * Math.max(1, heightPx)) / Math.max(1, widthPx));

  const imgPara = `<w:p>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="140" w:after="60"/></w:pPr>
    <w:r>
      <w:drawing>
        <wp:inline distT="0" distB="0" distL="0" distR="0"
          xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
          <wp:extent cx="${cx}" cy="${cy}"/>
          <wp:docPr id="${docPrId}" name="Figure_${docPrId}"/>
          <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:nvPicPr>
                  <pic:cNvPr id="${docPrId}" name="Figure_${docPrId}.png"/>
                  <pic:cNvPicPr/>
                </pic:nvPicPr>
                <pic:blipFill>
                  <a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                  <a:stretch><a:fillRect/></a:stretch>
                </pic:blipFill>
                <pic:spPr>
                  <a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
                  <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                </pic:spPr>
              </pic:pic>
            </a:graphicData>
          </a:graphic>
        </wp:inline>
      </w:drawing>
    </w:r>
  </w:p>`;

  const capPara = caption
    ? buildParagraphXml(caption, {
        italic: false,
        bold: true,
        sizeHalfPt: 18,
        color: "374151",
        align: "center",
        spaceBefore: 0,
        spaceAfter: 140,
      })
    : "";

  return imgPara + capPara;
}

/**
 * 构建完整可编辑 .docx Buffer
 */
export function buildReportDocxBuffer(reportData, figurePngs = []) {
  const mediaEntries = [];
  const relEntries = [];
  let rIdCounter = 1;

  const validImgs = [];
  for (let i = 0; i < figurePngs.length; i++) {
    const item = figurePngs[i];
    if (!item || !item.pngBase64) continue;
    const rawB64 = String(item.pngBase64).replace(/^data:image\/png;base64,/, "");
    const buf = Buffer.from(rawB64, "base64");
    if (buf.length < 32) continue;
    const rId = `rIdImg${rIdCounter++}`;
    const mediaPath = `word/media/fig${i + 1}.png`;
    mediaEntries.push({ name: mediaPath, data: buf });
    relEntries.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig${
        i + 1
      }.png"/>`
    );
    const dims = readPngDimensions(buf);
    validImgs.push({
      rId,
      docPrId: i + 1,
      width: dims.width,
      height: dims.height,
      caption: item.caption || `图 ${i + 1}`,
    });
  }

  const bodyParts = [];
  bodyParts.push(
    buildParagraphXml(reportData.title || "生命周期评价（LCA）科研分析报告", {
      bold: true,
      sizeHalfPt: 36,
      color: "0F172A",
      align: "center",
      spaceBefore: 80,
      spaceAfter: 120,
    })
  );
  bodyParts.push(
    buildParagraphXml(
      `功能单位：${reportData.functional_unit || "待补充"}  |  方法学：${
        reportData.method_name || "待补充"
      }  |  生成日期：${reportData.generated_date || new Date().toISOString().slice(0, 10)}`,
      {
        sizeHalfPt: 19,
        color: "4B5563",
        align: "center",
        spaceBefore: 0,
        spaceAfter: 160,
      }
    )
  );
  if (reportData.is_demo) {
    bodyParts.push(
      buildParagraphXml(
        "【声明】当前报告基于内置“教学模拟示例数据”生成，仅用于预览排版与图表样式；正式发表请上传 SimaPro 实测导出结果。",
        {
          bold: true,
          sizeHalfPt: 19,
          color: "B45309",
          align: "center",
          spaceBefore: 40,
          spaceAfter: 140,
        }
      )
    );
  } else if (reportData.release_banner) {
    bodyParts.push(
      buildParagraphXml(reportData.release_banner, {
        bold: true,
        sizeHalfPt: 19,
        color: "92400E",
        align: "center",
        spaceBefore: 40,
        spaceAfter: 140,
      })
    );
  }

  for (const sec of reportData.sections || []) {
    bodyParts.push(buildHeadingXml(sec.heading, 1));
    for (const para of sec.paragraphs || []) {
      bodyParts.push(buildParagraphXml(para, { sizeHalfPt: 21, color: "1F2937" }));
    }
    if (sec.table && Array.isArray(sec.table.headers) && Array.isArray(sec.table.rows)) {
      bodyParts.push(
        buildThreeLineTableXml(sec.table.headers, sec.table.rows, sec.table.caption || "")
      );
    }
  }

  if (validImgs.length > 0) {
    bodyParts.push(buildHeadingXml("附图：科研论文级可视化结果", 1));
    if (reportData.origin_export_ref) {
      const ref = reportData.origin_export_ref;
      bodyParts.push(
        buildParagraphXml(
          `Origin 工程对应状态：${ref.status_label || ref.status || "待生成 Origin 工程"} | 快照 ID：${
            ref.snapshot_id || "-"
          } | 工程文件：${ref.opju_file || ref.spec_file || "-"}`,
          { sizeHalfPt: 18, color: "475569" }
        )
      );
    }
    for (const im of validImgs) {
      bodyParts.push(
        buildImageParagraphXml(im.rId, im.docPrId, im.width, im.height, im.caption)
      );
    }
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${bodyParts.join("\n")}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${relEntries.join("\n  ")}
</Relationships>`;

  return buildZipBuffer([
    { name: "[Content_Types].xml", data: contentTypesXml },
    { name: "_rels/.rels", data: rootRelsXml },
    { name: "word/_rels/document.xml.rels", data: docRelsXml },
    { name: "word/document.xml", data: documentXml },
    ...mediaEntries,
  ]);
}
