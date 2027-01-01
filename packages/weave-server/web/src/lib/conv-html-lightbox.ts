export const LIGHTBOX_CSS = `
.body img { max-width: 100%; height: auto; border-radius: 8px; border: 1px solid var(--line); vertical-align: middle; }
main img { cursor: zoom-in; }
body.lb-open { overflow: hidden; }
.lb { position: fixed; inset: 0; z-index: 100; display: none; align-items: center; justify-content: center; background: rgba(0,0,0,0.82); }
.lb.on { display: flex; }
.lb img { max-width: 92vw; max-height: 88vh; object-fit: contain; border-radius: 8px; box-shadow: 0 10px 40px rgba(0,0,0,0.55); cursor: grab; user-select: none; touch-action: none; transform-origin: center center; }
.lb-tools { position: absolute; top: 16px; right: 16px; display: flex; gap: 8px; z-index: 1; }
.lb button { border: 1px solid rgba(255,255,255,0.2); background: rgba(24,24,27,0.85); color: #e5e5e5; border-radius: 999px; height: 32px; min-width: 32px; padding: 0 10px; font: inherit; cursor: pointer; }
.lb button:hover { color: #fff; background: rgba(39,39,42,0.95); }
.lb-pct { position: absolute; bottom: 16px; left: 50%; transform: translateX(-50%); background: rgba(24,24,27,0.8); color: #a1a1aa; border-radius: 999px; padding: 2px 8px; font-size: 12px; }
`;

export const LIGHTBOX_SCRIPT = `(function(){
  var lb, im, pct, zoom = 1, ox = 0, oy = 0, drag = null, pinch = null;
  function apply() {
    im.style.transform = 'translate(' + ox + 'px,' + oy + 'px) scale(' + zoom + ')';
    pct.textContent = Math.round(zoom * 100) + '%';
  }
  function reset() { zoom = 1; ox = 0; oy = 0; apply(); }
  function close() {
    if (!lb) return;
    lb.classList.remove('on');
    document.body.classList.remove('lb-open');
    im.removeAttribute('src');
  }
  function dist(touches) {
    var a = touches[0], b = touches[1];
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }
  function ensure() {
    if (lb) return;
    lb = document.createElement('div');
    lb.className = 'lb';
    lb.innerHTML = '<div class="lb-tools"><button type="button" data-act="reset">100%</button><button type="button" data-act="close">×</button></div><img alt=""><div class="lb-pct">100%</div>';
    document.body.appendChild(lb);
    im = lb.querySelector('img');
    pct = lb.querySelector('.lb-pct');
    lb.addEventListener('click', function(e) {
      var act = e.target.getAttribute('data-act');
      if (e.target === lb || act === 'close') close();
      else if (act === 'reset') reset();
    });
    lb.addEventListener('wheel', function(e) {
      e.preventDefault();
      zoom = Math.min(8, Math.max(1, zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
      if (zoom <= 1) { ox = 0; oy = 0; }
      apply();
    }, { passive: false });
    im.addEventListener('dblclick', function(e) {
      e.stopPropagation();
      if (zoom > 1) reset();
      else { zoom = 2.5; apply(); }
    });
    im.addEventListener('click', function(e) { e.stopPropagation(); });
    im.addEventListener('pointerdown', function(e) {
      if (zoom <= 1) return;
      im.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX - ox, y: e.clientY - oy };
    });
    im.addEventListener('pointermove', function(e) {
      if (!drag || drag.id !== e.pointerId) return;
      ox = e.clientX - drag.x;
      oy = e.clientY - drag.y;
      apply();
    });
    im.addEventListener('pointerup', function() { drag = null; });
    im.addEventListener('pointercancel', function() { drag = null; });
    im.addEventListener('touchstart', function(e) {
      if (e.touches.length === 2) { drag = null; pinch = { d: dist(e.touches), z: zoom }; }
    }, { passive: true });
    im.addEventListener('touchmove', function(e) {
      if (e.touches.length === 2 && pinch) {
        e.preventDefault();
        zoom = Math.min(8, Math.max(1, pinch.z * dist(e.touches) / pinch.d));
        apply();
      }
    }, { passive: false });
    im.addEventListener('touchend', function() { pinch = null; });
  }
  document.addEventListener('click', function(e) {
    var t = e.target;
    if (!t || t.tagName !== 'IMG' || !t.closest('main')) return;
    e.preventDefault();
    ensure();
    reset();
    im.src = t.currentSrc || t.src;
    im.alt = t.alt || '';
    lb.classList.add('on');
    document.body.classList.add('lb-open');
  });
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && lb && lb.classList.contains('on')) close();
  });
})();`;
