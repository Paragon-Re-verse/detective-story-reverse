import { getSetting, setSetting, SETTING_KEYS } from "../settings.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * Базовое окно модуля: стандартное оформление Foundry, положение и размер запоминаются на клиенте,
 * подписки на хуки снимаются при закрытии.
 */
export class DetectiveApplication extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ["detective-story"],
    window: { resizable: true }
  };

  /** @type {[string, number][]} */
  #hookSubscriptions = [];

  /** @inheritDoc */
  _initializeApplicationOptions(options) {
    const applicationOptions = super._initializeApplicationOptions(options);
    const savedPosition = getSetting(SETTING_KEYS.windowPositions)?.[applicationOptions.id];
    if (savedPosition) Object.assign(applicationOptions.position, savedPosition);
    return applicationOptions;
  }

  /**
   * Подписка на хук на время жизни окна.
   * @param {string} hookName
   * @param {Function} handler
   */
  subscribe(hookName, handler) {
    const hookId = Hooks.on(hookName, handler);
    this.#hookSubscriptions.push([hookName, hookId]);
  }

  /** Части окна, ожидающие перерисовки. */
  #pendingParts = new Set();
  #flushPendingParts = foundry.utils.debounce(() => {
    const parts = [...this.#pendingParts];
    this.#pendingParts.clear();
    if (parts.length && this.rendered) this.render({ parts });
  }, 150);

  /**
   * Перерисовать только перечисленные части окна; изменения копятся 150 мс и уходят одним рендером.
   * @param {...string} partIds
   */
  queuePartRender(...partIds) {
    for (const partId of partIds) this.#pendingParts.add(partId);
    this.#flushPendingParts();
  }

  /** Поле ввода с фокусом (поиск) переживает перерисовку окна: фокус и курсор возвращаются после неё. */
  #pendingFocus = null;

  /** @inheritDoc */
  async _preRender(context, options) {
    await super._preRender(context, options);
    const activeElement = document.activeElement;
    if (!this.element?.contains(activeElement)) return;
    // Поле с data-field рисуется заново и ищется по имени; поле встроенного окна (панель) переносится — его ищем по ссылке.
    this.#pendingFocus = {
      field: activeElement.dataset?.field ?? null,
      element: activeElement,
      start: activeElement.selectionStart,
      end: activeElement.selectionEnd
    };
  }

  /** @inheritDoc */
  async _onRender(context, options) {
    await super._onRender(context, options);
    if (!this.#pendingFocus) return;
    const { field, element, start, end } = this.#pendingFocus;
    this.#pendingFocus = null;
    let fieldElement = null;
    if (field) fieldElement = this.element.querySelector(`[data-field="${field}"]`);
    else if (element.isConnected && this.element.contains(element)) fieldElement = element;
    if (!fieldElement || document.activeElement === fieldElement) return;
    fieldElement.focus();
    if (typeof start === "number" && typeof fieldElement.setSelectionRange === "function") fieldElement.setSelectionRange(start, end ?? start);
  }

  /**
   * Своё место в шапке окна, сразу после заголовка. Перетаскивание и сворачивание окна не начинаются
   * только с кнопок и полей; за свободное место шапку можно тянуть, как обычно.
   */
  createHeaderSlot() {
    const slotElement = document.createElement("div");
    slotElement.className = "dsr-header-slot";
    const stopOnControls = (event) => {
      if (event.target.closest("button, a, input, select, textarea, label, [data-action]")) event.stopPropagation();
    };
    slotElement.addEventListener("pointerdown", stopOnControls);
    slotElement.addEventListener("dblclick", stopOnControls);
    this.window.title.after(slotElement);
    this.headerSlot = slotElement;
  }

  /** @param {string} templatePath @param {object} headerContext */
  async renderHeaderSlot(templatePath, headerContext) {
    if (!this.headerSlot) return;
    this.headerSlot.innerHTML = await foundry.applications.handlebars.renderTemplate(templatePath, headerContext);
  }

  /** @inheritDoc */
  _onClose(options) {
    super._onClose(options);
    for (const [hookName, hookId] of this.#hookSubscriptions) Hooks.off(hookName, hookId);
    this.#hookSubscriptions = [];
    if (this.options.window?.positioned !== false) this.#rememberPosition();
  }

  #rememberPosition() {
    const { left, top, width, height } = this.position;
    const savedPositions = foundry.utils.deepClone(getSetting(SETTING_KEYS.windowPositions) ?? {});
    const rememberedPosition = { left, top };
    if (this.options.window?.resizable) {
      rememberedPosition.width = width;
      if (typeof height === "number") rememberedPosition.height = height;
    }
    savedPositions[this.id] = rememberedPosition;
    setSetting(SETTING_KEYS.windowPositions, savedPositions);
  }
}

/**
 * Окно, которое можно показать внутри другого окна (вкладка дела): без рамки и собственного положения,
 * элемент вставляется в заданный контейнер. Тот же класс в обычном режиме — отдельное окно.
 * @param {typeof DetectiveApplication} BaseApplication
 */
export function EmbeddedMixin(BaseApplication) {
  return class EmbeddedApplication extends BaseApplication {
    static DEFAULT_OPTIONS = {
      classes: ["embedded-panel"],
      window: { frame: false, positioned: false }
    };

    /** Вставить (или переставить после перерисовки хозяина) в контейнер. @param {HTMLElement} hostElement */
    attachTo(hostElement) {
      this.hostElement = hostElement;
      if (this.rendered && this.element.parentElement !== hostElement) hostElement.replaceChildren(this.element);
    }

    /** @inheritDoc */
    _insertElement(element) {
      if (!this.hostElement) return super._insertElement(element);
      this.hostElement.replaceChildren(element);
    }
  };
}

/**
 * Каждое окно — в одном экземпляре: повторный вызов выводит уже открытое.
 * @param {string} applicationId
 * @param {() => ApplicationV2} createApplication
 * @returns {ApplicationV2}
 */
export function openSingleton(applicationId, createApplication) {
  const existingApplication = foundry.applications.instances.get(applicationId);
  if (existingApplication) {
    existingApplication.render({ force: true });
    existingApplication.bringToFront();
    return existingApplication;
  }
  const application = createApplication();
  application.render({ force: true });
  return application;
}
