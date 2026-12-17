/** 右键菜单：原生 contextmenu 在透明窗里由页面画（宿主禁了默认菜单）。 */

import { API_BASE, fetchJson } from './data';
import { openDashboard } from './bubbles';
import { closePet, currentPetSize, isPaused, setSize, SIZE_ORDER, SIZE_ZH, togglePause } from './controls';

let menuEl: HTMLDivElement | null = null;
let menuCloseTimer: number | null = null;

export function menuElement(): HTMLDivElement | null {
  return menuEl;
}

export function closeMenu(): void {
  if (menuCloseTimer !== null) {
    window.clearTimeout(menuCloseTimer);
    menuCloseTimer = null;
  }
  menuEl?.remove();
  menuEl = null;
}

export function initMenu(): void {
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    closeMenu();
    menuEl = document.createElement('div');
    menuEl.style.cssText =
      'position:absolute;z-index:9;background:#171717;color:#fafafa;border:1px solid #404040;' +
      'border-radius:8px;padding:4px;font:12px system-ui;min-width:120px;box-shadow:0 4px 12px rgba(0,0,0,.4)';

    const item = (label: string, fn: () => void): HTMLDivElement => {
      const el = document.createElement('div');
      el.textContent = label;
      el.style.cssText = 'padding:6px 10px;border-radius:5px;cursor:pointer';
      el.onmouseenter = () => (el.style.background = '#333');
      el.onmouseleave = () => (el.style.background = 'transparent');
      el.onclick = () => {
        closeMenu();
        fn();
      };
      return el;
    };

    menuEl.appendChild(item('打开 Dashboard', () => openDashboard(`${location.origin}/`)));

    // 批量显隐全部终端窗：服务端逐项目枚举目标后逐个 SW_HIDE/SHOW（失败隔离）。
    // 菜单行带胶囊计数——隐藏行显「当前可见 N 窗」、显示行显「当前隐藏 N 窗」，
    // 数是菜单打开那一刻异步拉的（GET 每目标一枪 powershell，~百 ms 量级）。
    const toggleTerminals = (visibility: 'hide' | 'show'): void => {
      void fetch(`${API_BASE}/terminals/visibility`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ visibility }),
      });
    };
    const visRow = (label: string, pillBg: string, pillColor: string, countKey: 'visible' | 'hidden', vis: 'hide' | 'show'): HTMLDivElement => {
      const pill = document.createElement('span');
      pill.textContent = '…';
      pill.style.cssText = `flex:none;margin-left:10px;padding:0 7px;border-radius:99px;font-size:10px;line-height:16px;background:${pillBg};color:${pillColor}`;
      const row = item(label, () => toggleTerminals(vis));
      row.style.cssText += 'display:flex;align-items:center;white-space:nowrap';
      row.appendChild(pill);
      void fetchJson<{ visible: number; hidden: number }>('/terminals/visibility').then((r) => {
        const n = r?.[countKey] ?? 0;
        pill.textContent = String(n);
        if (n === 0) pill.style.opacity = '0.45';
      });
      return row;
    };
    menuEl.appendChild(visRow('隐藏全部终端', 'rgba(63,185,80,.18)', '#7ee2a8', 'visible', 'hide'));
    menuEl.appendChild(visRow('显示全部终端', 'rgba(139,124,246,.2)', '#b6adff', 'hidden', 'show'));

    // 播放开关：图标表明「点下去会怎样」，文字表明「现在是什么」——悬停时文字
    // 也从状态改成动作，一眼看出这一下会停止还是开始。
    const runRow = document.createElement('div');
    runRow.style.cssText = 'padding:6px 10px;border-radius:5px;cursor:pointer;display:flex;align-items:center;gap:6px';
    const runIcon = document.createElement('span');
    runIcon.style.cssText = 'width:12px;height:12px;display:flex;align-items:center;justify-content:center';
    const runLabel = document.createElement('span');
    // 图标用 CSS 画（■/▶ 两个字符在不同字体里大小对不齐）：8×8 方块 / 8×10 三角
    const paintGlyph = (stopped: boolean): void => {
      runIcon.replaceChildren();
      const g = document.createElement('span');
      g.style.cssText = stopped
        ? 'width:8px;height:8px;border-radius:1px;background:#f85149'
        : 'width:0;height:0;border-left:8px solid #3fb950;border-top:5px solid transparent;border-bottom:5px solid transparent';
      runIcon.appendChild(g);
    };
    const syncRun = (hover: boolean): void => {
      paintGlyph(!isPaused());
      runLabel.textContent = isPaused() ? (hover ? '开始' : '已暂停') : (hover ? '停止' : '运行中');
    };
    syncRun(false);
    runRow.onpointerenter = () => {
      runRow.style.background = '#333';
      syncRun(true);
    };
    runRow.onpointerleave = () => {
      runRow.style.background = 'transparent';
      syncRun(false);
    };
    runRow.onclick = () => {
      closeMenu();
      togglePause();
    };
    runRow.append(runIcon, runLabel);
    menuEl.appendChild(runRow);

    // 尺寸：滑杆拖动即时生效（三档）
    const sizeRow = document.createElement('div');
    sizeRow.style.cssText = 'padding:4px 10px 8px;display:flex;flex-direction:column;gap:4px;cursor:default';
    sizeRow.onclick = (ev) => ev.stopPropagation();
    const sizeLabel = document.createElement('div');
    sizeLabel.textContent = `大小：${SIZE_ZH[currentPetSize()]}`;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(SIZE_ORDER.length - 1);
    slider.step = '1';
    slider.value = String(SIZE_ORDER.indexOf(currentPetSize()));
    slider.style.cssText = 'width:100%;margin:0;accent-color:#8b7cf6;cursor:pointer';
    slider.oninput = () => {
      const size = SIZE_ORDER[Number(slider.value)]!;
      sizeLabel.textContent = `大小：${SIZE_ZH[size]}`;
      setSize(size);
    };
    sizeRow.append(sizeLabel, slider);
    menuEl.appendChild(sizeRow);

    menuEl.appendChild(item('关闭宠物', () => closePet()));

    document.body.appendChild(menuEl);
    // 不给 left/top 时 absolute 会落到静态位置（canvas 之下），被 body 的
    // overflow:hidden 整块裁掉。放得下就左上角钉在鼠标处，放不下回弹进窗内。
    menuEl.style.left = `${e.clientX}px`;
    menuEl.style.top = `${e.clientY}px`;
    const mr = menuEl.getBoundingClientRect();
    menuEl.style.left = `${Math.max(0, Math.min(e.clientX, window.innerWidth - mr.width))}px`;
    menuEl.style.top = `${Math.max(0, Math.min(e.clientY, window.innerHeight - mr.height))}px`;
  });

  // 点菜单外的任何地方 → 立刻收起；光标离开窗口 → 稍等再收（窗口区域每帧
  // 可能被 SetWindowRgn 重设，会带出成对的 enter/leave，立刻收会自己把自己关掉）
  document.addEventListener('pointerdown', (e) => {
    if (menuEl && !menuEl.contains(e.target as Node)) closeMenu();
  });
  document.documentElement.addEventListener('mouseleave', () => {
    if (menuCloseTimer !== null) return;
    menuCloseTimer = window.setTimeout(() => {
      menuCloseTimer = null;
      closeMenu();
    }, 300);
  });
  document.documentElement.addEventListener('mouseenter', () => {
    if (menuCloseTimer !== null) {
      window.clearTimeout(menuCloseTimer);
      menuCloseTimer = null;
    }
  });
}
