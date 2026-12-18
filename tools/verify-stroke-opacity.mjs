// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 每笔独立透明度端到端验证（CDP 驱动隐藏实例，不改前台）。
 *
 * 判据：
 *  ① 底栏有透明度滑杆，范围 20~100、步长 2、默认 92；
 *  ② 改滑杆后只改「下一笔」的 drawOpacity，已有笔迹不动；
 *  ③ 画两笔，各自 payload 的 o 分别是设定值，互不覆盖；
 *  ④ 画笔 → 橡皮 → 画笔后透明度保持；
 *  ⑤ 橡皮切段后残段仍保留原透明度。
 *
 * 用法：node tools/verify-stroke-opacity.mjs [端口]
 */

import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const PORT = process.argv[2] ?? '9290'

function cdp(expr) {
  const r = spawnSync('node', [join(root, 'scripts', 'cdp-eval.mjs'), PORT, expr], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000
  })
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const j = (s) => {
  try {
    return JSON.parse(String(s).split('\n').pop())
  } catch {
    return null
  }
}
const fails = []
const check = (ok, label, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  —— ' + detail : ''}`)
  if (!ok) fails.push(label)
}

console.log('=== 每笔独立透明度验证 ===\n')

/* 起手复位：清批注、回漫游、透明度回默认 */
console.log('① 复位并检查控件契约')
console.log(
  cdp(`(() => {
    const s = window.__store.getState();
    s.setRoam();
    s.clearAnnotations();
    s.setDrawOpacity(0.92);
    return '复位完成';
  })()`)
)
await sleep(300)

const slider = j(
  cdp(`(() => {
    const sl = document.querySelector('input[data-tb-id="pen-opacity"]');
    if (!sl) return JSON.stringify({ found: false });
    return JSON.stringify({
      found: true,
      min: sl.min, max: sl.max, step: sl.step,
      aria: sl.getAttribute('aria-label'),
      disabled: sl.disabled
    });
  })()`)
)
check(Boolean(slider?.found), '底栏存在透明度滑杆')
check(slider?.min === '20' && slider?.max === '100' && slider?.step === '2', '滑杆范围 20~100、步长 2',
  JSON.stringify(slider))
check(slider?.aria === '画笔透明度', '有无障碍标签')
check(slider?.disabled === true, '漫游态真禁用（不是 CSS 假禁用）')

/* 通过真实 input 事件设置，验证 UI → store 链路 */
console.log('\n② 滑杆改值只影响下一笔')
/* 先改 store / 派发事件；React 的重渲染是异步的，disabled 要下一帧再读 */
const afterSlide = j(
  cdp(`(() => {
    const sl = document.querySelector('input[data-tb-id="pen-opacity"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(sl, '40');
    sl.dispatchEvent(new Event('input', { bubbles: true }));
    sl.dispatchEvent(new Event('change', { bubbles: true }));
    window.__store.getState().setDrawMode(true);
    return JSON.stringify({
      drawOpacity: window.__store.getState().drawOpacity
    });
  })()`)
)
await sleep(250)
const sliderAfterMode = j(
  cdp(`(() => {
    const sl = document.querySelector('input[data-tb-id="pen-opacity"]');
    return JSON.stringify({
      readout: sl?.parentElement?.querySelector('output')?.textContent ?? '',
      disabled: sl?.disabled
    });
  })()`)
)
check(afterSlide?.drawOpacity === 0.4, '滑杆写入 store 的 drawOpacity=0.4', JSON.stringify(afterSlide))
check(sliderAfterMode?.disabled === false, '进入画笔后滑杆可用', JSON.stringify(sliderAfterMode))
check(sliderAfterMode?.readout === '40%', '读数显示 40%', sliderAfterMode?.readout)

/* 画第一笔：40% */
const box = j(
  cdp(`(() => {
    const el = document.querySelector('.pdf-page[data-page="1"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) });
  })()`)
)
if (!box) {
  console.log('✗ 找不到第 1 页，后续判据无法执行')
  process.exit(1)
}

