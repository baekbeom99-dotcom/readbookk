const STORAGE_KEY = "picture-book-reader-v1";

const state = {
  pages: [],
  currentIndex: 0,
  defaultLayout: "single",
  activeSentenceId: null,
  voices: [],
  voiceURI: "",
  rate: 0.95,
};

const els = {
  imageInput: document.querySelector("#imageInput"),
  defaultLayoutButtons: [...document.querySelectorAll("[data-default-layout]")],
  currentLayoutButtons: [...document.querySelectorAll("[data-current-layout]")],
  autoReadToggle: document.querySelector("#autoReadToggle"),
  stageWrap: document.querySelector("#stageWrap"),
  stageTrack: document.querySelector("#stageTrack"),
  emptyState: document.querySelector("#emptyState"),
  pageControls: document.querySelector("#pageControls"),
  pageCounter: document.querySelector("#pageCounter"),
  pageTitle: document.querySelector("#pageTitle"),
  prevPage: document.querySelector("#prevPage"),
  nextPage: document.querySelector("#nextPage"),
  rerunOcr: document.querySelector("#rerunOcr"),
  readAll: document.querySelector("#readAll"),
  sentenceList: document.querySelector("#sentenceList"),
  voiceSelect: document.querySelector("#voiceSelect"),
  rateInput: document.querySelector("#rateInput"),
  clearLibrary: document.querySelector("#clearLibrary"),
};

function uid(prefix = "id") {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function saveMeta() {
  const meta = {
    defaultLayout: state.defaultLayout,
    voiceURI: state.voiceURI,
    rate: state.rate,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(meta));
}

function loadMeta() {
  try {
    const meta = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    state.defaultLayout = meta.defaultLayout || "single";
    state.voiceURI = meta.voiceURI || "";
    state.rate = Number(meta.rate || 0.95);
    els.rateInput.value = String(state.rate);
  } catch {
    saveMeta();
  }
}

function setDefaultLayout(layout) {
  state.defaultLayout = layout;
  els.defaultLayoutButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.defaultLayout === layout);
  });
  saveMeta();
}

function setCurrentLayout(layout) {
  const page = getCurrentPage();
  if (!page || page.layout === layout) return;
  page.layout = layout;
  page.sentences = [];
  render();
  runOcr(page);
}

function getCurrentPage() {
  return state.pages[state.currentIndex] || null;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function addImages(files) {
  const images = [...files].filter((file) => file.type.startsWith("image/"));
  if (!images.length) return;

  const created = await Promise.all(images.map(async (file) => ({
    id: uid("page"),
    name: file.name.replace(/\.[^.]+$/, ""),
    src: await fileToDataUrl(file),
    layout: state.defaultLayout,
    status: "waiting",
    progress: 0,
    sentences: [],
    imageSize: { width: 1, height: 1 },
  })));

  const firstNewIndex = state.pages.length;
  state.pages.push(...created);
  state.currentIndex = firstNewIndex;
  render();
  created.forEach((page) => runOcr(page));
}

function normalizeText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[|_~]/g, "")
    .trim();
}

function getBox(item) {
  const box = item?.bbox || item;
  return {
    x0: Number(box.x0 ?? box.left ?? 0),
    y0: Number(box.y0 ?? box.top ?? 0),
    x1: Number(box.x1 ?? (box.left || 0) + (box.width || 0)),
    y1: Number(box.y1 ?? (box.top || 0) + (box.height || 0)),
  };
}

