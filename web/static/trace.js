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
const rankingLists = [byId("trace-vector-hits"), byId("trace-hybrid-hits")];
const preview = byId("trace-preview");
const reviewedSource = byId("trace-reviewed");
const reviewFormat = "docling.word-review.v1";

let statements = [];
let evidence = [];
let results = [];
let selected = null;
let pages = new Map();
let benchmark = null;
let rankings = null;
let changed = new Set();
let loadedFiles = [];
let linkedReview = null;
let linkedOcr = null;
let ocrRef = null;
const ocrHint = byId("trace-ocr-review");

async function preloadOcr() {
  const id = new URLSearchParams(location.search).get("ocr");
  if (!id || !/^[a-f0-9]{64}$/.test(id)) return;
  try {
    linkedOcr = await requestJson(`../api/ocr/review/${id}`);
    evidenceInput.required = false;
    ocrHint.textContent = `校对证据 · ${linkedOcr.filename} · 第 ${linkedOcr.page} 页 · ${linkedOcr.segments.length} 个分片`;
    ocrHint.hidden = Boolean(evidenceInput.files.length);
  } catch (error) {
    setError(error.message);
  }
}

evidenceInput.addEventListener("change", () => {
  ocrHint.hidden = !linkedOcr || Boolean(evidenceInput.files.length);
  loadedFiles = [];
});
void preloadOcr();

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
  if (!file && linkedReview) return readReviewed(linkedReview);
  let units;
  const suffix = extension(file);
  if (suffix === "doc" || suffix === "docx") {
    if (file.size > nativeLimit) throw new Error("Word 文书超过 20 MB。");
    const result = await requestJson(`../api/semantic/analyze?suffix=.${suffix}`, { method: "POST", body: file });
    units = result.sentences;
  } else if (suffix === "json") {
    const result = JSON.parse(await importedText(file));
    if (result.format === reviewFormat) {
      const saved = await loadReview(result.document_id);
      if (saved.revision !== result.revision) throw new Error("校对结果已有新版本。请从校对页重新打开溯源或下载新版本。");
      return readReviewed(saved);
    }
    units = result.sentences ?? result.chunks ?? result.texts;
    if (!Array.isArray(units)) throw new Error("文书 JSON 中没有可用的 sentences、chunks 或 texts。");
  } else {
    units = sourceTextLines(await importedText(file)).flatMap(({ text }) =>
      text.split(/(?<=[。！？!?])\s*/u).map((sentence) => ({ text: sentence })));
  }
  const entries = units.flatMap((unit) => {
    if (!unit || typeof unit.text !== "string") return [];
    return textParts(unit.text).map((text) => ({
      text,
      section: Array.isArray(unit.headings) ? unit.headings.filter((heading) => typeof heading === "string").join(" / ") : "",
    }));
  });
  return { entries, review: null };
}

async function loadReview(id) {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("校对文档编号无效。");
  return requestJson(`../api/word-review/${id}`);
}

function readReviewed(saved) {
  return {
    entries: saved.chunks.map((chunk) => ({ text: chunk.text, section: chunk.headings.join(" / ") })),
    review: { document_id: saved.document_id, revision: saved.revision },
    name: saved.filename,
  };
}

async function preloadReview() {
  const id = new URLSearchParams(window.location.search).get("review");
  if (!id) return;
  try {
    linkedReview = await loadReview(id);
    statementInput.required = false;
    reviewedSource.textContent = `已载入校对文书：${linkedReview.filename} · ${linkedReview.chunks.length} 个分片`;
    reviewedSource.hidden = false;
  } catch (error) {
    setError(error.message);
  }
}

void preloadReview();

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
    const reviewed = result.format === "docling.ocr-review.v1";
    for (const text of reviewed ? [part.text] : textParts(part.text)) {
      addEvidence({
        text, source, page: number, order: reviewed ? 2 * order++ : order++, file: label,
        pageKey, line: null, indexes,
        boxes: indexes.map((index) => coordinates(result.lines[index])).filter(Boolean),
      });
    }
  }
}

