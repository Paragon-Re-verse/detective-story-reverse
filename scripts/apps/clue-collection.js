import { localize, format } from "../i18n.js";
import { getClueType } from "../data/clue-types.js";
import { listPlayerClues, CLUE_SOURCES } from "../data/player-clues.js";
import { listCases, listActiveCasesFor, buildCaseIndex, canSeeCase, CASE_STATUS } from "../data/cases.js";
import { buildCaseClueSets } from "../data/case-progress.js";
import { describeLevelProgress } from "../data/clue-levels.js";
import { getFolderScope, isImageIcon, FOLDER_SCOPES } from "../data/clue-folders.js";
import { resolveFolderId, getFolderPath, buildFolderNodes, flattenFolderNodes } from "../data/folder-tree.js";
import { matchesSelectedFolder, validateSelectedFolder, ALL_FOLDERS } from "./folder-tree.js";

/**
 * Улики одного игрока для окна ГМ и списка улик: фильтр по делу, поиск, папка, группы (по делам, по папкам, без групп),
 * строки или плитка. Окна только хранят состояние и вставляют partial dsr-clue-collection.
 */

export const CURRENT_CASES = "current";
export const ALL_CLUES = "all";
export const GROUP_MODES = ["case", "folder", "none"];
export const VIEW_MODES = { list: "list", grid: "grid" };
export const SORT_MODES = ["received", "name", "type", "case"];

const NO_CASE_GROUP = "__nocase";
const NO_FOLDER_GROUP = "__nofolder";
const NOTES_PREVIEW_LENGTH = 160;
const COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

/**
 * Варианты фильтра «Дела»: текущие дела игрока, каждое его открытое дело, все улики.
 * @param {User} ownerUser
 * @param {string} selectedValue
 */
export function buildCaseFilterOptions(ownerUser, selectedValue) {
  const options = [{ value: CURRENT_CASES, label: localize("ClueCollection.CurrentCases") }];
  for (const caseData of listActiveCasesFor(ownerUser)) {
    options.push({ value: `case:${caseData.id}`, label: format("ClueCollection.CaseOption", { code: caseData.code, title: caseData.title }) });
  }
  options.push({ value: ALL_CLUES, label: localize("ClueCollection.AllClues") });
  for (const option of options) option.selected = option.value === selectedValue;
  return options;
}

/** Выбранное дело закрыли или удалили — фильтр возвращается к текущим делам. */
export function validateCaseFilter(ownerUser, caseFilter) {
  if (caseFilter === CURRENT_CASES || caseFilter === ALL_CLUES) return caseFilter;
  const caseId = String(caseFilter ?? "").replace(/^case:/, "");
  if (listActiveCasesFor(ownerUser).some((caseData) => caseData.id === caseId)) return caseFilter;
  return CURRENT_CASES;
}

/** Подписи «Сначала новые», «По названию»… @param {string} selectedValue */
export function buildSortOptions(selectedValue) {
  return SORT_MODES.map((value) => ({ value, label: localize(`ClueList.Sort.${value}`), selected: value === selectedValue }));
}

/** Подписи группировки. @param {string} selectedValue */
export function buildGroupOptions(selectedValue) {
  return GROUP_MODES.map((value) => ({ value, label: localize(`ClueCollection.Group.${value}`), selected: value === selectedValue }));
}

/**
 * Откуда улика: «найдена на сцене», «выдал ГМ», «от Эли».
 * @param {object} playerClue
 */
export function describeClueSource(playerClue) {
  const source = playerClue.receivedFrom?.source;
  if (source === CLUE_SOURCES.player) return format("ClueCollection.Source.player", { name: playerClue.receivedFrom.name || "?" });
  if (source === CLUE_SOURCES.gameMaster) return localize("ClueCollection.Source.gm");
  return localize("ClueCollection.Source.zone");
}

/**
 * Дела, в которые входит каждая улика (прикреплённые и из источников дела).
 * @returns {Map<string, object[]>}
 */
function indexCluesByCase(cases, caseClueSets) {
  const clueCases = new Map();
  for (const caseData of cases) {
    for (const originId of caseClueSets.sets.get(caseData.id) ?? []) {
      if (!clueCases.has(originId)) clueCases.set(originId, []);
      clueCases.get(originId).push(caseData);
    }
  }
  return clueCases;
}

