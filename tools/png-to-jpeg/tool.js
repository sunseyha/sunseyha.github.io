// PNG -> JPEG tool. Renders straight into any container: mountPngToJpeg(el, baseUrl)
(function () {
  const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.27.2/full/";
  let ready; // shared promise: Python + Pillow + convert.py loaded once per page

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
      return py.globals.get("png_to_jpeg");
    })();
    ready.catch(() => (ready = null)); // allow retry
    return ready;
  }

  window.mountPngToJpeg = function (root, base = "tools/png-to-jpeg/") {
    root.classList.add("tool-png2jpg");
    root.innerHTML = `
      <div class="tool-row">
        <input type="file" accept="image/png" multiple />
        <label>Quality <input type="number" min="10" max="100" value="90" style="width:5em" /></label>
        <button type="button" disabled>Convert</button>
      </div>
      <p class="tool-status">Loading Python…</p>
      <div class="tool-results"></div>`;
    const [fileIn, qualityIn] = root.querySelectorAll("input");
    const go = root.querySelector("button");
    const statusEl = root.querySelector(".tool-status");
    const results = root.querySelector(".tool-results");
    const status = (t) => (statusEl.textContent = t);

    let convert;
    loadPython(base, status)
      .then((fn) => { convert = fn; status("Ready. Choose PNG files."); go.disabled = false; })
      .catch((e) => status("Failed to load Python: " + (e.message || e)));

    go.onclick = async () => {
      const files = [...fileIn.files];
      if (!files.length) return status("Choose at least one PNG.");
      go.disabled = true;
      results.innerHTML = "";
      let errors = 0;
      for (const f of files) {
        status(`Converting ${f.name}…`);
        try {
          const out = convert(new Uint8Array(await f.arrayBuffer()), Number(qualityIn.value));
          const jpg = out.toJs(); out.destroy();
          const url = URL.createObjectURL(new Blob([jpg], { type: "image/jpeg" }));
          const name = f.name.replace(/\.png$/i, "") + ".jpg";
          const card = document.createElement("div");
          card.className = "tool-result";
          const img = new Image(); img.src = url; img.alt = name;
          const info = document.createElement("p");
          info.textContent = `${name} · ${(f.size / 1024).toFixed(0)} KB → ${(jpg.length / 1024).toFixed(0)} KB`;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = "Download " + name;
          btn.onclick = () => {
            const a = document.createElement("a");
            a.href = url; a.download = name;
            document.body.append(a); a.click(); a.remove();
          };
          card.append(img, info, btn);
          results.append(card);
        } catch (e) {
          errors++;
          console.error(e);
          const p = document.createElement("p");
          p.className = "tool-error";
          p.textContent = `Error on ${f.name}: ${e.message || e}`;
          results.append(p);
        }
      }
      status(errors ? `Done with ${errors} error(s).` : "Done.");
      go.disabled = false;
    };
  };
})();