async function readOriginalPage(file, source, number, digest) {
  let result = digest ? await requestJson(`../api/ocr/review/source/${digest}/${number}`) : null;
  if (!result) {
    result = await requestJson(`../api/ocr/page?page=${number}`, { method: "POST", body: file });
    if (!digest) {
      result = await requestJson(`../api/ocr/review/source/${result.source_digest}/${number}`) ?? result;
    }
  }
  if (result.revision && result.page_count === 1 && evidenceInput.files.length === 1) {
    ocrRef = { document_id: result.document_id, revision: result.revision };
  }
  readOcrPage(result, source, file.name);
  return result;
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
    if (data.format === "docling.ocr-review.v1") {
      if (!/^[a-f0-9]{64}$/.test(data.document_id)) throw new Error("OCR 校对编号无效。");
      const saved = await requestJson(`../api/ocr/review/${data.document_id}`);
      if (data.revision !== saved.revision) throw new Error("OCR 校对版本已更新，请重新下载。");
      readOcrPage(saved, source, file.name);
      if (evidenceInput.files.length === 1) ocrRef = { document_id: saved.document_id, revision: saved.revision };
      return;
    }
    const entries = Array.isArray(data) ? data : Array.isArray(data.pages) ? data.pages : [data];
    entries.forEach((entry) => readOcrPage(entry, source, file.name));
    return;
  }
  if (file.size > nativeLimit) throw new Error(`“${file.name}”超过 20 MB。可导入已有的 OCR JSON 或 Markdown。`);
  const hash = crypto.subtle && await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const digest = hash && Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
  const first = await readOriginalPage(file, source, 1, digest);
  if (first.page_count + pages.size - 1 > maxImagePages) {
    throw new Error(`“${file.name}”使总页数超过 ${maxImagePages} 页。可分批处理，或导入已有的 OCR 文本。`);
  }
  for (let index = 2; index <= first.page_count; index += 1) {
    progress.textContent = `正在识别 ${file.name} 第 ${index} / ${first.page_count} 页`;
    await readOriginalPage(file, source, index, digest);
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
    const contiguous = upper - lower + 1 === new Set(lines).size;
    parts.push(contiguous && lower !== upper ? `第 ${lower}–${upper} 行` : `第 ${lines.join("、")} 行`);
  }
  return parts.join(" · ");
}

function clearPreview() {
  byId("trace-location").hidden = true;
  preview.hidden = true;
  byId("trace-image").removeAttribute("src");
  byId("trace-boxes").replaceChildren();
}

