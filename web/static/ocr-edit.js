"use strict";

let saving = false;
let picking = false;
const picked = new Set();
const undo = [];
const redo = [];
let baseline = null;

async function restorePage(result, signal) {
  const response = await fetch(`../api/ocr/review/source/${result.source_digest}/${result.page}`, { signal });
  if (!response.ok) throw new Error("读取已保存的 OCR 校对结果失败。");
  return (await response.json()) ?? result;
}

function resetEditor() {
  undo.length = redo.length = 0;
  baseline = null;
  picking = false;
  picked.clear();
  lineDisplay.value = "merged";
}

function hasEdits() {
  return page && ((baseline !== null && page.segments !== baseline) || picked.size > 0);
}

window.addEventListener("beforeunload", (event) => {
  if (hasEdits() || saving) {
    event.preventDefault();
    event.returnValue = "";
  }
});

function markUnassigned() {
  if (!page) return;
  const assigned = new Set(page.segments.flatMap((item) => item.line_indexes));
  page.lines.forEach((line, index) => {
    if (assigned.has(index)) return;
    if (lineDisplay.value === "raw") {
      controls[index][1].dataset.gap = "";
      return;
    }
    const box = document.createElement("button");
    box.type = "button";
    box.className = "ocr-region";
    box.dataset.gap = "";
    box.setAttribute("aria-label", `未分片 · ${line.text}`);
    box.style.inset = `${line.top * 100}% ${(1 - line.right) * 100}% ${(1 - line.bottom) * 100}% ${line.left * 100}%`;
    box.addEventListener("click", () => {
      if (saving || currentRequest) return;
      startPicking();
      toggleBox(index);
    });
    regions.append(box);
  });
  if (!shownSegments.length && page.lines.length) {
    byId("text-empty").hidden = false;
    byId("text-empty").textContent = "点击原图中的虚线框，重新生成分片。";
  }
}

function refreshEditor() {
  byId("ocr-edit").hidden = !page;
  if (!page) return;
  baseline ??= page.segments;
  const busy = saving || Boolean(currentRequest);
  const dirty = hasEdits();
  const free = page.lines.length - page.segments.reduce((sum, group) => sum + group.line_indexes.length, 0);
  byId("edit-info").textContent = saving ? "正在更新向量…" : picking
    ? `已选 ${picked.size} 个框 · 再点取消，按原文顺序合并`
    : `${page.segments.length} 个分片 · ${free} 个未分片框 · ${dirty ? "未保存" : page.revision ? "已保存" : "自动分片"}`;
  byId("edit-pick").disabled = busy || !page.lines.length;
  byId("edit-pick").textContent = picking ? "取消多选" : "多选识别框";
  byId("edit-create").hidden = !picking;
  byId("edit-create").disabled = busy || !picked.size;
  byId("edit-delete").disabled = busy || picking || selected === null || lineDisplay.value === "raw";
  byId("edit-undo").disabled = busy || picking || !undo.length;
  byId("edit-redo").disabled = busy || picking || !redo.length;
  byId("edit-save").disabled = busy || picking;
  byId("edit-preview").hidden = !picking;
  const trace = byId("edit-trace");
  trace.hidden = busy || dirty || picking || !page.collection;
  if (!trace.hidden) trace.href = `./trace.html?ocr=${page.document_id}`;
  downloadButton.disabled = busy || dirty || picking;
  copyButton.disabled = busy || picking || !shownSegments.length;
  if (dirty || picking) previous.disabled = next.disabled = true;
}

function startPicking() {
  picking = true;
  lineDisplay.value = "raw";
  byId("edit-preview").textContent = "点选一个或多个识别框。生成时，所选框会从原分片移入新分片。";
  showPage(page, true);
}

function segment(indexes) {
  const words = indexes.map((i) => page.lines[i].text);
  let text = words[0];
  for (const word of words.slice(1)) {
    if (text.endsWith("\u00ad")) text = text.slice(0, -1);
    else if (!/[-/(]$/.test(text) && !/^[,.;:!?)\]}]/.test(word)
      && !/[\p{Script=Han}\u3000-\u303f\uff01-\uff60]$/u.test(text)
      && !/^[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u.test(word)) text += " ";
    text += word;
  }
  return { text, line_indexes: indexes };
}

function toggleBox(index) {
  if (picked.has(index)) picked.delete(index);
  else picked.add(index);
  for (const button of controls[index]) {
    button.toggleAttribute("data-picked", picked.has(index));
    button.setAttribute("aria-pressed", String(picked.has(index)));
  }
  byId("edit-preview").textContent = picked.size ? segment([...picked].sort((a, b) => a - b)).text : "请选择识别框。";
  refreshEditor();
}

function displayGroups(groups) {
  page.segments = groups;
  picking = false;
  picked.clear();
  lineDisplay.value = "merged";
  setError();
  showPage(page, true);
}

function edit(groups) {
  undo.push(page.segments);
  if (undo.length > 100) undo.shift();
  redo.length = 0;
  displayGroups(groups);
}

byId("edit-pick").onclick = () => picking ? displayGroups(page.segments) : startPicking();
byId("edit-delete").onclick = () => edit(page.segments.filter((_, index) => index !== selected));
byId("edit-undo").onclick = () => {
  redo.push(page.segments);
  displayGroups(undo.pop());
};
byId("edit-redo").onclick = () => {
  undo.push(page.segments);
  displayGroups(redo.pop());
};
byId("edit-create").onclick = () => {
  const created = segment([...picked].sort((a, b) => a - b));
  const groups = [];
  for (const group of page.segments) {
    const rest = group.line_indexes.filter((id) => !picked.has(id));
    if (rest.length) groups.push(rest.length === group.line_indexes.length ? group : segment(rest));
  }
  groups.push(created);
  groups.sort((a, b) => a.line_indexes[0] - b.line_indexes[0]);
  edit(groups);
  chooseLine(groups.indexOf(created), false);
};

byId("edit-save").onclick = async () => {
  saving = true;
  updateButtons();
  setError();
  try {
    const { page: number, page_count, lines, image, width, height } = page;
    const response = await fetch("../api/ocr/review", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page: number, page_count, lines, image, width, height,
        filename: file.name, source_digest: page.source_digest, groups: page.segments.map((item) => item.line_indexes), base_revision: page.revision }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || "保存失败。");
    baseline = result.segments;
    cachedPages.set(number, result);
    showPage(result, true);
  } catch (error) {
    setError(error.message);
  } finally {
    saving = false;
    updateButtons();
  }
};