const draw = async (x0, y0) => {
  console.log(
    cdp(`(() => {
      const pageEl = document.querySelector('.pdf-page[data-page="1"]');
      const mk = (t, x, y) => new PointerEvent(t, {
        bubbles: true, cancelable: true, composed: true,
        pointerId: 1, pointerType: 'pen', isPrimary: true,
        clientX: x, clientY: y, button: 0,
        buttons: t === 'pointerup' ? 0 : 1,
        pressure: t === 'pointerup' ? 0 : 0.5
      });
      pageEl.dispatchEvent(mk('pointerdown', ${x0}, ${y0}));
      for (let i = 1; i <= 8; i++) pageEl.dispatchEvent(mk('pointermove', ${x0} + i * 6, ${y0}));
      pageEl.dispatchEvent(mk('pointerup', ${x0 + 48}, ${y0}));
      return '一笔完成';
    })()`)
  )
  await sleep(350)
}

await draw(box.left + 90, box.top + 120)
const first = j(
  cdp(`(() => {
    const list = window.__store.getState().annotations;
    const last = list[list.length - 1];
    return JSON.stringify({ count: list.length, o: last ? JSON.parse(last.quote.slice(4)).o : null });
  })()`)
)
check(first?.o === 0.4, '第一笔 payload 写入 o=0.4', JSON.stringify(first))

/* 改到 80%，画第二笔；第一笔不能被回改 */
console.log('\n③ 第二笔独立 o=0.8，第一笔保持 0.4')
console.log(
  cdp(`(() => {
    window.__store.getState().setDrawOpacity(0.8);
    return '下一笔设为 80%';
  })()`)
)
await sleep(100)
await draw(box.left + 90, box.top + 160)
const second = j(
  cdp(`(() => {
    const list = window.__store.getState().annotations;
    const all = list.map((a) => a.quote?.startsWith('[笔迹]') ? JSON.parse(a.quote.slice(4)).o : null).filter((o) => o !== null);
    return JSON.stringify({ count: all.length, first: all[0], second: all[1] });
  })()`)
)
check(second?.first === 0.4 && second?.second === 0.8, '两笔各自保留自己的透明度', JSON.stringify(second))

/* 画笔 → 橡皮 → 画笔：penMemory 必须带回 opacity */
console.log('\n④ 切换橡皮后透明度保持')
const memory = j(
  cdp(`(() => {
    const s = window.__store.getState();
    s.setEraserMode(true);
    s.setRoam();
    s.setDrawMode(true);
    return JSON.stringify({ drawOpacity: window.__store.getState().drawOpacity });
  })()`)
)
check(memory?.drawOpacity === 0.8, '橡皮往返后仍是 0.8', JSON.stringify(memory))

/* 橡皮切段：残段保留原 o */
console.log('\n⑤ 橡皮切段保留透明度')
const erased = j(
  cdp(`(() => {
    const s = window.__store.getState();
    return JSON.stringify({ before: s.annotations.length });
  })()`)
)
console.log(
  cdp(`(() => {
    const pageEl = document.querySelector('.pdf-page[data-page="1"]');
    const mk = (t, x, y) => new PointerEvent(t, {
      bubbles: true, cancelable: true, composed: true,
      pointerId: 7, pointerType: 'pen', isPrimary: true,
      clientX: x, clientY: y, button: 0,
      buttons: t === 'pointerup' ? 0 : 1,
      pressure: t === 'pointerup' ? 0 : 0.5
    });
    const s = window.__store.getState();
    s.setEraserMode(true);
    pageEl.dispatchEvent(mk('pointerdown', ${box.left + 90 + 24}, ${box.top + 160}));
    pageEl.dispatchEvent(mk('pointerup', ${box.left + 90 + 24}, ${box.top + 160}));
    return '擦除完成';
  })()`)
)
await sleep(400)
const afterErase = j(
  cdp(`(() => {
    const list = window.__store.getState().annotations;
    const os = list
      .filter((a) => a.quote?.startsWith('[笔迹]'))
      .map((a) => JSON.parse(a.quote.slice(4)).o);
    return JSON.stringify({ count: list.length, os });
  })()`)
)
check(
  Array.isArray(afterErase?.os) && afterErase.os.length >= 2 && afterErase.os.every((o) => o === 0.4 || o === 0.8),
  '擦除后的残段透明度仍在合法值内',
  JSON.stringify(afterErase)
)

/* 复位，避免污染后续套件 */
await cdp(`(() => { const s = window.__store.getState(); s.setRoam(); s.clearAnnotations(); s.setDrawOpacity(0.92); return 'done'; })()`)

console.log(fails.length ? `\n✗ ${fails.length} 项未通过：\n   - ${fails.join('\n   - ')}` : '\n✓ 全部通过：每笔独立透明度成立')
process.exit(fails.length ? 1 : 0)