/**
 * Собрать список улик игрока.
 * @param {User} ownerUser
 * @param {object} state
 * @param {string} state.caseFilter - current, all или case:<id>
 * @param {string} state.search - уже в нижнем регистре
 * @param {string} state.folderId - выбранная папка дерева
 * @param {string} state.group - case, folder, none
 * @param {string} state.view - list, grid
 * @param {string} [state.sort]
 * @param {string} [state.typeFilter]
 * @param {Set<string>} state.selectedIds
 * @param {Set<string>} state.collapsedGroups
 * @param {object} flags - что показывать в строках: asGameMaster, isOwnList, boardAvailable
 */
export function buildClueCollection(ownerUser, state, flags) {
  const scope = getFolderScope(FOLDER_SCOPES.user, ownerUser.id);
  const folders = scope?.readFolders() ?? {};
  const folderId = validateSelectedFolder(folders, state.folderId ?? ALL_FOLDERS);
  const caseFilter = validateCaseFilter(ownerUser, state.caseFilter);
  const allCases = listCases().filter((caseData) => canSeeCase(caseData, ownerUser));
  const activeCases = allCases.filter((caseData) => caseData.status === CASE_STATUS.open);
  const caseClueSets = buildCaseClueSets();
  const clueCases = indexCluesByCase(allCases, caseClueSets);
  const pinIndex = buildCaseIndex();

  let filterCases = null;
  if (caseFilter === CURRENT_CASES) filterCases = activeCases;
  if (caseFilter.startsWith("case:")) filterCases = activeCases.filter((caseData) => `case:${caseData.id}` === caseFilter);
  const filterCaseIds = new Set((filterCases ?? []).map((caseData) => caseData.id));

  const allClues = listPlayerClues(ownerUser);
  const searching = Boolean(state.search);
  const rows = [];
  for (const playerClue of allClues) {
    const cases = clueCases.get(playerClue.originId) ?? [];
    // «Текущие дела» показывают и улики вне всех дел — иначе новая улика пропала бы из виду.
    if (filterCases) {
      const inFilter = cases.some((caseData) => filterCaseIds.has(caseData.id));
      const outsideCases = caseFilter === CURRENT_CASES && !caseClueSets.inAnyCase.has(playerClue.originId);
      if (!inFilter && !outsideCases) continue;
    }
    const clueType = getClueType(playerClue.typeId);
    if (state.typeFilter && playerClue.typeId !== state.typeFilter) continue;
    const searchIndex = [playerClue.name, ...(playerClue.tags ?? [])].join(" ").toLocaleLowerCase(game.i18n.lang);
    if (searching && !searchIndex.includes(state.search)) continue;
    // Поиск идёт по всем папкам (п. 21): у найденной улики видно, в какой она папке.
    if (!searching && !matchesSelectedFolder(folders, playerClue.folderId ?? null, folderId)) continue;
    rows.push(buildRow(playerClue, { clueType, cases, filterCaseIds, folders, pinIndex, state, flags }));
  }
  sortRows(rows, state.sort);

  const groups = groupRows(rows, state.group, folders, state.collapsedGroups ?? new Set());
  const isGrid = state.view === VIEW_MODES.grid;
  return {
    groups,
    total: allClues.length,
    visibleCount: rows.length,
    isEmpty: allClues.length === 0,
    isNoMatch: allClues.length > 0 && rows.length === 0,
    isGrid,
    folderId,
    caseFilter,
    ...flags
  };
}

/** Строка (или карточка) улики. */
function buildRow(playerClue, { clueType, cases, filterCaseIds, folders, pinIndex, state, flags }) {
  const folderPath = getFolderPath(folders, playerClue.folderId);
  const folderName = folderPath.split(" / ").pop() || localize("ClueFolders.None");
  const levelProgress = describeLevelProgress(playerClue);
  let levels = "";
  if (levelProgress.total > 1) levels = `${levelProgress.open}/${levelProgress.total}`;
  // На значке — дело из фильтра, иначе первое открытое, иначе первое.
  const badgeCase = cases.find((caseData) => filterCaseIds.has(caseData.id))
    ?? cases.find((caseData) => caseData.status === CASE_STATUS.open)
    ?? cases[0]
    ?? null;
  const notesText = String(playerClue.notes ?? "").trim();
  let notesPreview = notesText.slice(0, NOTES_PREVIEW_LENGTH);
  if (notesText.length > NOTES_PREVIEW_LENGTH) notesPreview += "…";
  return {
    originId: playerClue.originId,
    name: playerClue.name,
    img: playerClue.img,
    typeId: playerClue.typeId,
    typeName: clueType.name,
    typeIcon: clueType.icon,
    isNew: Boolean(playerClue.isNew),
    checked: state.selectedIds?.has(playerClue.originId) ?? false,
    line2: `${folderName} · ${describeClueSource(playerClue)}`,
    path: folderPath || localize("ClueFolders.None"),
    folderId: resolveFolderId(folders, playerClue.folderId),
    caseId: badgeCase?.id ?? null,
    caseCode: badgeCase?.code ?? "",
    caseClosed: badgeCase?.status === CASE_STATUS.closed,
    caseTitle: cases.map((caseData) => format("ClueCollection.CaseOption", { code: caseData.code, title: caseData.title })).join("\n"),
    caseSortCode: badgeCase?.code ?? "￿",
    levels,
    levelsTitle: format("ClueCollection.LevelsTitle", { levels }),
    locked: (pinIndex.get(playerClue.originId) ?? []).some((caseData) => caseData.status === CASE_STATUS.closed),
    hasNotes: Boolean(flags.isOwnList) && notesText.length > 0,
    notesPreview,
    receivedAt: playerClue.receivedAt ?? 0,
    cases
  };
}

