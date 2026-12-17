const dialog = document.getElementById('site-search-dialog');

if (dialog) {
  const form = dialog.querySelector('.site-search-form');
  const input = document.getElementById('site-search-input');
  const statusEl = document.getElementById('site-search-status');
  const resultsEl = document.getElementById('site-search-results');
  const indexUrl = dialog.dataset.indexUrl;

  // Conditionally polyfill Invoker Commands (command / commandfor) only when missing
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    import('https://esm.run/invokers-polyfill').catch(() => {
      document.querySelectorAll('[commandfor="site-search-dialog"]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cmd = btn.getAttribute('command');
          if (cmd === 'show-modal' && !dialog.open) {
            dialog.showModal();
          } else if (cmd === 'close' && dialog.open) {
            dialog.close();
          }
        });
      });
    });
  }

  // Fallback for light-dismiss when <dialog closedby="any"> is unsupported (e.g. Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }

  let docs = null;
  let loadPromise = null;
  let activeIndex = -1;

  const MAX_RESULTS = 25;

  function normalize(str) {
    return str
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function buildNormalizedMap(text) {
    let norm = '';
    const map = [];
    for (let i = 0; i < text.length; i++) {
      const base = normalize(text[i]);
      for (let j = 0; j < base.length; j++) {
        norm += base[j];
        map.push(i);
      }
    }
    map.push(text.length);
    return { norm, map };
  }

  function parseQuery(raw) {
    const terms = [];
    const seen = new Set();
    const re = /"([^"]+)"|(\S+)/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const term = normalize((m[1] || m[2] || '').trim());
      if (term && !seen.has(term)) {
        seen.add(term);
        terms.push(term);
      }
    }
    return terms;
  }

  function loadIndex() {
    if (docs) return Promise.resolve(docs);
    if (loadPromise) return loadPromise;
    if (!indexUrl) return Promise.resolve([]);

    statusEl.textContent = 'Loading search index…';
    loadPromise = fetch(indexUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data) => {
        docs = data.map((item) => ({
          ...item,
          normTitle: normalize(item.title || ''),
          normCats: normalize((item.categories || []).join(' ')),
          normDate: normalize(`${item.date || ''} ${item.dateFormatted || ''}`),
          normContent: normalize(item.content || ''),
        }));
        renderSearch();
        return docs;
      })
      .catch(() => {
        loadPromise = null;
        statusEl.textContent = 'Could not load search index.';
        return null;
      });
    return loadPromise;
  }

  function scoreDoc(doc, terms, fullNormQuery) {
    let score = 0;
    let firstBodyMatch = -1;

    if (fullNormQuery && doc.normTitle.includes(fullNormQuery)) {
      score += 120;
    }

    for (const term of terms) {
      const wordRe = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegex(term)}`, 'u');
      let matched = false;

      if (doc.normTitle.includes(term)) {
        matched = true;
        score += wordRe.test(doc.normTitle) ? 45 : 28;
      }

      if (doc.normCats.includes(term)) {
        matched = true;
        score += 18;
      }

      if (doc.normDate.includes(term)) {
        matched = true;
        score += 12;
      }

      const bodyIdx = doc.normContent.indexOf(term);
      if (bodyIdx !== -1) {
        matched = true;
        if (firstBodyMatch === -1 || bodyIdx < firstBodyMatch) {
          firstBodyMatch = bodyIdx;
        }
        score += wordRe.test(doc.normContent) ? 14 : 7;

        let count = 0;
        let pos = bodyIdx;
        while (pos !== -1 && count < 8) {
          count++;
          pos = doc.normContent.indexOf(term, pos + term.length);
        }
        score += count * 1.5;
      }

      if (!matched) return null;
    }

    if (terms.length > 1 && fullNormQuery && doc.normContent.includes(fullNormQuery)) {
      score += 25;
      const phraseIdx = doc.normContent.indexOf(fullNormQuery);
      if (phraseIdx !== -1) firstBodyMatch = phraseIdx;
    }

    return { doc, score, firstBodyMatch };
  }

  function buildHighlightedFragment(text, terms) {
    const frag = document.createDocumentFragment();
    if (!text) return frag;
    if (!terms.length) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }

    const { norm, map } = buildNormalizedMap(text);
    const ranges = [];

    for (const term of terms) {
      let from = 0;
      while (from < norm.length) {
        const idx = norm.indexOf(term, from);
        if (idx === -1) break;
        const start = map[idx];
        const end = map[idx + term.length];
        ranges.push([start, end]);
        from = idx + term.length;
      }
    }

    if (!ranges.length) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }

    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1];
      const curr = ranges[i];
      if (curr[0] <= prev[1]) {
        prev[1] = Math.max(prev[1], curr[1]);
      } else {
        merged.push(curr);
      }
    }

    let cursor = 0;
    for (const [start, end] of merged) {
      if (start > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, start)));
      }
      const mark = document.createElement('mark');
      mark.textContent = text.slice(start, end);
      frag.appendChild(mark);
      cursor = end;
    }
    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }
    return frag;
  }

  function extractSnippet(content, terms, firstBodyMatch) {
    if (!content) return '';
    const windowLen = 175;
    let start = 0;

    if (firstBodyMatch > 0) {
      const { map } = buildNormalizedMap(content);
      const origMatch = map[Math.min(firstBodyMatch, map.length - 1)] || 0;
      start = Math.max(0, origMatch - 55);
      if (start > 0) {
        const space = content.indexOf(' ', start);
        if (space !== -1 && space < origMatch) {
          start = space + 1;
        }
      }
    }

    let end = Math.min(content.length, start + windowLen);
    if (end < content.length) {
      const lastSpace = content.lastIndexOf(' ', end);
      if (lastSpace > start + 60) {
        end = lastSpace;
      }
    }

    let snippet = content.slice(start, end).trim();
    if (start > 0) snippet = `…${snippet}`;
    if (end < content.length) snippet = `${snippet}…`;
    return snippet;
  }

  function updateActiveResult(nextIndex) {
    const links = resultsEl.querySelectorAll('.site-search-result-link');
    links.forEach((link, idx) => {
      const isActive = idx === nextIndex;
      link.classList.toggle('is-active', isActive);
      if (isActive) {
        link.scrollIntoView({ block: 'nearest' });
      }
    });
    activeIndex = nextIndex;
  }

  function renderSearch() {
    activeIndex = -1;
    resultsEl.textContent = '';

    if (!docs) return;

    const rawQuery = input.value.trim();
    if (!rawQuery) {
      statusEl.textContent = `Type to search ${docs.length} posts by title or full text.`;
      return;
    }

    const terms = parseQuery(rawQuery);
    if (!terms.length) {
      statusEl.textContent = `Type to search ${docs.length} posts by title or full text.`;
      return;
    }

    const fullNormQuery = normalize(rawQuery.replace(/"/g, ''));
    const matches = [];
    for (const doc of docs) {
      const scored = scoreDoc(doc, terms, fullNormQuery);
      if (scored) matches.push(scored);
    }

    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.doc.date || '').localeCompare(a.doc.date || '');
    });

    if (!matches.length) {
      statusEl.textContent = `No posts matching “${rawQuery}”.`;
      return;
    }

    const shown = matches.slice(0, MAX_RESULTS);
    statusEl.textContent =
      matches.length > MAX_RESULTS
        ? `Showing ${shown.length} of ${matches.length} results`
        : `${matches.length} ${matches.length === 1 ? 'result' : 'results'}`;

    const listFrag = document.createDocumentFragment();
    for (const { doc, firstBodyMatch } of shown) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.className = 'site-search-result-link';
      a.href = doc.url;

      const titleSpan = document.createElement('span');
      titleSpan.className = 'site-search-result-title';
      titleSpan.appendChild(buildHighlightedFragment(doc.title, terms));
      a.appendChild(titleSpan);

      const metaParts = [];
      if (doc.dateFormatted) metaParts.push(doc.dateFormatted);
      if (doc.categories && doc.categories.length) {
        metaParts.push(doc.categories.join(', '));
      }
      if (metaParts.length) {
        const metaSpan = document.createElement('span');
        metaSpan.className = 'site-search-result-meta';
        metaSpan.textContent = metaParts.join(' · ');
        a.appendChild(metaSpan);
      }

      const snippetText = extractSnippet(doc.content, terms, firstBodyMatch);
      if (snippetText) {
        const snippetSpan = document.createElement('span');
        snippetSpan.className = 'site-search-result-snippet';
        snippetSpan.appendChild(buildHighlightedFragment(snippetText, terms));
        a.appendChild(snippetSpan);
      }

      li.appendChild(a);
      listFrag.appendChild(li);
    }

    resultsEl.appendChild(listFrag);
  }

  function openSearchModal() {
    if (!dialog.open) {
      dialog.showModal();
    }
    input.focus();
    input.select();
    loadIndex();
  }

  // Lazy-load index as soon as the modal opens / input focuses
  input.addEventListener('focus', () => {
    loadIndex();
  });

  dialog.addEventListener('command', (e) => {
    if (e.command === 'show-modal') {
      loadIndex();
    }
  });

  input.addEventListener('input', () => {
    if (!docs) {
      loadIndex();
    } else {
      renderSearch();
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const links = resultsEl.querySelectorAll('.site-search-result-link');
    const target = activeIndex >= 0 ? links[activeIndex] : links[0];
    if (target) {
      dialog.close();
      window.location.href = target.href;
    }
  });

  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const links = resultsEl.querySelectorAll('.site-search-result-link');
    if (!links.length) return;
    e.preventDefault();
    if (e.key === 'ArrowDown') {
      const next = activeIndex + 1 >= links.length ? 0 : activeIndex + 1;
      updateActiveResult(next);
    } else {
      const prev = activeIndex <= 0 ? links.length - 1 : activeIndex - 1;
      updateActiveResult(prev);
    }
  });

  // Global keyboard shortcuts: '/' or Cmd/Ctrl + K
  document.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && key === 'k') {
      e.preventDefault();
      if (dialog.open) {
        dialog.close();
      } else {
        openSearchModal();
      }
      return;
    }

    if (
      e.key === '/' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !dialog.open
    ) {
      const el = document.activeElement;
      const isEditable =
        el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.tagName === 'SELECT' ||
          el.isContentEditable);
      if (!isEditable) {
        e.preventDefault();
        openSearchModal();
      }
    }
  });
}
