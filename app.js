(() => {
  'use strict';

  const BATCH_SIZE = 18;
  const MAX_THUMB_CACHE = 36;
  const MAX_HISTORY = 20;

  const state = {
    mode: 'organize',
    pages: [], // { id, sourceId, sourceName, pageIndex, annotations: [] }
    batchIndex: 0,
    thumbCache: new Map(), // key -> objectUrl
    activeEditorIdx: 0,
    editorTool: 'pan', // 'pan' | 'text' | 'cover'
    eyedropperActive: false,
    zoomMode: 'fit', // 'fit' | 'manual'
    zoomScale: 1,
    stageMetrics: null,
    selectedAnnoId: null,
    editingTextId: null,
    undoStack: [], // Máx 20 snapshots ligeros { pageId, annotations }
    redoStack: [],
    pendingModalSnapshot: null,
    defaults: {
      fontFamily: 'times',
      textSize: 14,
      textColor: '#111827',
      textBold: false,
      textItalic: false,
      coverColor: '#ffffff'
    },
    deferredInstallPrompt: null
  };

  // Referencias DOM
  const $ = (id) => document.getElementById(id);
  const el = {
    offlineBadge: $('offline-badge'),
    tabOrganize: $('tab-organize'),
    tabEditor: $('tab-editor'),
    btnInstall: $('btn-install'),
    btnCompress: $('btn-compress'),
    btnExport: $('btn-export'),
    fileInput: $('file-input'),

    viewOrganize: $('view-organize'),
    btnAddPdfs: $('btn-add-pdfs'),
    btnEmptyUpload: $('btn-empty-upload'),
    docStats: $('doc-stats'),
    batchControls: $('batch-controls'),
    btnBatchPrev: $('btn-batch-prev'),
    batchLabel: $('batch-label'),
    btnBatchNext: $('btn-batch-next'),
    btnClearAll: $('btn-clear-all'),
    organizeEmpty: $('organize-empty'),
    pagesGrid: $('pages-grid'),

    viewEditor: $('view-editor'),
    editorEmpty: $('editor-empty'),
    btnEditorUpload: $('btn-editor-upload'),
    editorWorkspace: $('editor-workspace'),
    toolPan: $('tool-pan'),
    toolEditPdf: $('tool-edit-pdf'),
    toolText: $('tool-text'),
    toolCover: $('tool-cover'),
    btnUndo: $('btn-undo'),
    btnRedo: $('btn-redo'),
    btnPrevPage: $('btn-prev-page'),
    btnNextPage: $('btn-next-page'),
    pageSelect: $('page-select'),
    pageTotalLabel: $('page-total-label'),
    btnZoomOut: $('btn-zoom-out'),
    btnZoomFit: $('btn-zoom-fit'),
    btnZoomIn: $('btn-zoom-in'),

    propsText: $('props-text'),
    propsCover: $('props-cover'),
    propsHint: $('props-hint'),
    editorHintText: $('editor-hint-text'),
    selectFontFamily: $('select-font-family'),
    btnFontDown: $('btn-font-down'),
    fontSizeVal: $('font-size-val'),
    btnFontUp: $('btn-font-up'),
    btnFontBold: $('btn-font-bold'),
    btnFontItalic: $('btn-font-italic'),
    inputTextColor: $('input-text-color'),
    btnEditSelectedText: $('btn-edit-selected-text'),
    btnDeleteSelected: $('btn-delete-selected'),

    inputCoverColor: $('input-cover-color'),
    coverColorPreview: $('cover-color-preview'),
    btnEyedropper: $('btn-eyedropper'),
    btnWriteOnCover: $('btn-write-on-cover'),
    btnDeleteCover: $('btn-delete-cover'),

    editorStageScroll: $('editor-stage-scroll'),
    pageStage: $('page-stage'),
    annotationLayer: $('annotation-layer'),
    drawPreview: $('draw-preview'),

    textModal: $('text-modal'),
    textModalInput: $('text-modal-input'),
    btnModalBold: $('btn-modal-bold'),
    btnModalItalic: $('btn-modal-italic'),
    btnCloseTextModal: $('btn-close-text-modal'),
    btnDeleteFromModal: $('btn-delete-from-modal'),
    btnSaveTextModal: $('btn-save-text-modal'),

    compressModal: $('compress-modal'),
    btnCloseCompressModal: $('btn-close-compress-modal'),
    btnCancelCompress: $('btn-cancel-compress'),
    btnRunCompress: $('btn-run-compress'),
    compressProgress: $('compress-progress'),
    compressProgressText: $('compress-progress-text'),
    compressResult: $('compress-result'),
    compressSizeBefore: $('compress-size-before'),
    compressSizeAfter: $('compress-size-after'),
    compressSizeDelta: $('compress-size-delta'),

    toast: $('toast'),
    busyOverlay: $('busy-overlay'),
    busyText: $('busy-text')
  };

  let toastTimer = null;
  function showToast(msg, ms = 2400) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), ms);
  }

  function setBusy(visible, message = 'Procesando...') {
    el.busyText.textContent = message;
    el.busyOverlay.classList.toggle('hidden', !visible);
  }

  // Cola secuencial de miniaturas (1 canvas efímero a la vez)
  let thumbQueue = [];
  let thumbWorkerRunning = false;
  let thumbSessionGen = 0;

  function setThumbCache(key, url) {
    if (state.thumbCache.has(key)) {
      state.thumbCache.delete(key);
    }
    state.thumbCache.set(key, url);
    while (state.thumbCache.size > MAX_THUMB_CACHE) {
      const oldestKey = state.thumbCache.keys().next().value;
      const oldUrl = state.thumbCache.get(oldestKey);
      state.thumbCache.delete(oldestKey);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
  }

  function clearThumbCache() {
    thumbSessionGen++;
    thumbQueue = [];
    for (const url of state.thumbCache.values()) {
      URL.revokeObjectURL(url);
    }
    state.thumbCache.clear();
  }

  async function processThumbQueue() {
    if (thumbWorkerRunning) return;
    thumbWorkerRunning = true;
    const gen = thumbSessionGen;

    try {
      while (thumbQueue.length > 0 && gen === thumbSessionGen && state.mode === 'organize') {
        const job = thumbQueue.shift();
        const key = `${job.sourceId}:${job.pageIndex}`;
        let url = state.thumbCache.get(key);
        if (!url) {
          try {
            url = await window.PdfEngine.renderThumbnailBlobUrl(job.sourceId, job.pageIndex, 140);
            if (url && gen === thumbSessionGen) {
              setThumbCache(key, url);
            } else if (url) {
              URL.revokeObjectURL(url);
              url = null;
            }
          } catch (_) {
            url = null;
          }
        }
        if (url && gen === thumbSessionGen && job.imgEl && job.imgEl.isConnected) {
          job.imgEl.src = url;
          job.imgEl.classList.remove('hidden');
          if (job.placeholderEl) job.placeholderEl.classList.add('hidden');
        }
        // Ceder turno al hilo UI en tablets lentas
        await new Promise((r) => setTimeout(r, 12));
      }
    } finally {
      thumbWorkerRunning = false;
    }
  }

  function updateGlobalControls() {
    const total = state.pages.length;
    const sourceIds = new Set(state.pages.map((p) => p.sourceId));
    el.docStats.textContent = `${sourceIds.size} ${sourceIds.size === 1 ? 'archivo' : 'archivos'} · ${total} ${total === 1 ? 'página' : 'páginas'}`;
    el.btnExport.disabled = total === 0;
    if (el.btnCompress) el.btnCompress.disabled = total === 0;
    el.btnClearAll.classList.toggle('hidden', total === 0);
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    );
    if (!files.length) {
      showToast('Selecciona archivos PDF válidos.');
      return;
    }

    setBusy(true, 'Cargando PDF(s)...');
    let addedPages = 0;

    try {
      for (const file of files) {
        const src = await window.PdfEngine.loadPdfFile(file);
        for (let i = 0; i < src.pageCount; i++) {
          state.pages.push({
            id: window.PdfEngine.makeId('pg'),
            sourceId: src.id,
            sourceName: src.name,
            pageIndex: i,
            annotations: []
          });
          addedPages++;
        }
      }
      showToast(`${addedPages} ${addedPages === 1 ? 'página cargada' : 'páginas cargadas'}.`);
    } catch (err) {
      console.error(err);
      showToast('No se pudo leer uno de los PDF (¿está dañado o protegido?).');
    } finally {
      setBusy(false);
      el.fileInput.value = '';
      updateGlobalControls();
      if (state.mode === 'organize') {
        renderOrganizeView();
      } else {
        renderEditorShell();
      }
    }
  }

  // =========================================================
  // MÓDULO 1: COMBINAR Y ORGANIZAR PDF
  // =========================================================
  function renderOrganizeView() {
    updateGlobalControls();
    thumbSessionGen++;
    thumbQueue = [];

    const total = state.pages.length;
    if (total === 0) {
      el.organizeEmpty.classList.remove('hidden');
      el.pagesGrid.classList.add('hidden');
      el.pagesGrid.replaceChildren();
      el.batchControls.classList.add('hidden');
      return;
    }

    el.organizeEmpty.classList.add('hidden');
    el.pagesGrid.classList.remove('hidden');

    const totalBatches = Math.max(1, Math.ceil(total / BATCH_SIZE));
    if (state.batchIndex >= totalBatches) state.batchIndex = totalBatches - 1;
    if (state.batchIndex < 0) state.batchIndex = 0;

    const start = state.batchIndex * BATCH_SIZE;
    const end = Math.min(total, start + BATCH_SIZE);

    if (total > BATCH_SIZE) {
      el.batchControls.classList.remove('hidden');
      el.batchLabel.textContent = `${start + 1}–${end} de ${total}`;
      el.btnBatchPrev.disabled = state.batchIndex === 0;
      el.btnBatchNext.disabled = state.batchIndex >= totalBatches - 1;
    } else {
      el.batchControls.classList.add('hidden');
    }

    const frag = document.createDocumentFragment();
    for (let idx = start; idx < end; idx++) {
      const item = state.pages[idx];
      const card = document.createElement('article');
      card.className = 'page-card';
      card.dataset.index = String(idx);

      // Cabecera con número, origen y asa de arrastre
      const head = document.createElement('div');
      head.className = 'card-head';

      const meta = document.createElement('div');
      meta.className = 'card-meta';
      const num = document.createElement('span');
      num.className = 'card-num';
      num.textContent = `#${idx + 1}`;
      const srcLabel = document.createElement('span');
      srcLabel.className = 'card-src';
      srcLabel.textContent = `${item.sourceName} · p.${item.pageIndex + 1}`;
      srcLabel.title = srcLabel.textContent;
      meta.append(num, srcLabel);

      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'drag-handle';
      handle.setAttribute('aria-label', `Arrastrar página ${idx + 1}`);
      handle.textContent = '⠿';
      attachCardDrag(handle, card, idx);

      head.append(meta, handle);

      // Miniatura ligera (<img> sin <canvas> persistente)
      const thumbBtn = document.createElement('button');
      thumbBtn.type = 'button';
      thumbBtn.className = 'card-thumb-btn';
      thumbBtn.title = 'Tocar para abrir en Editor visual';
      thumbBtn.addEventListener('click', () => openPageInEditor(idx));

      const img = document.createElement('img');
      img.className = 'card-thumb-img hidden';
      img.alt = `Página ${idx + 1}`;
      const placeholder = document.createElement('span');
      placeholder.className = 'card-thumb-placeholder';
      placeholder.textContent = 'Cargando vista...';

      const key = `${item.sourceId}:${item.pageIndex}`;
      const cachedUrl = state.thumbCache.get(key);
      if (cachedUrl) {
        img.src = cachedUrl;
        img.classList.remove('hidden');
        placeholder.classList.add('hidden');
      } else {
        thumbQueue.push({
          sourceId: item.sourceId,
          pageIndex: item.pageIndex,
          imgEl: img,
          placeholderEl: placeholder
        });
      }

      thumbBtn.append(img, placeholder);

      if (item.annotations.length > 0) {
        const badge = document.createElement('span');
        badge.className = 'edited-badge';
        badge.textContent = 'Editada';
        thumbBtn.appendChild(badge);
      }

      // Botones táctiles de orden y acciones
      const actions = document.createElement('div');
      actions.className = 'card-actions';

      const btnLeft = document.createElement('button');
      btnLeft.type = 'button';
      btnLeft.className = 'card-act-btn';
      btnLeft.textContent = '◀';
      btnLeft.title = 'Mover atrás';
      btnLeft.disabled = idx === 0;
      btnLeft.addEventListener('click', () => movePage(idx, idx - 1));

      const btnRight = document.createElement('button');
      btnRight.type = 'button';
      btnRight.className = 'card-act-btn';
      btnRight.textContent = '▶';
      btnRight.title = 'Mover adelante';
      btnRight.disabled = idx === total - 1;
      btnRight.addEventListener('click', () => movePage(idx, idx + 1));

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'card-act-btn';
      btnEdit.textContent = '✏️';
      btnEdit.title = 'Editar página';
      btnEdit.addEventListener('click', () => openPageInEditor(idx));

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'card-act-btn del';
      btnDel.textContent = '🗑️';
      btnDel.title = 'Eliminar página';
      btnDel.addEventListener('click', () => deletePage(idx));

      actions.append(btnLeft, btnRight, btnEdit, btnDel);
      card.append(head, thumbBtn, actions);
      frag.appendChild(card);
    }

    el.pagesGrid.replaceChildren(frag);
    processThumbQueue();
  }

  function movePage(fromIdx, toIdx) {
    if (fromIdx === toIdx) return;
    if (fromIdx < 0 || toIdx < 0 || fromIdx >= state.pages.length || toIdx >= state.pages.length) return;
    const [moved] = state.pages.splice(fromIdx, 1);
    state.pages.splice(toIdx, 0, moved);

    if (state.activeEditorIdx === fromIdx) {
      state.activeEditorIdx = toIdx;
    } else if (fromIdx < state.activeEditorIdx && toIdx >= state.activeEditorIdx) {
      state.activeEditorIdx--;
    } else if (fromIdx > state.activeEditorIdx && toIdx <= state.activeEditorIdx) {
      state.activeEditorIdx++;
    }

    state.batchIndex = Math.floor(toIdx / BATCH_SIZE);
    renderOrganizeView();
  }

  function deletePage(idx) {
    const [removed] = state.pages.splice(idx, 1);
    if (removed) pruneHistoryForPage(removed.id);
    const usedIds = new Set(state.pages.map((p) => p.sourceId));
    window.PdfEngine.releaseUnusedSources(usedIds);

    if (state.activeEditorIdx >= state.pages.length) {
      state.activeEditorIdx = Math.max(0, state.pages.length - 1);
    }
    renderOrganizeView();
    showToast('Página eliminada.');
  }

  // Arrastre táctil con Pointer Events (fiable en tablets Android)
  function attachCardDrag(handleEl, cardEl, fromIdx) {
    handleEl.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handleEl.setPointerCapture(e.pointerId);
      cardEl.classList.add('dragging-source');

      const ghost = document.createElement('div');
      ghost.className = 'drag-ghost';
      ghost.innerHTML = `<strong>Página #${fromIdx + 1}</strong><div style="font-size:12px;color:#475569;margin-top:2px;">Soltar para mover</div>`;
      ghost.style.left = `${e.clientX}px`;
      ghost.style.top = `${e.clientY}px`;
      document.body.appendChild(ghost);

      let targetIdx = fromIdx;
      let lastTargetCard = null;

      const onMove = (ev) => {
        ghost.style.left = `${ev.clientX}px`;
        ghost.style.top = `${ev.clientY}px`;
        const hit = document.elementFromPoint(ev.clientX, ev.clientY);
        const targetCard = hit ? hit.closest('.page-card') : null;
        if (lastTargetCard && lastTargetCard !== targetCard) {
          lastTargetCard.classList.remove('drop-target');
        }
        if (targetCard && targetCard !== cardEl) {
          targetCard.classList.add('drop-target');
          targetIdx = Number(targetCard.dataset.index);
          lastTargetCard = targetCard;
        } else {
          targetIdx = fromIdx;
          lastTargetCard = null;
        }
      };

      const cleanup = () => {
        handleEl.removeEventListener('pointermove', onMove);
        handleEl.removeEventListener('pointerup', onUp);
        handleEl.removeEventListener('pointercancel', onCancel);
        cardEl.classList.remove('dragging-source');
        if (lastTargetCard) lastTargetCard.classList.remove('drop-target');
        ghost.remove();
      };

      const onUp = () => {
        cleanup();
        if (targetIdx !== fromIdx) {
          movePage(fromIdx, targetIdx);
        }
      };

      const onCancel = () => cleanup();

      handleEl.addEventListener('pointermove', onMove);
      handleEl.addEventListener('pointerup', onUp);
      handleEl.addEventListener('pointercancel', onCancel);
    });
  }

  // =========================================================
  // CAMBIO DE MODO (DESTRUYE CANVAS AL SALIR DEL EDITOR)
  // =========================================================
  function setMode(nextMode) {
    if (state.mode === nextMode) return;
    state.mode = nextMode;

    const isOrg = nextMode === 'organize';
    el.tabOrganize.classList.toggle('active', isOrg);
    el.tabOrganize.setAttribute('aria-selected', String(isOrg));
    el.tabEditor.classList.toggle('active', !isOrg);
    el.tabEditor.setAttribute('aria-selected', String(!isOrg));

    el.viewOrganize.hidden = !isOrg;
    el.viewOrganize.classList.toggle('active', isOrg);
    el.viewEditor.hidden = isOrg;
    el.viewEditor.classList.toggle('active', !isOrg);

    if (isOrg) {
      // Destruir estrictamente el canvas del editor para liberar RAM al instante
      window.PdfEngine.destroyActiveCanvas(el.pageStage);
      el.annotationLayer.replaceChildren();
      state.stageMetrics = null;
      state.selectedAnnoId = null;
      state.eyedropperActive = false;
      renderOrganizeView();
    } else {
      // Limpiar nodos de miniaturas en DOM mientras se usa el editor
      thumbSessionGen++;
      thumbQueue = [];
      el.pagesGrid.replaceChildren();
      renderEditorShell();
    }
  }

  function openPageInEditor(idx) {
    state.activeEditorIdx = Math.max(0, Math.min(state.pages.length - 1, idx));
    state.selectedAnnoId = null;
    if (state.mode !== 'editor') {
      setMode('editor');
    } else {
      renderEditorShell();
    }
  }

  // =========================================================
  // MÓDULO 2: EDITOR VISUAL WYSIWYG (1 PÁGINA A LA VEZ)
  // =========================================================
  function getActivePageItem() {
    return state.pages[state.activeEditorIdx] || null;
  }

  function getSelectedAnnotation() {
    const page = getActivePageItem();
    if (!page || !state.selectedAnnoId) return null;
    return page.annotations.find((a) => a.id === state.selectedAnnoId) || null;
  }

  function setTool(tool) {
    state.editorTool = tool;
    state.eyedropperActive = false;
    el.toolPan.classList.toggle('active', tool === 'pan');
    el.toolEditPdf.classList.toggle('active', tool === 'edit-pdf');
    el.toolText.classList.toggle('active', tool === 'text');
    el.toolCover.classList.toggle('active', tool === 'cover');
    updateStageCursorClasses();
    updatePropertiesBar();
  }

  function updateStageCursorClasses() {
    el.pageStage.classList.toggle('eyedropper-active', state.eyedropperActive);
    el.pageStage.classList.toggle('tool-active', !state.eyedropperActive && state.editorTool !== 'pan');
  }

  function syncEditorNavControls() {
    const total = state.pages.length;
    if (state.activeEditorIdx >= total) state.activeEditorIdx = Math.max(0, total - 1);

    el.btnPrevPage.disabled = state.activeEditorIdx <= 0;
    el.btnNextPage.disabled = state.activeEditorIdx >= total - 1;
    el.pageTotalLabel.textContent = `/ ${total}`;

    const frag = document.createDocumentFragment();
    for (let i = 0; i < total; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = String(i + 1);
      if (i === state.activeEditorIdx) opt.selected = true;
      frag.appendChild(opt);
    }
    el.pageSelect.replaceChildren(frag);
  }

  async function renderEditorShell() {
    updateGlobalControls();
    const total = state.pages.length;
    if (total === 0) {
      el.editorEmpty.classList.remove('hidden');
      el.editorWorkspace.classList.add('hidden');
      window.PdfEngine.destroyActiveCanvas(el.pageStage);
      return;
    }

    el.editorEmpty.classList.add('hidden');
    el.editorWorkspace.classList.remove('hidden');
    syncEditorNavControls();
    updatePropertiesBar();
    await renderActiveEditorPage();
  }

  async function renderActiveEditorPage() {
    const pageItem = getActivePageItem();
    if (!pageItem) return;

    try {
      const availableWidth = el.editorStageScroll.clientWidth || window.innerWidth;
      const metrics = await window.PdfEngine.renderActivePageToStage({
        sourceId: pageItem.sourceId,
        pageIndex: pageItem.pageIndex,
        stageEl: el.pageStage,
        availableWidth,
        zoomMode: state.zoomMode,
        zoomScale: state.zoomScale
      });
      if (!metrics) return;
      state.stageMetrics = metrics;
      if (state.zoomMode === 'fit') {
        state.zoomScale = metrics.effectiveScale;
        el.btnZoomFit.textContent = 'Ajustar';
      } else {
        el.btnZoomFit.textContent = `${Math.round(metrics.effectiveScale * 100)}%`;
      }
      renderAnnotations();
    } catch (err) {
      console.error(err);
      showToast('Error al renderizar la página.');
    }
  }

  function updatePropertiesBar() {
    const selected = getSelectedAnnotation();
    const showTextProps =
      (selected && selected.type === 'text') ||
      (!selected && (state.editorTool === 'text' || state.editorTool === 'edit-pdf'));
    const showCoverProps = (selected && selected.type === 'cover') || (!selected && state.editorTool === 'cover');

    el.propsText.classList.toggle('hidden', !showTextProps);
    el.propsCover.classList.toggle('hidden', !showCoverProps);
    el.propsHint.classList.toggle('hidden', showTextProps || showCoverProps);

    if (showTextProps) {
      const fontFamily = selected ? selected.fontFamily || 'times' : state.defaults.fontFamily;
      const size = selected ? selected.fontSize : state.defaults.textSize;
      const bold = selected ? selected.bold : state.defaults.textBold;
      const italic = selected ? selected.italic : state.defaults.textItalic;
      const color = selected ? selected.color : state.defaults.textColor;

      el.selectFontFamily.value = fontFamily;
      el.fontSizeVal.textContent = `${size} pt`;
      el.btnFontBold.setAttribute('aria-pressed', String(!!bold));
      el.btnFontItalic.setAttribute('aria-pressed', String(!!italic));
      el.inputTextColor.value = color;

      el.propsText.querySelectorAll('.swatch[data-text-color]').forEach((sw) => {
        sw.classList.toggle('active', sw.dataset.textColor.toLowerCase() === color.toLowerCase());
      });

      const hasSelText = Boolean(selected && selected.type === 'text');
      el.btnEditSelectedText.classList.toggle('hidden', !hasSelText);
      el.btnDeleteSelected.classList.toggle('hidden', !hasSelText);
    }

    if (showCoverProps) {
      const color = selected ? selected.color : state.defaults.coverColor;
      el.inputCoverColor.value = color;
      el.coverColorPreview.style.background = color;
      el.btnEyedropper.setAttribute('aria-pressed', String(state.eyedropperActive));

      el.propsCover.querySelectorAll('.swatch[data-cover-color]').forEach((sw) => {
        sw.classList.toggle('active', sw.dataset.coverColor.toLowerCase() === color.toLowerCase());
      });

      const hasSelCover = Boolean(selected && selected.type === 'cover');
      el.btnWriteOnCover.classList.toggle('hidden', !hasSelCover);
      el.btnDeleteCover.classList.toggle('hidden', !hasSelCover);
    }

    if (!showTextProps && !showCoverProps) {
      el.editorHintText.textContent =
        state.editorTool === 'edit-pdf'
          ? 'Modo 1 toque: toca cualquier texto impreso del PDF para taparlo de blanco y sobrescribirlo.'
          : 'Modo Mover: desliza la página o toca cualquier texto/parche para editarlo.';
    }
  }

  function renderAnnotations() {
    const pageItem = getActivePageItem();
    el.annotationLayer.replaceChildren();
    if (!pageItem || !state.stageMetrics) return;

    const scale = state.stageMetrics.effectiveScale;
    const frag = document.createDocumentFragment();

    // Dibujar parches opacos
    for (const anno of pageItem.annotations) {
      if (anno.type !== 'cover') continue;
      const box = document.createElement('div');
      box.className = 'anno-cover';
      if (anno.id === state.selectedAnnoId) box.classList.add('selected');
      box.dataset.annoId = anno.id;
      box.style.left = `${anno.nx * 100}%`;
      box.style.top = `${anno.ny * 100}%`;
      box.style.width = `${anno.nw * 100}%`;
      box.style.height = `${anno.nh * 100}%`;
      box.style.backgroundColor = anno.color || '#ffffff';

      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'resize-handle';
      handle.setAttribute('aria-label', 'Redimensionar parche');
      handle.textContent = '↘';
      attachCoverResize(handle, box, anno);

      box.appendChild(handle);
      attachAnnotationDrag(box, anno);
      frag.appendChild(box);
    }

    // Dibujar cuadros de texto encima
    for (const anno of pageItem.annotations) {
      if (anno.type !== 'text') continue;
      const txtEl = document.createElement('div');
      txtEl.className = 'anno-text';
      if (anno.id === state.selectedAnnoId) txtEl.classList.add('selected');
      txtEl.dataset.annoId = anno.id;
      txtEl.style.left = `${anno.nx * 100}%`;
      txtEl.style.top = `${anno.ny * 100}%`;
      if (anno.nw) {
        txtEl.style.width = `${anno.nw * 100}%`;
        txtEl.style.maxWidth = `${anno.nw * 100}%`;
      }
      const fontCssMap = window.PdfEngine.FONT_CSS_MAP || {};
      txtEl.style.fontFamily = fontCssMap[anno.fontFamily || 'times'] || fontCssMap.times;
      txtEl.style.fontSize = `${anno.fontSize * scale}px`;
      txtEl.style.lineHeight = String(anno.lineHeight || 1.2);
      txtEl.style.fontWeight = anno.bold ? '700' : '400';
      txtEl.style.fontStyle = anno.italic ? 'italic' : 'normal';
      txtEl.style.color = anno.color || '#111827';
      if (anno.html) {
        txtEl.innerHTML = window.PdfEngine.sanitizeRichHtml(anno.html, false, false);
      } else {
        txtEl.textContent = anno.text || 'Texto';
      }

      attachAnnotationDrag(txtEl, anno);
      frag.appendChild(txtEl);
    }

    el.annotationLayer.appendChild(frag);
  }

  function attachAnnotationDrag(domEl, anno) {
    domEl.addEventListener('pointerdown', (e) => {
      if (state.eyedropperActive) return;
      if (e.target.classList.contains('resize-handle')) return;
      e.stopPropagation();
      e.preventDefault();

      const wasAlreadySelected = state.selectedAnnoId === anno.id;
      state.selectedAnnoId = anno.id;
      updateSelectionVisuals();
      updatePropertiesBar();

      const stageRect = el.pageStage.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origNx = anno.nx;
      const origNy = anno.ny;
      const pageItem = getActivePageItem();
      const preDragSnap = pageItem ? makeSnapshot(pageItem) : null;
      let moved = false;

      domEl.setPointerCapture(e.pointerId);

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
        if (!moved) return;

        const maxNx = anno.type === 'cover' ? Math.max(0, 1 - anno.nw) : 0.94;
        const maxNy = anno.type === 'cover' ? Math.max(0, 1 - anno.nh) : 0.96;
        anno.nx = clamp(origNx + dx / stageRect.width, 0, maxNx);
        anno.ny = clamp(origNy + dy / stageRect.height, 0, maxNy);
        domEl.style.left = `${anno.nx * 100}%`;
        domEl.style.top = `${anno.ny * 100}%`;
      };

      const cleanup = () => {
        domEl.removeEventListener('pointermove', onMove);
        domEl.removeEventListener('pointerup', onUp);
        domEl.removeEventListener('pointercancel', onCancel);
      };

      const onUp = () => {
        cleanup();
        if (moved && preDragSnap) {
          commitSnapshotToUndo(preDragSnap);
        } else if (!moved && anno.type === 'text' && wasAlreadySelected) {
          openTextModal(anno);
        }
      };

      const onCancel = () => cleanup();

      domEl.addEventListener('pointermove', onMove);
      domEl.addEventListener('pointerup', onUp);
      domEl.addEventListener('pointercancel', onCancel);
    });
  }

  function attachCoverResize(handleEl, boxEl, anno) {
    handleEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      handleEl.setPointerCapture(e.pointerId);

      const stageRect = el.pageStage.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origNw = anno.nw;
      const origNh = anno.nh;
      const pageItem = getActivePageItem();
      const preResizeSnap = pageItem ? makeSnapshot(pageItem) : null;
      let resized = false;

      const onMove = (ev) => {
        const dx = (ev.clientX - startX) / stageRect.width;
        const dy = (ev.clientY - startY) / stageRect.height;
        if (Math.abs(ev.clientX - startX) > 2 || Math.abs(ev.clientY - startY) > 2) resized = true;
        const minNw = 18 / stageRect.width;
        const minNh = 14 / stageRect.height;
        anno.nw = clamp(origNw + dx, minNw, 1 - anno.nx);
        anno.nh = clamp(origNh + dy, minNh, 1 - anno.ny);
        boxEl.style.width = `${anno.nw * 100}%`;
        boxEl.style.height = `${anno.nh * 100}%`;
      };

      const cleanup = (commit = false) => {
        handleEl.removeEventListener('pointermove', onMove);
        handleEl.removeEventListener('pointerup', onUp);
        handleEl.removeEventListener('pointercancel', onCancel);
        if (commit && resized && preResizeSnap) commitSnapshotToUndo(preResizeSnap);
      };

      const onUp = () => cleanup(true);
      const onCancel = () => cleanup(false);

      handleEl.addEventListener('pointermove', onMove);
      handleEl.addEventListener('pointerup', onUp);
      handleEl.addEventListener('pointercancel', onCancel);
    });
  }

  function updateSelectionVisuals() {
    el.annotationLayer.querySelectorAll('[data-anno-id]').forEach((node) => {
      node.classList.toggle('selected', node.dataset.annoId === state.selectedAnnoId);
    });
  }

  // Interacción directa sobre la página vacía del escenario
  el.pageStage.addEventListener('pointerdown', (e) => {
    const pageItem = getActivePageItem();
    if (!pageItem || !state.stageMetrics) return;
    if (e.target.closest('[data-anno-id]') && !state.eyedropperActive) return;

    const rect = el.pageStage.getBoundingClientRect();
    const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const ny = clamp((e.clientY - rect.top) / rect.height, 0, 1);

    // 1) Modo Cuentagotas del fondo
    if (state.eyedropperActive) {
      e.preventDefault();
      const hex = window.PdfEngine.sampleCanvasColor(el.pageStage, nx, ny);
      state.defaults.coverColor = hex;
      const sel = getSelectedAnnotation();
      if (sel && sel.type === 'cover') {
        pushUndoSnapshot(pageItem);
        sel.color = hex;
        renderAnnotations();
      }
      state.eyedropperActive = false;
      updateStageCursorClasses();
      updatePropertiesBar();
      showToast(`Color del fondo capturado: ${hex}`);
      return;
    }

    // 2) Modo Mover: deseleccionar elemento al tocar fondo vacío
    if (state.editorTool === 'pan') {
      if (state.selectedAnnoId) {
        state.selectedAnnoId = null;
        updateSelectionVisuals();
        updatePropertiesBar();
      }
      return;
    }

    // 2b) Modo Edición directa de texto existente (1 toque)
    if (state.editorTool === 'edit-pdf') {
      e.preventDefault();
      const lines = state.stageMetrics.textLines || [];
      const padX = 8 / rect.width;
      const padY = 8 / rect.height;
      let hit = null;
      let bestDist = Infinity;

      for (const ln of lines) {
        if (
          nx >= ln.nx - padX &&
          nx <= ln.nx + ln.nw + padX &&
          ny >= ln.ny - padY &&
          ny <= ln.ny + ln.nh + padY
        ) {
          const cx = ln.nx + ln.nw * 0.5;
          const cy = ln.ny + ln.nh * 0.5;
          const d = Math.hypot(nx - cx, ny - cy);
          if (d < bestDist) {
            bestDist = d;
            hit = ln;
          }
        }
      }

      if (!hit) {
        showToast('No se detectó texto impreso en ese punto. Toca sobre una línea de texto.');
        return;
      }

      const cover = {
        id: window.PdfEngine.makeId('cov'),
        type: 'cover',
        nx: hit.nx,
        ny: hit.ny,
        nw: Math.max(0.03, hit.nw),
        nh: Math.max(0.015, hit.nh),
        color: '#ffffff'
      };
      const txt = {
        id: window.PdfEngine.makeId('txt'),
        type: 'text',
        nx: clamp(hit.nx + 2 / state.stageMetrics.baseWidth, 0, 0.94),
        ny: clamp(hit.ny + 1 / state.stageMetrics.baseHeight, 0, 0.94),
        nw: Math.max(0.14, hit.nw - 2 / state.stageMetrics.baseWidth),
        text: hit.text,
        html: hit.html || '',
        fontFamily: hit.fontFamily || 'times',
        fontSize: clamp(Math.round(hit.fontSizePt), 8, 48),
        lineHeight: hit.lineHeightRatio || 1.22,
        color: state.defaults.textColor,
        bold: Boolean(hit.isBold),
        italic: Boolean(hit.isItalic)
      };

      state.pendingModalSnapshot = makeSnapshot(pageItem);
      pageItem.annotations.push(cover, txt);
      state.selectedAnnoId = txt.id;
      renderAnnotations();
      updatePropertiesBar();
      openTextModal(txt, true, cover.id, state.pendingModalSnapshot);
      return;
    }

    // 3) Modo Texto: tocar cualquier parte crea un cuadro de texto
    if (state.editorTool === 'text') {
      e.preventDefault();
      const anno = {
        id: window.PdfEngine.makeId('txt'),
        type: 'text',
        nx: clamp(nx, 0.02, 0.82),
        ny: clamp(ny, 0.02, 0.92),
        nw: 0,
        text: '',
        fontFamily: state.defaults.fontFamily,
        fontSize: state.defaults.textSize,
        color: state.defaults.textColor,
        bold: state.defaults.textBold,
        italic: state.defaults.textItalic
      };
      state.pendingModalSnapshot = makeSnapshot(pageItem);
      pageItem.annotations.push(anno);
      state.selectedAnnoId = anno.id;
      renderAnnotations();
      updatePropertiesBar();
      openTextModal(anno, true, '', state.pendingModalSnapshot);
      return;
    }

    // 4) Modo Borrar/Tapar: arrastrar para dibujar rectángulo o tocar para parche rápido
    if (state.editorTool === 'cover') {
      e.preventDefault();
      el.pageStage.setPointerCapture(e.pointerId);
      const startNx = nx;
      const startNy = ny;
      let curNx = nx;
      let curNy = ny;

      el.drawPreview.style.backgroundColor = state.defaults.coverColor;
      el.drawPreview.style.left = `${startNx * 100}%`;
      el.drawPreview.style.top = `${startNy * 100}%`;
      el.drawPreview.style.width = '0%';
      el.drawPreview.style.height = '0%';
      el.drawPreview.classList.remove('hidden');

      const onMove = (ev) => {
        curNx = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
        curNy = clamp((ev.clientY - rect.top) / rect.height, 0, 1);
        const lx = Math.min(startNx, curNx);
        const ty = Math.min(startNy, curNy);
        const w = Math.abs(curNx - startNx);
        const h = Math.abs(curNy - startNy);
        el.drawPreview.style.left = `${lx * 100}%`;
        el.drawPreview.style.top = `${ty * 100}%`;
        el.drawPreview.style.width = `${w * 100}%`;
        el.drawPreview.style.height = `${h * 100}%`;
      };

      const finish = (cancelled) => {
        el.pageStage.removeEventListener('pointermove', onMove);
        el.pageStage.removeEventListener('pointerup', onUp);
        el.pageStage.removeEventListener('pointercancel', onCancel);
        el.drawPreview.classList.add('hidden');
        if (cancelled) return;

        let lx = Math.min(startNx, curNx);
        let ty = Math.min(startNy, curNy);
        let w = Math.abs(curNx - startNx);
        let h = Math.abs(curNy - startNy);

        // Si solo fue un toque corto, crear parche de tamaño práctico editable
        if (w * rect.width < 12 && h * rect.height < 12) {
          w = clamp(130 / state.stageMetrics.baseWidth, 0.08, 0.45);
          h = clamp(24 / state.stageMetrics.baseHeight, 0.025, 0.12);
          lx = clamp(startNx - w * 0.5, 0, 1 - w);
          ty = clamp(startNy - h * 0.5, 0, 1 - h);
        }

        const anno = {
          id: window.PdfEngine.makeId('cov'),
          type: 'cover',
          nx: lx,
          ny: ty,
          nw: Math.max(0.02, w),
          nh: Math.max(0.015, h),
          color: state.defaults.coverColor
        };
        pushUndoSnapshot(pageItem);
        pageItem.annotations.push(anno);
        state.selectedAnnoId = anno.id;
        renderAnnotations();
        updatePropertiesBar();
      };

      const onUp = () => finish(false);
      const onCancel = () => finish(true);

      el.pageStage.addEventListener('pointermove', onMove);
      el.pageStage.addEventListener('pointerup', onUp);
      el.pageStage.addEventListener('pointercancel', onCancel);
    }
  });

  // =========================================================
  // HISTORIAL LIGERO DESHACER / REHACER (MÁX 20 ESTADOS)
  // =========================================================
  function cloneAnnotations(list) {
    return (list || []).map((a) => ({ ...a }));
  }

  function makeSnapshot(pageItem) {
    return {
      pageId: pageItem.id,
      annotations: cloneAnnotations(pageItem.annotations)
    };
  }

  function commitSnapshotToUndo(snap) {
    if (!snap) return;
    state.undoStack.push(snap);
    if (state.undoStack.length > MAX_HISTORY) {
      state.undoStack.shift();
    }
    state.redoStack.length = 0;
    updateUndoRedoButtons();
  }

  function pushUndoSnapshot(pageItem) {
    if (!pageItem) return;
    commitSnapshotToUndo(makeSnapshot(pageItem));
  }

  function clearHistory() {
    state.undoStack.length = 0;
    state.redoStack.length = 0;
    state.pendingModalSnapshot = null;
    updateUndoRedoButtons();
  }

  function pruneHistoryForPage(pageId) {
    state.undoStack = state.undoStack.filter((s) => s.pageId !== pageId);
    state.redoStack = state.redoStack.filter((s) => s.pageId !== pageId);
    updateUndoRedoButtons();
  }

  function updateUndoRedoButtons() {
    if (el.btnUndo) el.btnUndo.disabled = state.undoStack.length === 0;
    if (el.btnRedo) el.btnRedo.disabled = state.redoStack.length === 0;
  }

  async function applyHistorySnapshot(snap, targetStack) {
    const pageIdx = state.pages.findIndex((p) => p.id === snap.pageId);
    if (pageIdx === -1) return;
    const pageItem = state.pages[pageIdx];

    targetStack.push(makeSnapshot(pageItem));
    if (targetStack.length > MAX_HISTORY) {
      targetStack.shift();
    }

    pageItem.annotations = cloneAnnotations(snap.annotations);
    if (state.selectedAnnoId && !pageItem.annotations.some((a) => a.id === state.selectedAnnoId)) {
      state.selectedAnnoId = null;
    }

    if (state.activeEditorIdx !== pageIdx) {
      state.activeEditorIdx = pageIdx;
      await renderEditorShell();
    } else {
      renderAnnotations();
      updatePropertiesBar();
    }
    updateUndoRedoButtons();
  }

  async function undo() {
    if (!state.undoStack.length) return;
    const snap = state.undoStack.pop();
    await applyHistorySnapshot(snap, state.redoStack);
  }

  async function redo() {
    if (!state.redoStack.length) return;
    const snap = state.redoStack.pop();
    await applyHistorySnapshot(snap, state.undoStack);
  }

  function placeCaretAtEnd(node) {
    try {
      const range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(false);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (_) {}
  }

  function syncModalFormatButtons() {
    if (el.textModal.classList.contains('hidden')) return;
    const anno = state.editingTextId && getActivePageItem()?.annotations.find((a) => a.id === state.editingTextId);
    let bActive = Boolean(anno && anno.bold);
    let iActive = Boolean(anno && anno.italic);
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && el.textModalInput.contains(sel.anchorNode)) {
        bActive = bActive || document.queryCommandState('bold');
        iActive = iActive || document.queryCommandState('italic');
      }
    } catch (_) {}
    el.btnModalBold.setAttribute('aria-pressed', String(bActive));
    el.btnModalItalic.setAttribute('aria-pressed', String(iActive));
  }

  // Modal de texto rico cómodo para teclado de tablet
  function openTextModal(anno, isNew = false, pairedCoverId = '', preCapturedSnap = null) {
    state.editingTextId = anno.id;
    if (!preCapturedSnap) {
      const pageItem = getActivePageItem();
      state.pendingModalSnapshot = pageItem ? makeSnapshot(pageItem) : null;
    } else {
      state.pendingModalSnapshot = preCapturedSnap;
    }

    const fontCssMap = window.PdfEngine.FONT_CSS_MAP || {};
    el.textModalInput.style.fontFamily = fontCssMap[anno.fontFamily || 'times'] || fontCssMap.times;
    el.textModalInput.style.fontWeight = '400';
    el.textModalInput.style.fontStyle = 'normal';

    const initSegs = anno.html
      ? window.PdfEngine.parseHtmlToSegments(anno.html, Boolean(anno.bold), Boolean(anno.italic))
      : [{ text: anno.text || '', bold: Boolean(anno.bold), italic: Boolean(anno.italic) }];
    el.textModalInput.innerHTML = anno.text || anno.html ? window.PdfEngine.segmentsToHtml(initSegs) : '';

    el.textModal.dataset.isNew = isNew ? '1' : '0';
    el.textModal.dataset.pairedCoverId = pairedCoverId || '';
    el.textModal.classList.remove('hidden');
    syncModalFormatButtons();
    setTimeout(() => {
      el.textModalInput.focus();
      placeCaretAtEnd(el.textModalInput);
      syncModalFormatButtons();
    }, 30);
  }

  function closeTextModal(save) {
    const pageItem = getActivePageItem();
    const id = state.editingTextId;
    const isNew = el.textModal.dataset.isNew === '1';
    const pairedCoverId = el.textModal.dataset.pairedCoverId || '';
    const preSnap = state.pendingModalSnapshot;
    state.pendingModalSnapshot = null;
    el.textModal.classList.add('hidden');
    el.textModal.dataset.pairedCoverId = '';
    state.editingTextId = null;
    if (!pageItem || !id) return;

    const idx = pageItem.annotations.findIndex((a) => a.id === id);
    if (idx === -1) return;

    if (save) {
      const segs = window.PdfEngine.parseHtmlToSegments(el.textModalInput.innerHTML, false, false);
      const val = window.PdfEngine.segmentsToPlainText(segs);
      const nonSpace = segs.filter((s) => s.text.trim());
      const allBold = nonSpace.length > 0 && nonSpace.every((s) => s.bold);
      const allItalic = nonSpace.length > 0 && nonSpace.every((s) => s.italic);
      const cleanHtml = window.PdfEngine.segmentsToHtml(
        segs.map((s) => ({
          text: s.text,
          bold: allBold ? false : s.bold,
          italic: allItalic ? false : s.italic
        }))
      );

      const prevText = pageItem.annotations[idx].text || '';
      const prevHtml = pageItem.annotations[idx].html || '';
      const prevBold = Boolean(pageItem.annotations[idx].bold);
      const prevItalic = Boolean(pageItem.annotations[idx].italic);

      if (!val.trim()) {
        pageItem.annotations.splice(idx, 1);
        if (state.selectedAnnoId === id) state.selectedAnnoId = null;
        if (!isNew && preSnap) commitSnapshotToUndo(preSnap);
      } else {
        pageItem.annotations[idx].text = val;
        pageItem.annotations[idx].html = cleanHtml;
        pageItem.annotations[idx].bold = allBold;
        pageItem.annotations[idx].italic = allItalic;
        if (
          (isNew || val !== prevText || cleanHtml !== prevHtml || allBold !== prevBold || allItalic !== prevItalic) &&
          preSnap
        ) {
          commitSnapshotToUndo(preSnap);
        }
      }
    } else if (isNew && (pairedCoverId || !pageItem.annotations[idx].text)) {
      pageItem.annotations = pageItem.annotations.filter(
        (a) => a.id !== id && (!pairedCoverId || a.id !== pairedCoverId)
      );
      if (state.selectedAnnoId === id) state.selectedAnnoId = null;
    }

    renderAnnotations();
    updatePropertiesBar();
  }

  function deleteSelectedAnnotation() {
    const pageItem = getActivePageItem();
    if (!pageItem || !state.selectedAnnoId) return;
    pushUndoSnapshot(pageItem);
    pageItem.annotations = pageItem.annotations.filter((a) => a.id !== state.selectedAnnoId);
    state.selectedAnnoId = null;
    renderAnnotations();
    updatePropertiesBar();
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  // =========================================================
  // EXPORTACIÓN / GUARDAR Y COMPRIMIR PDF
  // =========================================================
  function triggerPdfDownload(pdfBytes, prefix = 'documento-pdf') {
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    a.href = url;
    a.download = `${prefix}-${stamp}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
    if (bytes >= 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  async function exportFinalPdf() {
    if (!state.pages.length) return;
    setBusy(true, 'Generando PDF final...');

    try {
      const pdfBytes = await window.PdfEngine.buildMergedPdf(state.pages);
      triggerPdfDownload(pdfBytes, 'documento-pdf');
      showToast('PDF guardado correctamente.');
    } catch (err) {
      console.error(err);
      showToast('No se pudo generar el PDF final.');
    } finally {
      setBusy(false);
    }
  }

  let compressing = false;

  function openCompressModal() {
    if (!state.pages.length) return;
    el.compressProgress.classList.add('hidden');
    el.compressResult.classList.add('hidden');
    el.btnRunCompress.disabled = false;
    el.btnCloseCompressModal.disabled = false;
    el.btnCancelCompress.disabled = false;
    el.compressModal.classList.remove('hidden');
  }

  function closeCompressModal() {
    if (compressing) return;
    el.compressModal.classList.add('hidden');
  }

  async function runCompressPdf() {
    if (!state.pages.length || compressing) return;
    const selected = el.compressModal.querySelector('input[name="compress-preset"]:checked');
    const presetKey = selected ? selected.value : 'medium';

    compressing = true;
    el.btnRunCompress.disabled = true;
    el.btnCloseCompressModal.disabled = true;
    el.btnCancelCompress.disabled = true;
    el.compressResult.classList.add('hidden');
    el.compressProgress.classList.remove('hidden');
    el.compressProgressText.textContent = `Página 1 de ${state.pages.length}...`;

    try {
      const { bytes, beforeBytes, afterBytes } = await window.PdfEngine.compressPdf(
        state.pages,
        presetKey,
        (cur, total) => {
          el.compressProgressText.textContent = `Página ${cur} de ${total}...`;
        }
      );

      triggerPdfDownload(bytes, 'documento-comprimido');

      el.compressSizeBefore.textContent = formatBytes(beforeBytes);
      el.compressSizeAfter.textContent = formatBytes(afterBytes);
      if (beforeBytes > 0) {
        const pct = Math.round(((beforeBytes - afterBytes) / beforeBytes) * 100);
        el.compressSizeDelta.textContent =
          pct >= 0
            ? `Reducción del ${pct}% (${formatBytes(beforeBytes - afterBytes)} ahorrados)`
            : `Tamaño resultante +${Math.abs(pct)}% (este PDF ya estaba muy comprimido)`;
      } else {
        el.compressSizeDelta.textContent = '';
      }
      el.compressResult.classList.remove('hidden');
      showToast('PDF comprimido y descargado.');
    } catch (err) {
      console.error(err);
      showToast('No se pudo comprimir el PDF.');
    } finally {
      compressing = false;
      el.compressProgress.classList.add('hidden');
      el.btnRunCompress.disabled = false;
      el.btnCloseCompressModal.disabled = false;
      el.btnCancelCompress.disabled = false;
    }
  }

  // =========================================================
  // ENLACE DE EVENTOS DE INTERFAZ
  // =========================================================
  el.tabOrganize.addEventListener('click', () => setMode('organize'));
  el.tabEditor.addEventListener('click', () => setMode('editor'));

  const triggerUpload = () => el.fileInput.click();
  el.btnAddPdfs.addEventListener('click', triggerUpload);
  el.btnEmptyUpload.addEventListener('click', triggerUpload);
  el.btnEditorUpload.addEventListener('click', triggerUpload);
  el.fileInput.addEventListener('change', (e) => handleFiles(e.target.files));

  // Soporte drag & drop de archivos externos al área de organizar
  el.viewOrganize.addEventListener('dragover', (e) => e.preventDefault());
  el.viewOrganize.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files.length) {
      handleFiles(e.dataTransfer.files);
    }
  });

  el.btnBatchPrev.addEventListener('click', () => {
    if (state.batchIndex > 0) {
      state.batchIndex--;
      renderOrganizeView();
    }
  });

  el.btnBatchNext.addEventListener('click', () => {
    const totalBatches = Math.ceil(state.pages.length / BATCH_SIZE);
    if (state.batchIndex < totalBatches - 1) {
      state.batchIndex++;
      renderOrganizeView();
    }
  });

  el.btnClearAll.addEventListener('click', () => {
    if (!state.pages.length) return;
    if (!window.confirm('¿Vaciar todas las páginas y liberar la memoria?')) return;
    state.pages = [];
    state.activeEditorIdx = 0;
    state.selectedAnnoId = null;
    state.batchIndex = 0;
    clearHistory();
    clearThumbCache();
    window.PdfEngine.destroyActiveCanvas(el.pageStage);
    window.PdfEngine.clearAllSources();
    renderOrganizeView();
    showToast('Espacio de trabajo vaciado.');
  });

  el.btnCompress.addEventListener('click', openCompressModal);
  el.btnCloseCompressModal.addEventListener('click', closeCompressModal);
  el.btnCancelCompress.addEventListener('click', closeCompressModal);
  el.btnRunCompress.addEventListener('click', runCompressPdf);
  el.btnExport.addEventListener('click', exportFinalPdf);

  // Herramientas del Editor
  el.toolPan.addEventListener('click', () => setTool('pan'));
  el.toolEditPdf.addEventListener('click', () => setTool('edit-pdf'));
  el.toolText.addEventListener('click', () => setTool('text'));
  el.toolCover.addEventListener('click', () => setTool('cover'));
  el.btnUndo.addEventListener('click', () => undo());
  el.btnRedo.addEventListener('click', () => redo());

  el.btnPrevPage.addEventListener('click', () => {
    if (state.activeEditorIdx > 0) {
      state.activeEditorIdx--;
      state.selectedAnnoId = null;
      renderEditorShell();
    }
  });

  el.btnNextPage.addEventListener('click', () => {
    if (state.activeEditorIdx < state.pages.length - 1) {
      state.activeEditorIdx++;
      state.selectedAnnoId = null;
      renderEditorShell();
    }
  });

  el.pageSelect.addEventListener('change', (e) => {
    state.activeEditorIdx = Number(e.target.value) || 0;
    state.selectedAnnoId = null;
    renderEditorShell();
  });

  el.btnZoomOut.addEventListener('click', () => {
    state.zoomMode = 'manual';
    state.zoomScale = clamp(state.zoomScale - 0.2, 0.4, 2.4);
    renderActiveEditorPage();
  });

  el.btnZoomIn.addEventListener('click', () => {
    state.zoomMode = 'manual';
    state.zoomScale = clamp(state.zoomScale + 0.2, 0.4, 2.4);
    renderActiveEditorPage();
  });

  el.btnZoomFit.addEventListener('click', () => {
    state.zoomMode = 'fit';
    renderActiveEditorPage();
  });

  // Propiedades de Texto (recuerda última fuente, tamaño y estilo elegidos)
  function applyTextProp(updater) {
    updater(state.defaults, true);
    const sel = getSelectedAnnotation();
    if (sel && sel.type === 'text') {
      const pageItem = getActivePageItem();
      pushUndoSnapshot(pageItem);
      updater(sel, false);
      renderAnnotations();
    }
    updatePropertiesBar();
  }

  el.selectFontFamily.addEventListener('change', (e) => {
    const fam = e.target.value;
    applyTextProp((target) => {
      target.fontFamily = fam;
    });
  });

  el.btnFontDown.addEventListener('click', () => {
    applyTextProp((target, isDef) => {
      if (isDef) target.textSize = clamp(target.textSize - 2, 8, 48);
      else target.fontSize = clamp(target.fontSize - 2, 8, 48);
    });
  });

  el.btnFontUp.addEventListener('click', () => {
    applyTextProp((target, isDef) => {
      if (isDef) target.textSize = clamp(target.textSize + 2, 8, 48);
      else target.fontSize = clamp(target.fontSize + 2, 8, 48);
    });
  });

  function applyInlineOrBlockFormat(cmd) {
    const modalOpen = !el.textModal.classList.contains('hidden');
    if (modalOpen) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed && el.textModalInput.contains(sel.anchorNode)) {
        document.execCommand(cmd, false, null);
        syncModalFormatButtons();
        return;
      }
      // Sin selección de rango: alternar formato en todo el bloque dentro de contenteditable
      const segs = window.PdfEngine.parseHtmlToSegments(el.textModalInput.innerHTML, false, false);
      const nonSpace = segs.filter((s) => s.text.trim());
      if (cmd === 'bold') {
        const allBold = nonSpace.length > 0 && nonSpace.every((s) => s.bold);
        const nextBold = !allBold;
        state.defaults.textBold = nextBold;
        el.textModalInput.innerHTML = window.PdfEngine.segmentsToHtml(
          segs.map((s) => ({ text: s.text, bold: nextBold, italic: s.italic }))
        );
      } else {
        const allItalic = nonSpace.length > 0 && nonSpace.every((s) => s.italic);
        const nextItalic = !allItalic;
        state.defaults.textItalic = nextItalic;
        el.textModalInput.innerHTML = window.PdfEngine.segmentsToHtml(
          segs.map((s) => ({ text: s.text, bold: s.bold, italic: nextItalic }))
        );
      }
      placeCaretAtEnd(el.textModalInput);
      syncModalFormatButtons();
      return;
    }

    applyTextProp((target, isDef) => {
      if (cmd === 'bold') {
        if (isDef) target.textBold = !target.textBold;
        else {
          target.bold = !target.bold;
          if (target.html) target.html = window.PdfEngine.stripHtmlFormatTag(target.html, 'bold');
        }
      } else {
        if (isDef) target.textItalic = !target.textItalic;
        else {
          target.italic = !target.italic;
          if (target.html) target.html = window.PdfEngine.stripHtmlFormatTag(target.html, 'italic');
        }
      }
    });
  }

  // Evitar que los botones B/I roben el foco o colapsen la selección en contenteditable
  [el.btnFontBold, el.btnFontItalic, el.btnModalBold, el.btnModalItalic].forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => e.preventDefault());
    btn.addEventListener('mousedown', (e) => e.preventDefault());
  });

  el.btnFontBold.addEventListener('click', () => applyInlineOrBlockFormat('bold'));
  el.btnFontItalic.addEventListener('click', () => applyInlineOrBlockFormat('italic'));
  el.btnModalBold.addEventListener('click', () => applyInlineOrBlockFormat('bold'));
  el.btnModalItalic.addEventListener('click', () => applyInlineOrBlockFormat('italic'));

  el.textModalInput.addEventListener('paste', (e) => {
    e.preventDefault();
    const plain = (e.clipboardData || window.clipboardData).getData('text/plain');
    if (plain) document.execCommand('insertText', false, plain);
  });
  el.textModalInput.addEventListener('keyup', syncModalFormatButtons);
  el.textModalInput.addEventListener('mouseup', syncModalFormatButtons);

  el.propsText.querySelectorAll('.swatch[data-text-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const color = btn.dataset.textColor;
      applyTextProp((target, isDef) => {
        if (isDef) target.textColor = color;
        else target.color = color;
      });
    });
  });

  el.inputTextColor.addEventListener('input', (e) => {
    const color = e.target.value;
    applyTextProp((target, isDef) => {
      if (isDef) target.textColor = color;
      else target.color = color;
    });
  });

  el.btnEditSelectedText.addEventListener('click', () => {
    const sel = getSelectedAnnotation();
    if (sel && sel.type === 'text') openTextModal(sel, false);
  });
  el.btnDeleteSelected.addEventListener('click', deleteSelectedAnnotation);

  // Propiedades de Borrar/Tapar
  function applyCoverColor(color) {
    state.defaults.coverColor = color;
    const sel = getSelectedAnnotation();
    if (sel && sel.type === 'cover') {
      pushUndoSnapshot(getActivePageItem());
      sel.color = color;
      renderAnnotations();
    }
    updatePropertiesBar();
  }

  el.propsCover.querySelectorAll('.swatch[data-cover-color]').forEach((btn) => {
    btn.addEventListener('click', () => applyCoverColor(btn.dataset.coverColor));
  });

  el.inputCoverColor.addEventListener('input', (e) => applyCoverColor(e.target.value));

  el.btnEyedropper.addEventListener('click', () => {
    state.eyedropperActive = !state.eyedropperActive;
    updateStageCursorClasses();
    updatePropertiesBar();
    if (state.eyedropperActive) {
      showToast('Toca cualquier zona del documento para copiar el color de fondo.');
    }
  });

  el.btnWriteOnCover.addEventListener('click', () => {
    const cover = getSelectedAnnotation();
    const pageItem = getActivePageItem();
    if (!cover || cover.type !== 'cover' || !pageItem) return;

    const txt = {
      id: window.PdfEngine.makeId('txt'),
      type: 'text',
      nx: clamp(cover.nx + 0.008, 0, 0.94),
      ny: clamp(cover.ny + 0.006, 0, 0.94),
      nw: Math.max(0.06, cover.nw - 0.012),
      text: '',
      fontFamily: state.defaults.fontFamily,
      fontSize: state.defaults.textSize,
      color: state.defaults.textColor,
      bold: state.defaults.textBold,
      italic: state.defaults.textItalic
    };
    state.pendingModalSnapshot = makeSnapshot(pageItem);
    pageItem.annotations.push(txt);
    state.selectedAnnoId = txt.id;
    renderAnnotations();
    updatePropertiesBar();
    openTextModal(txt, true, '', state.pendingModalSnapshot);
  });

  el.btnDeleteCover.addEventListener('click', deleteSelectedAnnotation);

  // Modal de texto
  el.btnSaveTextModal.addEventListener('click', () => closeTextModal(true));
  el.btnCloseTextModal.addEventListener('click', () => closeTextModal(false));
  el.btnDeleteFromModal.addEventListener('click', () => {
    const id = state.editingTextId;
    const isNew = el.textModal.dataset.isNew === '1';
    const preSnap = state.pendingModalSnapshot;
    closeTextModal(false);
    const pageItem = getActivePageItem();
    if (pageItem && id) {
      const hadTarget = pageItem.annotations.some((a) => a.id === id);
      if (hadTarget) {
        if (!isNew && preSnap) commitSnapshotToUndo(preSnap);
        pageItem.annotations = pageItem.annotations.filter((a) => a.id !== id);
        if (state.selectedAnnoId === id) state.selectedAnnoId = null;
        renderAnnotations();
        updatePropertiesBar();
      }
    }
  });

  // Atajos de teclado Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z (ignorando campos de texto activos)
  document.addEventListener('keydown', (e) => {
    if (state.mode !== 'editor' || !state.pages.length) return;
    if (!el.textModal.classList.contains('hidden')) return;
    if (!el.compressModal.classList.contains('hidden')) return;

    const target = e.target;
    const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable)) {
      return;
    }

    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = (e.key || '').toLowerCase();
    if (key === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if ((key === 'y' && !e.shiftKey) || (key === 'z' && e.shiftKey)) {
      e.preventDefault();
      redo();
    }
  });

  // Reajuste suave al girar la tablet
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (state.mode !== 'editor' || !state.pages.length || state.zoomMode !== 'fit') return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => renderActiveEditorPage(), 180);
  });

  // =========================================================
  // PWA: SERVICE WORKER Y BOTÓN DE INSTALACIÓN ANDROID
  // =========================================================
  function updateOnlineBadge() {
    if (navigator.onLine) {
      el.offlineBadge.textContent = 'Listo offline';
      el.offlineBadge.classList.remove('offline');
    } else {
      el.offlineBadge.textContent = 'Modo sin conexión';
      el.offlineBadge.classList.add('offline');
    }
  }

  window.addEventListener('online', updateOnlineBadge);
  window.addEventListener('offline', updateOnlineBadge);
  updateOnlineBadge();

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    el.btnInstall.classList.remove('hidden');
  });

  el.btnInstall.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    el.btnInstall.classList.add('hidden');
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./service-worker.js').catch((err) => {
        console.warn('Service Worker no registrado:', err);
      });
    });
  }

  renderOrganizeView();
})();
