import { localize } from "../i18n.js";
import { canEditSuspects } from "../permissions.js";
import { getCase, listCases } from "../data/cases.js";
import { getSuspect, listSuspects } from "../data/suspects.js";
import { toPickerItem } from "./view-helpers.js";

/**
 * Подозреваемые, которых при закрытии дела можно отправить в архив (п. 20): привязаны к делу, ещё не в архиве
 * и больше ни в одном открытом деле не участвуют.
 * @param {string} caseId
 */
export function listShelvingCandidates(caseId) {
  const caseData = getCase(caseId);
  if (!caseData || !canEditSuspects()) return [];
  const otherOpenCases = listCases({ includeClosed: false }).filter((entry) => entry.id !== caseId);
  return caseData.suspectIds
    .map((suspectId) => getSuspect(suspectId))
    .filter((suspect) => suspect && !suspect.shelved)
    .filter((suspect) => !otherOpenCases.some((entry) => entry.suspectIds.includes(suspect.id)));
}

/**
 * Подозреваемые для сетки выбора в формах: привязанные к делу — первыми, архивные скрыты до галочки
 * «Искать в архиве» (кроме уже выбранных).
 * @param {string[]} linkedIds
 * @param {Set<string>} selectedIds
 */
export function buildSuspectPickerItems(linkedIds, selectedIds) {
  return listSuspects()
    .sort((first, second) => Number(linkedIds.includes(second.id)) - Number(linkedIds.includes(first.id)))
    .map((suspect) => {
      let badge = "";
      if (suspect.shelved) badge = localize("Suspect.ShelvedBadge");
      return toPickerItem({
        id: suspect.id,
        name: suspect.name,
        img: suspect.portrait,
        tags: suspect.tags,
        selected: selectedIds.has(suspect.id),
        extra: suspect.shelved && !linkedIds.includes(suspect.id),
        badge
      });
    });
}
