import { MODULE_ID, BOARD_ASSET_PATH } from "../constants.js";
import { localize, format } from "../i18n.js";
import { getClueTemplate } from "../data/clue-templates.js";
import { getClueType } from "../data/clue-types.js";
import { isBoardScene } from "../board/board-scenes.js";
import { describeCheck } from "./focus-mode.js";

/**
 * Улика из библиотеки становится зоной поиска на сцене: прозрачный тайл с этой уликой и её настройками
 * обнаружения. Два способа:
 *  - перетащить улику на сцену (п. 6) — зона 2×2 клетки в точке броска;
 *  - режим выставления: окно ГМ сворачивается, под курсором — силуэт будущего тайла, колесо меняет размер,
 *    ЛКМ ставит зону, Esc или ПКМ — отмена.
 * На сцене-доске зоны не создаются.
 */

export const TEMPLATE_CANVAS_DROP_TYPE = "DetectiveStoryTemplate";
const ZONE_TILE_IMAGE = `${BOARD_ASSET_PATH}/zone-transparent.webp`;
const DEFAULT_SIZE_IN_CELLS = 2;
const MIN_SIZE_IN_CELLS = 1;
const MAX_SIZE_IN_CELLS = 6;
const PREVIEW_COLOR = 0x3fbf6f;
const PREVIEW_DASH = 14;
const PREVIEW_GAP = 8;

export function registerTemplateDropOnCanvas() {
  Hooks.on("dropCanvasData", (canvasInstance, dropData) => {
    if (dropData?.type !== TEMPLATE_CANVAS_DROP_TYPE) return;
    if (!game.user.isGM || isBoardScene(canvasInstance.scene)) return false;
    const size = canvas.grid.size * DEFAULT_SIZE_IN_CELLS;
    createZoneTile(dropData.templateId, { x: dropData.x - size / 2, y: dropData.y - size / 2, size });
    return false;
  });
}

/**
 * @param {string} templateId
 * @param {{x: number, y: number, size: number}} rectangle - левый верхний угол и сторона в координатах сцены
 */
async function createZoneTile(templateId, { x, y, size }) {
  const template = getClueTemplate(templateId);
  const scene = canvas?.scene;
  if (!template || !scene) return;
  await scene.createEmbeddedDocuments("Tile", [{
    x: Math.round(x),
    y: Math.round(y),
    width: size,
    height: size,
    texture: { src: ZONE_TILE_IMAGE },
    flags: { [MODULE_ID]: { zone: { templateId, detection: foundry.utils.deepClone(template.detection), requires: [] } } }
  }]);
  ui.notifications.info(format("Zone.CreatedFromDrop", { clue: template.name }));
}

/** Почему сейчас нельзя выставить зону (ключ причины) или null. */
export function getZonePlacementBlocker() {
  if (!canvas?.ready || !canvas.scene) return "Zone.Place.NoScene";
  if (isBoardScene(canvas.scene)) return "Zone.Place.BoardScene";
  return null;
}

/** Текущий режим выставления (один на клиент). */
let activePlacement = null;

/**
 * Режим выставления улики на текущую сцену (только ГМ).
 * @param {string} templateId
 * @param {{application?: foundry.applications.api.ApplicationV2}} [options] - окно, которое свернуть на время режима
 */
export function startZonePlacement(templateId, { application } = {}) {
  if (!game.user.isGM) return;
  const template = getClueTemplate(templateId);
  if (!template) return;
  const blocker = getZonePlacementBlocker();
  if (blocker) {
    ui.notifications.warn(localize(blocker));
    return;
  }
  activePlacement?.finish();
  activePlacement = new ZonePlacement(template, application);
  activePlacement.begin();
}

