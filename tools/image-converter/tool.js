// Image converter tool. Renders straight into any container: mountPngToJpeg(el, baseUrl)
(function () {
  const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.27.2/full/";

  // Output list. The first entry is the default; `format` is the Pillow format name.
  const OUTPUTS = [
    { label: "JPG", format: "JPEG", ext: "jpg", mime: "image/jpeg", lossy: true },
    { label: "PNG", format: "PNG", ext: "png", mime: "image/png" },
    { label: "WebP", format: "WEBP", ext: "webp", mime: "image/webp", lossy: true },
    { label: "TIFF", format: "TIFF", ext: "tiff", mime: "image/tiff" },
    { label: "BMP", format: "BMP", ext: "bmp", mime: "image/bmp" },
    { label: "GIF", format: "GIF", ext: "gif", mime: "image/gif" },
    { label: "ICO (icon)", format: "ICO", ext: "ico", mime: "image/x-icon" },
    { label: "TGA", format: "TGA", ext: "tga", mime: "image/x-tga" },
    { label: "PDF", format: "PDF", ext: "pdf", mime: "application/pdf", lossy: true },
  ];

  // Camera RAW must be recognised by extension: many are TIFF inside, so Pillow
  // would "succeed" with only the tiny embedded thumbnail.
  const RAW = new Set((
    "arw srf sr2 arq " + // Sony
    "nef nrw " + // Nikon
    "cr2 cr3 crw " + // Canon
    "raf " + // Fujifilm
    "rw2 raw rwl " + // Panasonic, Leica
    "orf ori " + // Olympus / OM System
    "pef srw x3f dng gpr " + // Pentax, Samsung, Sigma, Adobe/phones, GoPro
    "3fr fff iiq mos mef mrw mdc dcr kdc erf" // Hasselblad, Phase One, Leaf, Mamiya, Minolta, Kodak, Epson
  ).split(" "));

  let ready; // shared promise: Python + Pillow + convert.py loaded once per page
  let heif; // shared promise: HEIC support, loaded on first use

  function loadScript(src) {
    return new Promise((res, rej) => {
      if (window.loadPyodide) return res();
      const s = document.createElement("script");
      s.src = src; s.onload = res; s.onerror = () => rej(new Error("Pyodide script did not load (offline or blocked?)"));
      document.head.append(s);
    });
  }

  function loadPython(base, status) {
    if (!ready) ready = (async () => {
      status("Step 1/3: Downloading Python runtime (~10 MB, first time only)…");
      await loadScript(PYODIDE + "pyodide.js");
      const py = await loadPyodide({ indexURL: PYODIDE });
      status("Step 2/3: Loading Pillow…");
      await py.loadPackage("pillow");
      status("Step 3/3: Loading convert.py…");
      const res = await fetch(base + "convert.py");
      if (!res.ok) throw new Error(`convert.py: HTTP ${res.status}`);
      py.runPython(await res.text());
      return py;
    })();
    ready.catch(() => (ready = null)); // allow retry
    return ready;
  }

  function loadHeif(py) {
    if (!heif) heif = (async () => {
      await py.loadPackage("pillow-heif");
      callPython(py, "enable_heif");
    })();
    heif.catch(() => (heif = null));
    return heif;
  }

  function callPython(py, name, ...args) {
    const fn = py.globals.get(name);
    try {
      const out = fn(...args);
      if (!out) return;
      const [bytes, thumb] = out.toJs();
      out.destroy();
      return { bytes, thumb };
    } finally {
      fn.destroy();
    }
  }

  // Camera RAW -> { bytes, thumb, note? }, using LibRaw in a worker.
  async function convertRaw(py, base, bytes, ext, out, quality) {
    const { default: LibRaw } = await import(new URL(base + "vendor/libraw/index.js", document.baseURI));
    const raw = new LibRaw();
    const crashed = new Promise((_, rej) => { raw.worker.onerror = () => rej(new Error("RAW decoder did not load")); });
    const run = (p) => Promise.race([p, crashed]);
    try {
      // Fujifilm X-Trans at the default quality (3) takes twice as long with no visible gain.
      const userQual = ext === "raf" ? 2 : 3;
      // slice(): the buffer is handed over to the worker.
      await run(raw.open(bytes.slice(), { useCameraWb: true, outputBps: 8, userQual }));
      const meta = (await run(raw.metadata(true)).catch(() => null)) || {};
      const thumb = await run(raw.thumbnailData()).catch(() => null);
      const isJpeg = thumb?.format === "jpeg";
      const hasPreview = isJpeg || (thumb?.format === "bitmap" && thumb.data.length === thumb.width * thumb.height * 3);
      const usePreview = () => (isJpeg
        ? callPython(py, "convert_image", thumb.data, out.format, quality, meta.flip || 0)
        : callPython(py, "convert_pixels", thumb.data, thumb.width, thumb.height, 3, out.format, quality));

      // Develop the sensor data for full detail, matched to the brightness and colour of the camera's
      // own picture (what photo viewers show). That picture itself is too compressed to use directly.
      let failure;
      try {
        const img = await run(raw.imageData());
        if (hasPreview) await py.loadPackage("numpy"); // for the colour matching
        if (img?.data?.length) {
          const size = isJpeg ? [0, 0] : [thumb?.width, thumb?.height];
          const preview = hasPreview ? py.toPy([thumb.data, ...size, meta.flip || 0]) : undefined;
          try {
            return callPython(py, "convert_pixels", img.data, img.width, img.height, img.colors, out.format, quality, preview);
          } finally {
            preview?.destroy();
          }
        }
      } catch (e) { failure = e; }
      if (!hasPreview) throw failure || new Error("This RAW file could not be decoded");
      return { ...usePreview(), note: "This RAW compression is not supported, so the camera's own picture inside the file was used." };
    } finally {
      raw.dispose();
    }
  }

  // Anything Pillow can't read but the browser can (SVG, AVIF, …).
  async function convertWithBrowser(py, file, out, quality) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || 1024;
      canvas.height = img.naturalHeight || 1024;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      return callPython(py, "convert_pixels", new Uint8Array(data.buffer), canvas.width, canvas.height, 4, out.format, quality);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function convertFile(py, base, file, out, quality) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ext = file.name.split(".").pop().toLowerCase();
    if (RAW.has(ext)) return convertRaw(py, base, bytes, ext, out, quality);
    // HEIC/HIF (iPhone, Sony, Canon, Fujifilm…), recognised by content.
    if (/^ftyp(hei|hev|mif1|msf1)/.test(String.fromCharCode(...bytes.subarray(4, 12)))) await loadHeif(py);
    try {
      return callPython(py, "convert_image", bytes, out.format, quality);
    } catch (e) {
      if (!/UnidentifiedImageError/.test(e.message)) throw e;
    }
    try {
      return await convertWithBrowser(py, file, out, quality);
    } catch (e) {
      console.error(e);
      throw new Error("This file is not an image, or its format is not supported.");
    }
  }

  const formatSize = (n) => (n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  // Python errors are full tracebacks; the last line is the useful part.
  const errorText = (e) => String(e.message || e).trim().split("\n").pop();

  function save(url, name) {
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.append(a); a.click(); a.remove();
  }

  const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });

  function crc32(bytes) {
    let crc = -1;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    return ~crc >>> 0;
  }

  // [{ name, blob }] -> ZIP blob. Stored without compression: images are already compressed.
  async function makeZip(files) {
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    // Little-endian record from [byte size, value] pairs.
    const record = (...fields) => {
      const view = new DataView(new ArrayBuffer(fields.reduce((sum, [size]) => sum + size, 0)));
      let at = 0;
      for (const [size, value] of fields) {
        if (size === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true);
        at += size;
      }
      return view.buffer;
    };
    const parts = [], directory = [];
    let offset = 0, directorySize = 0;
    for (const { name, blob } of files) {
      const nameBytes = new TextEncoder().encode(name);
      const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
      // version, flags (UTF-8 names), method (store), time, date, crc, sizes, name length, extra length
      const shared = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc], [4, blob.size], [4, blob.size], [2, nameBytes.length], [2, 0]];
      parts.push(record([4, 0x04034b50], ...shared), nameBytes, blob);
      directory.push(record([4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), nameBytes);
      offset += 30 + nameBytes.length + blob.size;
      directorySize += 46 + nameBytes.length;
    }
    const end = record([4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, directorySize], [4, offset], [2, 0]);
    return new Blob([...parts, ...directory, end], { type: "application/zip" });
  }

  // Groups of at most 2 GB, because a plain ZIP file can't go past 4 GB. Repeated names get a number.
  function zipGroups(results) {
    const groups = [];
    const used = new Set();
    let size = Infinity;
    for (const { name, blob } of results) {
      const dot = name.lastIndexOf(".");
      let unique = name;
      for (let n = 2; used.has(unique.toLowerCase()); n++) unique = `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
      used.add(unique.toLowerCase());
      if (size + blob.size > 2 * 1024 ** 3) { groups.push([]); size = 0; }
      groups.at(-1).push({ name: unique, blob });
      size += blob.size;
    }
    return groups;
  }

  function element(tag, className, text = "") {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    return el;
  }

  window.mountPngToJpeg = function (root, base = "tools/png-to-jpeg/") {
    root.classList.add("tool-png2jpg");
    root.innerHTML = `
      <div class="tool-row">
        <input type="file" multiple hidden />
        <button type="button" data-do="add">Add files</button>
        <label>Convert to <select>${OUTPUTS.map((o, i) => `<option value="${i}">${o.label}</option>`).join("")}</select></label>
        <label>Quality <input type="number" min="10" max="100" value="100" style="width:5em" /></label>
        <button type="button" data-do="convert" disabled>Convert</button>
        <button type="button" data-do="download" disabled>Download all</button>
        <button type="button" data-do="clear" disabled>Clear list</button>
      </div>
      <p class="tool-status" role="status">Loading Python…</p>
      <ul class="tool-list"></ul>`;
    const [fileIn, qualityIn] = root.querySelectorAll("input");
    const formatIn = root.querySelector("select");
    const [add, go, downloadAll, clear] = root.querySelectorAll("button");
    const statusEl = root.querySelector(".tool-status");
    const list = root.querySelector(".tool-list");
    const status = (t) => (statusEl.textContent = t);

    let items = []; // one per file: { file, row, name, thumb, info, action, done, urls, result }
    let py;
    let busy = false;

    formatIn.value = "0"; // browsers may restore an old choice on reload
    formatIn.onchange = () => (qualityIn.parentElement.hidden = !OUTPUTS[formatIn.value].lossy);

    function refresh() {
      for (const el of [add, formatIn, qualityIn]) el.disabled = busy;
      go.disabled = busy || !py || !items.length;
      downloadAll.disabled = busy || !items.some((item) => item.result);
      clear.disabled = busy || !items.length;
    }

    // Forget an earlier result so its memory can be freed.
    function reset(item, text) {
      item.urls.forEach((u) => URL.revokeObjectURL(u));
      item.urls = [];
      item.result = null;
      item.done = "";
      item.thumb.replaceChildren();
      item.action.replaceChildren();
      item.info.className = "tool-info";
      item.info.textContent = text;
    }

    function addFiles(files) {
      for (const file of files) {
        const item = { file, urls: [], row: element("li", "tool-item"), thumb: element("div", "tool-thumb"), info: element("div", "tool-info"), action: element("div", "tool-action") };
        const text = element("div", "tool-text");
        item.name = element("div", "tool-name", file.name);
        text.append(item.name, item.info);
        item.row.append(item.thumb, text, item.action);
        reset(item, `${formatSize(file.size)} · waiting`);
        list.append(item.row);
        items.push(item);
      }
      if (py && items.length) status(`${items.length} file(s) in the list.`);
      refresh();
    }

    add.onclick = () => fileIn.click();
    fileIn.onchange = () => {
      addFiles(fileIn.files);
      fileIn.value = ""; // so the same file can be added again
    };
    root.ondragover = (e) => e.preventDefault();
    root.ondrop = (e) => {
      e.preventDefault();
      if (!busy) addFiles(e.dataTransfer.files);
    };
    clear.onclick = () => {
      items.forEach((item) => reset(item, ""));
      items = [];
      list.replaceChildren();
      status("Ready. Add images or camera RAW files.");
      refresh();
    };

    function showResult(item, out, { bytes, thumb, note }) {
      const blob = new Blob([bytes], { type: out.mime });
      const url = URL.createObjectURL(blob);
      const thumbUrl = URL.createObjectURL(new Blob([thumb], { type: "image/png" }));
      item.urls = [url, thumbUrl];
      const name = item.file.name.replace(/\.[^.]+$/, "") + "." + out.ext;
      item.result = { name, blob };
      const img = new Image();
      img.src = thumbUrl; img.alt = "";
      item.thumb.replaceChildren(img);
      item.name.textContent = name;
      item.info.textContent = `${formatSize(item.file.size)} → ${formatSize(bytes.length)}`;
      if (note) item.info.append(document.createElement("br"), note);
      const btn = element("button", "", "Download");
      btn.type = "button";
      btn.setAttribute("aria-label", "Download " + name);
      btn.onclick = () => save(url, name);
      item.action.replaceChildren(btn);
    }

    go.onclick = async () => {
      const out = OUTPUTS[formatIn.value];
      const quality = Math.min(100, Math.max(10, Math.round(Number(qualityIn.value)) || 90));
      // Files already converted with these settings are kept; only the rest are converted.
      const settings = out.lossy ? `${out.ext} ${quality}` : out.ext;
      const todo = items.filter((item) => item.done !== settings);
      if (!todo.length) return status("Everything in the list is already converted.");
      busy = true;
      refresh();
      for (const item of todo) {
        item.name.textContent = item.file.name;
        reset(item, `${formatSize(item.file.size)} · waiting`);
      }
      let errors = 0;
      for (const [i, item] of todo.entries()) {
        status(`Converting ${i + 1} of ${todo.length}…`);
        item.info.textContent = `${formatSize(item.file.size)} · converting…`;
        await new Promise((r) => setTimeout(r, 30)); // let the page repaint before Python blocks it
        try {
          showResult(item, out, await convertFile(py, base, item.file, out, quality));
          item.done = settings;
        } catch (e) {
          errors++;
          console.error(e);
          item.info.className = "tool-info tool-error";
          item.info.textContent = errorText(e);
        }
      }
      busy = false;
      refresh();
      status(`Done: ${todo.length - errors} converted${errors ? `, ${errors} failed` : ""}.`);
    };

    // All results in one ZIP: browsers block or ask about many separate downloads.
    downloadAll.onclick = async () => {
      const results = items.filter((item) => item.result).map((item) => item.result);
      busy = true;
      refresh();
      try {
        const groups = zipGroups(results);
        for (const [i, group] of groups.entries()) {
          status(`Preparing ZIP${groups.length > 1 ? ` ${i + 1} of ${groups.length}` : ""}…`);
          const url = URL.createObjectURL(await makeZip(group));
          save(url, groups.length > 1 ? `converted-${i + 1}.zip` : "converted.zip");
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        }
        status(`Downloaded ${results.length} file(s) as ZIP.`);
      } catch (e) {
        console.error(e);
        status("Could not create the ZIP: " + errorText(e));
      }
      busy = false;
      refresh();
    };

    loadPython(base, status)
      .then((p) => { py = p; status("Ready. Add images or camera RAW files."); refresh(); })
      .catch((e) => status("Failed to load Python: " + (e.message || e)));
  };
})();
