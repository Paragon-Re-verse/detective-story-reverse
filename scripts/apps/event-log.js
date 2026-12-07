import { format } from "../i18n.js";
import { LOG_EVENTS } from "../data/event-log.js";
import { getUserCharacterName } from "../data/transfers.js";
import { formatDateTime } from "./view-helpers.js";

/**
 * Журнал событий показывается боковой панелью окна ГМ (кнопка в шапке): лента выбранного игрока
 * или, в режиме библиотеки, всех участников. Здесь — подписи строк ленты.
 */

const EVENT_ICONS = {
  [LOG_EVENTS.found]: "fa-solid fa-magnifying-glass",
  [LOG_EVENTS.failed]: "fa-solid fa-circle-xmark",
  [LOG_EVENTS.transferSent]: "fa-solid fa-share",
  [LOG_EVENTS.transferAccepted]: "fa-solid fa-handshake",
  [LOG_EVENTS.transferDeclined]: "fa-solid fa-hand",
  [LOG_EVENTS.placedOnBoard]: "fa-solid fa-thumbtack",
  [LOG_EVENTS.shownInChat]: "fa-solid fa-comment",
  [LOG_EVENTS.granted]: "fa-solid fa-gift",
  [LOG_EVENTS.pinned]: "fa-solid fa-folder-plus",
  [LOG_EVENTS.caseClosed]: "fa-solid fa-lock",
  [LOG_EVENTS.caseReopened]: "fa-solid fa-lock-open",
  [LOG_EVENTS.levelOpened]: "fa-solid fa-layer-group"
};

/**
 * Строка ленты: время, иконка, кто, что.
 * @param {{type: string, at: number, details: object, user: User}} entry
 */
export function describeLogEntry(entry) {
  const details = entry.details ?? {};
  const clueList = (details.clues ?? []).map((clueName) => format("Common.Quoted", { text: clueName })).join(", ");
  let caseLabel = details.case ?? "";
  if (details.caseCode) {
    caseLabel = `${format("Case.CodeLabel", { code: details.caseCode })} ${format("Common.Quoted", { text: details.caseTitle ?? "" })}`;
  } else if (details.caseNumber !== undefined) {
    // Записи журнала до 1.3.0: у дел были номера.
    caseLabel = `${format("Case.NumberLabel", { number: details.caseNumber })} ${format("Common.Quoted", { text: details.caseTitle ?? "" })}`;
  }
  let textKey = `EventLog.Text.${entry.type}`;
  if (entry.type === LOG_EVENTS.failed && !details.max) textKey = "EventLog.Text.failedUnlimited";
  let actorName = entry.user.name;
  const characterName = getUserCharacterName(entry.user);
  if (characterName && characterName !== actorName) actorName = `${actorName} (${characterName})`;
  return {
    time: formatDateTime(entry.at),
    type: entry.type,
    icon: EVENT_ICONS[entry.type] ?? "fa-solid fa-circle-info",
    actor: actorName,
    isGameMaster: entry.user.isGM,
    text: format(textKey, { ...details, clues: clueList, case: caseLabel })
  };
}

/** Открыть журнал событий — панель окна ГМ. */
export async function openEventLog() {
  if (!game.user.isGM) return null;
  const { openGameMasterWindow } = await import("./gm-window.js");
  const application = openGameMasterWindow();
  application?.showJournal();
  return application;
}