function showSource(items) {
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

function showRankings(index) {
  const ranking = rankings.statements[index];
  const pairs = [ranking.vector, ranking.hybrid];
  hitList.hidden = true;
  byId("trace-sources").hidden = false;
  byId("trace-source-empty").hidden = true;
  byId("trace-rankings").hidden = false;
  clearPreview();

  function chooseEvidence(id) {
    for (const list of rankingLists) {
      for (const button of list.querySelectorAll("button")) {
        button.setAttribute("aria-pressed", String(Number(button.dataset.evidence) === id));
      }
    }
    showSource([evidence[id]]);
  }

  for (const [column, list] of rankingLists.entries()) {
    const opposite = new Map(pairs[1 - column].map((hit, position) => [hit.evidence_index, position + 1]));
    list.replaceChildren(...pairs[column].map((hit, position) => {
      const item = evidence[hit.evidence_index];
      const rank = position + 1;
      const otherRank = opposite.get(hit.evidence_index);
      const oppositeLabel = column === 0 ? "混合" : "向量";
      const movement = otherRank - rank;
      let change = `${oppositeLabel}第 ${otherRank} 名`;
      if (otherRank === undefined) {
        change = column === 0 ? "混合跌出前列" : "混合新进前列";
      } else if (column === 1 && movement !== 0) {
        change = `${change} · ${movement > 0 ? "上升" : "下降"} ${Math.abs(movement)} 名`;
      }
      const entry = document.createElement("li");
      const button = element("button", "trace-choice");
      button.type = "button";
      button.dataset.evidence = hit.evidence_index;
      const header = element("span", "trace-choice-header");
      header.append(element("strong", "", `第 ${rank} 名`), element("span", otherRank === rank ? "trace-badge" : "trace-badge trace-rank-change", change));
      const bm25 = hit.bm25_rank === null ? "未进入 BM25 候选" : `BM25 第 ${hit.bm25_rank} 名`;
      button.append(header, element("span", "hint", sourceDescription([item])), element("p", "", item.text), element("span", "hint", bm25));
      button.addEventListener("click", () => chooseEvidence(hit.evidence_index));
      entry.append(button);
      return entry;
    }));
  }
  const first = ranking.hybrid[0] ?? ranking.vector[0];
  if (first) chooseEvidence(first.evidence_index);
}

function chooseStatement(index) {
  selected = index;
  statementList.querySelectorAll("[data-index]").forEach((button) =>
    button.setAttribute("aria-pressed", String(Number(button.dataset.index) === index)));
  byId("trace-selected").textContent = `文书条目 ${index + 1}`;
  if (rankings) {
    showRankings(index);
    return;
  }
  hitList.hidden = false;
  byId("trace-rankings").hidden = true;
  const result = results[index];
  byId("trace-source-empty").hidden = result.hits.length > 0;
  byId("trace-source-empty").textContent = "在本次导入的 OCR 证据中未找到对应内容。";
  byId("trace-sources").hidden = !result.hits.length;
  clearPreview();
  hitList.replaceChildren(...result.hits.map((hit) => {
    const items = hit.evidence_indexes.map((id) => evidence[id]);
    const entry = document.createElement("li");
    const button = element("button", "trace-choice");
    button.type = "button";
    const header = element("span", "trace-choice-header");
    header.append(badge(hit.status), element("span", "hint", sourceDescription(items)));
    button.append(header, element("p", "", items.map((item) => item.text).join("\n")));
    if (hit.notes.length) button.append(element("span", "hint", hit.notes.join(" · ")));
    button.addEventListener("click", () => {
      for (const candidate of hitList.querySelectorAll("button")) {
        candidate.setAttribute("aria-pressed", String(candidate === button));
      }
      showSource(items);
    });
    entry.append(button);
    return entry;
  }));
  hitList.querySelector("button")?.click();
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
    if (rankings) {
      header.append(element("span", "trace-badge", changed.has(index) ? "排名有变化" : "排名相同"));
    } else {
      header.append(badge(results[index].status));
    }
    header.append(element("span", "hint", `条目 ${index + 1}${context}`));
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
  if (rankings) {
    const index = rankings.index_reused ? "已复用索引" : "已建立索引";
    byId("trace-summary").textContent = `前 ${rankings.top_k} 名有变化 ${changed.size} / ${statements.length} 条 · ${index}`;
  } else {
    const counts = { match: 0, review: 0, missing: 0 };
    for (const result of results) counts[result.status] += 1;
    byId("trace-summary").textContent = `原文命中 ${counts.match} · 待核对 ${counts.review} · 未找到 ${counts.missing}`;
  }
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
  if ((!statementInput.files[0] && !linkedReview) || (!files.length && !linkedOcr)) return;
  if (files.length > 30) {
    setError("单次最多导入 30 个证据文件。请分批处理。");
    return;
  }
  const compare = event.submitter?.id === "trace-compare";
  const rank = event.submitter?.id === "trace-compare-ranking";
  const inputControls = [statementInput, evidenceInput, ...byId("trace-form").querySelectorAll('[type="submit"]')];
  for (const control of [...inputControls, filter]) control.disabled = true;
  setError();
  selected = null;
  results = [];
  benchmark = null;
  rankings = null;
  changed = new Set();
  byId("trace-benchmark").hidden = true;
  byId("trace-changed-filter").hidden = true;
  mode.hidden = true;
  for (const option of filter.options) {
    if (["match", "review", "missing"].includes(option.value)) {
      option.hidden = rank;
      option.disabled = rank;
    }
  }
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
    const source = await readStatement(statementInput.files[0]);
    statements = source.entries;
    reviewedSource.hidden = !source.review;
    if (source.review) reviewedSource.textContent = `校对文书：${source.name} · ${statements.length} 个分片 · 复用已保存文书向量`;
    if (!statements.length || statements.length > maxStatements) throw new Error(`单次需包含 1–${maxStatements} 条文书内容。`);
    if (!files.length && linkedOcr) {
      pages = new Map();
      evidence = [];
      readOcrPage(linkedOcr, 0, linkedOcr.filename);
      ocrRef = { document_id: linkedOcr.document_id, revision: linkedOcr.revision };
      loadedFiles = [];
    } else if (loadedFiles.length !== files.length || !files.every((file, index) => file === loadedFiles[index])) {
      loadedFiles = [];
      ocrRef = null;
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
    const endpoint = rank ? "ranking" : compare ? "benchmark" : "compare";
    const response = await requestJson(`../api/trace/${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(source.review ? { review: source.review } : { statements: statements.map(({ text }) => ({ text })) }),
        ...(ocrRef ? { ocr_review: ocrRef } : { evidence: evidence.map(({ text, source, page, order, file, line, indexes, boxes }) => (compare || rank)
          ? { text, source, page, order, filename: file, line, line_indexes: indexes, boxes }
          : { text, source, page, order }) }),
      }),
    });
    if (rank) {
      rankings = response;
      changed = new Set(response.statements.flatMap((item, index) => item.changed ? [index] : []));
      byId("trace-changed-filter").hidden = false;
    } else {
      results = compare ? showBenchmark(response) : response;
    }
    progress.textContent = ocrRef ? "比对完成。已使用本页校对证据和 Qdrant 索引。" : "比对完成。";
    filter.value = "all";
    showSummary();
  } catch (error) {
    progress.textContent = "";
    byId("trace-list-empty").textContent = "请调整输入后重新比对。";
    setError(error.message || "无法完成比对。");
  } finally {
    for (const control of inputControls) control.disabled = false;
    filter.disabled = !rankings && !results.length;
  }
});

filter.addEventListener("change", showStatements);
mode.addEventListener("change", () => {
  results = benchmark[mode.value].results;
  showSummary();
});
