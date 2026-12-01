(() => {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const form = $('#text-search-form');
  const queryInput = $('#text-query');
  const modeSelect = $('#match-mode');
  const disciplineSelect = $('#discipline-filter');
  const resultsNode = $('#text-results');
  const emptyNode = $('#text-empty');
  const statusNode = $('#text-status');
  const countNode = $('#results-count');
  const uploadInput = $('#text-file-input');
  const uploadStatus = $('#upload-status');
  const pdfInput = $('#pdf-file-input');
  const pdfTitleInput = $('#pdf-title-input');
  const pdfAuthorInput = $('#pdf-author-input');
  const pdfDisciplineInput = $('#pdf-discipline-input');
  const pdfEditionInput = $('#pdf-edition-input');
  const pdfSourceInput = $('#pdf-source-input');
  const extractPdfButton = $('#extract-pdf-button');
  const pdfImportStatus = $('#pdf-import-status');
  const exportLocalButton = $('#export-local-docs');
  const localList = $('#local-doc-list');
  const localCount = $('#local-doc-count');
  const clearLocalButton = $('#clear-local-docs');
  const clearQueryButton = $('#clear-query');
  const yearNode = $('#year');

  if (!form || !queryInput || !resultsNode) return;
  if (yearNode) yearNode.textContent = String(new Date().getFullYear());

  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const MAX_PDF_BYTES = 30 * 1024 * 1024;
  const MAX_PDF_PAGES = 500;
  const PDFJS_VERSION = '3.11.174';
  const MAX_DOC_CHARS = 5_000_000;
  const MAX_TOTAL_LOCAL_CHARS = 20_000_000;
  const MAX_RESULTS = 100;
  const DB_NAME = 'mektebetul-ilim-texts-v04';
  const STORE_NAME = 'documents';
  const COMBINING_DIACRITICS_RE = /^[\u0300-\u036f\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed]/;

  let publicDocuments = [];
  let localDocuments = [];
  let db = null;
  let dbUnavailable = false;
  let selectedPdfFile = null;
  let pdfJsPromise = null;
  let activeSearchId = 0;
  let modalState = null;
  const normalizedPageCache = new WeakMap();

  function normalizeWithMap(input) {
    const source = String(input ?? '');
    let normalized = '';
    const indexMap = [];
    let previousWasSpace = true;

    for (let offset = 0; offset < source.length;) {
      const point = source.codePointAt(offset);
      const originalChar = String.fromCodePoint(point);
      const chunk = originalChar
        .toLocaleLowerCase('tr-TR')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed]/g, '')
        .replace(/\u0640/g, '')
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه');

      for (const ch of chunk) {
        if (/\s/u.test(ch)) {
          if (!previousWasSpace) {
            normalized += ' ';
            indexMap.push(offset);
          }
          previousWasSpace = true;
        } else {
          normalized += ch;
          indexMap.push(offset);
          previousWasSpace = false;
        }
      }
      offset += originalChar.length;
    }

    if (normalized.endsWith(' ')) {
      normalized = normalized.slice(0, -1);
      indexMap.pop();
    }
    return { text: normalized, indexMap };
  }

  function setStatus(message, type = 'info') {
    if (!statusNode) return;
    statusNode.textContent = message;
    statusNode.classList.remove('text-status-success', 'text-status-warning', 'text-status-error');
    if (type === 'success') statusNode.classList.add('text-status-success');
    if (type === 'warning') statusNode.classList.add('text-status-warning');
    if (type === 'error') statusNode.classList.add('text-status-error');
  }

  function setUploadStatus(message) {
    if (uploadStatus) uploadStatus.textContent = message;
  }

  function setCountText(message) {
    if (countNode) countNode.textContent = message;
  }

  function safeText(value, fallback = 'Belirtilmemiş') {
    if (typeof value !== 'string') return fallback;
    const clean = value.trim();
    return clean || fallback;
  }

  function makeId(prefix = 'local') {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `${prefix}-${window.crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function validateDocument(raw, prefix = 'public') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Belge kaydı nesne biçiminde olmalıdır.');
    }
    let pages = Array.isArray(raw.pages) ? raw.pages : [];
    if (!pages.length && typeof raw.text === 'string') {
      pages = [{ label: 'Metin', text: raw.text }];
    }
    pages = pages.map((page, index) => {
      if (typeof page === 'string') return { label: `Bölüm ${index + 1}`, text: page };
      if (!page || typeof page.text !== 'string') {
        throw new Error(`Belgenin ${index + 1}. metin parçasında text alanı bulunamadı.`);
      }
      return {
        label: safeText(page.label || page.page || page.pageLabel, `Bölüm ${index + 1}`),
        text: page.text
      };
    }).filter(page => page.text.trim());

    if (!pages.length) {
      throw new Error('Belgede aranabilir bir pages veya text alanı bulunamadı.');
    }
    const charCount = pages.reduce((sum, page) => sum + page.text.length, 0);
    if (charCount > MAX_DOC_CHARS) {
      throw new Error('Bir belge en fazla 5 milyon karakter olabilir. Metni cilt veya bölüm dosyalarına ayırın.');
    }

    return {
      id: safeText(raw.id, makeId(prefix)),
      title: safeText(raw.title || raw.titleArabic, 'Başlıksız metin'),
      titleArabic: safeText(raw.titleArabic, ''),
      author: safeText(raw.author, 'Müellif belirtilmemiş'),
      discipline: safeText(raw.discipline, 'Sınıflandırılmamış'),
      source: safeText(raw.source, 'Kaynak bilgisi eklenmemiş'),
      edition: safeText(raw.edition, 'Baskı bilgisi eklenmemiş'),
      rights: safeText(raw.rights, 'Kullanım hakkı belirtilmemiş'),
      recordStatus: safeText(raw.recordStatus, 'review-needed'),
      isDemo: raw.recordStatus === 'demo' || raw.isDemo === true,
      origin: prefix,
      pages
    };
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('Bu tarayıcı IndexedDB depolamasını desteklemiyor.'));
        return;
      }
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Tarayıcı veri alanı açılamadı.'));
      request.onblocked = () => reject(new Error('Veri alanı başka bir açık sekme tarafından kilitlenmiş.'));
    });
  }

  function idbRequest(mode, action) {
    return new Promise((resolve, reject) => {
      if (!db) return reject(new Error('Tarayıcı veri alanı kullanılamıyor.'));
      const tx = db.transaction(STORE_NAME, mode);
      const store = tx.objectStore(STORE_NAME);
      let request;
      try {
        request = action(store);
      } catch (error) {
        reject(error);
        return;
      }
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Tarayıcı veri işlemi tamamlanamadı.'));
    });
  }

  async function getLocalDocs() {
    if (!db) return [...localDocuments];
    return await idbRequest('readonly', store => store.getAll());
  }

  async function saveLocalDoc(doc) {
    if (!db) {
      localDocuments.push(doc);
      return;
    }
    await idbRequest('readwrite', store => store.put(doc));
  }

  async function deleteLocalDoc(id) {
    if (!db) {
      localDocuments = localDocuments.filter(doc => doc.id !== id);
      return;
    }
    await idbRequest('readwrite', store => store.delete(id));
  }

  async function deleteAllLocalDocs() {
    if (!db) {
      localDocuments = [];
      return;
    }
    await idbRequest('readwrite', store => store.clear());
  }

  function renderLocalDocList() {
    if (localCount) localCount.textContent = String(localDocuments.length);
    if (clearLocalButton) clearLocalButton.disabled = localDocuments.length === 0;
    if (exportLocalButton) exportLocalButton.disabled = localDocuments.length === 0;
    if (!localList) return;

    localList.replaceChildren();
    if (!localDocuments.length) {
      const item = document.createElement('li');
      item.className = 'local-doc-empty';
      item.textContent = 'Aktarılan metin yok.';
      localList.append(item);
      return;
    }

    localDocuments.forEach(doc => {
      const item = document.createElement('li');
      const title = document.createElement('span');
      title.textContent = doc.title;
      title.title = `${doc.author} · ${doc.pages.length} metin parçası`;

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Sil';
      remove.setAttribute('aria-label', `${doc.title} kaydını sil`);
      remove.addEventListener('click', async () => {
        try {
          await deleteLocalDoc(doc.id);
          localDocuments = await getLocalDocs();
          renderLocalDocList();
          populateDisciplineFilter([...publicDocuments, ...localDocuments]);
          runSearch();
          setUploadStatus(`“${doc.title}” bu tarayıcıdan silindi.`);
        } catch (error) {
          setUploadStatus(`Silme işlemi başarısız: ${error.message}`);
        }
      });

      item.append(title, remove);
      localList.append(item);
    });
  }

  function populateDisciplineFilter(documents) {
    if (!disciplineSelect) return;
    const previous = disciplineSelect.value;
    const disciplines = [...new Set(documents.map(doc => doc.discipline).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'tr'));
    disciplineSelect.replaceChildren(new Option('Bütün alanlar', 'all'));
    disciplines.forEach(value => disciplineSelect.add(new Option(value, value)));
    if (disciplines.includes(previous)) disciplineSelect.value = previous;
  }

  function getNormalizedPage(page) {
    let cached = normalizedPageCache.get(page);
    if (!cached) {
      cached = normalizeWithMap(page.text);
      normalizedPageCache.set(page, cached);
    }
    return cached;
  }

  function countOccurrences(haystack, needle) {
    if (!needle) return 0;
    let count = 0;
    let cursor = 0;
    while ((cursor = haystack.indexOf(needle, cursor)) !== -1) {
      count += 1;
      cursor += needle.length;
    }
    return count;
  }

  function getSearchMatches(normalizedText, query, mode) {
    if (mode === 'phrase') {
      const first = normalizedText.indexOf(query);
      if (first < 0) return null;
      return { index: first, occurrences: countOccurrences(normalizedText, query) };
    }

    const terms = [...new Set(query.split(' ').filter(Boolean))];
    let firstIndex = Infinity;
    let matchedTermCount = 0;
    let totalOccurrences = 0;

    for (const term of terms) {
      const idx = normalizedText.indexOf(term);
      if (idx >= 0) {
        matchedTermCount += 1;
        if (idx < firstIndex) firstIndex = idx;
        totalOccurrences += countOccurrences(normalizedText, term);
      }
    }

    if (mode === 'all' && matchedTermCount !== terms.length) return null;
    if (mode === 'any' && matchedTermCount === 0) return null;
    return { index: firstIndex, occurrences: totalOccurrences };
  }

  function getSnippet(pageText, mapped, index, queryLength) {
    const startMapIndex = Math.max(0, index - 65);
    const endMapIndex = Math.min(mapped.indexMap.length - 1, index + Math.max(queryLength, 1) + 95);
    const startOffset = mapped.indexMap[startMapIndex] ?? 0;
    const endOffset = mapped.indexMap[endMapIndex] ?? pageText.length;

    let left = Math.max(0, startOffset - 8);
    let right = Math.min(pageText.length, endOffset + 120);

    while (left > 0 && left < pageText.length) {
      const code = pageText.charCodeAt(left);
      const isLowSurrogate = code >= 0xdc00 && code <= 0xdfff;
      const isCombining = COMBINING_DIACRITICS_RE.test(pageText[left]);
      if (!isLowSurrogate && !isCombining) break;
      left -= 1;
    }

    if (left > 0) {
      const spaceLeft = pageText.lastIndexOf(' ', left);
      if (spaceLeft !== -1 && left - spaceLeft <= 18) left = spaceLeft + 1;
    }

    while (right < pageText.length) {
      const prevCode = pageText.charCodeAt(right - 1);
      const isHighSurrogate = prevCode >= 0xd800 && prevCode <= 0xdbff;
      const isNextCombining = COMBINING_DIACRITICS_RE.test(pageText[right]);
      if (!isHighSurrogate && !isNextCombining) break;
      right += 1;
    }

    if (right < pageText.length) {
      const spaceRight = pageText.indexOf(' ', right);
      if (spaceRight !== -1 && spaceRight - right <= 18) right = spaceRight;
    }

    let snippet = pageText.slice(left, right).trim();
    if (left > 0) snippet = `…${snippet}`;
    if (right < pageText.length) snippet = `${snippet}…`;
    return snippet || pageText.slice(0, 220);
  }

  function buildHighlightedFragment(sourceText, normalizedQuery, mode, preMapped = null) {
    const fragment = document.createDocumentFragment();
    if (!sourceText || !normalizedQuery) {
      fragment.append(document.createTextNode(sourceText || ''));
      return fragment;
    }

    const mappedText = preMapped || normalizeWithMap(sourceText);
    const needles = mode === 'phrase'
      ? [normalizedQuery]
      : [...new Set(normalizedQuery.split(' ').filter(Boolean))];

    const rawRanges = [];

    for (const needle of needles) {
      if (!needle) continue;
      let searchFrom = 0;
      while (searchFrom <= mappedText.text.length - needle.length) {
        const matchStart = mappedText.text.indexOf(needle, searchFrom);
        if (matchStart === -1) break;

        const matchEnd = matchStart + needle.length;
        const origStart = mappedText.indexMap[matchStart];
        let origEnd = matchEnd < mappedText.indexMap.length
          ? mappedText.indexMap[matchEnd]
          : sourceText.length;

        if (origEnd <= origStart) {
          const cp = sourceText.codePointAt(origStart);
          origEnd = origStart + (cp !== undefined ? String.fromCodePoint(cp).length : 1);
          while (origEnd < sourceText.length && COMBINING_DIACRITICS_RE.test(sourceText[origEnd])) {
            origEnd += 1;
          }
        }

        if (origStart !== undefined && origEnd > origStart) {
          rawRanges.push([origStart, origEnd]);
        }
        searchFrom = matchStart + Math.max(needle.length, 1);
      }
    }

    if (!rawRanges.length) {
      fragment.append(document.createTextNode(sourceText));
      return fragment;
    }

    rawRanges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

    const mergedRanges = [rawRanges[0]];
    for (let i = 1; i < rawRanges.length; i += 1) {
      const current = rawRanges[i];
      const previous = mergedRanges[mergedRanges.length - 1];
      if (current[0] <= previous[1]) {
        previous[1] = Math.max(previous[1], current[1]);
      } else {
        mergedRanges.push(current);
      }
    }

    let cursor = 0;
    for (const [start, end] of mergedRanges) {
      if (start > cursor) {
        fragment.append(document.createTextNode(sourceText.slice(cursor, start)));
      }
      const mark = document.createElement('mark');
      mark.textContent = sourceText.slice(start, end);
      fragment.append(mark);
      cursor = end;
    }

    if (cursor < sourceText.length) {
      fragment.append(document.createTextNode(sourceText.slice(cursor)));
    }

    return fragment;
  }

  function ensurePageModal() {
    if (modalState) return modalState;

    if (!document.getElementById('mektebetul-page-modal-styles')) {
      const style = document.createElement('style');
      style.id = 'mektebetul-page-modal-styles';
      style.textContent = `
        .text-result-actions {
          margin-top: 0.75rem;
          display: flex;
          justify-content: flex-end;
        }
        .view-full-page-btn {
          appearance: none;
          border: 1px solid rgba(15, 23, 42, 0.18);
          background: #f8fafc;
          color: #0f172a;
          font: inherit;
          font-size: 0.875rem;
          font-weight: 600;
          padding: 0.42rem 0.85rem;
          border-radius: 6px;
          cursor: pointer;
          transition: background-color 0.15s ease, border-color 0.15s ease;
        }
        .view-full-page-btn:hover,
        .view-full-page-btn:focus-visible {
          background: #eef2ff;
          border-color: #4f46e5;
          outline: none;
        }
        .page-modal-backdrop {
          position: fixed;
          inset: 0;
          z-index: 9999;
          background: rgba(15, 23, 42, 0.62);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 1rem;
        }
        .page-modal-backdrop[hidden] {
          display: none;
        }
        .page-modal-dialog {
          background: #ffffff;
          color: #0f172a;
          width: min(860px, 100%);
          max-height: 90vh;
          border-radius: 12px;
          box-shadow: 0 24px 60px rgba(15, 23, 42, 0.28);
          display: flex;
          flex-direction: column;
          overflow: hidden;
        }
        .page-modal-header {
          padding: 1rem 1.25rem;
          border-bottom: 1px solid #e2e8f0;
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 1rem;
        }
        .page-modal-badge {
          display: inline-block;
          font-size: 0.8rem;
          font-weight: 600;
          color: #334155;
          background: #f1f5f9;
          padding: 0.2rem 0.55rem;
          border-radius: 4px;
          margin-bottom: 0.35rem;
        }
        .page-modal-title {
          margin: 0;
          font-size: 1.15rem;
          line-height: 1.35;
        }
        .page-modal-arabic {
          margin: 0.25rem 0 0;
          font-size: 1.1rem;
          color: #1e293b;
        }
        .page-modal-meta {
          margin: 0.3rem 0 0;
          font-size: 0.85rem;
          color: #475569;
        }
        .page-modal-close {
          appearance: none;
          border: 1px solid #cbd5e1;
          background: #ffffff;
          color: #0f172a;
          font: inherit;
          font-size: 0.875rem;
          font-weight: 600;
          padding: 0.38rem 0.75rem;
          border-radius: 6px;
          cursor: pointer;
          flex-shrink: 0;
        }
        .page-modal-close:hover,
        .page-modal-close:focus-visible {
          background: #f1f5f9;
          outline: none;
        }
        .page-modal-toolbar {
          padding: 0.55rem 1.25rem;
          background: #f8fafc;
          border-bottom: 1px solid #e2e8f0;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 0.5rem;
          font-size: 0.84rem;
          color: #334155;
        }
        .page-modal-nav-group {
          display: flex;
          align-items: center;
          gap: 0.4rem;
        }
        .page-modal-nav-btn {
          appearance: none;
          border: 1px solid #cbd5e1;
          background: #ffffff;
          color: #0f172a;
          font: inherit;
          font-size: 0.82rem;
          padding: 0.25rem 0.6rem;
          border-radius: 5px;
          cursor: pointer;
        }
        .page-modal-nav-btn:disabled {
          opacity: 0.45;
          cursor: not-allowed;
        }
        .page-modal-nav-btn:not(:disabled):hover {
          background: #eef2ff;
          border-color: #6366f1;
        }
        .page-modal-body {
          padding: 1.25rem 1.4rem;
          overflow-y: auto;
          white-space: pre-wrap;
          word-break: break-word;
          line-height: 1.9;
          font-size: 1.05rem;
          color: #0f172a;
        }
        .page-modal-body mark {
          background: #fef08a;
          color: inherit;
          padding: 0.05em 0.18em;
          border-radius: 3px;
        }
        .page-modal-body mark.is-active-mark {
          background: #fdba74;
          outline: 2px solid #ea580c;
        }
        .page-modal-footer {
          padding: 0.75rem 1.25rem;
          border-top: 1px solid #e2e8f0;
          background: #f8fafc;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 1rem;
          font-size: 0.82rem;
          color: #475569;
        }
      `;
      document.head.append(style);
    }

    const backdrop = document.createElement('div');
    backdrop.className = 'page-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'page-modal-title');
    backdrop.hidden = true;

    const dialog = document.createElement('div');
    dialog.className = 'page-modal-dialog';

    const header = document.createElement('div');
    header.className = 'page-modal-header';

    const headerInfo = document.createElement('div');
    const badge = document.createElement('span');
    badge.className = 'page-modal-badge';

    const title = document.createElement('h2');
    title.id = 'page-modal-title';
    title.className = 'page-modal-title';

    const arabicTitle = document.createElement('p');
    arabicTitle.className = 'page-modal-arabic';
    arabicTitle.lang = 'ar';
    arabicTitle.dir = 'rtl';

    const meta = document.createElement('p');
    meta.className = 'page-modal-meta';

    headerInfo.append(badge, title, arabicTitle, meta);

    const closeTopBtn = document.createElement('button');
    closeTopBtn.type = 'button';
    closeTopBtn.className = 'page-modal-close';
    closeTopBtn.textContent = 'Kapat';
    closeTopBtn.setAttribute('aria-label', 'Tam sayfa penceresini kapat');

    header.append(headerInfo, closeTopBtn);

    const toolbar = document.createElement('div');
    toolbar.className = 'page-modal-toolbar';

    const matchGroup = document.createElement('div');
    matchGroup.className = 'page-modal-nav-group';
    const matchInfo = document.createElement('span');
    const prevMatchBtn = document.createElement('button');
    prevMatchBtn.type = 'button';
    prevMatchBtn.className = 'page-modal-nav-btn';
    prevMatchBtn.textContent = '↑ Önceki eşleşme';
    const nextMatchBtn = document.createElement('button');
    nextMatchBtn.type = 'button';
    nextMatchBtn.className = 'page-modal-nav-btn';
    nextMatchBtn.textContent = '↓ Sonraki eşleşme';
    matchGroup.append(matchInfo, prevMatchBtn, nextMatchBtn);

    const pageGroup = document.createElement('div');
    pageGroup.className = 'page-modal-nav-group';
    const prevPageBtn = document.createElement('button');
    prevPageBtn.type = 'button';
    prevPageBtn.className = 'page-modal-nav-btn';
    prevPageBtn.textContent = '← Önceki parça';
    const nextPageBtn = document.createElement('button');
    nextPageBtn.type = 'button';
    nextPageBtn.className = 'page-modal-nav-btn';
    nextPageBtn.textContent = 'Sonraki parça →';
    pageGroup.append(prevPageBtn, nextPageBtn);

    toolbar.append(matchGroup, pageGroup);

    const body = document.createElement('div');
    body.className = 'page-modal-body';
    body.tabIndex = 0;

    const footer = document.createElement('div');
    footer.className = 'page-modal-footer';
    const sourceInfo = document.createElement('span');
    const closeBottomBtn = document.createElement('button');
    closeBottomBtn.type = 'button';
    closeBottomBtn.className = 'page-modal-close';
    closeBottomBtn.textContent = 'Kapat';
    footer.append(sourceInfo, closeBottomBtn);

    dialog.append(header, toolbar, body, footer);
    backdrop.append(dialog);
    document.body.append(backdrop);

    modalState = {
      backdrop,
      badge,
      title,
      arabicTitle,
      meta,
      matchInfo,
      prevMatchBtn,
      nextMatchBtn,
      prevPageBtn,
      nextPageBtn,
      body,
      sourceInfo,
      closeTopBtn,
      triggerButton: null,
      doc: null,
      pageIndex: 0,
      query: '',
      mode: 'all',
      marks: [],
      activeMarkIndex: -1
    };

    function focusMark(index) {
      const { marks } = modalState;
      if (!marks.length) {
        modalState.matchInfo.textContent = 'Bu parçada eşleşme yok';
        modalState.prevMatchBtn.disabled = true;
        modalState.nextMatchBtn.disabled = true;
        return;
      }

      const normalizedIdx = ((index % marks.length) + marks.length) % marks.length;
      if (modalState.activeMarkIndex >= 0 && marks[modalState.activeMarkIndex]) {
        marks[modalState.activeMarkIndex].classList.remove('is-active-mark');
      }
      modalState.activeMarkIndex = normalizedIdx;
      const activeEl = marks[normalizedIdx];
      activeEl.classList.add('is-active-mark');
      activeEl.scrollIntoView({ block: 'center', behavior: 'smooth' });

      modalState.matchInfo.textContent = `Eşleşme: ${normalizedIdx + 1} / ${marks.length}`;
      modalState.prevMatchBtn.disabled = marks.length <= 1;
      modalState.nextMatchBtn.disabled = marks.length <= 1;
    }

    function renderModalPage(pageIndex) {
      const { doc, query, mode } = modalState;
      if (!doc || !doc.pages[pageIndex]) return;

      modalState.pageIndex = pageIndex;
      const page = doc.pages[pageIndex];

      modalState.badge.textContent = `${doc.discipline} · ${page.label} (${pageIndex + 1} / ${doc.pages.length})`;
      modalState.title.textContent = doc.title;

      if (doc.titleArabic) {
        modalState.arabicTitle.textContent = doc.titleArabic;
        modalState.arabicTitle.hidden = false;
      } else {
        modalState.arabicTitle.textContent = '';
        modalState.arabicTitle.hidden = true;
      }

      modalState.meta.textContent = `${doc.author} · ${doc.edition}`;
      modalState.sourceInfo.textContent = `Kaynak: ${doc.source}`;

      modalState.body.lang = /[\u0600-\u06ff]/.test(page.text) ? 'ar' : 'tr';
      modalState.body.dir = 'auto';
      modalState.body.replaceChildren(
        buildHighlightedFragment(page.text, query, mode, getNormalizedPage(page))
      );
      modalState.body.scrollTop = 0;

      modalState.prevPageBtn.disabled = pageIndex <= 0;
      modalState.nextPageBtn.disabled = pageIndex >= doc.pages.length - 1;

      modalState.marks = [...modalState.body.querySelectorAll('mark')];
      modalState.activeMarkIndex = -1;
      focusMark(0);
    }

    function closeModal() {
      if (modalState.backdrop.hidden) return;
      modalState.backdrop.hidden = true;
      document.body.style.overflow = '';
      if (modalState.triggerButton && typeof modalState.triggerButton.focus === 'function') {
        modalState.triggerButton.focus();
      }
    }

    modalState.renderPage = renderModalPage;
    modalState.close = closeModal;

    closeTopBtn.addEventListener('click', closeModal);
    closeBottomBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', event => {
      if (event.target === backdrop) closeModal();
    });
    prevMatchBtn.addEventListener('click', () => focusMark(modalState.activeMarkIndex - 1));
    nextMatchBtn.addEventListener('click', () => focusMark(modalState.activeMarkIndex + 1));
    prevPageBtn.addEventListener('click', () => renderModalPage(modalState.pageIndex - 1));
    nextPageBtn.addEventListener('click', () => renderModalPage(modalState.pageIndex + 1));

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && modalState && !modalState.backdrop.hidden) {
        event.preventDefault();
        closeModal();
      }
    });

    return modalState;
  }

  function openPageModal(hit, triggerButton = null) {
    const modal = ensurePageModal();
    modal.triggerButton = triggerButton;
    modal.doc = hit.doc;
    modal.query = hit.query;
    modal.mode = hit.mode;
    modal.backdrop.hidden = false;
    document.body.style.overflow = 'hidden';
    modal.renderPage(hit.pageIndex);
    modal.closeTopBtn.focus();
  }

  function makeResultCard(hit) {
    const article = document.createElement('article');
    article.className = 'text-result-card';

    const top = document.createElement('div');
    top.className = 'text-result-top';
    const label = document.createElement('span');
    label.className = 'text-result-tag';
    label.textContent = hit.doc.discipline;
    top.append(label);

    if (hit.doc.isDemo) {
      const demo = document.createElement('span');
      demo.className = 'text-result-tag demo';
      demo.textContent = 'Temsilî test verisi';
      top.append(demo);
    } else if (hit.doc.origin === 'local') {
      const local = document.createElement('span');
      local.className = 'text-result-tag';
      local.textContent = 'Bu tarayıcıya aktarılmış';
      top.append(local);
    }
    article.append(top);

    const title = document.createElement('h3');
    title.textContent = hit.doc.title;
    article.append(title);

    if (hit.doc.titleArabic) {
      const arabicTitle = document.createElement('p');
      arabicTitle.className = 'text-result-arabic';
      arabicTitle.lang = 'ar';
      arabicTitle.dir = 'rtl';
      arabicTitle.textContent = hit.doc.titleArabic;
      article.append(arabicTitle);
    }

    const meta = document.createElement('p');
    meta.className = 'text-result-meta';
    meta.textContent = `${hit.doc.author} · ${hit.doc.edition}`;
    article.append(meta);

    const snippet = document.createElement('p');
    snippet.className = 'text-result-snippet';
    snippet.lang = /[\u0600-\u06ff]/.test(hit.snippet) ? 'ar' : 'tr';
    snippet.dir = 'auto';
    snippet.append(buildHighlightedFragment(hit.snippet, hit.query, hit.mode));
    article.append(snippet);

    const source = document.createElement('div');
    source.className = 'text-result-source';
    const sourceName = document.createElement('span');
    sourceName.textContent = `Kaynak: ${hit.doc.source}`;
    const page = document.createElement('span');
    page.textContent = `${hit.pageLabel} · ${hit.occurrences} eşleşme`;
    source.append(sourceName, page);
    article.append(source);

    const actions = document.createElement('div');
    actions.className = 'text-result-actions';
    const viewPageBtn = document.createElement('button');
    viewPageBtn.type = 'button';
    viewPageBtn.className = 'view-full-page-btn';
    viewPageBtn.textContent = 'Tam sayfayı görüntüle';
    viewPageBtn.addEventListener('click', () => openPageModal(hit, viewPageBtn));
    actions.append(viewPageBtn);
    article.append(actions);

    return article;
  }

  function yieldToMainThread() {
    return new Promise(resolve => window.setTimeout(resolve, 0));
  }

  async function runSearch() {
    const searchId = ++activeSearchId;
    const rawQuery = queryInput.value.trim();
    const query = normalizeWithMap(rawQuery).text;
    const mode = modeSelect ? modeSelect.value : 'all';
    const discipline = disciplineSelect ? disciplineSelect.value : 'all';

    resultsNode.replaceChildren();
    if (emptyNode) emptyNode.hidden = true;

    if (!query) {
      setCountText('Henüz arama yapılmadı');
      return;
    }
    if (query.length < 2) {
      setCountText('Arama için en az iki karakter girin');
      return;
    }

    const documents = [...publicDocuments, ...localDocuments].filter(
      doc => discipline === 'all' || doc.discipline === discipline
    );

    const hits = [];
    let sliceStart = performance.now();

    for (const doc of documents) {
      for (let pageIndex = 0; pageIndex < doc.pages.length; pageIndex += 1) {
        const page = doc.pages[pageIndex];
        if (performance.now() - sliceStart > 16) {
          await yieldToMainThread();
          if (searchId !== activeSearchId) return;
          sliceStart = performance.now();
        }

        const mapped = getNormalizedPage(page);
        const match = getSearchMatches(mapped.text, query, mode);
        if (!match) continue;

        hits.push({
          doc,
          pageIndex,
          pageLabel: page.label,
          snippet: getSnippet(page.text, mapped, match.index, query.length),
          occurrences: match.occurrences,
          query,
          mode
        });
      }
    }

    if (searchId !== activeSearchId) return;

    setCountText(`${hits.length} metin parçasında eşleşme · ${documents.length} belge tarandı`);
    if (!hits.length) {
      if (emptyNode) emptyNode.hidden = false;
      return;
    }

    const visibleHits = hits.slice(0, MAX_RESULTS);
    visibleHits.forEach(hit => resultsNode.append(makeResultCard(hit)));

    if (hits.length > MAX_RESULTS) {
      const note = document.createElement('p');
      note.className = 'text-result-meta';
      note.textContent = `İlk ${MAX_RESULTS} sonuç gösteriliyor. Aramayı daraltarak daha az sonuç görüntüleyin.`;
      resultsNode.append(note);
    }
  }

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').replace(/^\uFEFF/, ''));
      reader.onerror = () => reject(reader.error || new Error(`${file.name} okunamadı.`));
      reader.readAsText(file, 'utf-8');
    });
  }

  function expandJsonRecords(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.documents)) return data.documents;
    return [data];
  }

  function setPdfStatus(message, state = 'info') {
    if (!pdfImportStatus) return;
    pdfImportStatus.textContent = message;
    pdfImportStatus.dataset.state = state;
  }

  function resetPdfMetadataInputs() {
    [pdfTitleInput, pdfAuthorInput, pdfDisciplineInput, pdfEditionInput, pdfSourceInput]
      .forEach(input => {
        if (input) input.value = '';
      });
  }

 
async function loadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = new Promise((resolve, reject) => {
      // Daha önce yüklenmiş PDF.js varsa tekrar yükleme.
      if (window.pdfjsLib) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

        resolve(window.pdfjsLib);
        return;
      }

      const script = document.createElement('script');

      script.src =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';

      script.async = true;

      script.onload = () => {
        if (!window.pdfjsLib) {
          reject(new Error('PDF.js kütüphanesi yüklenemedi.'));
          return;
        }

        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

        resolve(window.pdfjsLib);
      };

      script.onerror = () => {
        reject(new Error(
          'PDF.js CDN üzerinden yüklenemedi. İnternet bağlantısını kontrol edin.'
        ));
      };

      document.head.appendChild(script);
    }).catch(error => {
      pdfJsPromise = null;

      throw new Error(
        'PDF okuma motoru yüklenemedi: ' + error.message
      );
    });
  }

  return pdfJsPromise;
}

    return pdfJsPromise;
  }

  function joinPdfTextItems(items) {
    let output = '';
    let previousY = null;

    for (const item of items) {
      if (!item || typeof item.str !== 'string') continue;
      const text = item.str.replace(/\u0000/g, '').trim();
      if (!text) continue;

      const transform = Array.isArray(item.transform) ? item.transform : null;
      const y = transform && Number.isFinite(transform[5]) ? transform[5] : null;
      const lineThreshold = Math.max(5, Math.min(14, (Number(item.height) || 10) * 0.6));

      if (output) {
        if (y !== null && previousY !== null && Math.abs(y - previousY) > lineThreshold) {
          output = output.replace(/[ \t]+$/u, '') + '\n';
        } else if (!/[\s\n]$/u.test(output) && !/^[,.;:!?،؛؟»\])}]/u.test(text)) {
          output += ' ';
        }
      }

      output += text;
      if (item.hasEOL) output += '\n';
      previousY = y;
    }

    return output.replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
  }

  async function destroyPdfResources(pdf, loadingTask) {
    try {
      if (pdf && typeof pdf.cleanup === 'function') {
        await pdf.cleanup();
      }
    } catch {
      // Bellek temizleme hatalarını yoksay
    }
    try {
      if (pdf && typeof pdf.destroy === 'function') {
        await pdf.destroy();
      } else if (loadingTask && typeof loadingTask.destroy === 'function') {
        await loadingTask.destroy();
      }
    } catch {
      // Bellek temizleme hatalarını yoksay
    }
  }

  async function extractPdfDocument(file) {
    if (!file) throw new Error('Önce bir PDF dosyası seçin.');
    if (file.size > MAX_PDF_BYTES) {
      throw new Error('PDF 30 MB sınırını aşıyor. Daha küçük cilt veya bölümlere ayırın.');
    }
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      throw new Error('Seçilen dosya PDF biçiminde değil.');
    }

    setPdfStatus('PDF okuma motoru yükleniyor…');
    const pdfjsLib = await loadPdfJs();
    setPdfStatus('PDF belleğe alınıyor…');
    const data = new Uint8Array(await file.arrayBuffer());
    const loadingTask = pdfjsLib.getDocument({ data, useSystemFonts: true, isEvalSupported: false });
    const pdf = await loadingTask.promise;

    if (pdf.numPages > MAX_PDF_PAGES) {
      await destroyPdfResources(pdf, loadingTask);
      throw new Error(
        `PDF ${pdf.numPages} sayfa. Bu sürümde üst sınır ${MAX_PDF_PAGES} sayfadır; dosyayı daha küçük bölümlere ayırın.`
      );
    }

    const pages = [];
    let totalChars = 0;
    let emptyPages = 0;

    try {
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        setPdfStatus(`PDF sayfaları okunuyor: ${pageNumber} / ${pdf.numPages}`);
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        const text = joinPdfTextItems(content.items || []);
        if (typeof page.cleanup === 'function') page.cleanup();

        if (!text) {
          emptyPages += 1;
          continue;
        }
        totalChars += text.length;
        if (totalChars > MAX_DOC_CHARS) {
          throw new Error('Çıkarılan metin 5 milyon karakter sınırını aşıyor. PDF dosyasını cilt veya bölüm olarak ayırın.');
        }
        pages.push({ label: `PDF sayfa ${pageNumber}`, text });
      }
    } finally {
      await destroyPdfResources(pdf, loadingTask);
    }

    if (!pages.length) {
      throw new Error('PDF içinde çıkarılabilir metin bulunamadı. Dosya taranmış/görüntü tabanlı olabilir; OCR uygulanması gerekir.');
    }

    const baseName = file.name.replace(/\.pdf$/i, '');
    const raw = {
      id: makeId('local-pdf'),
      title: safeText(pdfTitleInput?.value, baseName),
      author: safeText(pdfAuthorInput?.value, 'Müellif belirtilmemiş'),
      discipline: safeText(pdfDisciplineInput?.value, 'Belirtilmemiş'),
      source: safeText(pdfSourceInput?.value, `Kullanıcının aktardığı yerel PDF: ${file.name}`),
      edition: safeText(pdfEditionInput?.value, 'Baskı/neşir bilgisi kullanıcı tarafından belirtilmedi'),
      rights: 'Yerel kişisel çalışma; paylaşım ve yayımlama hakkı ayrıca doğrulanmalı',
      recordStatus: 'local-pdf-extract',
      originalFileName: file.name,
      pdfPageCount: pdf.numPages,
      emptyPdfPages: emptyPages,
      pages
    };

    const doc = validateDocument(raw, 'local');
    doc.originalFileName = file.name;
    doc.sourceFormat = 'PDF';
    doc.pdfPageCount = pdf.numPages;
    doc.emptyPdfPages = emptyPages;
    return doc;
  }

  async function importSelectedPdf() {
    if (!selectedPdfFile || !extractPdfButton || !pdfInput) return;
    extractPdfButton.disabled = true;
    pdfInput.disabled = true;

    try {
      const doc = await extractPdfDocument(selectedPdfFile);
      const current = await getLocalDocs();
      const currentChars = current.reduce(
        (sum, item) => sum + item.pages.reduce((pageSum, page) => pageSum + page.text.length, 0),
        0
      );
      const newChars = doc.pages.reduce((sum, page) => sum + page.text.length, 0);

      if (currentChars + newChars > MAX_TOTAL_LOCAL_CHARS) {
        throw new Error(
          'Bu tarayıcı için 20 milyon karakterlik kişisel koleksiyon sınırına ulaşılıyor. Önce bazı belgeleri dışa aktarın veya kaldırın.'
        );
      }

      doc.id = makeId('local-pdf');
      await saveLocalDoc(doc);
      localDocuments = await getLocalDocs();
      renderLocalDocList();
      populateDisciplineFilter([...publicDocuments, ...localDocuments]);
      runSearch();

      const skipped = doc.emptyPdfPages ? ` ${doc.emptyPdfPages} boş/metinsiz PDF sayfası atlandı.` : '';
      const charFormatted = doc.pages.reduce((sum, page) => sum + page.text.length, 0).toLocaleString('tr-TR');
      setPdfStatus(
        `“${doc.title}” eklendi: ${doc.pages.length} metin sayfası ve ${charFormatted} karakter çıkarıldı.${skipped} Artık arama kutusundan tarayabilirsiniz.`,
        'success'
      );

      selectedPdfFile = null;
      pdfInput.value = '';
      resetPdfMetadataInputs();
      pdfInput.disabled = false;
      extractPdfButton.disabled = true;
    } catch (error) {
      setPdfStatus(`PDF aktarılamadı: ${error.message}`, 'error');
      pdfInput.disabled = false;
      extractPdfButton.disabled = !selectedPdfFile;
    }
  }

  function exportLocalDocuments() {
    if (!localDocuments.length) return;
    const payload = {
      schemaVersion: '1.0',
      exportedAt: new Date().toISOString(),
      note: 'Kişisel tarayıcı koleksiyonunun yedeği. Ortak koleksiyona eklemeden önce kaynak, sayfa eşleşmesi ve kullanım haklarını doğrulayın.',
      documents: localDocuments.map(doc => ({
        id: doc.id,
        title: doc.title,
        titleArabic: doc.titleArabic || '',
        author: doc.author,
        discipline: doc.discipline,
        source: doc.source,
        edition: doc.edition,
        rights: doc.rights,
        recordStatus: doc.recordStatus,
        originalFileName: doc.originalFileName || '',
        pages: doc.pages.map(page => ({ label: page.label, text: page.text }))
      }))
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `mektebetul-ilim-kisisel-metinler-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setUploadStatus('Kişisel metin koleksiyonunun JSON yedeği indirildi.');
  }

  async function importFiles(files) {
    if (!files.length) return;
    let imported = 0;
    const errors = [];

    for (const file of files) {
      try {
        if (file.size > MAX_FILE_BYTES) {
          throw new Error('Dosya 10 MB sınırını aşıyor; daha küçük bölümlere ayırın.');
        }
        const content = await readFileText(file);
        const ext = file.name.toLowerCase().split('.').pop();
        let docs = [];

        if (ext === 'txt') {
          docs = [
            validateDocument(
              {
                title: file.name.replace(/\.txt$/i, ''),
                author: 'Kullanıcı tarafından aktarıldı',
                discipline: 'Kişisel metin',
                source: 'Kullanıcının bu tarayıcıya aktardığı TXT dosyası',
                edition: 'Dosyada sayfa künyesi bulunmuyor',
                rights: 'Kullanıcı tarafından belirtilmeli',
                recordStatus: 'local-import',
                pages: [{ label: 'TXT dosyası · tek metin parçası', text: content }]
              },
              'local'
            )
          ];
        } else if (ext === 'json') {
          const parsed = JSON.parse(content);
          docs = expandJsonRecords(parsed).map(raw => validateDocument(raw, 'local'));
        } else {
          throw new Error('Yalnızca .txt veya .json dosyası aktarılabilir.');
        }

        const current = await getLocalDocs();
        const currentChars = current.reduce(
          (sum, doc) => sum + doc.pages.reduce((pageSum, page) => pageSum + page.text.length, 0),
          0
        );
        const newChars = docs.reduce(
          (sum, doc) => sum + doc.pages.reduce((pageSum, page) => pageSum + page.text.length, 0),
          0
        );

        if (currentChars + newChars > MAX_TOTAL_LOCAL_CHARS) {
          throw new Error('Bu tarayıcı için 20 milyon karakterlik uygulama sınırına ulaşılıyor.');
        }

        for (const doc of docs) {
          doc.id = makeId('local');
          doc.originalFileName = file.name;
          await saveLocalDoc(doc);
          imported += 1;
        }
      } catch (error) {
        errors.push(`${file.name}: ${error.message}`);
      }
    }

    localDocuments = await getLocalDocs();
    renderLocalDocList();
    populateDisciplineFilter([...publicDocuments, ...localDocuments]);
    runSearch();
    if (uploadInput) uploadInput.value = '';

    if (imported && errors.length) {
      setUploadStatus(`${imported} belge aktarıldı. Bazı dosyalar alınamadı: ${errors.join(' | ')}`);
    } else if (imported) {
      setUploadStatus(`${imported} belge bu tarayıcıya eklendi. Aramak için yukarıdaki kutuya ifade yazın.`);
    } else {
      setUploadStatus(`Dosyalar aktarılamadı: ${errors.join(' | ')}`);
    }
  }

  async function loadPublicCorpus() {
    const manifestResponse = await fetch('./metinler/manifest.json', { cache: 'no-cache' });
    if (!manifestResponse.ok) {
      throw new Error(`metinler/manifest.json yüklenemedi (HTTP ${manifestResponse.status}).`);
    }
    const manifest = await manifestResponse.json();
    if (!Array.isArray(manifest.documentFiles)) {
      throw new Error('Koleksiyon manifestinde documentFiles listesi bulunamadı.');
    }

    const loaded = [];
    const failures = [];

    for (const relativePath of manifest.documentFiles) {
      if (
        typeof relativePath !== 'string' ||
        relativePath.includes('..') ||
        relativePath.startsWith('/') ||
        !relativePath.endsWith('.json')
      ) {
        failures.push(`Geçersiz koleksiyon yolu: ${String(relativePath)}`);
        continue;
      }
      try {
        const response = await fetch(`./metinler/${relativePath}`, { cache: 'no-cache' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        for (const raw of expandJsonRecords(data)) {
          loaded.push(validateDocument(raw, 'public'));
        }
      } catch (error) {
        failures.push(`${relativePath}: ${error.message}`);
      }
    }

    publicDocuments = loaded;
    if (failures.length && loaded.length) {
      setStatus(`${loaded.length} açık metin kaydı yüklendi; bazı dosyalar yüklenemedi: ${failures.join(' · ')}`, 'warning');
    } else if (failures.length) {
      setStatus(`Açık koleksiyon yüklenemedi: ${failures.join(' · ')}`, 'error');
    } else if (loaded.length) {
      setStatus(
        `${loaded.length} açık metin kaydı yüklendi. Not: İlk kayıt yalnızca teknik arama denemesidir; ilmî kaynak değildir.`,
        'success'
      );
    } else {
      setStatus('Koleksiyon dosyası yüklendi ancak içinde belge kaydı bulunmuyor.', 'warning');
    }
    populateDisciplineFilter([...publicDocuments, ...localDocuments]);
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    runSearch();
  });
  if (modeSelect) modeSelect.addEventListener('change', runSearch);
  if (disciplineSelect) disciplineSelect.addEventListener('change', runSearch);
  if (clearQueryButton) {
    clearQueryButton.addEventListener('click', () => {
      queryInput.value = '';
      runSearch();
      queryInput.focus();
    });
  }

  document.querySelectorAll('[data-query]').forEach(button => {
    button.addEventListener('click', () => {
      queryInput.value = button.dataset.query || '';
      if (modeSelect) modeSelect.value = 'phrase';
      runSearch();
      queryInput.focus();
    });
  });

  if (uploadInput) {
    uploadInput.addEventListener('change', () => importFiles([...uploadInput.files]));
  }

  if (pdfInput && extractPdfButton) {
    pdfInput.addEventListener('change', () => {
      selectedPdfFile = pdfInput.files && pdfInput.files[0] ? pdfInput.files[0] : null;
      resetPdfMetadataInputs();
      if (selectedPdfFile && pdfTitleInput) {
        pdfTitleInput.value = selectedPdfFile.name.replace(/\.pdf$/i, '');
      }
      extractPdfButton.disabled = !selectedPdfFile;
      setPdfStatus(
        selectedPdfFile
          ? `${selectedPdfFile.name} seçildi. Bilinen künye alanlarını doldurup metin çıkarma işlemini başlatın.`
          : 'Henüz PDF seçilmedi.'
      );
    });
    extractPdfButton.addEventListener('click', importSelectedPdf);
  }

  if (exportLocalButton) exportLocalButton.addEventListener('click', exportLocalDocuments);

  if (clearLocalButton) {
    clearLocalButton.addEventListener('click', async () => {
      if (!window.confirm('Bu tarayıcıya aktardığınız bütün kişisel metinler silinsin mi?')) return;
      try {
        await deleteAllLocalDocs();
        localDocuments = [];
        renderLocalDocList();
        populateDisciplineFilter(publicDocuments);
        runSearch();
        setUploadStatus('Kişisel metinlerin tamamı bu tarayıcıdan silindi.');
      } catch (error) {
        setUploadStatus(`Silme işlemi başarısız: ${error.message}`);
      }
    });
  }

  async function init() {
    try {
      db = await openDatabase();
      localDocuments = await getLocalDocs();
      renderLocalDocList();
    } catch (error) {
      dbUnavailable = true;
      localDocuments = [];
      renderLocalDocList();
      setUploadStatus(
        `Kalıcı tarayıcı depolaması açılamadı (${error.message}). Bu oturumda metin aktarımı denenebilir ancak sayfayı kapatınca kaybolabilir.`
      );
    }

    try {
      await loadPublicCorpus();
    } catch (error) {
      setStatus(
        `Açık koleksiyon verisi yüklenemedi: ${error.message}. GitHub deposunda metinler/ klasörünü ve manifest.json dosyasını kontrol edin.`,
        'error'
      );
    }

    if (dbUnavailable && uploadStatus) {
      uploadStatus.textContent += ' Tarayıcı depolama alanının kullanılabilirliği sınırlı.';
    }
    runSearch();
  }

  init();
})();
