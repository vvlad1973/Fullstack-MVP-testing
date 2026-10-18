/**
 * @module gen-simed/devices
 * @description Inspector panels for devices: one device (preset, type, screen, screenshot size, scale limits, start),
 * the «Устройства» list with priority and the preset menu, and a device folder inside a stage.
 */
import { SCENE_TITLE, ic, btn, ibtn, sel, inp, ff, row, col, grow, txt, grid, tag } from './lib.mjs';
import { phead, DEVICES } from './shell.mjs';

/** Presets grouped by device type, as in the DevTools device list. */
export const PRESETS = [
  ['Компьютер', [['Ноутбук', '1366 × 768', 1], ['Ноутбук HD+', '1536 × 864', 1.25], ['Монитор Full HD', '1920 × 1080', 1], ['Монитор WUXGA', '1920 × 1200', 1], ['Монитор QHD', '2560 × 1440', 1]]],
  ['Планшет', [['iPad Mini', '768 × 1024', 2], ['iPad Air', '820 × 1180', 2], ['iPad Pro 12,9', '1024 × 1366', 2]]],
  ['Телефон', [['iPhone SE', '375 × 667', 2], ['iPhone 14 Pro', '393 × 852', 3], ['Pixel 7', '412 × 915', 2.625]]],
];

/**
 * Scale sample: a fragment of the list screenshot at the given scale.
 * @param {number} k scale factor
 * @returns {string}
 */
const sample = (k) => `<div class="ou-stack ou-stack--gap-1"><div class="tb-simed-sample"><img src="/docs/specs/sim-scenario/example/media/list.png" alt="" style="width:${Math.round(1920 * k)}px;left:${-Math.round(372 * k)}px;top:${-Math.round(330 * k)}px" /></div>${txt(`${Math.round(k * 100)} %`, 'caption tone-muted')}</div>`;

const PRESET_OPTS = PRESETS.flatMap(([, list]) => list.map(([n, s]) => `${n} · ${s}`)).concat(['Своё устройство']);

/**
 * Device properties (the part before optimum and routes).
 * @param {{id?: string, empty?: boolean}} [o]
 * @returns {string}
 */
export function deviceProps(o = {}) {
  const d = DEVICES.find((x) => x.id === (o.id ?? 'wuxga'));
  const start = o.empty ? sel('Сцен пока нет', [], { label: 'Старт', dis: true }) : sel('Рабочий стол', Object.values(SCENE_TITLE), { label: 'Старт' });
  return `${phead('Сценарий › Устройства', d.title)}
${ff('Предустановка', sel(`${d.title} · ${d.size}`, PRESET_OPTS, { label: 'Предустановка' }))}
<div class="ou-formgroup ou-formgroup--two" style="grid-template-columns:repeat(2,minmax(0,1fr))">${ff('Тип', txt('Компьютер: мышь и клавиатура', 'body-s'))}${ff('Экран', txt(`${d.size} CSS px · DPR 1`, 'body-s'))}</div>
${ff('Размер скриншотов, px', txt(d.size, 'body-m'))}
${ff('Масштаб в плеере, %', `<div class="ou-lgrid ou-lgrid--cols-2 ou-lgrid--gap-1">${inp('60', { affix: 'от', label: 'Масштаб от', ph: 'без предела' })}${inp('150', { affix: 'до', label: 'Масштаб до', ph: 'без предела' })}</div>`)}
<div class="ou-lgrid ou-lgrid--cols-2 ou-lgrid--gap-1">${sample(0.6)}${sample(1.5)}</div>
${ff('Приоритет', txt(o.prio ?? '1 из 1 в списке «Устройства»', 'body-s'))}
${ff('Стартовая сцена', start)}`;
}

/**
 * «Устройства» list in priority order, with the preset menu open.
 * @param {{menu?: boolean, two?: boolean}} [o]
 * @returns {string}
 */
export function devicesPanel(o = {}) {
  // Order in the list is the priority; the screen size sits under the name, so the list fits the inspector.
  const list = (o.two ? DEVICES : DEVICES.slice(0, 1)).map((d) => [ic('grip-vertical', 14), `<div class="ou-stack ou-stack--gap-0">${txt(d.title, 'body-s')}${txt(d.size, 'caption tone-muted')}</div>`, ibtn('trash-2', 'Убрать устройство')]);
  const menu = o.menu ? `<div class="ou-menu ou-menu--sm" role="menu" aria-label="Предустановки" style="position:absolute;left:0;top:calc(100% + var(--ou-space-1));z-index:50;white-space:nowrap">${PRESETS.map(([t, items]) => `<div class="ou-menu__label">${t}</div>${items.map(([n, s]) => `<button type="button" class="ou-menu__item" role="menuitem"><span class="ou-menu__item-text"><span class="ou-menu__item-title">${n}</span></span><span class="ou-menu__item-meta">${s}</span></button>`).join('')}`).join('')}<div class="ou-menu__divider"></div><button type="button" class="ou-menu__item" role="menuitem"><span class="ou-menu__item-ico">${ic('plus', 16)}</span><span class="ou-menu__item-text"><span class="ou-menu__item-title">Своё устройство…</span></span></button></div>` : '';
  // Adding is the «+» of the «Устройства» row; its presets menu opens there (o.menu returns only the menu).
  if (o.menu === 'only') return menu;
  return phead('Сценарий', 'Устройства');
}

/**
 * Device folder inside a stage: its scenes or an empty placeholder with actions.
 * @returns {string}
 */
export function stageDevicePanel() {
  return `${phead('Регистрация', 'Ноутбук')}
${col(`${btn('Загрузить скриншоты 1366 × 768', { v: 'secondary', s: 's', icon: 'upload' })}`, 1)}`;
}

void grow;
