/* Global image viewer powered by Viewer.js (MIT, self-hosted).
 * Supports zoom in/out, scroll-wheel & pinch zoom, pan/drag, 1:1, reset,
 * rotate left/right, flip horizontal/vertical, and keyboard navigation.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.MewImageViewer && window.MewImageViewer.__mewpocket) return;

  const instances = new WeakMap();
  let modalViewer = null;
  let modalImg = null;

  const BASE_OPTIONS = {
    navbar: false,
    title: true,
    backdrop: true,
    button: true,
    keyboard: true,
    movable: true,
    zoomable: true,
    rotatable: true,
    scalable: true,
    transition: true,
    zoomRatio: 0.25,
    minZoomRatio: 0.1,
    maxZoomRatio: 10,
    toolbar: {
      zoomIn: 1,
      zoomOut: 1,
      oneToOne: 1,
      reset: 1,
      prev: 0,
      play: 0,
      next: 0,
      rotateLeft: 1,
      rotateRight: 1,
      flipHorizontal: 1,
      flipVertical: 1,
    },
  };

  function detach(img) {
    if (!img) return;
    const inst = instances.get(img);
    if (inst) {
      try { inst.destroy(); } catch { /* noop */ }
      instances.delete(img);
    }
  }

  function attach(img, opts) {
    if (!img || typeof window.Viewer !== 'function') return null;
    detach(img);
    try {
      const inst = new window.Viewer(img, {
        ...BASE_OPTIONS,
        inline: Boolean(opts && opts.inline),
        button: opts && opts.inline ? false : true,
        title: opts && opts.title !== undefined ? opts.title : true,
        minHeight: (opts && opts.minHeight) || 360,
        ...(opts || {}),
      });
      instances.set(img, inst);
      return inst;
    } catch (err) {
      console.warn('[image-viewer] init failed:', err && err.message || err);
      return null;
    }
  }

  function closeModal() {
    if (modalViewer) {
      try { modalViewer.destroy(); } catch { /* noop */ }
      modalViewer = null;
    }
    if (modalImg && modalImg.parentNode) {
      try { modalImg.parentNode.removeChild(modalImg); } catch { /* noop */ }
    }
    modalImg = null;
  }

  function open(url, alt) {
    if (!url || typeof window.Viewer !== 'function') return false;
    closeModal();
    const img = document.createElement('img');
    img.src = String(url);
    img.alt = String(alt || '');
    img.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:0;';
    document.body.appendChild(img);
    modalImg = img;
    try {
      modalViewer = new window.Viewer(img, {
        ...BASE_OPTIONS,
        inline: false,
        hidden() { closeModal(); },
      });
      modalViewer.show();
      return true;
    } catch {
      closeModal();
      return false;
    }
  }

  window.MewImageViewer = {
    __mewpocket: true,
    attach,
    detach,
    open,
    close: closeModal,
  };
})();