class ZonePlacement {
  /** @param {object} template @param {foundry.applications.api.ApplicationV2} [application] */
  constructor(template, application) {
    this.template = template;
    this.application = application ?? null;
    this.minimizedApplication = false;
    this.sizeInCells = DEFAULT_SIZE_IN_CELLS;
    this.point = null;
    this.freePlacement = false;
    this.preview = null;
    this.hintElement = null;
    this.sizeElement = null;
    this.tearDownHookId = null;
    this.listeners = [
      ["pointermove", (event) => this.#onPointerMove(event), { capture: true }],
      ["pointerdown", (event) => this.#onPointerDown(event), { capture: true }],
      ["contextmenu", (event) => this.#onContextMenu(event), { capture: true }],
      ["wheel", (event) => this.#onWheel(event), { capture: true, passive: false }],
      ["keydown", (event) => this.#onKey(event), { capture: true }],
      ["keyup", (event) => this.#onKey(event), { capture: true }]
    ];
  }

  begin() {
    if (this.application?.rendered && !this.application.minimized) {
      this.application.minimize();
      this.minimizedApplication = true;
    }
    this.preview = new PIXI.Graphics();
    this.preview.eventMode = "none";
    canvas.controls.addChild(this.preview);
    this.#buildHint();
    for (const [eventName, handler, options] of this.listeners) window.addEventListener(eventName, handler, options);
    this.tearDownHookId = Hooks.on("canvasTearDown", () => this.finish());
    const mousePosition = canvas.mousePosition;
    if (mousePosition) {
      this.point = { x: mousePosition.x, y: mousePosition.y };
      this.#draw();
    }
  }

  finish() {
    for (const [eventName, handler, options] of this.listeners) window.removeEventListener(eventName, handler, options);
    if (this.tearDownHookId !== null) Hooks.off("canvasTearDown", this.tearDownHookId);
    this.tearDownHookId = null;
    if (this.preview && !this.preview.destroyed) this.preview.destroy();
    this.preview = null;
    this.hintElement?.remove();
    this.hintElement = null;
    if (this.minimizedApplication && this.application?.rendered) this.application.maximize();
    this.minimizedApplication = false;
    if (activePlacement === this) activePlacement = null;
  }

  /** Событие над самой сценой, а не над окнами и панелями интерфейса. */
  #isOverCanvas(event) {
    return event.target === canvas.app?.view;
  }

  #onPointerMove(event) {
    this.freePlacement = event.shiftKey;
    if (!this.#isOverCanvas(event)) return;
    this.point = toCanvasPoint(event.clientX, event.clientY);
    this.#draw();
  }

  #onPointerDown(event) {
    if (!this.#isOverCanvas(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.button === 2) {
      this.finish();
      return;
    }
    if (event.button !== 0) return;
    this.freePlacement = event.shiftKey;
    this.point = toCanvasPoint(event.clientX, event.clientY);
    const rectangle = this.#rectangle();
    const templateId = this.template.id;
    this.finish();
    createZoneTile(templateId, rectangle);
  }

  #onContextMenu(event) {
    if (!this.#isOverCanvas(event)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  /** Колесо над сценой меняет размер силуэта; масштаб сцены в режиме не меняется. */
  #onWheel(event) {
    if (!this.#isOverCanvas(event)) return;
    event.preventDefault();
    event.stopPropagation();
    let step = 1;
    if (event.deltaY > 0) step = -1;
    this.sizeInCells = Math.clamp(this.sizeInCells + step, MIN_SIZE_IN_CELLS, MAX_SIZE_IN_CELLS);
    this.#updateSizeText();
    this.#draw();
  }

  #onKey(event) {
    if (event.type === "keydown" && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.finish();
      return;
    }
    if (event.key !== "Shift") return;
    this.freePlacement = event.type === "keydown";
    this.#draw();
  }

  /** Тайл под курсором: по клеткам сетки, с Shift (или на сцене без сетки) — центр ровно под курсором. */
  #rectangle() {
    const cellSize = canvas.grid.size;
    const size = cellSize * this.sizeInCells;
    const corner = { x: this.point.x - size / 2, y: this.point.y - size / 2 };
    if (this.freePlacement || canvas.grid.isGridless) return { x: corner.x, y: corner.y, size };
    // Угол клетки, в которую попадает центр левой верхней клетки силуэта.
    const snapped = canvas.grid.getTopLeftPoint({ x: corner.x + cellSize / 2, y: corner.y + cellSize / 2 });
    return { x: snapped.x, y: snapped.y, size };
  }

  /** Полупрозрачный зелёный фон и пунктирный край. */
  #draw() {
    if (!this.preview || !this.point) return;
    const { x, y, size } = this.#rectangle();
    const graphics = this.preview;
    graphics.clear();
    graphics.beginFill(PREVIEW_COLOR, 0.18);
    graphics.drawRect(x, y, size, size);
    graphics.endFill();
    graphics.lineStyle(3, PREVIEW_COLOR, 0.95);
    const corners = [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]];
    for (let index = 0; index < 4; index++) {
      drawDashedLine(graphics, corners[index], corners[index + 1]);
    }
  }

  /** Табличка вверху экрана: улика и тип, размер, проверка и сложность, клавиши. */
  #buildHint() {
    const template = this.template;
    const clueType = getClueType(template.typeId);
    const detection = template.detection;
    const escape = foundry.utils.escapeHTML;
    const hintElement = document.createElement("div");
    hintElement.className = "dsr-ui dsr-placement-hint";
    hintElement.setAttribute("role", "status");
    hintElement.innerHTML = `
      <div class="ph-row">
        <span class="ph-clue"><img src="${escape(clueType.icon)}" alt="" draggable="false"><strong>${escape(template.name)}</strong><span class="ph-muted">${escape(clueType.name)}</span></span>
        <span class="ph-keys">${escape(localize("Zone.Place.Keys"))}</span>
      </div>
      <div class="ph-row">
        <span class="ph-size"><i class="fa-solid fa-vector-square" inert></i><span data-size></span></span>
        <span class="ph-check"><i class="fa-solid fa-dice-d20" inert></i><span>${escape(format("Zone.Place.Check", { check: describeCheck(detection.check), dc: detection.dc }))}</span></span>
      </div>`;
    document.body.append(hintElement);
    this.hintElement = hintElement;
    this.sizeElement = hintElement.querySelector("[data-size]");
    this.#updateSizeText();
  }

  #updateSizeText() {
    if (!this.sizeElement) return;
    this.sizeElement.textContent = format("Zone.Place.Size", { cells: this.sizeInCells });
  }
}

/** Экранные координаты → координаты сцены. */
function toCanvasPoint(clientX, clientY) {
  if (typeof canvas.canvasCoordinatesFromClient === "function") return canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
  const bounds = canvas.app.view.getBoundingClientRect();
  return canvas.stage.worldTransform.applyInverse({ x: clientX - bounds.left, y: clientY - bounds.top });
}

/** @param {PIXI.Graphics} graphics @param {number[]} from @param {number[]} to */
function drawDashedLine(graphics, [fromX, fromY], [toX, toY]) {
  const length = Math.hypot(toX - fromX, toY - fromY);
  if (!length) return;
  const stepX = (toX - fromX) / length;
  const stepY = (toY - fromY) / length;
  for (let offset = 0; offset < length; offset += PREVIEW_DASH + PREVIEW_GAP) {
    const dashEnd = Math.min(offset + PREVIEW_DASH, length);
    graphics.moveTo(fromX + stepX * offset, fromY + stepY * offset);
    graphics.lineTo(fromX + stepX * dashEnd, fromY + stepY * dashEnd);
  }
}
