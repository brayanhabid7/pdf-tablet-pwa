(() => {
  'use strict';

  const pdfjsLib = window.pdfjsLib;
  const PDFLib = window.PDFLib;

  if (pdfjsLib && pdfjsLib.GlobalWorkerOptions) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
  }

  const sources = new Map();
  let nextSourceSeq = 1;
  let activeRenderTask = null;
  let activePdfPage = null;

  function makeId(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  async function loadPdfFile(file) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    // Pasamos una copia al worker de pdf.js para no invalidar el Uint8Array que usará pdf-lib.
    const loadingTask = pdfjsLib.getDocument({
      data: bytes.slice(),
      disableAutoFetch: true,
      disableStream: true
    });
    const pdfjsDoc = await loadingTask.promise;
    const id = `src_${nextSourceSeq++}`;
    const info = {
      id,
      name: file.name || `documento-${nextSourceSeq}.pdf`,
      bytes,
      pdfjsDoc,
      pageCount: pdfjsDoc.numPages
    };
    sources.set(id, info);
    return info;
  }

  function getSource(sourceId) {
    return sources.get(sourceId) || null;
  }

  function releaseUnusedSources(usedSourceIds) {
    for (const [id, src] of sources.entries()) {
      if (!usedSourceIds.has(id)) {
        try {
          src.pdfjsDoc.destroy();
        } catch (_) {
          // Ignorar errores de limpieza
        }
        sources.delete(id);
      }
    }
  }

  function clearAllSources() {
    for (const src of sources.values()) {
      try {
        src.pdfjsDoc.destroy();
      } catch (_) {
        // Ignorar
      }
    }
    sources.clear();
  }

  /**
   * Renderiza una miniatura muy ligera en un <canvas> efímero fuera del DOM
   * y destruye el bitmap inmediatamente tras generar un Blob JPEG pequeño.
   */
  async function renderThumbnailBlobUrl(sourceId, pageIndex, targetWidth = 140) {
    const src = sources.get(sourceId);
    if (!src) return null;

    const page = await src.pdfjsDoc.getPage(pageIndex + 1);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = Math.min(0.6, targetWidth / Math.max(1, baseVp.width));
    const vp = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d', { alpha: false });

    try {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      const blob = await new Promise((resolve) => {
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.55);
      });
      return blob ? URL.createObjectURL(blob) : null;
    } finally {
      try {
        page.cleanup();
      } catch (_) {}
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  /**
   * Destruye estrictamente el <canvas> activo y libera memoria de la página previa.
   */
  function destroyActiveCanvas(stageEl) {
    if (activeRenderTask) {
      try {
        activeRenderTask.cancel();
      } catch (_) {}
      activeRenderTask = null;
    }
    if (activePdfPage) {
      try {
        activePdfPage.cleanup();
      } catch (_) {}
      activePdfPage = null;
    }
    if (stageEl) {
      const oldCanvases = stageEl.querySelectorAll('canvas');
      for (const c of oldCanvases) {
        c.width = 0;
        c.height = 0;
        c.remove();
      }
    }
  }

  const FONT_CSS_MAP = {
    times: "'Times New Roman', Times, serif",
    courier: "'Courier New', Courier, monospace",
    helvetica: 'Helvetica, Arial, sans-serif'
  };

  function detectPdfFontInfo(fontName, fontFamily, realFontName, fontObj) {
    const desc = `${fontName || ''} ${fontFamily || ''} ${realFontName || ''}`.toLowerCase();
    let family = 'helvetica';
    if (/(times|serif|georgia|garamond)/.test(desc)) {
      family = 'times';
    } else if (/(courier|mono)/.test(desc)) {
      family = 'courier';
    }
    const isBold = Boolean((fontObj && fontObj.bold) || /(bold|black|\bbd\b)/.test(desc));
    const isItalic = Boolean((fontObj && fontObj.italic) || /(italic|oblique|\bit\b)/.test(desc));
    return { family, isBold, isItalic };
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function mergeAdjacentSegments(segments) {
    const out = [];
    for (const seg of segments || []) {
      if (!seg || !seg.text) continue;
      const bold = Boolean(seg.bold);
      const italic = Boolean(seg.italic);
      const prev = out[out.length - 1];
      if (prev && prev.text !== '\n' && seg.text !== '\n' && prev.bold === bold && prev.italic === italic) {
        prev.text += seg.text;
      } else {
        out.push({ text: seg.text, bold, italic });
      }
    }
    return out;
  }

  function segmentsToHtml(segments) {
    const merged = mergeAdjacentSegments(segments);
    let html = '';
    for (const seg of merged) {
      if (seg.text === '\n') {
        html += '<br>';
        continue;
      }
      const parts = seg.text.split('\n');
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) html += '<br>';
        if (!parts[i]) continue;
        let chunk = escapeHtml(parts[i]);
        if (seg.italic) chunk = `<em>${chunk}</em>`;
        if (seg.bold) chunk = `<strong>${chunk}</strong>`;
        html += chunk;
      }
    }
    return html;
  }

  function segmentsToPlainText(segments) {
    return (segments || []).map((s) => s.text || '').join('');
  }

  function parseHtmlToSegments(html, baseBold = false, baseItalic = false) {
    const container = document.createElement('div');
    container.innerHTML = html || '';
    const rawSegs = [];

    function walk(node, bold, italic) {
      if (node.nodeType === 3) {
        const txt = (node.nodeValue || '').replace(/\u00a0/g, ' ');
        if (txt) rawSegs.push({ text: txt, bold, italic });
        return;
      }
      if (node.nodeType !== 1) return;

      const tag = node.tagName.toUpperCase();
      if (tag === 'BR') {
        rawSegs.push({ text: '\n', bold: false, italic: false });
        return;
      }

      let nextBold = bold;
      let nextItalic = italic;
      if (tag === 'STRONG' || tag === 'B') nextBold = true;
      if (tag === 'EM' || tag === 'I') nextItalic = true;
      if (node.style) {
        const fw = (node.style.fontWeight || '').toLowerCase();
        if (fw === 'bold' || fw === 'bolder' || parseInt(fw, 10) >= 600) nextBold = true;
        else if (fw === 'normal' || (fw && parseInt(fw, 10) < 600)) nextBold = false;

        const fs = (node.style.fontStyle || '').toLowerCase();
        if (fs === 'italic' || fs === 'oblique') nextItalic = true;
        else if (fs === 'normal') nextItalic = false;
      }

      const isBlock = tag === 'DIV' || tag === 'P' || tag === 'LI';
      if (isBlock && rawSegs.length > 0 && rawSegs[rawSegs.length - 1].text !== '\n') {
        rawSegs.push({ text: '\n', bold: false, italic: false });
      }
      for (const child of node.childNodes) {
        walk(child, nextBold, nextItalic);
      }
    }

    walk(container, Boolean(baseBold), Boolean(baseItalic));
    return mergeAdjacentSegments(rawSegs);
  }

  function sanitizeRichHtml(html, baseBold = false, baseItalic = false) {
    return segmentsToHtml(parseHtmlToSegments(html, baseBold, baseItalic));
  }

  function stripHtmlFormatTag(html, mode) {
    const segs = parseHtmlToSegments(html, false, false).map((s) => ({
      text: s.text,
      bold: mode === 'bold' ? false : s.bold,
      italic: mode === 'italic' ? false : s.italic
    }));
    return segmentsToHtml(segs);
  }

  /**
   * Extrae líneas de texto normalizadas (0..1) solo para la página activa usando getTextContent().
   */
  async function extractNormalizedTextLines(page, baseVp, textContentArg) {
    const textContent = textContentArg || (await page.getTextContent());
    const styles = textContent.styles || {};
    const vw = Math.max(1, baseVp.width);
    const vh = Math.max(1, baseVp.height);

    const runs = [];
    for (const item of textContent.items || []) {
      if (!item || typeof item.str !== 'string' || !item.str.length) continue;
      const tx = pdfjsLib.Util.transform(baseVp.transform, item.transform);
      const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 12;
      const runWidth = Math.max(2, item.width || Math.hypot(tx[0], tx[1]) * item.str.length * 0.5);
      const x = tx[4];
      const topY = tx[5] - fontHeight * 0.9;
      const boxH = fontHeight * 1.18;

      const styleInfo = item.fontName && styles[item.fontName];
      let fontObj = null;
      let realFontName = '';
      try {
        if (item.fontName && page.commonObjs && page.commonObjs.has(item.fontName)) {
          fontObj = page.commonObjs.get(item.fontName);
          realFontName = (fontObj && fontObj.name) || '';
        }
      } catch (_) {}

      const detected = detectPdfFontInfo(
        item.fontName,
        styleInfo && styleInfo.fontFamily,
        realFontName,
        fontObj
      );

      runs.push({
        str: item.str,
        x,
        y: topY,
        w: runWidth,
        h: boxH,
        baselineY: tx[5],
        fontSizePt: fontHeight,
        fontFamily: detected.family,
        isBold: detected.isBold,
        isItalic: detected.isItalic
      });
    }

    // Ordenar de arriba a abajo y de izquierda a derecha para agrupar fragmentos de la misma línea
    runs.sort((a, b) => {
      if (Math.abs(a.baselineY - b.baselineY) > Math.min(a.fontSizePt, b.fontSizePt) * 0.45) {
        return a.baselineY - b.baselineY;
      }
      return a.x - b.x;
    });

    const lines = [];
    for (const run of runs) {
      const prev = lines[lines.length - 1];
      const sameLine =
        prev &&
        Math.abs(run.baselineY - prev.baselineY) <= Math.max(prev.fontSizePt, run.fontSizePt) * 0.45 &&
        run.x - (prev.x + prev.w) <= Math.max(prev.fontSizePt, run.fontSizePt) * 1.15 &&
        run.x >= prev.x - prev.fontSizePt * 0.5;

      if (sameLine) {
        const gap = run.x - (prev.x + prev.w);
        const spacer = gap > prev.fontSizePt * 0.18 && !prev.text.endsWith(' ') && !run.str.startsWith(' ') ? ' ' : '';
        if (spacer) {
          prev.segments.push({ text: spacer, bold: prev.segments[prev.segments.length - 1].bold, italic: prev.segments[prev.segments.length - 1].italic });
        }
        prev.segments.push({ text: run.str, bold: run.isBold, italic: run.isItalic });
        prev.text += spacer + run.str;
        const right = Math.max(prev.x + prev.w, run.x + run.w);
        const top = Math.min(prev.y, run.y);
        const bottom = Math.max(prev.y + prev.h, run.y + run.h);
        prev.x = Math.min(prev.x, run.x);
        prev.y = top;
        prev.w = right - prev.x;
        prev.h = bottom - top;
        prev.fontSizePt = Math.max(prev.fontSizePt, run.fontSizePt);
      } else {
        lines.push({
          text: run.str,
          segments: [{ text: run.str, bold: run.isBold, italic: run.isItalic }],
          x: run.x,
          y: run.y,
          w: run.w,
          h: run.h,
          baselineY: run.baselineY,
          fontSizePt: run.fontSizePt,
          fontFamily: run.fontFamily
        });
      }
    }

    // Agrupar líneas consecutivas cercanas en bloques de párrafo unificados
    const blocks = [];
    for (const ln of lines) {
      let targetBlock = null;
      for (let i = blocks.length - 1; i >= 0; i--) {
        const blk = blocks[i];
        const lastLn = blk.lines[blk.lines.length - 1];
        const refSize = Math.max(lastLn.fontSizePt, ln.fontSizePt);
        const dy = ln.baselineY - lastLn.baselineY;

        if (dy >= refSize * 1.6) {
          if (i === blocks.length - 1) break;
          continue;
        }
        if (dy < refSize * 0.45) continue;

        const similarSize = Math.abs(ln.fontSizePt - lastLn.fontSizePt) <= refSize * 0.25;
        if (!similarSize) continue;

        const leftAligned = Math.abs(ln.x - blk.anchorX) <= refSize * 3.0;
        const blkCenter = (blk.minX + blk.maxX) * 0.5;
        const lnCenter = ln.x + ln.w * 0.5;
        const centerAligned = Math.abs(lnCenter - blkCenter) <= refSize * 2.5;
        const horizOverlap = ln.x < blk.maxX + refSize && ln.x + ln.w > blk.minX - refSize;

        if ((leftAligned || centerAligned) && horizOverlap) {
          targetBlock = blk;
          break;
        }
      }

      if (targetBlock) {
        targetBlock.lines.push(ln);
        targetBlock.minX = Math.min(targetBlock.minX, ln.x);
        targetBlock.minY = Math.min(targetBlock.minY, ln.y);
        targetBlock.maxX = Math.max(targetBlock.maxX, ln.x + ln.w);
        targetBlock.maxY = Math.max(targetBlock.maxY, ln.y + ln.h);
      } else {
        blocks.push({
          lines: [ln],
          anchorX: ln.x,
          minX: ln.x,
          minY: ln.y,
          maxX: ln.x + ln.w,
          maxY: ln.y + ln.h
        });
      }
    }

    return blocks.map((blk) => {
      const first = blk.lines[0];
      const blockW = Math.max(10, blk.maxX - blk.minX);
      let combinedSegs = [...first.segments];
      let dySum = 0;
      let dyCount = 0;

      for (let i = 1; i < blk.lines.length; i++) {
        const prevLn = blk.lines[i - 1];
        const curLn = blk.lines[i];
        const dy = curLn.baselineY - prevLn.baselineY;
        if (dy > 0) {
          dySum += dy;
          dyCount++;
        }
        const useSpace = prevLn.w >= blockW * 0.72;
        const prevPlain = segmentsToPlainText(combinedSegs);
        if (useSpace && prevPlain.endsWith('-') && !prevPlain.endsWith(' -')) {
          const lastSeg = combinedSegs[combinedSegs.length - 1];
          if (lastSeg && lastSeg.text.endsWith('-')) {
            lastSeg.text = lastSeg.text.slice(0, -1);
          }
        } else {
          combinedSegs.push({ text: useSpace ? ' ' : '\n', bold: false, italic: false });
        }
        combinedSegs = combinedSegs.concat(curLn.segments);
      }

      const mergedSegs = mergeAdjacentSegments(combinedSegs);
      const nonSpaceSegs = mergedSegs.filter((s) => s.text.trim());
      const allBold = nonSpaceSegs.length > 0 && nonSpaceSegs.every((s) => s.bold);
      const allItalic = nonSpaceSegs.length > 0 && nonSpaceSegs.every((s) => s.italic);

      // Si todo el bloque es uniforme, el estilo global lo cubre; si es mixto, se conserva en html
      const html = segmentsToHtml(
        mergedSegs.map((s) => ({
          text: s.text,
          bold: allBold ? false : s.bold,
          italic: allItalic ? false : s.italic
        }))
      );

      const avgRatio = dyCount > 0 ? dySum / dyCount / Math.max(1, first.fontSizePt) : 1.22;
      const lineHeightRatio = Math.max(1.1, Math.min(1.55, Number(avgRatio.toFixed(2))));

      return {
        text: segmentsToPlainText(mergedSegs).trim(),
        html,
        nx: Math.max(0, (blk.minX - 2) / vw),
        ny: Math.max(0, (blk.minY - 1.5) / vh),
        nw: Math.min(1, (blk.maxX - blk.minX + 4) / vw),
        nh: Math.min(1, (blk.maxY - blk.minY + 3) / vh),
        fontSizePt: first.fontSizePt,
        fontFamily: first.fontFamily,
        isBold: allBold,
        isItalic: allItalic,
        lineHeightRatio
      };
    }).filter((b) => b.text.length > 0);
  }

  /**
   * Renderiza únicamente la página activa en un único <canvas> nuevo,
   * limitando los píxeles totales para proteger tablets con 4 GB de RAM.
   */
  async function renderActivePageToStage({
    sourceId,
    pageIndex,
    stageEl,
    availableWidth,
    zoomMode,
    zoomScale
  }) {
    destroyActiveCanvas(stageEl);

    const src = sources.get(sourceId);
    if (!src) throw new Error('Archivo PDF de origen no disponible.');

    const page = await src.pdfjsDoc.getPage(pageIndex + 1);
    activePdfPage = page;

    const baseVp = page.getViewport({ scale: 1 });
    let scale = zoomScale;
    if (zoomMode === 'fit') {
      const fitW = Math.max(220, availableWidth - 32);
      scale = Math.max(0.35, Math.min(2.2, fitW / Math.max(1, baseVp.width)));
    } else {
      scale = Math.max(0.35, Math.min(2.5, zoomScale));
    }

    const cssWidth = Math.max(1, Math.round(baseVp.width * scale));
    const cssHeight = Math.max(1, Math.round(baseVp.height * scale));

    // Tope de DPR y píxeles totales (~2.5M px ≈ 10 MB máx por canvas)
    let dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const maxPixels = 2500000;
    if (cssWidth * dpr * cssHeight * dpr > maxPixels) {
      dpr = Math.max(0.75, Math.sqrt(maxPixels / (cssWidth * cssHeight)));
    }

    const renderVp = page.getViewport({ scale: scale * dpr });
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-page-canvas';
    canvas.width = Math.max(1, Math.floor(renderVp.width));
    canvas.height = Math.max(1, Math.floor(renderVp.height));

    stageEl.style.width = `${cssWidth}px`;
    stageEl.style.height = `${cssHeight}px`;
    stageEl.insertBefore(canvas, stageEl.firstChild);

    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const task = page.render({ canvasContext: ctx, viewport: renderVp });
    activeRenderTask = task;

    let textLines = [];
    try {
      await task.promise;
      textLines = await extractNormalizedTextLines(page, baseVp);
    } catch (err) {
      if (err && err.name === 'RenderingCancelledException') {
        return null;
      }
      throw err;
    } finally {
      if (activeRenderTask === task) activeRenderTask = null;
      try {
        page.cleanup();
      } catch (_) {}
    }

    return {
      cssWidth,
      cssHeight,
      baseWidth: baseVp.width,
      baseHeight: baseVp.height,
      effectiveScale: scale,
      textLines
    };
  }

  function sampleCanvasColor(stageEl, nx, ny) {
    const canvas = stageEl.querySelector('canvas.pdf-page-canvas');
    if (!canvas || !canvas.width || !canvas.height) return '#ffffff';
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const px = Math.max(0, Math.min(canvas.width - 1, Math.round(nx * canvas.width)));
    const py = Math.max(0, Math.min(canvas.height - 1, Math.round(ny * canvas.height)));
    const data = ctx.getImageData(px, py, 1, 1).data;
    return rgbToHex(data[0], data[1], data[2]);
  }

  function rgbToHex(r, g, b) {
    const toHex = (n) => n.toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }

  function hexToRgbUnit(hex) {
    const clean = (hex || '#000000').replace('#', '');
    const full = clean.length === 3
      ? clean.split('').map((c) => c + c).join('')
      : clean.padEnd(6, '0').slice(0, 6);
    const num = parseInt(full, 16);
    return {
      r: ((num >> 16) & 255) / 255,
      g: ((num >> 8) & 255) / 255,
      b: (num & 255) / 255
    };
  }

  function sanitizeWinAnsiText(font, text) {
    let safe = '';
    for (const ch of text) {
      if (ch === '\r') continue;
      if (ch === '\n' || ch === '\t') {
        safe += ch === '\t' ? '  ' : '\n';
        continue;
      }
      try {
        font.encodeText(ch);
        safe += ch;
      } catch (_) {
        safe += '?';
      }
    }
    return safe;
  }

  function wrapLines(font, text, fontSize, maxWidth) {
    const safe = sanitizeWinAnsiText(font, text || '');
    const paragraphs = safe.split('\n');
    const lines = [];
    for (const p of paragraphs) {
      if (!p) {
        lines.push('');
        continue;
      }
      if (!maxWidth || maxWidth <= 10) {
        lines.push(p);
        continue;
      }
      const words = p.split(' ');
      let current = '';
      for (const word of words) {
        const candidate = current ? `${current} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth || !current) {
          current = candidate;
        } else {
          lines.push(current);
          current = word;
        }
      }
      if (current) lines.push(current);
    }
    return lines;
  }

  function mapRectToPdf(box, rot, vx, vy, rw, rh) {
    const { x: bx, y: by, width: bw, height: bh } = box;
    if (rot === 90) {
      return { x: bx + vy + rh, y: by + vx, width: rw, height: rh, rotate: PDFLib.degrees(90) };
    }
    if (rot === 180) {
      return { x: bx + bw - vx, y: by + vy + rh, width: rw, height: rh, rotate: PDFLib.degrees(180) };
    }
    if (rot === 270) {
      return { x: bx + bw - vy - rh, y: by + bh - vx, width: rw, height: rh, rotate: PDFLib.degrees(270) };
    }
    return { x: bx + vx, y: by + bh - vy - rh, width: rw, height: rh, rotate: PDFLib.degrees(0) };
  }

  function mapPointToPdf(box, rot, vx, vy) {
    const { x: bx, y: by, width: bw, height: bh } = box;
    if (rot === 90) {
      return { x: bx + vy, y: by + vx, rotate: PDFLib.degrees(90) };
    }
    if (rot === 180) {
      return { x: bx + bw - vx, y: by + vy, rotate: PDFLib.degrees(180) };
    }
    if (rot === 270) {
      return { x: bx + bw - vy, y: by + bh - vx, rotate: PDFLib.degrees(270) };
    }
    return { x: bx + vx, y: by + bh - vy, rotate: PDFLib.degrees(0) };
  }

  const STANDARD_FONT_TABLE = {
    times: {
      regular: PDFLib.StandardFonts.TimesRoman,
      bold: PDFLib.StandardFonts.TimesRomanBold,
      italic: PDFLib.StandardFonts.TimesRomanItalic,
      boldItalic: PDFLib.StandardFonts.TimesRomanBoldItalic
    },
    courier: {
      regular: PDFLib.StandardFonts.Courier,
      bold: PDFLib.StandardFonts.CourierBold,
      italic: PDFLib.StandardFonts.CourierOblique,
      boldItalic: PDFLib.StandardFonts.CourierBoldOblique
    },
    helvetica: {
      regular: PDFLib.StandardFonts.Helvetica,
      bold: PDFLib.StandardFonts.HelveticaBold,
      italic: PDFLib.StandardFonts.HelveticaOblique,
      boldItalic: PDFLib.StandardFonts.HelveticaBoldOblique
    }
  };

  async function wrapRichSegments(segments, fontSize, maxWidth, resolveFont) {
    const tokens = [];
    for (const seg of segments) {
      const font = await resolveFont(seg.bold, seg.italic);
      const safe = sanitizeWinAnsiText(font, seg.text || '');
      const parts = safe.split(/(\n|[ \t]+)/);
      for (const part of parts) {
        if (!part) continue;
        if (part === '\n') {
          tokens.push({ text: '\n', isNewline: true, isSpace: false, bold: false, italic: false, font, width: 0 });
        } else {
          const isSpace = /^[ \t]+$/.test(part);
          tokens.push({
            text: part,
            isNewline: false,
            isSpace,
            bold: seg.bold,
            italic: seg.italic,
            font,
            width: font.widthOfTextAtSize(part, fontSize)
          });
        }
      }
    }

    const lines = [];
    let curLine = [];
    let curWidth = 0;

    for (const tok of tokens) {
      if (tok.isNewline) {
        lines.push(curLine);
        curLine = [];
        curWidth = 0;
        continue;
      }
      if (tok.isSpace && curLine.length === 0) continue;

      if (!tok.isSpace && maxWidth > 10 && curLine.length > 0 && curWidth + tok.width > maxWidth) {
        while (curLine.length > 0 && curLine[curLine.length - 1].isSpace) {
          curLine.pop();
        }
        lines.push(curLine);
        curLine = [tok];
        curWidth = tok.width;
      } else {
        curLine.push(tok);
        curWidth += tok.width;
      }
    }
    if (curLine.length > 0) {
      while (curLine.length > 0 && curLine[curLine.length - 1].isSpace) {
        curLine.pop();
      }
      if (curLine.length > 0) lines.push(curLine);
    }

    // Fusionar tokens adyacentes con la misma variante de fuente en cada línea
    return lines.map((lineToks) => {
      const runs = [];
      for (const t of lineToks) {
        const prev = runs[runs.length - 1];
        if (prev && prev.bold === t.bold && prev.italic === t.italic) {
          prev.text += t.text;
          prev.width += t.width;
        } else {
          runs.push({ text: t.text, bold: t.bold, italic: t.italic, font: t.font, width: t.width });
        }
      }
      return runs;
    });
  }

  /**
   * Une todas las páginas en el orden actual y hornea los parches y cuadros de texto.
   */
  async function buildMergedPdf(pages, options = {}) {
    if (!pages.length) throw new Error('No hay páginas para exportar.');

    const { stripMetadata = false, useObjectStreams = false, onProgress = null } = options;
    const outDoc = await PDFLib.PDFDocument.create();
    const embeddedFonts = new Map();

    async function getEmbeddedFont(familyKey, bold, italic) {
      const fam = STANDARD_FONT_TABLE[familyKey] ? familyKey : 'times';
      const variant = bold && italic ? 'boldItalic' : bold ? 'bold' : italic ? 'italic' : 'regular';
      const cacheKey = `${fam}:${variant}`;
      if (embeddedFonts.has(cacheKey)) return embeddedFonts.get(cacheKey);
      const font = await outDoc.embedFont(STANDARD_FONT_TABLE[fam][variant]);
      embeddedFonts.set(cacheKey, font);
      return font;
    }

    const loadedCache = new Map();
    async function getPdfLibDoc(sourceId) {
      if (loadedCache.has(sourceId)) return loadedCache.get(sourceId);
      const src = sources.get(sourceId);
      if (!src) throw new Error('Falta un PDF de origen.');
      const doc = await PDFLib.PDFDocument.load(src.bytes, { ignoreEncryption: true });
      loadedCache.set(sourceId, doc);
      return doc;
    }

    for (let idx = 0; idx < pages.length; idx++) {
      const item = pages[idx];
      if (onProgress) {
        onProgress(idx + 1, pages.length);
        await new Promise((r) => setTimeout(r, 0));
      }
      const srcDoc = await getPdfLibDoc(item.sourceId);
      const [copiedPage] = await outDoc.copyPages(srcDoc, [item.pageIndex]);
      outDoc.addPage(copiedPage);

      if (!item.annotations || item.annotations.length === 0) continue;

      const box = copiedPage.getCropBox() || copiedPage.getMediaBox();
      const rot = ((copiedPage.getRotation().angle % 360) + 360) % 360;
      const vw = rot === 90 || rot === 270 ? box.height : box.width;
      const vh = rot === 90 || rot === 270 ? box.width : box.height;

      // 1) Dibujar primero todos los rectángulos opacos (Borrar/Tapar)
      for (const anno of item.annotations) {
        if (anno.type !== 'cover') continue;
        const vx = anno.nx * vw;
        const vy = anno.ny * vh;
        const rw = Math.max(4, anno.nw * vw);
        const rh = Math.max(4, anno.nh * vh);
        const { r, g, b } = hexToRgbUnit(anno.color || '#ffffff');
        const geom = mapRectToPdf(box, rot, vx, vy, rw, rh);
        copiedPage.drawRectangle({
          x: geom.x,
          y: geom.y,
          width: geom.width,
          height: geom.height,
          rotate: geom.rotate,
          color: PDFLib.rgb(r, g, b)
        });
      }

      // 2) Dibujar encima todos los cuadros de texto (con soporte mixto Regular/Bold/Italic)
      for (const anno of item.annotations) {
        if (anno.type !== 'text') continue;
        const segments = anno.html
          ? parseHtmlToSegments(anno.html, Boolean(anno.bold), Boolean(anno.italic))
          : [{ text: anno.text || '', bold: Boolean(anno.bold), italic: Boolean(anno.italic) }];

        const plain = segmentsToPlainText(segments);
        if (!plain.trim()) continue;

        const fontSize = Math.max(6, Math.min(72, anno.fontSize || 14));
        const { r, g, b } = hexToRgbUnit(anno.color || '#111827');
        const vx = anno.nx * vw;
        const baseVy = anno.ny * vh;
        const maxWidth = anno.nw ? Math.max(20, anno.nw * vw - 4) : vw - vx - 8;
        const lineHeight = fontSize * (anno.lineHeight || 1.2);
        const ascent = fontSize * 0.88;
        const family = anno.fontFamily || 'times';

        const richLines = await wrapRichSegments(segments, fontSize, maxWidth, (isB, isI) =>
          getEmbeddedFont(family, isB, isI)
        );

        for (let i = 0; i < richLines.length; i++) {
          let cursorVx = vx;
          const vyBaseline = baseVy + ascent + i * lineHeight;
          for (const run of richLines[i]) {
            if (!run.text) continue;
            const pt = mapPointToPdf(box, rot, cursorVx, vyBaseline);
            copiedPage.drawText(run.text, {
              x: pt.x,
              y: pt.y,
              size: fontSize,
              font: run.font,
              color: PDFLib.rgb(r, g, b),
              rotate: pt.rotate
            });
            cursorVx += run.font.widthOfTextAtSize(run.text, fontSize);
          }
        }
      }
    }

    if (stripMetadata) {
      outDoc.setTitle('');
      outDoc.setAuthor('');
      outDoc.setSubject('');
      outDoc.setCreator('');
      outDoc.setProducer('');
    }

    loadedCache.clear();
    return await outDoc.save({ useObjectStreams: Boolean(useObjectStreams) });
  }

  const COMPRESS_PRESETS = {
    lossless: { mode: 'lossless' },
    low: { mode: 'raster', scale: 1.35, quality: 0.8 },
    medium: { mode: 'raster', scale: 1.0, quality: 0.6 },
    high: { mode: 'raster', scale: 0.75, quality: 0.4 }
  };

  function estimateInputBytes(pages) {
    const counts = new Map();
    let hasAnnotations = false;
    for (const p of pages) {
      counts.set(p.sourceId, (counts.get(p.sourceId) || 0) + 1);
      if (p.annotations && p.annotations.length > 0) hasAnnotations = true;
    }
    if (counts.size === 1 && !hasAnnotations) {
      const [srcId, count] = counts.entries().next().value;
      const src = sources.get(srcId);
      if (src && count === src.pageCount) return src.bytes.byteLength;
    }
    let total = 0;
    for (const [srcId, count] of counts.entries()) {
      const src = sources.get(srcId);
      if (src && src.pageCount > 0) {
        total += Math.round(src.bytes.byteLength * (count / src.pageCount));
      }
    }
    return total;
  }

  function drawPageAnnotationsToCanvas(ctx, annotations, canvasW, canvasH, scale) {
    if (!annotations || !annotations.length) return;

    for (const anno of annotations) {
      if (anno.type !== 'cover') continue;
      ctx.fillStyle = anno.color || '#ffffff';
      ctx.fillRect(anno.nx * canvasW, anno.ny * canvasH, anno.nw * canvasW, anno.nh * canvasH);
    }

    for (const anno of annotations) {
      if (anno.type !== 'text') continue;
      const segments = anno.html
        ? parseHtmlToSegments(anno.html, Boolean(anno.bold), Boolean(anno.italic))
        : [{ text: anno.text || '', bold: Boolean(anno.bold), italic: Boolean(anno.italic) }];
      const plain = segmentsToPlainText(segments);
      if (!plain.trim()) continue;

      const cssFam = FONT_CSS_MAP[anno.fontFamily || 'times'] || FONT_CSS_MAP.times;
      const fontPx = Math.max(6, Math.min(72, anno.fontSize || 14)) * scale;
      const lineHeightPx = fontPx * (anno.lineHeight || 1.2);
      const startX = anno.nx * canvasW;
      let cursorY = anno.ny * canvasH + fontPx * 0.88;
      const maxWidthPx = anno.nw ? Math.max(20, anno.nw * canvasW - 4 * scale) : canvasW - startX - 8 * scale;

      ctx.fillStyle = anno.color || '#111827';
      ctx.textBaseline = 'alphabetic';

      const setFont = (bold, italic) => {
        ctx.font = `${italic ? 'italic ' : ''}${bold ? '700 ' : '400 '}${fontPx}px ${cssFam}`;
      };

      // Tokenizar y envolver respetando estilos en línea
      const lines = [[]];
      let curW = 0;
      for (const seg of segments) {
        setFont(seg.bold, seg.italic);
        const parts = (seg.text || '').split(/(\n|[ \t]+)/);
        for (const part of parts) {
          if (!part) continue;
          if (part === '\n') {
            lines.push([]);
            curW = 0;
            continue;
          }
          const isSpace = /^[ \t]+$/.test(part);
          if (isSpace && lines[lines.length - 1].length === 0) continue;
          const w = ctx.measureText(part).width;
          if (!isSpace && lines[lines.length - 1].length > 0 && curW + w > maxWidthPx) {
            lines.push([{ text: part, bold: seg.bold, italic: seg.italic, w }]);
            curW = w;
          } else {
            lines[lines.length - 1].push({ text: part, bold: seg.bold, italic: seg.italic, w });
            curW += w;
          }
        }
      }

      for (const lineRuns of lines) {
        let cursorX = startX;
        for (const run of lineRuns) {
          setFont(run.bold, run.italic);
          ctx.fillText(run.text, cursorX, cursorY);
          cursorX += run.w;
        }
        cursorY += lineHeightPx;
      }
    }
  }

  /**
   * Comprime el PDF secuencialmente (1 página a la vez) reutilizando un único <canvas>
   * offscreen y liberando cada bitmap antes de cargar la página siguiente.
   */
  async function compressPdf(pages, presetKey = 'medium', onProgress = null) {
    if (!pages.length) throw new Error('No hay páginas para comprimir.');
    const preset = COMPRESS_PRESETS[presetKey] || COMPRESS_PRESETS.medium;
    const beforeBytes = estimateInputBytes(pages);

    if (preset.mode === 'lossless') {
      const bytes = await buildMergedPdf(pages, {
        stripMetadata: true,
        useObjectStreams: true,
        onProgress
      });
      return { bytes, beforeBytes, afterBytes: bytes.byteLength };
    }

    const outDoc = await PDFLib.PDFDocument.create();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: false });

    try {
      for (let i = 0; i < pages.length; i++) {
        const item = pages[i];
        if (onProgress) {
          onProgress(i + 1, pages.length);
          await new Promise((r) => setTimeout(r, 0));
        }

        const src = sources.get(item.sourceId);
        if (!src) throw new Error('Falta un PDF de origen.');

        const page = await src.pdfjsDoc.getPage(item.pageIndex + 1);
        const baseVp = page.getViewport({ scale: 1 });
        const renderVp = page.getViewport({ scale: preset.scale });

        canvas.width = Math.max(1, Math.floor(renderVp.width));
        canvas.height = Math.max(1, Math.floor(renderVp.height));

        let jpgBytes = null;
        try {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport: renderVp }).promise;
          drawPageAnnotationsToCanvas(ctx, item.annotations, canvas.width, canvas.height, preset.scale);

          const blob = await new Promise((resolve) => {
            canvas.toBlob((b) => resolve(b), 'image/jpeg', preset.quality);
          });
          if (!blob) throw new Error('No se pudo codificar la página como JPEG.');
          jpgBytes = new Uint8Array(await blob.arrayBuffer());
        } finally {
          canvas.width = 0;
          canvas.height = 0;
          try {
            page.cleanup();
          } catch (_) {}
        }

        const jpgImage = await outDoc.embedJpg(jpgBytes);
        jpgBytes = null;
        const outPage = outDoc.addPage([baseVp.width, baseVp.height]);
        outPage.drawImage(jpgImage, {
          x: 0,
          y: 0,
          width: baseVp.width,
          height: baseVp.height
        });
      }
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }

    const bytes = await outDoc.save({ useObjectStreams: true });
    return { bytes, beforeBytes, afterBytes: bytes.byteLength };
  }

  window.PdfEngine = {
    FONT_CSS_MAP,
    makeId,
    parseHtmlToSegments,
    segmentsToHtml,
    segmentsToPlainText,
    sanitizeRichHtml,
    stripHtmlFormatTag,
    loadPdfFile,
    getSource,
    releaseUnusedSources,
    clearAllSources,
    renderThumbnailBlobUrl,
    destroyActiveCanvas,
    renderActivePageToStage,
    sampleCanvasColor,
    buildMergedPdf,
    compressPdf
  };
})();