function mergeBoxes(items) {
  return items.reduce((acc, item) => {
    const box = getBox(item);
    return {
      x0: Math.min(acc.x0, box.x0),
      y0: Math.min(acc.y0, box.y0),
      x1: Math.max(acc.x1, box.x1),
      y1: Math.max(acc.y1, box.y1),
    };
  }, { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
}

function endsSentence(text) {
  return /[.!?。！？…]|[다요죠까네래요]$/.test(text.trim());
}

function lineGap(previous, next) {
  const prevBox = getBox(previous);
  const nextBox = getBox(next);
  return nextBox.y0 - prevBox.y1;
}

function shouldJoin(previous, next, width) {
  const prevBox = getBox(previous);
  const nextBox = getBox(next);
  const prevText = normalizeText(previous.text);
  const gap = lineGap(previous, next);
  const closeVertically = gap < Math.max(20, (prevBox.y1 - prevBox.y0) * 1.25);
  const aligned = Math.abs(prevBox.x0 - nextBox.x0) < width * 0.18;
  const sameBubble = closeVertically && aligned && !endsSentence(prevText);
  const speechBubbleContinuation = closeVertically && Math.abs(prevBox.x1 - nextBox.x1) < width * 0.28;
  return sameBubble || speechBubbleContinuation;
}

function buildSentences(page, data) {
  const width = data?.width || page.imageSize.width || 1;
  const height = data?.height || page.imageSize.height || 1;
  const sourceLines = (data?.lines || [])
    .map((line) => ({ text: normalizeText(line.text), ...getBox(line) }))
    .filter((line) => line.text.length > 0 && line.x1 > line.x0 && line.y1 > line.y0);

  const lineGroups = page.layout === "double"
    ? [
        sourceLines.filter((line) => (line.x0 + line.x1) / 2 < width / 2),
        sourceLines.filter((line) => (line.x0 + line.x1) / 2 >= width / 2),
      ]
    : [sourceLines];

  return lineGroups.flatMap((lines, side) => {
    const sorted = [...lines].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const groups = [];
    let current = [];

    sorted.forEach((line) => {
      if (!current.length) {
        current.push(line);
        return;
      }
      const previous = current[current.length - 1];
      if (shouldJoin(previous, line, width)) current.push(line);
      else {
        groups.push(current);
        current = [line];
      }
    });
    if (current.length) groups.push(current);

    return groups.map((group, index) => {
      const box = mergeBoxes(group);
      return {
        id: uid("sentence"),
        text: group.map((item) => item.text).join(" "),
        side,
        order: side * 1000 + index,
        box: {
          x: box.x0 / width,
          y: box.y0 / height,
          width: (box.x1 - box.x0) / width,
          height: (box.y1 - box.y0) / height,
        },
      };
    });
  }).sort((a, b) => a.order - b.order);
}

async function runOcr(page) {
  if (!window.Tesseract) {
    page.status = "OCR 라이브러리를 불러오지 못했어요";
    render();
    return;
  }

  page.status = "텍스트 찾는 중";
  page.progress = 0;
  render();

  try {
    const result = await Tesseract.recognize(page.src, "kor+eng", {
      logger: (message) => {
        if (message.status === "recognizing text") {
          page.progress = Math.round((message.progress || 0) * 100);
          renderBadgeOnly(page);
        }
      },
    });
    page.imageSize = {
      width: result.data.width || page.imageSize.width,
      height: result.data.height || page.imageSize.height,
    };
    page.sentences = buildSentences(page, result.data);
    page.status = page.sentences.length ? "읽기 준비 완료" : "텍스트를 찾지 못했어요";
    page.progress = 100;
  } catch (error) {
    page.status = "OCR 실패";
    page.error = error.message;
  }

  render();
}

function renderBadgeOnly(page) {
  document.querySelector(`[data-badge="${page.id}"]`)?.replaceChildren(
    document.createTextNode(`${page.status} ${page.progress}%`)
  );
}

function render() {
  renderReader();
  renderTextList();
  renderControls();
}

function renderReader() {
  const hasPages = state.pages.length > 0;
  els.emptyState.classList.toggle("hidden", hasPages);
  els.pageControls.classList.toggle("hidden", !hasPages);
  els.stageTrack.classList.toggle("hidden", !hasPages);
  els.stageTrack.style.transform = `translateX(-${state.currentIndex * 100}%)`;

  els.stageTrack.innerHTML = state.pages.map((page) => {
    const sentenceButtons = page.sentences.map((sentence) => `
      <button
        class="sentence-hotspot${state.activeSentenceId === sentence.id ? " active" : ""}"
        type="button"
        data-sentence-id="${sentence.id}"
        aria-label="${escapeHtml(sentence.text)}"
        style="left:${sentence.box.x * 100}%;top:${sentence.box.y * 100}%;width:${sentence.box.width * 100}%;height:${sentence.box.height * 100}%"
      ></button>
    `).join("");

    return `
      <article class="page-slide" data-page-id="${page.id}">
        <div class="page-canvas">
          <img src="${page.src}" alt="${escapeHtml(page.name)}">
          ${page.layout === "double" ? '<span class="page-divider"></span>' : ""}
          ${sentenceButtons}
          <span class="ocr-badge" data-badge="${page.id}">${page.status}${page.progress && page.progress < 100 ? ` ${page.progress}%` : ""}</span>
        </div>
      </article>
    `;
  }).join("");

  els.stageTrack.querySelectorAll("[data-sentence-id]").forEach((button) => {
    button.addEventListener("click", () => speakSentence(button.dataset.sentenceId));
  });

  const page = getCurrentPage();
  els.pageCounter.textContent = hasPages ? `${state.currentIndex + 1} / ${state.pages.length}` : "0 / 0";
  els.pageTitle.textContent = page ? page.name : "사진을 올려 주세요";
}

function renderControls() {
  const page = getCurrentPage();
  els.currentLayoutButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.currentLayout === page?.layout);
  });
  els.prevPage.disabled = state.currentIndex <= 0;
  els.nextPage.disabled = state.currentIndex >= state.pages.length - 1;
}

