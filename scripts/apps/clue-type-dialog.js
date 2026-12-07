import { MODULE_ID, TEMPLATE_PATH } from "../constants.js";
import { localize, format, fullKey } from "../i18n.js";
import { SETTING_KEYS } from "../settings.js";
import { saveCustomClueType, getClueType, getClueTypeList, deleteCustomClueType } from "../data/clue-types.js";
import { DetectiveApplication, openSingleton } from "./base-application.js";

const { DialogV2 } = foundry.applications.api;
const { renderTemplate } = foundry.applications.handlebars;

/**
 * Создать или изменить свой тип улики: название и иконка (файл выбирается или загружается).
 * @param {{id?: string, name?: string, icon?: string}} [existingType]
 * @returns {Promise<string|null>} id типа
 */
export async function editClueTypeDialog(existingType = {}) {
  const content = await renderTemplate(`${TEMPLATE_PATH}/apps/clue-type-dialog.hbs`, { clueType: existingType });
  let title = localize("ClueTypes.NewTitle");
  if (existingType.id) title = localize("ClueTypes.EditTitle");
  const formValues = await DialogV2.wait({
    window: { title, icon: "fa-solid fa-tags" },
    classes: ["detective-story"],
    content,
    buttons: [
      {
        action: "save",
        label: localize("Common.Save"),
        icon: "fa-solid fa-floppy-disk",
        default: true,
        callback: (event, button) => {
          const formObject = new foundry.applications.ux.FormDataExtended(button.form).object;
          return { name: String(formObject.name ?? ""), icon: String(formObject.icon ?? "") };
        }
      },
      { action: "cancel", label: localize("Common.Cancel"), icon: "fa-solid fa-xmark" }
    ],
    rejectClose: false
  });
  if (!formValues || typeof formValues !== "object") return null;
  if (!formValues.name.trim()) {
    ui.notifications.warn(localize("ClueTypes.NameRequired"));
    return null;
  }
  return saveCustomClueType({ id: existingType.id, name: formValues.name, icon: formValues.icon });
}

/**
 * Небольшое окно «Типы улик» (меню «Настройки» окна ГМ): встроенные типы только для просмотра,
 * свои можно добавлять, менять и удалять.
 */
export class ClueTypesWindow extends DetectiveApplication {
  static DEFAULT_OPTIONS = {
    id: "detective-story-clue-types",
    classes: ["dsr-ui", "clue-types-window"],
    window: { icon: "fa-solid fa-tags", title: fullKey("ClueTypes.WindowTitle"), resizable: true },
    position: { width: 420, height: 520 },
    actions: {
      newType: ClueTypesWindow.#onNewType,
      editType: ClueTypesWindow.#onEditType,
      deleteType: ClueTypesWindow.#onDeleteType
    }
  };

  static PARTS = {
    list: { template: `${TEMPLATE_PATH}/apps/clue-types.hbs`, scrollable: [".dsr-list"] }
  };

  /** @inheritDoc */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    return Object.assign(context, { clueTypes: getClueTypeList() });
  }

  /** @inheritDoc */
  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.subscribe("updateSetting", (setting) => {
      if (setting.key === `${MODULE_ID}.${SETTING_KEYS.clueTypes}`) this.queuePartRender("list");
    });
  }

  static async #onNewType() {
    await editClueTypeDialog();
  }

  static async #onEditType(event, target) {
    const clueType = getClueType(target.closest("[data-type-id]").dataset.typeId);
    if (!clueType.builtIn) await editClueTypeDialog(clueType);
  }

  static async #onDeleteType(event, target) {
    const clueType = getClueType(target.closest("[data-type-id]").dataset.typeId);
    if (clueType.builtIn) return;
    const confirmed = await DialogV2.confirm({
      window: { title: localize("ClueTypes.DeleteTitle") },
      content: `<p>${format("ClueTypes.DeleteConfirm", { name: foundry.utils.escapeHTML(clueType.name) })}</p>`,
      rejectClose: false
    });
    if (confirmed) await deleteCustomClueType(clueType.id);
  }
}

export function openClueTypesWindow() {
  if (!game.user.isGM) return null;
  return openSingleton("detective-story-clue-types", () => new ClueTypesWindow());
}
