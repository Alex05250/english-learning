/* Run with node tests/test_pronunciation.cjs. Browser APIs are simulated locally. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../assets/pronunciation.js'), 'utf8');
const dictionary = JSON.parse(fs.readFileSync(path.join(__dirname, '../assets/pronunciations.json'), 'utf8'));

function makeDummyAudioBytes(len, fill) {
  const buf = new Uint8Array(len);
  buf[0] = 0xff;
  buf[1] = 0xf3;
  buf.fill(fill, 2);
  return buf;
}

function harness({
  failDictionary = false,
  speech = true,
  audio = true,
  voices = [{ lang: 'en-US', name: 'English US' }],
  onPlayAudio = null,
  failAudioIndex = false,
  failShard = false,
  rangeMode = '206',
  youdaoHang = false
} = {}) {
  const observers = [];
  let pending = false;
  const records = new Map();
  function changed(node, type, addedNodes = []) {
    for (const observer of observers) {
      for (const [target, options] of observer.targets) {
        let current = node;
        while (current && current !== target && options.subtree) current = current.parentNode;
        if (current === target && options[type]) {
          if (!records.has(observer)) records.set(observer, []);
          records.get(observer).push({ addedNodes });
          break;
        }
      }
    }
    if (!pending && records.size) {
      pending = true;
      queueMicrotask(() => {
        pending = false;
        const batch = [...records];
        records.clear();
        batch.forEach(([observer, entries]) => observer.callback(entries));
      });
    }
  }
  class Observer {
    constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
    observe(node, options) { this.targets.push([node, options]); }
  }
  class Element {
    constructor(tag, cls = '', text = '') {
      this.nodeType = 1; this.tagName = tag.toUpperCase(); this.className = cls;
      this.dataset = {}; this.childNodes = []; this.parentNode = null; this._text = text;
      this.listeners = {}; this.attributes = {};
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: name => { if (!this.classList.contains(name)) this.className += ' ' + name; changed(this, 'attributes'); },
        remove: name => { this.className = this.className.split(/\s+/).filter(x => x !== name).join(' '); changed(this, 'attributes'); }
      };
    }
    get textContent() { return this._text + this.childNodes.map(node => node.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.childNodes = []; changed(this, 'childList'); }
    set innerHTML(value) { this._html = value; }
    appendChild(node) { node.parentNode = this; this.childNodes.push(node); changed(this, 'childList', [node]); return node; }
    append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
    after(node) {
      node.parentNode = this.parentNode;
      const list = this.parentNode.childNodes;
      list.splice(list.indexOf(this) + 1, 0, node);
      changed(this.parentNode, 'childList', [node]);
    }
    matches(selector) { return selector.startsWith('.') && this.classList.contains(selector.slice(1)); }
    querySelectorAll(selector) {
      const result = [];
      for (const node of this.childNodes) if (node.nodeType === 1) {
        if (node.matches(selector)) result.push(node);
        result.push(...node.querySelectorAll(selector));
      }
      return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    closest(selector) { let node = this; while (node && !node.matches(selector)) node = node.parentNode; return node; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    dispatch(type, props = {}) {
      const event = { ...props, stopped: false, stopPropagation() { this.stopped = true; } };
      let node = this;
      while (node) {
        for (const listener of node.listeners[type] || []) listener(event);
        if (event.stopped) break;
        node = node.parentNode;
      }
      return event;
    }
  }
  const head = new Element('head'), body = new Element('body');
  const document = {
    nodeType: 9, readyState: 'complete', head, body,
    currentScript: { src: 'https://example.org/assets/pronunciation.js' },
    createElement: tag => new Element(tag),
    createTextNode: text => ({ nodeType: 3, textContent: text, parentNode: null }),
    querySelectorAll: selector => [...head.querySelectorAll(selector), ...body.querySelectorAll(selector)],
    querySelector: selector => selector === 'footer' ? footer : document.querySelectorAll(selector)[0] || null,
    getElementById: id => {
      function visit(node) {
        if (node.id === id) return node;
        for (const child of node.childNodes || []) { const found = visit(child); if (found) return found; }
      }
      return visit(body) || null;
    }
  };
  const footer = new Element('footer');
  footer.appendChild(document.createTextNode('音标为标准美式 IPA'));
  body.appendChild(footer);
  function row(word, ipa) {
    const element = new Element('div', 'wrow'); element.dataset.w = word;
    const h = new Element('div', 'head'), w = new Element('span', 'w', word), i = new Element('span', 'ipa', ipa);
    h.append(w, i); element.appendChild(h); body.appendChild(element);
    return { element, head: h, word: w, ipa: i };
  }
  const first = row('besides', 'ˌbiˈsaɪdz');
  const fallback = row('not-in-the-dictionary', 'test');
  const card = new Element('div', 'fcard'); body.appendChild(card);
  const front = new Element('div', 'face front'), back = new Element('div', 'face back'); card.append(front, back);
  function dynamic(parent, wordId, ipaId, word, ipa) {
    const w = new Element('div', '', word), i = new Element('div', '', ipa); w.id = wordId; i.id = ipaId;
    parent.append(w, i); return { word: w, ipa: i };
  }
  const flashFront = dynamic(front, 'fw', 'fi', 'read', 'rɛd　·　Day 01');
  dynamic(back, 'bw', 'bi', 'read', 'rɛd　·　Day 01');
  const quiz = dynamic(body, 'qword', 'qipa', 'describe', 'dɪˈskraɪb');

  const spoken = [];
  const audioPlays = [];
  const fetchCalls = [];
  const createdBlobs = [];
  let blobSeq = 0;

  const shardMap = {
    b: makeDummyAudioBytes(120, 0x42),
    r: makeDummyAudioBytes(120, 0x52),
    d: makeDummyAudioBytes(120, 0x44),
    n: makeDummyAudioBytes(120, 0x4e),
    p: makeDummyAudioBytes(120, 0x50),
    _: makeDummyAudioBytes(120, 0x5f)
  };
  const mockAudioIndex = {
    v: '20261203b',
    voice: 'en-US-AvaNeural',
    format: 'audio/mpeg',
    words: {
      besides: [10, 40],
      read: [20, 35],
      describe: [5, 50],
      'not-in-the-dictionary': [0, 30],
      polish: [0, 25],
      Polish: [30, 35],
      'esp.': [0, 20],
      'etc.': [20, 20],
      'a.m': [40, 20],
      false: [60, 20]
    }
  };

  class MockAudio {
    constructor() {
      this.src = '';
      this.preload = '';
      this.playsInline = false;
      this.attrs = {};
      this.onplaying = null;
      this.onended = null;
      this.onerror = null;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    load() {}
    pause() {}
    play() {
      const src = this.src;
      audioPlays.push({ src });
      if (src.startsWith('data:audio/wav')) {
        return Promise.resolve();
      }
      if (youdaoHang && src.startsWith('https://dict.youdao.com/')) {
        return new Promise(() => {});
      }
      if (onPlayAudio) {
        const outcome = onPlayAudio(src, this);
        if (outcome === 'fail') {
          queueMicrotask(() => { if (this.onerror) this.onerror(new Error('mock fail')); });
          return Promise.reject(new Error('mock fail'));
        }
        if (outcome === 'ok') {
          queueMicrotask(() => {
            if (this.onplaying) this.onplaying();
            if (this.onended) this.onended();
          });
          return Promise.resolve();
        }
      }
      queueMicrotask(() => {
        if (this.onplaying) this.onplaying();
        if (this.onended) this.onended();
      });
      return Promise.resolve();
    }
  }

  class MockBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts && opts.type;
    }
  }

  class MockURL extends URL {
    static createObjectURL(blob) {
      const id = 'blob:mock-' + (++blobSeq);
      createdBlobs.push({ id, blob });
      return id;
    }
    static revokeObjectURL() {}
  }

  const synth = {
    cancel() {},
    getVoices: () => voices,
    addEventListener() {},
    speak: utterance => {
      spoken.push(utterance);
      queueMicrotask(() => { if (utterance.onend) utterance.onend(); });
    }
  };

  const windowObj = {};
  if (speech === 'undefined-prop') {
    windowObj.speechSynthesis = undefined;
    windowObj.SpeechSynthesisUtterance = undefined;
  } else if (speech) {
    windowObj.speechSynthesis = synth;
    windowObj.SpeechSynthesisUtterance = function (text) { this.text = text; };
  }
  if (audio) {
    windowObj.Audio = MockAudio;
  }

  function mockFetch(url, opts = {}) {
    fetchCalls.push({ url, opts });
    if (url.includes('pronunciations.json')) {
      return failDictionary
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(dictionary) });
    }
    if (url.includes('audio/index.json')) {
      if (failAudioIndex) return Promise.resolve({ ok: false, status: 500 });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(mockAudioIndex) });
    }
    const shardMatch = url.match(/audio\/([a-z_])\.bin/);
    if (shardMatch) {
      if (failShard) return Promise.resolve({ ok: false, status: 500 });
      const raw = shardMap[shardMatch[1]] || makeDummyAudioBytes(120, 0x01);
      if (rangeMode === '206' && opts.headers && opts.headers.Range) {
        const m = opts.headers.Range.match(/bytes=(\d+)-(\d+)/);
        const start = Number(m[1]), end = Number(m[2]) + 1;
        const sliced = raw.slice(start, end).buffer;
        return Promise.resolve({ ok: true, status: 206, arrayBuffer: () => Promise.resolve(sliced) });
      }
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(raw.slice().buffer) });
    }
    return Promise.reject(new Error('Unexpected fetch: ' + url));
  }

  const fastTimers = youdaoHang
    ? {
        setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)),
        clearTimeout
      }
    : { setTimeout, clearTimeout };

  const context = {
    window: windowObj,
    document,
    URL: MockURL,
    Blob: MockBlob,
    MutationObserver: Observer,
    setTimeout: fastTimers.setTimeout,
    clearTimeout: fastTimers.clearTimeout,
    SpeechSynthesisUtterance: function (text) { this.text = text; },
    fetch: mockFetch
  };
  vm.runInNewContext(script, context);
  return { document, body, first, fallback, row, card, flashFront, quiz, spoken, audioPlays, fetchCalls, createdBlobs, shardMap };
}

const settled = () => new Promise(resolve => setTimeout(resolve, 25));

(async () => {
  // 1. Dictionary & baseline IPA / DOM / Flashcard / Quiz assertions
  assert.equal(Object.keys(dictionary).length, 6056);
  assert.match(dictionary.read, /rɛd/);
  assert.match(dictionary.read, /rid/);

  const h = harness();
  await settled();
  assert.equal(h.first.ipa.textContent, '美 /bɪˈsaɪdz/ · /ˌbiˈsaɪdz/');
  assert.equal(h.fallback.ipa.textContent, '原 /test/');

  const firstButton = h.first.head.querySelector('.pronunciation-speak');
  assert.ok(firstButton);
  assert.equal(firstButton.disabled, false);
  firstButton.dispatch('click');
  await settled();
  assert.equal(h.audioPlays[0].src, 'https://dict.youdao.com/dictvoice?audio=besides&type=2');
  assert.equal(h.document.getElementById('pronunciation-notice'), null);

  // Flashcard non-flip & keyboard stopPropagation
  assert.match(h.flashFront.ipa.textContent, /美 \/rɛd\/ · \/rid\/.*Day 01/);
  const flashButton = h.flashFront.ipa.parentNode.querySelector('.pronunciation-speak');
  let flips = 0; h.card.addEventListener('click', () => flips++);
  flashButton.dispatch('click');
  await settled();
  assert.equal(flips, 0, 'playing audio must not flip the card');
  assert.equal(h.audioPlays.at(-1).src, 'https://dict.youdao.com/dictvoice?audio=read&type=2');
  assert.equal(flashButton.dispatch('keydown', { key: ' ' }).stopped, true);
  assert.equal(flashButton.dispatch('keydown', { key: 'Enter' }).stopped, true);

  // Dynamic flashcard update & dynamic row addition
  h.flashFront.word.textContent = 'describe';
  h.flashFront.ipa.textContent = 'dɪˈskraɪb　·　Day 02';
  await settled();
  assert.equal(h.flashFront.ipa.textContent, '美 /dɪˈskraɪb/　·　Day 02');
  const added = h.row('record', 'rɪˈkɔrd');
  await settled();
  assert.ok(added.head.querySelector('.pronunciation-speak'));
  assert.match(added.ipa.textContent, /ˈrɛkɚd/);

  // Quiz result hides button
  h.quiz.word.textContent = '2 / 3 正确'; h.quiz.ipa.textContent = '';
  await settled();
  const quizSiblings = h.quiz.ipa.parentNode.childNodes;
  assert.equal(quizSiblings[quizSiblings.indexOf(h.quiz.ipa) + 1].hidden, true);

  // 2. Abbreviation & case overrides for Youdao URL
  for (const [raw, expected] of [['esp.', 'especially'], ['etc.', 'et%20cetera'], ['a.m', 'a.m.'], ['FALSE', 'false']]) {
    const r = h.row(raw, 'ipa');
    await settled();
    r.head.querySelector('.pronunciation-speak').dispatch('click');
    await settled();
    assert.equal(h.audioPlays.at(-1).src, `https://dict.youdao.com/dictvoice?audio=${expected}&type=2`);
  }

  // 3. Offline IPA fallback still allows audio playback
  const offline = harness({ failDictionary: true });
  await settled();
  assert.equal(offline.first.ipa.textContent, '原 /ˌbiˈsaɪdz/');
  offline.first.head.querySelector('.pronunciation-speak').dispatch('click');
  await settled();
  assert.equal(offline.audioPlays[0].src, 'https://dict.youdao.com/dictvoice?audio=besides&type=2');

  // 4. Fallback to Edge TTS (206 Range) + circuit breaker after 2 Youdao failures
  const edge206 = harness({
    rangeMode: '206',
    onPlayAudio: src => src.startsWith('https://dict.youdao.com/') ? 'fail' : 'ok'
  });
  await settled();
  edge206.first.head.querySelector('.pronunciation-speak').dispatch('click');
  await settled();
  assert.equal(edge206.audioPlays[0].src, 'https://dict.youdao.com/dictvoice?audio=besides&type=2');
  assert.match(edge206.audioPlays[1].src, /^blob:mock-/);
  assert.equal(edge206.createdBlobs[0].blob.parts[0].byteLength, 40);
  assert.equal(edge206.document.getElementById('pronunciation-notice'), null);

  // Second Youdao failure trips circuit breaker
  edge206.fallback.head.querySelector('.pronunciation-speak').dispatch('click');
  await settled();
  assert.equal(edge206.audioPlays[2].src, 'https://dict.youdao.com/dictvoice?audio=not-in-the-dictionary&type=2');
  assert.match(edge206.audioPlays[3].src, /^blob:mock-/);

  // Third click skips Youdao completely, unlocks player with silent WAV synchronously, then plays Edge blob
  const thirdRow = edge206.row('polish', 'ˈpɑlɪʃ');
  await settled();
  const countBeforeThird = edge206.audioPlays.length;
  thirdRow.head.querySelector('.pronunciation-speak').dispatch('click');
  await settled();
  const thirdPlays = edge206.audioPlays.slice(countBeforeThird);
  assert.ok(thirdPlays[0].src.startsWith('data:audio/wav'), 'should prime player synchronously when circuit breaker is open');
  assert.ok(thirdPlays.every(p => !p.src.startsWith('https://dict.youdao.com/')), 'circuit breaker should skip Youdao');
  assert.match(thirdPlays.at(-1).src, /^blob:mock-/);
  assert.equal(edge206.createdBlobs.at(-1).blob.parts[0].byteLength, 25);

  // 5. Fallback to Edge TTS with 200 full-shard response + timeout fallback
  const edge200 = harness({ rangeMode: '200', youdaoHang: true });
  await settled();
  edge200.first.head.querySelector('.pronunciation-speak').dispatch('click');
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(edge200.audioPlays[0].src, 'https://dict.youdao.com/dictvoice?audio=besides&type=2');
  assert.match(edge200.audioPlays[1].src, /^blob:mock-/);
  assert.equal(edge200.createdBlobs[0].blob.parts[0].byteLength, 40);

  // 6. Browser without speechSynthesis (missing or undefined property) keeps buttons enabled and plays normally
  for (const speechMode of [false, 'undefined-prop']) {
    const noSpeech = harness({ speech: speechMode, audio: true });
    await settled();
    const noSpeechBtn = noSpeech.first.head.querySelector('.pronunciation-speak');
    assert.ok(noSpeechBtn, `expected speak button when speech=${speechMode}`);
    assert.equal(noSpeechBtn.disabled, false);
    noSpeechBtn.dispatch('click');
    await settled();
    assert.equal(noSpeech.audioPlays[0].src, 'https://dict.youdao.com/dictvoice?audio=besides&type=2');
  }

  // 7. Tertiary Web Speech fallback selects Natural/Google US voice over legacy voice
  const speechFallback = harness({
    failAudioIndex: true,
    onPlayAudio: src => src.startsWith('https://dict.youdao.com/') ? 'fail' : 'ok',
    voices: [
      { lang: 'en-GB', name: 'Google UK English Female' },
      { lang: 'en-US', name: 'Microsoft David Desktop' },
      { lang: 'en-US', name: 'Microsoft Ava Online (Natural) - English (United States)' }
    ]
  });
  await settled();
  speechFallback.first.head.querySelector('.pronunciation-speak').dispatch('click');
  await settled();
  assert.equal(speechFallback.spoken.length, 1);
  assert.equal(speechFallback.spoken[0].text, 'besides');
  assert.match(speechFallback.spoken[0].voice.name, /Natural/);

  // 8. Total failure (no audio, no speech) disables button; network failure shows toast
  const unsupported = harness({ speech: false, audio: false });
  await settled();
  assert.equal(unsupported.first.head.querySelector('.pronunciation-speak').disabled, true);

  const allFail = harness({
    speech: false,
    failAudioIndex: true,
    onPlayAudio: () => 'fail'
  });
  await settled();
  allFail.first.head.querySelector('.pronunciation-speak').dispatch('click');
  await settled();
  const notice = allFail.document.getElementById('pronunciation-notice');
  assert.ok(notice && notice.classList.contains('on'));

  // 9. Non-English rows ('0', '1') do not get speak buttons
  const numZero = h.row('0', '0');
  const numOne = h.row('1', '1');
  await settled();
  assert.equal(numZero.head.querySelector('.pronunciation-speak'), null);
  assert.equal(numOne.head.querySelector('.pronunciation-speak'), null);

  // 10. Real packed assets/audio integrity verification
  const audioDir = path.join(__dirname, '../assets/audio');
  const audioIndex = JSON.parse(fs.readFileSync(path.join(audioDir, 'index.json'), 'utf8'));
  const wordKeys = Object.keys(audioIndex.words);
  assert.equal(wordKeys.length, 6086, `expected 6086 audio entries, got ${wordKeys.length}`);
  assert.ok(audioIndex.words.Polish, 'Polish case-variant entry must exist');
  assert.ok(audioIndex.words.polish, 'polish entry must exist');
  const shardBufs = new Map();
  for (const key of wordKeys) {
    const [offset, length] = audioIndex.words[key];
    const shard = /^[a-z]/i.test(key) ? key[0].toLowerCase() : '_';
    if (!shardBufs.has(shard)) {
      shardBufs.set(shard, fs.readFileSync(path.join(audioDir, `${shard}.bin`)));
    }
    const buf = shardBufs.get(shard);
    assert.ok(length >= 1000, `clip too short for ${key}: ${length}`);
    assert.ok(offset >= 0 && offset + length <= buf.length, `out-of-bounds range for ${key}`);
    const b0 = buf[offset], b1 = buf[offset + 1], b2 = buf[offset + 2];
    const validHeader = (b0 === 0xff && (b1 === 0xf3 || b1 === 0xf2 || b1 === 0xfb || b1 === 0xfa)) ||
      (b0 === 0x49 && b1 === 0x44 && b2 === 0x33);
    assert.ok(validHeader, `invalid MP3 header for ${key}: ${b0.toString(16)} ${b1.toString(16)}`);
  }

  console.log('Pronunciation behavior & audio pack integrity: PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