function renderTextList() {
  const page = getCurrentPage();
  if (!page) {
    els.sentenceList.innerHTML = "";
    return;
  }

  if (page.status !== "읽기 준비 완료" && !page.sentences.length) {
    els.sentenceList.innerHTML = `<li class="sentence-item"><span class="sentence-number">…</span><span>${page.status}</span></li>`;
    return;
  }

  if (!page.sentences.length) {
    els.sentenceList.innerHTML = `<li class="sentence-item"><span class="sentence-number">0</span><span>인식된 문장이 없습니다. 더 선명한 사진으로 다시 시도해 주세요.</span></li>`;
    return;
  }

  els.sentenceList.innerHTML = page.sentences.map((sentence, index) => `
    <li class="sentence-item${state.activeSentenceId === sentence.id ? " active" : ""}">
      <span class="sentence-number">${index + 1}</span>
      <button class="sentence-button" type="button" data-sentence-id="${sentence.id}">${escapeHtml(sentence.text)}</button>
    </li>
  `).join("");

  els.sentenceList.querySelectorAll("[data-sentence-id]").forEach((button) => {
    button.addEventListener("click", () => speakSentence(button.dataset.sentenceId));
  });
}

function goToPage(index) {
  if (index < 0 || index >= state.pages.length) return;
  state.currentIndex = index;
  state.activeSentenceId = null;
  window.speechSynthesis?.cancel();
  render();
}

function findSentence(sentenceId) {
  for (const page of state.pages) {
    const sentence = page.sentences.find((item) => item.id === sentenceId);
    if (sentence) return sentence;
  }
  return null;
}

function selectedVoice() {
  return state.voices.find((voice) => voice.voiceURI === state.voiceURI)
    || state.voices.find((voice) => voice.lang.toLowerCase().startsWith("ko"))
    || state.voices[0]
    || null;
}

function speak(text, onEnd) {
  if (!("speechSynthesis" in window)) {
    alert("이 브라우저는 음성 읽기를 지원하지 않습니다.");
    return;
  }
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "ko-KR";
  utterance.rate = state.rate;
  const voice = selectedVoice();
  if (voice) utterance.voice = voice;
  utterance.onend = onEnd || null;
  window.speechSynthesis.speak(utterance);
}