/** @param {object[]} rows @param {string} sortMode */
function sortRows(rows, sortMode) {
  const byName = (first, second) => first.name.localeCompare(second.name, game.i18n.lang);
  const comparators = {
    received: (first, second) => second.receivedAt - first.receivedAt,
    name: byName,
    type: (first, second) => first.typeName.localeCompare(second.typeName, game.i18n.lang) || byName(first, second),
    case: (first, second) => first.caseSortCode.localeCompare(second.caseSortCode) || byName(first, second)
  };
  rows.sort(comparators[sortMode] ?? comparators.received);
}

/**
 * Группы списка. По делам — дело со значка строки, улики вне дел в конце; по папкам — в порядке дерева.
 * @returns {{key: string, title: string, icon: string, color: string, count: number, open: boolean, showHeader: boolean, rows: object[]}[]}
 */
function groupRows(rows, groupMode, folders, collapsedGroups) {
  const makeGroup = (key, title, icon, extra = {}) => ({ key, title, icon, rows: [], showHeader: true, noCase: false, ...extra });
  if (groupMode !== "case" && groupMode !== "folder") {
    const group = makeGroup("all", "", "", { showHeader: false });
    group.rows = rows;
    return finishGroups([group], collapsedGroups);
  }
  const groupMap = new Map();
  if (groupMode === "case") {
    for (const row of rows) {
      let key = NO_CASE_GROUP;
      if (row.caseId) key = row.caseId;
      if (!groupMap.has(key)) {
        if (row.caseId) {
          const caseData = row.cases.find((entry) => entry.id === row.caseId);
          groupMap.set(key, makeGroup(key, format("ClueCollection.CaseOption", { code: caseData.code, title: caseData.title }), "fa-solid fa-briefcase", { order: caseData.createdAt, closed: caseData.status === CASE_STATUS.closed }));
        } else {
          groupMap.set(key, makeGroup(key, localize("ClueCollection.NoCase"), "fa-regular fa-folder", { order: Number.MAX_SAFE_INTEGER, noCase: true }));
        }
      }
      groupMap.get(key).rows.push(row);
    }
    const groups = [...groupMap.values()].sort((first, second) => first.order - second.order);
    return finishGroups(groups, collapsedGroups);
  }
  const folderOrder = new Map(flattenFolderNodes(buildFolderNodes(folders, {})).map((node, index) => [node.id, index]));
  for (const row of rows) {
    const key = row.folderId ?? NO_FOLDER_GROUP;
    if (!groupMap.has(key)) {
      if (row.folderId) {
        const folder = folders[row.folderId];
        // Папки игрока читаются из его флагов: цвет проверяется, прежде чем попасть в style.
        let color = "";
        if (COLOR_PATTERN.test(String(folder?.color ?? ""))) color = folder.color;
        groupMap.set(key, makeGroup(key, row.path, folder?.icon || "fa-solid fa-folder", { order: folderOrder.get(key) ?? 0, color }));
      } else {
        groupMap.set(key, makeGroup(key, localize("ClueFolders.None"), "fa-regular fa-folder", { order: Number.MAX_SAFE_INTEGER, noCase: true }));
      }
    }
    groupMap.get(key).rows.push(row);
  }
  const groups = [...groupMap.values()].sort((first, second) => first.order - second.order);
  return finishGroups(groups, collapsedGroups);
}

function finishGroups(groups, collapsedGroups) {
  for (const group of groups) {
    group.count = group.rows.length;
    group.open = !collapsedGroups.has(group.key);
    // Иконка папки может быть картинкой.
    group.iconIsImage = isImageIcon(group.icon);
  }
  return groups;
}
