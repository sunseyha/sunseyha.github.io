// Khmer dictionary. Renders straight into any container: mountDictionary(el, baseUrl)
// The word list loads when the page opens; definitions load only when a word is clicked.
(function () {
  const CHUNK = 250; // entries per data file, keep in step with build.py
  const LIMIT = 50; // most words shown at once

  const TEXT = {
    en: {
      label: "Search a Khmer word", button: "Search", placeholder: "Type a Khmer word…", loading: "Loading…",
      ready: (n) => `${n} words. Type to search.`, found: (n) => `${n} found`, first: `showing the first ${LIMIT}`,
      none: "No word found.", example: "Example: ", failed: "Could not load the dictionary. Click to try again.",
    },
    km: {
      label: "ស្វែងរកពាក្យខ្មែរ", button: "ស្វែងរក", placeholder: "វាយពាក្យខ្មែរ…", loading: "កំពុងផ្ទុក…",
      ready: (n) => `មាន ${n} ពាក្យ។ សូមវាយដើម្បីស្វែងរក។`, found: (n) => `រកឃើញ ${n}`, first: `បង្ហាញ ${LIMIT} ដំបូង`,
      none: "រកមិនឃើញពាក្យទេ។", example: "ឧទាហរណ៍៖ ", failed: "មិនអាចផ្ទុកវចនានុក្រមបានទេ។ ចុចដើម្បីព្យាយាមម្ដងទៀត។",
    },
    zh: {
      label: "搜索高棉语单词", button: "搜索", placeholder: "输入高棉语单词…", loading: "加载中…",
      ready: (n) => `共 ${n} 个单词，输入即可搜索。`, found: (n) => `找到 ${n} 个`, first: `显示前 ${LIMIT} 个`,
      none: "未找到单词。", example: "例：", failed: "无法加载词典，点击重试。",
    },
  };

  const files = new Map(); // url -> promise, so each file is downloaded once
  let lastQuery = ""; // kept when the site language changes

  function load(url) {
    if (!files.has(url)) {
      const file = fetch(url).then((res) => {
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        return res.json();
      });
      file.catch(() => files.delete(url)); // allow retry
      files.set(url, file);
    }
    return files.get(url);
  }

  // Invisible word breaks and spacing must not affect matching.
  const normalize = (word) => word.normalize("NFC").replace(/[​-‍ \s]/g, "").toLowerCase();

  let entries; // [{ word, key, ids }], one per distinct word
  async function loadEntries(base) {
    const words = await load(base + "data/words.json");
    if (!entries) {
      const byKey = new Map();
      words.forEach((word, id) => {
        const key = normalize(word);
        if (byKey.has(key)) byKey.get(key).ids.push(id);
        else byKey.set(key, { word, key, ids: [id] });
      });
      entries = [...byKey.values()];
    }
    return entries;
  }

  // Exact match, then words that start with the query, then words that contain it.
  function search(query) {
    const exact = [], starts = [], contains = [];
    for (const entry of entries) {
      const at = entry.key.indexOf(query);
      if (at < 0) continue;
      (entry.key === query ? exact : at === 0 ? starts : contains).push(entry);
    }
    return [...exact, ...starts, ...contains];
  }

  function element(tag, className, text = "") {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    return el;
  }

  window.mountDictionary = function (root, base) {
    const text = TEXT[document.documentElement.lang] || TEXT.en;
    const input = element("input", "dict-search");
    input.type = "search";
    input.placeholder = text.placeholder;
    input.autocomplete = "off";
    input.value = lastQuery;
    const label = element("label", "dict-label", text.label);
    label.htmlFor = input.id = "dict-search";
    const submit = element("button", "", text.button);
    submit.type = "submit";
    const form = element("form", "dict-form");
    form.append(label, input, submit);
    const status = element("p", "tool-status", text.loading);
    status.setAttribute("role", "status");
    const list = element("ul", "tool-list");
    root.replaceChildren(form, status, list);

    async function showDefinitions(entry, box) {
      box.textContent = text.loading;
      try {
        const found = await Promise.all(entry.ids.map(async (id) =>
          (await load(`${base}data/${Math.floor(id / CHUNK)}.json`))[id % CHUNK]));
        box.replaceChildren(...found.map(([pos, definition, example]) => {
          const item = element("div", "dict-definition");
          if (pos) item.append(element("span", "dict-pos", pos), " ");
          item.append(definition);
          if (example) item.append(element("div", "tool-info", text.example + example));
          return item;
        }));
        return true;
      } catch (e) {
        console.error(e);
        box.textContent = text.failed;
      }
    }

    function row(entry) {
      const li = element("li", "dict-item");
      const button = element("button", "dict-word", entry.word);
      const box = element("div", "dict-box");
      let loaded = false;
      button.type = "button";
      button.setAttribute("aria-expanded", "false");
      box.lang = "km";
      box.hidden = true;
      button.onclick = async () => {
        // After a failed download, a click tries again instead of closing.
        box.hidden = loaded && !box.hidden;
        button.setAttribute("aria-expanded", String(!box.hidden));
        if (!loaded) loaded = Boolean(await showDefinitions(entry, box));
      };
      li.append(button, box);
      return li;
    }

    function update() {
      lastQuery = input.value;
      if (!entries) return;
      const query = normalize(input.value);
      const found = query ? search(query) : entries; // nothing typed: browse from the start
      list.replaceChildren(...found.slice(0, LIMIT).map(row));
      if (!query) status.textContent = text.ready(entries.length.toLocaleString("en"));
      else if (!found.length) status.textContent = text.none;
      else status.textContent = text.found(found.length.toLocaleString("en")) + (found.length > LIMIT ? ` · ${text.first}` : "");
    }

    function start() {
      status.onclick = null;
      status.textContent = text.loading;
      loadEntries(base).then(update).catch((e) => {
        console.error(e);
        status.textContent = text.failed;
        status.onclick = start;
      });
    }

    input.oninput = update;
    // Enter or the button also opens the best match.
    form.onsubmit = (e) => {
      e.preventDefault();
      update();
      if (normalize(input.value)) list.querySelector(".dict-word")?.click();
    };
    start();
  };
})();
