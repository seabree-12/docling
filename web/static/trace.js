"use strict";

const byId = (id) => document.getElementById(id);
const nativeLimit = 20 * 1024 * 1024;
const importedLimit = 96 * 1024 * 1024;
const maxEvidence = 3500;
const maxStatements = 500;
const maxImagePages = 30;
const statusLabels = { match: "原文命中", review: "待核对", missing: "未找到" };
const statementInput = byId("trace-statement");
const evidenceInput = byId("trace-evidence");
const progress = byId("trace-progress");
const filter = byId("trace-filter");
const mode = byId("trace-mode");
const statementList = byId("trace-statements");
const hitList = byId("trace-hits");
const preview = byId("trace-preview");

let statements = [];
let evidence = [];
let results = [];
let selected = null;
let pages = new Map();
let benchmark = null;
let changed = new Set();
let loadedFiles = [];

function extension(file) {
  return file.name.split(".").pop().toLowerCase();
}

function element(tag, className, text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function badge(status) {
  const item = element("span", "trace-badge", statusLabels[status]);
  item.dataset.status = status;
  return item;
}

function setError(text = "") {
  byId("trace-error").textContent = text;
  byId("trace-error").hidden = !text;
}

async function requestJson(path, options) {
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) {
    throw new Error(typeof result.detail === "string" ? result.detail : "本地服务请求失败。");
  }
  return result;
}

function importedText(file) {
  if (file.size > importedLimit) throw new Error(`“${file.name}”超过 96 MB 的解析文件上限。`);
  return file.text();
}

function sourceTextLines(text) {
  let page = null;
  const records = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const content = line.trim();
    if (!content || /data:image\/|^!\[|^<!--.*-->$/i.test(content)) return;
    const pageMarker = /^#{1,6}\s*(?:第\s*(\d+)\s*页|Page\s+(\d+))\s*$/i.exec(content);
    if (pageMarker) {
      page = Number(pageMarker[1] ?? pageMarker[2]);
      return;
    }
    records.push({
      text: content.replace(/^#{1,6}\s+/, ""),
      page,
      order: index,
      line: index + 1,
    });
  });
  return records;
}

function textParts(text, limit = 2400) {
  return Array.from({ length: Math.ceil(text.length / limit) }, (_, index) =>
    text.slice(index * limit, (index + 1) * limit).trim()).filter(Boolean);
}

async function readStatement(file) {
  let units;
  const suffix = extension(file);
  if (suffix === "doc" || suffix === "docx") {
    if (file.size > nativeLimit) throw new Error("Word 文书超过 20 MB。");
    const result = await requestJson(`../api/semantic/analyze?suffix=.${suffix}`, { method: "POST", body: file });
    units = result.sentences;
  } else if (suffix === "json") {
    const result = JSON.parse(await importedText(file));
    units = result.sentences ?? result.chunks ?? result.texts;
    if (!Array.isArray(units)) throw new Error("文书 JSON 中没有可用的 sentences、chunks 或 texts。");
  } else {
    units = sourceTextLines(await importedText(file)).flatMap(({ text }) =>
      text.split(/(?<=[。！？!?])\s*/u).map((sentence) => ({ text: sentence })));
  }
  return units.flatMap((unit) => {
    if (!unit || typeof unit.text !== "string") return [];
    return textParts(unit.text).map((text) => ({
      text,
      section: Array.isArray(unit.headings) ? unit.headings.filter((heading) => typeof heading === "string").join(" / ") : "",
    }));
  });
}

function addEvidence(record) {
  if (evidence.length >= maxEvidence) throw new Error(`单次最多支持 ${maxEvidence} 条证据文本。`);
  evidence.push(record);
}

function coordinates(line) {
  if (!line || ![line.left, line.top, line.right, line.bottom].every(Number.isFinite)) return null;
  const clamp = (value) => Math.min(1, Math.max(0, value));
  return [line.left, line.top, line.right, line.bottom].map(clamp);
}