function speakSentence(sentenceId) {
  const sentence = findSentence(sentenceId);
  if (!sentence) return;
  state.activeSentenceId = sentenceId;
  render();
  if (els.autoReadToggle.checked) speak(sentence.text, () => {
    state.activeSentenceId = null;
    render();
  });
}

function readAllFromCurrentPage() {
  const page = getCurrentPage();
  if (!page?.sentences.length) return;
  let index = 0;

  const readNext = () => {
    const sentence = page.sentences[index];
    if (!sentence) {
      state.activeSentenceId = null;
      render();
      return;
    }
    state.activeSentenceId = sentence.id;
    render();
    index += 1;
    speak(sentence.text, readNext);
  };

  readNext();
}

function refreshVoices() {
  state.voices = window.speechSynthesis?.getVoices?.() || [];
  const preferred = state.voices.filter((voice) => voice.lang.toLowerCase().startsWith("ko"));
  const others = state.voices.filter((voice) => !voice.lang.toLowerCase().startsWith("ko"));
  const ordered = [...preferred, ...others];
  els.voiceSelect.innerHTML = ordered.map((voice) => (
    `<option value="${escapeHtml(voice.voiceURI)}">${escapeHtml(voice.name)} (${escapeHtml(voice.lang)})</option>`
  )).join("");
  if (!state.voiceURI && ordered[0]) state.voiceURI = ordered[0].voiceURI;
  els.voiceSelect.value = state.voiceURI;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function clearLibrary() {
  if (!state.pages.length) return;
  if (!confirm("올린 사진과 인식 결과를 모두 비울까요?")) return;
  window.speechSynthesis?.cancel();
  state.pages = [];
  state.currentIndex = 0;
  state.activeSentenceId = null;
  render();
}

function bindEvents() {
  els.imageInput.addEventListener("change", (event) => {
    addImages(event.target.files);
    event.target.value = "";
  });

  els.defaultLayoutButtons.forEach((button) => {
    button.addEventListener("click", () => setDefaultLayout(button.dataset.defaultLayout));
  });

  els.currentLayoutButtons.forEach((button) => {
    button.addEventListener("click", () => setCurrentLayout(button.dataset.currentLayout));
  });

  els.prevPage.addEventListener("click", () => goToPage(state.currentIndex - 1));
  els.nextPage.addEventListener("click", () => goToPage(state.currentIndex + 1));
  els.rerunOcr.addEventListener("click", () => {
    const page = getCurrentPage();
    if (page) runOcr(page);
  });
  els.readAll.addEventListener("click", readAllFromCurrentPage);
  els.clearLibrary.addEventListener("click", clearLibrary);

  els.rateInput.addEventListener("input", () => {
    state.rate = Number(els.rateInput.value);
    saveMeta();
  });

  els.voiceSelect.addEventListener("change", () => {
    state.voiceURI = els.voiceSelect.value;
    saveMeta();
  });

  let startX = 0;
  let startY = 0;
  els.stageWrap.addEventListener("pointerdown", (event) => {
    startX = event.clientX;
    startY = event.clientY;
  });
  els.stageWrap.addEventListener("pointerup", (event) => {
    const deltaX = event.clientX - startX;
    const deltaY = event.clientY - startY;
    if (Math.abs(deltaX) < 54 || Math.abs(deltaX) < Math.abs(deltaY)) return;
    goToPage(state.currentIndex + (deltaX < 0 ? 1 : -1));
  });

  if ("speechSynthesis" in window) {
    window.speechSynthesis.onvoiceschanged = refreshVoices;
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

function init() {
  loadMeta();
  bindEvents();
  setDefaultLayout(state.defaultLayout);
  refreshVoices();
  render();
}

init();
