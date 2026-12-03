/* Word-list pronunciation. Dictionary data and interface are optional enhancements. */
(function () {
  'use strict';
  if (window.__wordPronunciationReady) return;
  window.__wordPronunciationReady = true;

  const assetURL = document.currentScript.src;
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = new URL('pronunciation.css?v=20261203a', assetURL).href;
  document.head.appendChild(css);

  let dictionary = null;
  let activeButton = null;
  let playbackId = 0;
  const supported = 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9a5 5 0 0 1 0 6M18.5 6.5a8.5 8.5 0 0 1 0 11"/></svg>';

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
      if (activeButton) activeButton.classList.remove('is-speaking');
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(word);
      utterance.lang = 'en-US';
      utterance.rate = 0.9;
      const voices = window.speechSynthesis.getVoices();
      const voice = voices.find(v => /^en[-_]US$/i.test(v.lang)) || voices.find(v => /^en(?:[-_]|$)/i.test(v.lang));
      if (voices.length && !voice) { activeButton = null; announce('设备暂未提供英语语音，请检查语音设置。'); return; }
      if (voice) utterance.voice = voice;
      activeButton = button;
      button.classList.add('is-speaking');
      utterance.onend = () => {
        if (currentId !== playbackId) return;
        button.classList.remove('is-speaking');
        activeButton = null;
      };
      utterance.onerror = event => {
        if (currentId !== playbackId) return;
        button.classList.remove('is-speaking');
        activeButton = null;
        if (event.error !== 'canceled' && event.error !== 'interrupted') announce('暂时无法播放，请检查设备的英语语音设置。');
      };
      try { window.speechSynthesis.speak(utterance); }
      catch (_) { button.classList.remove('is-speaking'); activeButton = null; announce('暂时无法播放，请检查设备的英语语音设置。'); }
    });
    return button;
  }

  function describeButton(button, word) {
    const message = supported ? '播放 ' + word + ' 的英语读音（系统语音）' : '当前浏览器不支持系统语音';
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
    let button = head.querySelector('.pronunciation-speak');
    if (!button) {
      button = makeButton(() => row.dataset.w || wordNode.textContent);
      wordNode.after(button);
    }
    describeButton(button, word);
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
    fetch(new URL('pronunciations.json?v=20261203a', assetURL).href)
      .then(response => { if (!response.ok) throw new Error('Dictionary unavailable'); return response.json(); })
      .then(data => { dictionary = data; decorateRows(document); syncDynamic.forEach(sync => sync()); })
      .catch(() => { /* Keep the original IPA and speech button usable. */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