function readOcrPage(result, source, filename) {
  if (!Array.isArray(result?.lines)) {
    throw new Error(`“${filename}”不是可用的 OCR 页 JSON。`);
  }
  const number = Number.isInteger(result.page) && result.page > 0 ? result.page : 1;
  const pageKey = `${source}:${number}`;
  const label = typeof result.filename === "string" ? result.filename : filename;
  if (typeof result.image === "string" && /^[a-z0-9+/=]+$/i.test(result.image)) {
    if (pages.size >= maxImagePages && !pages.has(pageKey)) {
      throw new Error(`单次最多预览 ${maxImagePages} 页原图。请分批比对。`);
    }
    pages.set(pageKey, {
      image: result.image,
      file: label,
      page: number,
      width: result.width,
      height: result.height,
    });
  }
  const units = Array.isArray(result.segments)
    ? result.segments
    : result.lines.map((line, index) => ({ text: line?.text, line_indexes: [index] }));
  let order = 0;
  for (const part of units) {
    if (!part || typeof part.text !== "string") continue;
    const indexes = Array.isArray(part.line_indexes)
      ? [...new Set(part.line_indexes.filter((index) => Number.isInteger(index) && index >= 0 && index < result.lines.length))]
      : [];
    for (const text of textParts(part.text)) {
      addEvidence({
        text, source, page: number, order: order++, file: label,
        pageKey, line: null, indexes,
        boxes: indexes.map((index) => coordinates(result.lines[index])).filter(Boolean),
      });
    }
  }
}

async function readEvidence(file, source) {
  const kind = extension(file);
  if (kind === "md" || kind === "txt") {
    let order = 0;
    let previous = -2;
    for (const item of sourceTextLines(await importedText(file))) {
      if (item.order !== previous + 1) order += 1;
      previous = item.order;
      for (const text of textParts(item.text)) {
        addEvidence({
          ...item, text, source, order: order++, file: file.name,
          pageKey: null, boxes: [], indexes: [],
        });
      }
    }
    return;
  }
  if (kind === "json") {
    const data = JSON.parse(await importedText(file));
    const entries = Array.isArray(data) ? data : Array.isArray(data.pages) ? data.pages : [data];
    entries.forEach((entry) => readOcrPage(entry, source, file.name));
    return;
  }
  if (file.size > nativeLimit) throw new Error(`“${file.name}”超过 20 MB。可导入已有的 OCR JSON 或 Markdown。`);
  const first = await requestJson("../api/ocr/page?page=1", { method: "POST", body: file });
  if (first.page_count + pages.size > maxImagePages) {
    throw new Error(`“${file.name}”使总页数超过 ${maxImagePages} 页。可分批处理，或导入已有的 OCR 文本。`);
  }
  readOcrPage(first, source, file.name);
  for (let index = 2; index <= first.page_count; index += 1) {
    progress.textContent = `正在识别 ${file.name} 第 ${index} / ${first.page_count} 页`;
    const result = await requestJson(`../api/ocr/page?page=${index}`, { method: "POST", body: file });
    readOcrPage(result, source, file.name);
  }
}

function sourceDescription(items) {
  const first = items[0];
  const parts = [first.file];
  if (first.page) parts.push(`第 ${first.page} 页`);
  const ocrLines = items.flatMap((item) => item.indexes);
  const textLines = items.map((item) => item.line).filter(Boolean);
  const lines = ocrLines.length ? ocrLines.map((index) => index + 1) : textLines;
  if (lines.length) {
    const lower = Math.min(...lines);
    const upper = Math.max(...lines);
    parts.push(lower === upper ? `第 ${lower} 行` : `第 ${lower}–${upper} 行`);
  }
  return parts.join(" · ");
}

function clearPreview() {
  byId("trace-location").hidden = true;
  preview.hidden = true;
  byId("trace-image").removeAttribute("src");
  byId("trace-boxes").replaceChildren();
}

