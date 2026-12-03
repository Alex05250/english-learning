/* Word-list pronunciation: Youdao US audio primary, self-hosted Edge TTS shards fallback, Web Speech last resort. */
(function () {
  'use strict';
  if (window.__wordPronunciationReady) return;
  window.__wordPronunciationReady = true;

  const VERSION = '20261203b';
  const IPA_VERSION = '20261203a';
  const YOUDAO_TIMEOUT_MS = 3500;
  const EDGE_TIMEOUT_MS = 5000;
  const YOUDAO_COOLDOWN_MS = 60000;
  const MAX_EDGE_CACHE = 200;
  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

  const assetURL = document.currentScript.src;
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = new URL('pronunciation.css?v=' + VERSION, assetURL).href;
  document.head.appendChild(css);

  let dictionary = null;
  let activeButton = null;
  let activeAbort = null;
  let playbackId = 0;
  let player = null;
  let currentSrc = '';

  let youdaoFailures = 0;
  let youdaoCooldownUntil = 0;
  let audioIndexPromise = null;
  const shardBufferCache = new Map();
  const edgeBlobCache = new Map();

  const canPlayAudio = typeof window.Audio === 'function';
  const canSpeak = !!(window.speechSynthesis && typeof window.speechSynthesis.speak === 'function' && typeof window.SpeechSynthesisUtterance === 'function');
  const supported = canPlayAudio || canSpeak;
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9a5 5 0 0 1 0 6M18.5 6.5a8.5 8.5 0 0 1 0 11"/></svg>';

  const SPOKEN_OVERRIDES = {
    'a.m': 'a.m.',
    'esp.': 'especially',
    'etc.': 'et cetera',
    'false': 'false'
  };

  let cachedVoices = [];
  function refreshVoices() {
    if (!canSpeak || typeof window.speechSynthesis.getVoices !== 'function') return;
    try { cachedVoices = window.speechSynthesis.getVoices() || []; }
    catch (_) { cachedVoices = []; }
  }
  if (canSpeak) {
    refreshVoices();
    if (typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', refreshVoices);
    }
  }

  function scoreVoice(voice) {
    if (!voice || !/^en(?:[-_]|$)/i.test(voice.lang || '')) return -1;
    let score = /^en[-_]US$/i.test(voice.lang) ? 100 : 20;
    const name = voice.name || '';
    if (/natural|online|neural/i.test(name)) score += 50;
    if (/google|enhanced|premium/i.test(name)) score += 35;
    if (/samantha|ava|jenny|aria|andrew|guy|alex/i.test(name)) score += 20;
    if (/espeak|compact/i.test(name)) score -= 30;
    return score;
  }

  function pickBestEnglishVoice() {
    refreshVoices();
    let best = null;
    let bestScore = -1;
    for (const voice of cachedVoices) {
      const s = scoreVoice(voice);
      if (s > bestScore) { bestScore = s; best = voice; }
    }
    return best;
  }

  function spokenQuery(word) {
    const trimmed = (word || '').trim();
    return SPOKEN_OVERRIDES[trimmed.toLowerCase()] || trimmed;
  }

  function youdaoUrl(word) {
    return 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(spokenQuery(word)) + '&type=2';
  }

  function getPlayer() {
    if (!player && canPlayAudio) {
      player = new window.Audio();
      player.preload = 'none';
      player.playsInline = true;
      if (typeof player.setAttribute === 'function') player.setAttribute('playsinline', '');
    }
    return player;
  }

  function clearPlayerHandlers(audio) {
    if (!audio) return;
    audio.onplaying = null;
    audio.onended = null;
    audio.onerror = null;
  }

  function unlockPlayer() {
    const audio = getPlayer();
    if (!audio) return;
    try {
      audio.src = SILENT_WAV;
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  }

  function stopCurrent() {
    if (activeAbort) {
      const abort = activeAbort;
      activeAbort = null;
      abort();
    }
    if (player) {
      clearPlayerHandlers(player);
      try { player.pause(); } catch (_) {}
    }
    if (canSpeak) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
    if (activeButton) {
      activeButton.classList.remove('is-loading', 'is-speaking');
      activeButton = null;
    }
  }

  function playViaElement(src, currentId, button, timeoutMs) {
    const audio = getPlayer();
    if (!audio) return Promise.reject(new Error('no_audio'));
    return new Promise((resolve, reject) => {
      let settled = false;
      let started = false;
      const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);

      function cleanup() {
        clearTimeout(timer);
        if (activeAbort === onAbort) activeAbort = null;
        clearPlayerHandlers(audio);
      }

      function finish(err) {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve('ok');
      }

      function onAbort() {
        finish(new Error('aborted'));
      }

      activeAbort = onAbort;
      button.classList.add('is-loading');
      button.classList.remove('is-speaking');

      audio.onplaying = () => {
        if (settled || currentId !== playbackId) return;
        started = true;
        clearTimeout(timer);
        button.classList.remove('is-loading');
        button.classList.add('is-speaking');
      };
      audio.onended = () => {
        if (currentId !== playbackId) return finish(new Error('aborted'));
        button.classList.remove('is-loading', 'is-speaking');
        if (activeButton === button) activeButton = null;
        finish(null);
      };
      audio.onerror = () => {
        if (currentId !== playbackId) return finish(new Error('aborted'));
        if (started) {
          button.classList.remove('is-loading', 'is-speaking');
          if (activeButton === button) activeButton = null;
          return finish(null);
        }
        finish(new Error('play_error'));
      };

      try {
        currentSrc = src;
        audio.src = src;
        if (typeof audio.load === 'function') audio.load();
        const result = audio.play();
        if (result && typeof result.catch === 'function') {
          result.catch(err => finish(err || new Error('play_rejected')));
        }
      } catch (err) {
        finish(err || new Error('play_exception'));
      }
    });
  }

  function loadAudioIndex() {
    if (!audioIndexPromise) {
      audioIndexPromise = fetch(new URL('audio/index.json?v=' + VERSION, assetURL).href)
        .then(res => {
          if (!res.ok) throw new Error('Audio index unavailable');
          return res.json();
        })
        .catch(err => {
          audioIndexPromise = null;
          throw err;
        });
    }
    return audioIndexPromise;
  }

  function cacheEdgeBlob(key, blobUrl) {
    if (edgeBlobCache.has(key)) {
      edgeBlobCache.delete(key);
    } else if (edgeBlobCache.size >= MAX_EDGE_CACHE) {
      const oldestKey = edgeBlobCache.keys().next().value;
      const oldestUrl = edgeBlobCache.get(oldestKey);
      edgeBlobCache.delete(oldestKey);
      if (oldestUrl && oldestUrl !== currentSrc && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(oldestUrl); } catch (_) {}
      }
    }
    edgeBlobCache.set(key, blobUrl);
  }

  function lookupCachedEdge(word) {
    const trimmed = word.trim();
    const lower = trimmed.toLowerCase();
    if (edgeBlobCache.has(trimmed)) return { key: trimmed, url: edgeBlobCache.get(trimmed) };
    if (edgeBlobCache.has(lower)) return { key: lower, url: edgeBlobCache.get(lower) };
    return null;
  }

  async function playEdgeFallback(word, currentId, button) {
    const cached = lookupCachedEdge(word);
    if (cached) {
      return playViaElement(cached.url, currentId, button, EDGE_TIMEOUT_MS);
    }

    const index = await loadAudioIndex();
    if (currentId !== playbackId) throw new Error('aborted');

    const words = index && index.words;
    const trimmed = word.trim();
    const lower = trimmed.toLowerCase();
    const key = words && Object.prototype.hasOwnProperty.call(words, trimmed) ? trimmed : lower;
    const entry = words && words[key];
    if (!entry) throw new Error('missing_edge_entry');

    const [offset, length] = entry;
    const shard = /^[a-z]/.test(lower) ? lower[0] : '_';
    let sliceBuf;

    if (shardBufferCache.has(shard)) {
      sliceBuf = shardBufferCache.get(shard).slice(offset, offset + length);
    } else {
      const shardUrl = new URL('audio/' + shard + '.bin?v=' + VERSION, assetURL).href;
      const res = await fetch(shardUrl, {
        headers: { Range: 'bytes=' + offset + '-' + (offset + length - 1) }
      });
      if (res.status === 206) {
        sliceBuf = await res.arrayBuffer();
      } else if (res.status === 200) {
        const fullBuf = await res.arrayBuffer();
        shardBufferCache.set(shard, fullBuf);
        sliceBuf = fullBuf.slice(offset, offset + length);
      } else {
        throw new Error('edge_shard_http_' + res.status);
      }
    }

    if (currentId !== playbackId) throw new Error('aborted');
    const blobUrl = URL.createObjectURL(new Blob([sliceBuf], { type: 'audio/mpeg' }));
    cacheEdgeBlob(key, blobUrl);
    return playViaElement(blobUrl, currentId, button, EDGE_TIMEOUT_MS);
  }

  function playSpeechFallback(word, currentId, button) {
    if (!canSpeak) return false;
    const voice = pickBestEnglishVoice();
    if (cachedVoices.length && !voice) return false;

    const utterance = new window.SpeechSynthesisUtterance(spokenQuery(word));
    utterance.lang = 'en-US';
    utterance.rate = 0.9;
    if (voice) utterance.voice = voice;

    button.classList.remove('is-loading');
    button.classList.add('is-speaking');
    utterance.onend = () => {
      if (currentId !== playbackId) return;
      button.classList.remove('is-speaking');
      if (activeButton === button) activeButton = null;
    };
    utterance.onerror = event => {
      if (currentId !== playbackId) return;
      button.classList.remove('is-speaking');
      if (activeButton === button) activeButton = null;
      if (event.error !== 'canceled' && event.error !== 'interrupted') {
        announce('音频加载失败，请检查网络连接后重试。');
      }
    };
    try {
      window.speechSynthesis.speak(utterance);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function handlePlay(word, currentId, button) {
    const youdaoOpen = youdaoFailures >= 2 && Date.now() < youdaoCooldownUntil;
    const cachedEdge = canPlayAudio ? lookupCachedEdge(word) : null;

    if (canPlayAudio && !youdaoOpen) {
      try {
        await playViaElement(youdaoUrl(word), currentId, button, YOUDAO_TIMEOUT_MS);
        youdaoFailures = 0;
        youdaoCooldownUntil = 0;
        return;
      } catch (err) {
        if (currentId !== playbackId || (err && err.message === 'aborted')) return;
        youdaoFailures += 1;
        if (youdaoFailures >= 2) youdaoCooldownUntil = Date.now() + YOUDAO_COOLDOWN_MS;
      }
    } else if (canPlayAudio && !cachedEdge) {
      unlockPlayer();
    }

    if (canPlayAudio && currentId === playbackId) {
      try {
        await playEdgeFallback(word, currentId, button);
        return;
      } catch (err) {
        if (currentId !== playbackId || (err && err.message === 'aborted')) return;
      }
    }

    if (currentId !== playbackId) return;
    if (playSpeechFallback(word, currentId, button)) return;

    button.classList.remove('is-loading', 'is-speaking');
    if (activeButton === button) activeButton = null;
    announce('音频加载失败，请检查网络连接后重试。');
  }

  function makeButton(getWord) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pronunciation-speak';
    button.innerHTML = icon;
    button.disabled = !supported;
    button.addEventListener('keydown', event => {
      if (event.key === ' ' || event.key === 'Enter') event.stopPropagation();
    });
    button.addEventListener('click', event => {
      event.stopPropagation();
      const word = (getWord() || '').trim();
      if (!word || !supported) return;
      const currentId = ++playbackId;
      stopCurrent();
      activeButton = button;
      button.classList.add('is-loading');
      handlePlay(word, currentId, button);
    });
    return button;
  }

  function describeButton(button, word) {
    const message = supported ? '播放 ' + word + ' 的美式英语读音' : '当前浏览器不支持音频播放';
    button.title = message;
    button.setAttribute('aria-label', message);
  }

  let noticeTimer;
  function announce(message) {
    let notice = document.getElementById('pronunciation-notice');
    if (!notice) {
      notice = document.createElement('div');
      notice.id = 'pronunciation-notice';
      notice.setAttribute('role', 'status');
      document.body.appendChild(notice);
    }
    notice.textContent = message;
    notice.classList.add('on');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => notice.classList.remove('on'), 4000);
  }

  function spelling(word) { return (word || '').trim().toLowerCase(); }
  function formatIPA(word, original) {
    const value = dictionary && dictionary[spelling(word)];
    if (value) return '美 ' + value.split('|').map(v => '/' + v + '/').join(' · ');
    const fallback = (original || '').trim().replace(/^原\s*/, '').replace(/^\/+|\/+$/g, '');
    return fallback ? '原 /' + fallback + '/' : '音标待补充';
  }
  function setIPA(element, word, original, suffix) {
    const value = formatIPA(word, original) + (suffix || '');
    if (element.textContent !== value) element.textContent = value;
    const fromDictionary = !!(dictionary && dictionary[spelling(word)]);
    element.title = fromDictionary
      ? '美式读音参考 CMU 发音词典；多种读法可能对应不同词义或词性。'
      : '该音标来自原词表，建议结合词典核对。';
  }

  function decorateRow(row) {
    const head = row.querySelector('.head');
    const wordNode = head && head.querySelector('.w');
    const ipaNode = head && head.querySelector('.ipa');
    if (!wordNode || !ipaNode) return;
    const word = row.dataset.w || wordNode.textContent.trim();
    if (!word) return;
    if (!Object.prototype.hasOwnProperty.call(ipaNode.dataset, 'originalIpa')) ipaNode.dataset.originalIpa = ipaNode.textContent;
    if (isEnglishWord(word)) {
      let button = head.querySelector('.pronunciation-speak');
      if (!button) {
        button = makeButton(() => row.dataset.w || wordNode.textContent);
        wordNode.after(button);
      }
      describeButton(button, word);
    }
    setIPA(ipaNode, word, ipaNode.dataset.originalIpa);
  }

  function decorateRows(root) {
    if (root.nodeType !== 1 && root.nodeType !== 9) return;
    if (root.matches && root.matches('.wrow')) decorateRow(root);
    root.querySelectorAll('.wrow').forEach(decorateRow);
  }

  function isEnglishWord(word) {
    return /[a-z]/i.test(word) && /^[a-z .'-]+$/i.test(word) && word.length < 80;
  }

  function setupDynamicWord(wordId, ipaId, flashFace) {
    const wordNode = document.getElementById(wordId);
    const ipaNode = document.getElementById(ipaId);
    if (!wordNode || !ipaNode) return;
    const button = makeButton(() => wordNode.textContent);
    button.classList.add('pronunciation-speak--large');
    ipaNode.after(button);
    let original = '', previousRendered = '';
    function sync() {
      const word = wordNode.textContent.trim();
      const show = isEnglishWord(word) && !!ipaNode.textContent.trim();
      button.hidden = !show;
      if (flashFace) {
        const card = wordNode.closest('.fcard');
        const visible = card && (card.classList.contains('flip') === (flashFace === 'back'));
        button.tabIndex = visible ? 0 : -1;
        button.setAttribute('aria-hidden', String(!visible));
      }
      if (!show) return;
      describeButton(button, word);
      const current = ipaNode.textContent;
      if (current !== previousRendered) original = current;
      const suffixMatch = original.match(/(\s*·\s*Day\s+\d+)$/);
      const suffix = suffixMatch ? suffixMatch[1] : '';
      const raw = suffix ? original.slice(0, -suffix.length) : original;
      const next = formatIPA(word, raw) + suffix;
      previousRendered = next;
      setIPA(ipaNode, word, raw, suffix);
    }
    const observer = new MutationObserver(sync);
    observer.observe(wordNode, { childList: true, characterData: true, subtree: true });
    observer.observe(ipaNode, { childList: true, characterData: true, subtree: true });
    if (flashFace) {
      const card = wordNode.closest('.fcard');
      if (card) observer.observe(card, { attributes: true, attributeFilter: ['class'] });
    }
    sync();
    return sync;
  }

  function start() {
    decorateRows(document);
    const footer = document.querySelector('footer');
    if (footer) {
      footer.childNodes.forEach(node => {
        if (node.nodeType === 3) node.textContent = node.textContent.replace('音标为标准美式 IPA', '美式音标及原词表音标仅供参考');
      });
      const source = document.createElement('a');
      source.href = new URL('../dictionary-sources.html', assetURL).href;
      source.textContent = '发音与词典来源';
      footer.append(document.createTextNode('　·　'), source);
    }
    const syncDynamic = [setupDynamicWord('fw', 'fi', 'front'), setupDynamicWord('bw', 'bi', 'back'), setupDynamicWord('qword', 'qipa')].filter(Boolean);
    const observer = new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(node => {
      if (node.nodeType === 1 && !node.classList.contains('pronunciation-speak')) decorateRows(node);
    })));
    observer.observe(document.body, { childList: true, subtree: true });
    fetch(new URL('pronunciations.json?v=' + IPA_VERSION, assetURL).href)
      .then(response => { if (!response.ok) throw new Error('Dictionary unavailable'); return response.json(); })
      .then(data => { dictionary = data; decorateRows(document); syncDynamic.forEach(sync => sync()); })
      .catch(() => { /* Keep the original IPA and speech button usable. */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
