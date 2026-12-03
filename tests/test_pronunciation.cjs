/* Run with node tests/test_pronunciation.cjs. Browser APIs are simulated locally. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../assets/pronunciation.js'), 'utf8');
const dictionary = JSON.parse(fs.readFileSync(path.join(__dirname, '../assets/pronunciations.json'), 'utf8'));

function harness({ failDictionary = false, speech = true } = {}) {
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
  const synth = {
    cancel() {}, getVoices: () => [{ lang: 'en-US', name: 'English US' }],
    speak: utterance => spoken.push(utterance)
  };
  const window = speech ? { speechSynthesis: synth, SpeechSynthesisUtterance: function(){} } : {};
  const context = { window, document, URL, MutationObserver: Observer, setTimeout, clearTimeout,
    SpeechSynthesisUtterance: function(text) { this.text = text; },
    fetch: () => failDictionary ? Promise.reject(new Error('offline')) : Promise.resolve({ ok: true, json: () => Promise.resolve(dictionary) }) };
  vm.runInNewContext(script, context);
  return { document, body, first, fallback, row, card, flashFront, quiz, spoken };
}

const settled = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  assert.equal(Object.keys(dictionary).length, 6056);
  assert.match(dictionary.read, /rɛd/);
  assert.match(dictionary.read, /rid/);
  const h = harness();
  await settled();
  assert.equal(h.first.ipa.textContent, '美 /bɪˈsaɪdz/ · /ˌbiˈsaɪdz/');
  assert.equal(h.fallback.ipa.textContent, '原 /test/');
  const firstButton = h.first.head.querySelector('.pronunciation-speak');
  assert.ok(firstButton);
  firstButton.dispatch('click');
  assert.equal(h.spoken[0].text, 'besides');
  assert.equal(h.spoken[0].lang, 'en-US');
  assert.equal(h.spoken[0].voice.lang, 'en-US');
  assert.match(h.flashFront.ipa.textContent, /美 \/rɛd\/ · \/rid\/.*Day 01/);
  const flashButton = h.flashFront.ipa.parentNode.querySelector('.pronunciation-speak');
  let flips = 0; h.card.addEventListener('click', () => flips++);
  flashButton.dispatch('click');
  assert.equal(flips, 0, 'playing audio must not flip the card');
  assert.equal(h.spoken.at(-1).text, 'read');
  assert.equal(flashButton.dispatch('keydown', {key: ' '}).stopped, true);
  h.flashFront.word.textContent = 'describe';
  h.flashFront.ipa.textContent = 'dɪˈskraɪb　·　Day 02';
  await settled();
  assert.equal(h.flashFront.ipa.textContent, '美 /dɪˈskraɪb/　·　Day 02');
  const added = h.row('record', 'rɪˈkɔrd');
  await settled();
  assert.ok(added.head.querySelector('.pronunciation-speak'));
  assert.match(added.ipa.textContent, /ˈrɛkɚd/);
  h.quiz.word.textContent = '2 / 3 正确'; h.quiz.ipa.textContent = '';
  await settled();
  const quizSiblings = h.quiz.ipa.parentNode.childNodes;
  assert.equal(quizSiblings[quizSiblings.indexOf(h.quiz.ipa) + 1].hidden, true);
  const offline = harness({ failDictionary: true });
  await settled();
  assert.equal(offline.first.ipa.textContent, '原 /ˌbiˈsaɪdz/');
  offline.first.head.querySelector('.pronunciation-speak').dispatch('click');
  assert.equal(offline.spoken[0].text, 'besides');
  const unsupported = harness({ speech: false });
  await settled();
  assert.equal(unsupported.first.head.querySelector('.pronunciation-speak').disabled, true);
  console.log('Pronunciation behavior: PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