function showSource(index) {
  const hit = results[selected].hits[index];
  const items = hit.evidence_indexes.map((id) => evidence[id]);
  [...hitList.querySelectorAll("button")].forEach((button, position) =>
    button.setAttribute("aria-pressed", String(position === index)));
  clearPreview();
  byId("trace-location").hidden = false;
  const owner = pages.get(items[0].pageKey);
  const boxes = items.flatMap((item) => item.boxes);
  byId("trace-caption").textContent = owner && boxes.length
    ? `${sourceDescription(items)} · 框内为 OCR 对应区域`
    : `${sourceDescription(items)} · 可按文件名和行号回查`;
  if (!owner || !boxes.length) return;
  preview.hidden = false;
  const image = byId("trace-image");
  image.alt = `${owner.file} 第 ${owner.page} 页`;
  if (Number.isFinite(owner.width) && Number.isFinite(owner.height) && owner.width > 0 && owner.height > 0) {
    image.width = owner.width;
    image.height = owner.height;
  } else {
    image.removeAttribute("width");
    image.removeAttribute("height");
  }
  for (const [left, top, right, bottom] of boxes) {
    if (right <= left || bottom <= top) continue;
    const box = element("div", "trace-box");
    box.style.inset = `${top * 100}% ${(1 - right) * 100}% ${(1 - bottom) * 100}% ${left * 100}%`;
    byId("trace-boxes").append(box);
  }
  image.onload = () => {
    preview.scrollTop = Math.max(0, Math.min(...boxes.map((box) => box[1])) * image.height - 42);
  };
  image.src = `data:image/png;base64,${owner.image}`;
}

function chooseStatement(index) {
  selected = index;
  statementList.querySelectorAll("[data-index]").forEach((button) =>
    button.setAttribute("aria-pressed", String(Number(button.dataset.index) === index)));
  const result = results[index];
  byId("trace-selected").textContent = `文书条目 ${index + 1}`;
  byId("trace-source-empty").hidden = result.hits.length > 0;
  byId("trace-source-empty").textContent = "在本次导入的 OCR 证据中未找到对应内容。";
  byId("trace-sources").hidden = !result.hits.length;
  clearPreview();
  hitList.replaceChildren(...result.hits.map((hit, hitIndex) => {
    const items = hit.evidence_indexes.map((id) => evidence[id]);
    const entry = document.createElement("li");
    const button = element("button", "trace-choice");
    button.type = "button";
    const header = element("span", "trace-choice-header");
    header.append(badge(hit.status), element("span", "hint", sourceDescription(items)));
    button.append(header, element("p", "", items.map((item) => item.text).join("\n")));
    if (hit.notes.length) button.append(element("span", "hint", hit.notes.join(" · ")));
    button.addEventListener("click", () => showSource(hitIndex));
    entry.append(button);
    return entry;
  }));
  if (result.hits.length) showSource(0);
}

function showStatements() {
  const visible = statements.map((statement, index) => ({ statement, index }))
    .filter(({ index }) => filter.value === "all"
      || (filter.value === "changed" ? changed.has(index) : results[index].status === filter.value));
  statementList.hidden = !visible.length;
  byId("trace-list-empty").hidden = visible.length > 0;
  byId("trace-list-empty").textContent = "没有符合此筛选条件的条目。";
  statementList.replaceChildren(...visible.map(({ statement, index }) => {
    const entry = document.createElement("li");
    const button = element("button", "trace-choice");
    button.type = "button";
    button.dataset.index = index;
    const header = element("span", "trace-choice-header");
    const context = statement.section ? ` · ${statement.section}` : "";
    header.append(badge(results[index].status), element("span", "hint", `条目 ${index + 1}${context}`));
    button.append(header, element("p", "", statement.text));
    button.addEventListener("click", () => chooseStatement(index));
    entry.append(button);
    return entry;
  }));
  if (visible.length) {
    chooseStatement(visible.some(({ index }) => index === selected) ? selected : visible[0].index);
  } else {
    clearPreview();
    byId("trace-selected").textContent = "";
    byId("trace-sources").hidden = true;
    byId("trace-source-empty").hidden = false;
    byId("trace-source-empty").textContent = "请选择可查看的文书条目。";
  }
}

function showSummary() {
  const counts = { match: 0, review: 0, missing: 0 };
  for (const result of results) counts[result.status] += 1;
  byId("trace-summary").textContent = `原文命中 ${counts.match} · 待核对 ${counts.review} · 未找到 ${counts.missing}`;
  byId("trace-summary").hidden = false;
  showStatements();
}

function millis(value) {
  return value >= 1000 ? `${(value / 1000).toFixed(2)} 秒` : `${value.toFixed(1)} 毫秒`;
}

function showBenchmark(result) {
  benchmark = result;
  changed = new Set(result.changed_statement_indexes);
  const metric = (run) => `${millis(run.elapsed_ms)} · 新算文书 ${run.query_vectors} 个、证据 ${run.evidence_vectors} 个向量`;
  byId("trace-immediate-metric").textContent = metric(result.immediate);
  byId("trace-index-metric").textContent = metric(result.persisted);
  byId("trace-changed-metric").textContent = `${changed.size} / ${statements.length} 条`;
  byId("trace-index-state").textContent = result.index_reused
    ? `已复用 ${result.index_size} 个证据向量 · 打开索引 ${millis(result.index_ms)}`
    : `已保存 ${result.index_size} 个证据向量 · 首次建索引 ${millis(result.index_ms)}`;
  byId("trace-benchmark").hidden = false;
  byId("trace-changed-filter").hidden = false;
  mode.hidden = false;
  mode.value = "persisted";
  return result.persisted.results;
}

byId("trace-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const files = [...evidenceInput.files];
  if (!statementInput.files[0] || !files.length) return;
  if (files.length > 30) {
    setError("单次最多导入 30 个证据文件。请分批处理。");
    return;
  }
  const compare = event.submitter?.id === "trace-compare";
  const inputControls = [statementInput, evidenceInput, byId("trace-start"), byId("trace-compare")];
  for (const control of [...inputControls, filter]) control.disabled = true;
  setError();
  selected = null;
  results = [];
  benchmark = null;
  changed = new Set();
  byId("trace-benchmark").hidden = true;
  byId("trace-changed-filter").hidden = true;
  mode.hidden = true;
  clearPreview();
  statementList.hidden = true;
  hitList.replaceChildren();
  byId("trace-list-empty").hidden = false;
  byId("trace-list-empty").textContent = "正在准备比对结果。";
  byId("trace-sources").hidden = true;
  byId("trace-source-empty").hidden = false;
  byId("trace-source-empty").textContent = "比对后再选择左侧条目。";
  byId("trace-summary").hidden = true;
  byId("trace-selected").textContent = "";
  try {
    progress.textContent = "正在读取文书。";
    statements = await readStatement(statementInput.files[0]);
    if (!statements.length || statements.length > maxStatements) throw new Error(`单次需包含 1–${maxStatements} 条文书内容。`);
    if (loadedFiles.length !== files.length || !files.every((file, index) => file === loadedFiles[index])) {
      loadedFiles = [];
      evidence = [];
      pages = new Map();
      for (const [index, file] of files.entries()) {
        progress.textContent = `正在读取证据 ${index + 1} / ${files.length} · ${file.name}`;
        await readEvidence(file, index);
      }
      loadedFiles = files;
    }
    if (!evidence.length) throw new Error("所选证据中没有识别到可比对的文字。");
    progress.textContent = `正在比对 ${statements.length} 条文书内容和 ${evidence.length} 条 OCR 文本。`;
    const response = await requestJson(compare ? "../api/trace/benchmark" : "../api/trace/compare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        statements: statements.map(({ text }) => ({ text })),
        evidence: evidence.map(({ text, source, page, order, file, line, indexes, boxes }) => compare
          ? { text, source, page, order, filename: file, line, line_indexes: indexes, boxes }
          : { text, source, page, order }),
      }),
    });
    results = compare ? showBenchmark(response) : response;
    progress.textContent = "比对完成。";
    filter.value = "all";
    showSummary();
  } catch (error) {
    progress.textContent = "";
    byId("trace-list-empty").textContent = "请调整输入后重新比对。";
    setError(error.message || "无法完成比对。");
  } finally {
    for (const control of inputControls) control.disabled = false;
    filter.disabled = !results.length;
  }
});

filter.addEventListener("change", showStatements);
mode.addEventListener("change", () => {
  results = benchmark[mode.value].results;
  showSummary();
});
