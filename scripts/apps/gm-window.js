import { MODULE_ID, TEMPLATE_PATH, SEARCH_DEBOUNCE_MS } from "../constants.js";
import { localize, format, fullKey } from "../i18n.js";
import { DetectiveApplication, openSingleton } from "./base-application.js";
import { getPlayerUsers, isProfiler, canCreateDrawingsDirectly } from "../permissions.js";
import { getSetting, setSetting, SETTING_KEYS } from "../settings.js";
import { deleteUserEntries } from "../data/user-flags.js";
import { listPlayerClues, getPlayerClue, grantCluesFromTemplates, addCluesToUser, CLUE_SOURCES } from "../data/player-clues.js";
import { listClueTemplates, deleteClueTemplate, getClueTemplate } from "../data/clue-templates.js";
import { getClueType } from "../data/clue-types.js";
import { listAllZones, getZoneState, resetZoneForUsers, resetAllZonesForUser } from "../data/zones.js";
import { listCases, listActiveCasesFor, canSeeCase, isClueLockedByClosedCase, decideTheory, CASE_STATUS, THEORY_VERDICTS } from "../data/cases.js";
import { buildCaseClueSets } from "../data/case-progress.js";
import { getClueLevels, getNextClosedLevel, setClueLevelOpen, listClueHolders, getLevelLabel } from "../data/clue-levels.js";
import { getUserCharacterName, listPendingTransfers, answerTransfer, cancelTransfer } from "../data/transfers.js";
import { listEventLog, clearEventLog, LOG_EVENTS } from "../data/event-log.js";
import { getSuspect } from "../data/suspects.js";
import {
  downloadExport,
  parseImportText,
  summarizeImport,
  countImportConflicts,
  applyImport,
  resetModuleData,
  InvalidImportError,
  CONFLICT_MODES
} from "../data/export-import.js";
import { getFolderScope, moveItemsToFolder, copyFolderToUser, getTreeLayout, setTreeLayout, FOLDER_SCOPES } from "../data/clue-folders.js";
import { getFolderPath, buildFolderNodes, flattenFolderNodes } from "../data/folder-tree.js";
import {
  prepareFolderTree,
  attachFolderTree,
  matchesSelectedFolder,
  validateSelectedFolder,
  pickFolderDialog,
  isFolderDrag,
  readFolderDrag,
  toRealFolderId,
  ALL_FOLDERS
} from "./folder-tree.js";
import { buildClueCollection, buildCaseFilterOptions, buildGroupOptions, CURRENT_CASES, VIEW_MODES } from "./clue-collection.js";
import { describeLogEntry } from "./event-log.js";
import { attachContextMenu } from "./context-menu.js";
import { showBoardContextMenu } from "../board/threads.js";
import { TEMPLATE_CANVAS_DROP_TYPE } from "../canvas/zone-drop.js";
import { openClueList } from "./clue-list.js";
import { openClueView } from "./clue-view.js";
import { openTemplateEditor, openPlayerClueEditor } from "./clue-editor.js";
import { openClueTypesWindow } from "./clue-type-dialog.js";
import { pickRecipients } from "./transfer-dialogs.js";
import { openCaseJournal } from "./case-journal.js";
import { ProfilersConfig, PermissionsWarning } from "./settings-apps.js";
import { formatDateTime } from "./view-helpers.js";

const { DialogV2 } = foundry.applications.api;
const { renderTemplate } = foundry.applications.handlebars;

/** Тип данных перетаскивания шаблона: по нему зона броска узнаёт шаблон ещё до отпускания (getData там недоступен). */
const TEMPLATE_DRAG_TYPE = "application/x-detective-story-template";
const HEADER_TEMPLATE = `${TEMPLATE_PATH}/apps/gm-header.hbs`;
const TABS = ["clues", "transfers", "theories", "zones"];
/** Библиотека: active — улики открытых дел и улики вне дел, case:<id>, all. */
const ACTIVE_CASES = "active";
/** Сколько событий показывать в панели журнала: больше всё равно не прокрутят. */
const JOURNAL_LIMIT = 300;
const LOCALE_SEARCH = (text) => String(text ?? "").trim().toLocaleLowerCase(game.i18n.lang);

/** Перетаскивается ли сейчас шаблон из библиотеки. @param {DragEvent} event */
function isTemplateDrag(event) {
  return Boolean(event.dataTransfer?.types?.includes(TEMPLATE_DRAG_TYPE));
}

/**
 * Выдать шаблон игроку, на которого его бросили.
 * @param {string} templateId
 * @param {string} userId
 */
async function grantTemplateByDrop(templateId, userId) {
  const playerUser = game.users.get(userId);
  const template = getClueTemplate(templateId);
  if (!playerUser || !template) return;
  if (playerUser.isGM) {
    ui.notifications.warn(localize("Grant.OnlyPlayers"));
    return;
  }
  const addedCount = await grantCluesFromTemplates([templateId], [userId]);
  if (addedCount) {
    ui.notifications.info(format("Grant.DroppedTo", { clue: template.name, name: playerUser.name }));
  } else {
    ui.notifications.info(format("Grant.AlreadyHas", { clue: template.name, name: playerUser.name }));
  }
}

/**
 * Бросили папку на игрока: папка библиотеки или папка другого игрока копируется ему целиком (пп. 11, 33).
 * @param {DragEvent} event
 * @param {string} userId
 */
async function copyFolderByDrop(event, userId) {
  const folderDrag = readFolderDrag(event);
  const playerUser = game.users.get(userId);
  if (!folderDrag || !playerUser) return;
  if (playerUser.isGM) {
    ui.notifications.warn(localize("Grant.OnlyPlayers"));
    return;
  }
  if (folderDrag.scopeType !== FOLDER_SCOPES.library && folderDrag.scopeType !== FOLDER_SCOPES.user) return;
  // Своя папка игрока на него же — ничего не копируется.
  if (folderDrag.scopeType === FOLDER_SCOPES.user && folderDrag.scopeOwner === userId) return;
  const sourceScope = getFolderScope(folderDrag.scopeType, folderDrag.scopeOwner);
  if (sourceScope) await copyFolderToUser(sourceScope, folderDrag.folderId, playerUser);
}

/**
 * Зона броска шаблона или папки на элементе с data-user-id (штатный список игроков Foundry).
 * @param {HTMLElement} element
 */
function attachTemplateDrop(element) {
  element.addEventListener("dragover", (event) => {
    if (!isTemplateDrag(event) && !isFolderDrag(event)) return;
    event.preventDefault();
    element.classList.add("template-drop-target");
  });
  element.addEventListener("dragleave", (event) => {
    if (!element.contains(event.relatedTarget)) element.classList.remove("template-drop-target");
  });
  element.addEventListener("drop", (event) => {
    element.classList.remove("template-drop-target");
    if (isFolderDrag(event)) {
      event.preventDefault();
      copyFolderByDrop(event, element.dataset.userId);
      return;
    }
    if (!isTemplateDrag(event)) return;
    event.preventDefault();
    grantTemplateByDrop(event.dataTransfer.getData(TEMPLATE_DRAG_TYPE), element.dataset.userId);
  });
}

/** Шаблон можно бросить и на имя игрока в штатном списке игроков Foundry (внизу слева, виден всегда). */
export function registerTemplateDropOnPlayersList() {
  if (!game.user.isGM) return;
  Hooks.on("renderPlayers", (application, element) => {
    for (const playerElement of element.querySelectorAll("[data-user-id]")) attachTemplateDrop(playerElement);
  });
  ui.players?.render();
}

/** «Эли Вейл» → «ЭВ». */
function makeInitials(name) {
  const words = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((word) => word[0]).join("").toLocaleUpperCase(game.i18n.lang) || "?";
}

/** Направление передачи для строки вкладки «Передачи». @param {boolean} outgoing */
function describeDirection(outgoing) {
  if (outgoing) {
    return { direction: "out", directionLabel: localize("GameMasterWindow.Outgoing"), icon: "fa-share", titleKey: "GameMasterWindow.TransferOut" };
  }
  return { direction: "in", directionLabel: localize("GameMasterWindow.Incoming"), icon: "fa-inbox", titleKey: "GameMasterWindow.TransferIn" };
}

/** Названия улик передачи: «Нож», «Письмо». */
function describeTransferClues(transfer) {
  const folderName = transfer.folder?.folders?.[transfer.folder.rootId]?.name;
  if (folderName) return format("GameMasterWindow.TransferFolder", { name: folderName });
  return Object.values(transfer.clues ?? {}).map((transferredClue) => format("Common.Quoted", { text: transferredClue.content?.name ?? "" })).join(", ");
}

/**
 * Окно ГМ. Шапка: режим «Игроки / Библиотека», права игроков, журнал дел, зона на сцену, подписи зон,
 * руководство, журнал событий, настройки. «Игроки»: полоса игроков слева, у выбранного — вкладки
 * «Улики», «Передачи», «Версии» (профайлер), «Зоны»; выдача из библиотеки выезжающей панелью.
 * «Библиотека»: шаблоны улик с папками.
 */
export class GameMasterWindow extends DetectiveApplication {
  constructor(options = {}) {
    super({ ...options, id: "detective-story-gm-window" });
    this.mode = "players";
    this.selectedPlayerId = getPlayerUsers()[0]?.id ?? null;
    this.tab = "clues";
    this.clueState = { caseFilter: CURRENT_CASES, search: "", group: "case", view: VIEW_MODES.list, folderId: ALL_FOLDERS };
    this.selectedOriginIds = new Set();
    this.collapsedGroups = new Set();
    this.lastSelectedOriginId = null;
    /** Выезжающая панель выдачи: null — закрыта. */
    this.drawer = null;
    /** Улика, у которой открыта панель уровней. */
    this.levelsOriginId = null;
    /** Открытая всплывающая панель шапки: warn, zones или null. */
    this.popover = null;
    this.journalOpen = false;
    this.showDoneTransfers = false;
    this.onlyTouchedZones = true;
    this.library = { search: "", folderId: ALL_FOLDERS, caseFilter: ACTIVE_CASES };
    this.zoneSearch = "";
    this.pendingFocus = null;
  }

  static DEFAULT_OPTIONS = {
    classes: ["dsr-ui", "gm-window"],
    window: { icon: "fa-solid fa-user-secret", resizable: true, title: fullKey("GameMasterWindow.Title") },
    position: { width: 1000, height: 700 },
    actions: {
      setMode: GameMasterWindow.#onSetMode,
      togglePopover: GameMasterWindow.#onTogglePopover,
      openCases: () => openCaseJournal(),
      toggleZoneLabels: GameMasterWindow.#onToggleZoneLabels,
      openGuide: GameMasterWindow.#onOpenGuide,
      toggleJournal: GameMasterWindow.#onToggleJournal,
      openSettingsMenu: GameMasterWindow.#onOpenSettingsMenu,
      disableWarning: GameMasterWindow.#onDisableWarning,
      selectPlayer: GameMasterWindow.#onSelectPlayer,
      openCase: (event, target) => openCaseJournal({ caseId: target.dataset.caseId }),
      openPlayerMenu: GameMasterWindow.#onOpenPlayerMenu,
      toggleDrawer: GameMasterWindow.#onToggleDrawer,
      openPlayerList: GameMasterWindow.#onOpenPlayerList,
      setTab: GameMasterWindow.#onSetTab,
      toggleTree: GameMasterWindow.#onToggleTree,
      setView: GameMasterWindow.#onSetView,
      toggleGroup: GameMasterWindow.#onToggleGroup,
      openClue: GameMasterWindow.#onOpenClue,
      editClue: GameMasterWindow.#onEditClue,
      clueMenu: GameMasterWindow.#onClueMenu,
      openLevels: GameMasterWindow.#onOpenLevels,
      closeLevels: GameMasterWindow.#onCloseLevels,
      toggleLevelCell: GameMasterWindow.#onToggleLevelCell,
      openNextLevelForAll: GameMasterWindow.#onOpenNextLevelForAll,
      openNextLevelSelected: GameMasterWindow.#onOpenNextLevelSelected,
      moveSelected: GameMasterWindow.#onMoveSelected,
      deleteSelected: GameMasterWindow.#onDeleteSelected,
      clearSelection: GameMasterWindow.#onClearSelection,
      giveFromDrawer: GameMasterWindow.#onGiveFromDrawer,
      confirmTransfer: GameMasterWindow.#onConfirmTransfer,
      cancelTransfer: GameMasterWindow.#onCancelTransfer,
      compareTheory: GameMasterWindow.#onCompareTheory,
      decideTheory: GameMasterWindow.#onDecideTheory,
      resetZone: GameMasterWindow.#onResetZone,
      resetZoneAllPlayers: GameMasterWindow.#onResetZoneAllPlayers,
      resetAllZones: GameMasterWindow.#onResetAllZones,
      newTemplate: GameMasterWindow.#onNewTemplate,
      editTemplate: GameMasterWindow.#onEditTemplate,
      grantTemplate: GameMasterWindow.#onGrantTemplate,
      templateMenu: GameMasterWindow.#onTemplateMenu
    }
  };

  static PARTS = {
    main: {
      template: `${TEMPLATE_PATH}/apps/gm-window.hbs`,
      scrollable: [".gm-rail", ".clue-collection", ".gm-transfers", ".gm-theories", ".gm-zones", ".template-list", ".gm-drawer .dsr-list", ".gm-journal .dsr-list", ".dsr-folder-tree", ".zone-pop-list"]
    }
  };

  get selectedPlayer() {
    return game.users.get(this.selectedPlayerId) ?? null;
  }

  get libraryScope() {
    return getFolderScope(FOLDER_SCOPES.library);
  }

  get playerScope() {
    if (!this.selectedPlayerId) return null;
    return getFolderScope(FOLDER_SCOPES.user, this.selectedPlayerId);
  }

  /** Открыть панель журнала событий (вызов извне: openEventLog). */
  showJournal() {
    this.journalOpen = true;
    this.render();
  }

  /* -------------------------------------------- */
  /*  Данные                                      */
  /* -------------------------------------------- */

  /** @inheritDoc */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const players = getPlayerUsers();
    if (!players.some((playerUser) => playerUser.id === this.selectedPlayerId)) this.selectedPlayerId = players[0]?.id ?? null;
    const playerUser = this.selectedPlayer;
    const isPlayers = this.mode === "players";
    context.isPlayers = isPlayers;
    context.isLibrary = !isPlayers;
    context.header = this.#prepareHeader();
    context.warnOpen = this.popover === "warn";
    context.zonesOpen = this.popover === "zones";
    if (context.warnOpen) context.warnRows = this.#prepareWarnRows();
    if (context.zonesOpen) {
      context.zoneItems = this.#prepareZoneItems();
      context.zoneSearch = this.zoneSearch;
    }
    if (this.journalOpen) {
      let journalUser = null;
      if (isPlayers) journalUser = playerUser;
      context.journal = this.#prepareJournal(journalUser);
    }
    if (!isPlayers) {
      context.library = this.#prepareLibrary();
      return context;
    }
    context.players = players.map((user) => this.#preparePlayerButton(user));
    if (!playerUser) return context;
    const profiler = isProfiler(playerUser);
    if (this.tab === "theories" && !profiler) this.tab = "clues";
    let presence = localize("GameMasterWindow.Offline");
    if (playerUser.active) presence = localize("Common.Online");
    context.player = {
      id: playerUser.id,
      characterName: getUserCharacterName(playerUser),
      sub: `${playerUser.name} · ${presence}`,
      cases: listActiveCasesFor(playerUser).map((caseData) => ({ id: caseData.id, code: caseData.code, title: caseData.title }))
    };
    const pendingTransfers = listPendingTransfers().filter((transfer) => transfer.from === playerUser.id || transfer.to === playerUser.id);
    let playerTheories = [];
    if (profiler) playerTheories = this.#listPlayerTheories(playerUser);
    context.tabs = this.#prepareTabs(playerUser, profiler, pendingTransfers, playerTheories);
    context.isClues = this.tab === "clues";
    context.isTransfers = this.tab === "transfers";
    context.isTheories = this.tab === "theories";
    context.isZones = this.tab === "zones";
    context.giveLabel = localize("GameMasterWindow.Give");
    if (context.isClues) this.#prepareCluesTab(context, playerUser);
    if (context.isTransfers) context.transfers = this.#prepareTransfers(playerUser, pendingTransfers);
    if (context.isTheories) context.theories = playerTheories;
    if (context.isZones) {
      context.zones = this.#prepareZones(playerUser);
      context.onlyTouchedZones = this.onlyTouchedZones;
    }
    context.showDoneTransfers = this.showDoneTransfers;
    if (this.levelsOriginId) context.levels = this.#prepareLevels(this.levelsOriginId);
    if (this.drawer) context.drawer = this.#prepareDrawer(playerUser);
    return context;
  }

  #prepareHeader() {
    const zoneLabels = Boolean(getSetting(SETTING_KEYS.zoneLabels));
    let warnCount = 0;
    if (getSetting(SETTING_KEYS.showSetupWarning)) warnCount = getPlayerUsers().filter((user) => !canCreateDrawingsDirectly(user)).length;
    let zoneLabelsTitle = localize("GameMasterWindow.ZoneLabelsOff");
    if (zoneLabels) zoneLabelsTitle = localize("GameMasterWindow.ZoneLabelsOn");
    return {
      isPlayers: this.mode === "players",
      isLibrary: this.mode === "library",
      warnCount,
      warnOpen: this.popover === "warn",
      zonesOpen: this.popover === "zones",
      zoneLabels,
      zoneLabelsTitle,
      journalOpen: this.journalOpen
    };
  }

  #prepareWarnRows() {
    return getPlayerUsers()
      .filter((user) => !canCreateDrawingsDirectly(user))
      .map((user) => ({
        name: user.name,
        characterName: getUserCharacterName(user),
        canDraw: user.can("DRAWING_CREATE"),
        canBrowse: user.can("FILES_BROWSE"),
        canUpload: user.can("FILES_UPLOAD")
      }));
  }

  /** Улики для броска на сцену (панель «Зона на сцену»). */
  #prepareZoneItems() {
    const searchText = LOCALE_SEARCH(this.zoneSearch);
    return listClueTemplates()
      .filter((template) => !searchText || [template.name, ...template.tags].join(" ").toLocaleLowerCase(game.i18n.lang).includes(searchText))
      .map((template) => ({ id: template.id, name: template.name, img: template.img, note: localize(`ZoneMode.${template.detection.zoneMode}`) }));
  }

  /** @param {User} user */
  #preparePlayerButton(user) {
    const characterName = getUserCharacterName(user);
    let tooltip = characterName;
    if (characterName !== user.name) tooltip = `${characterName} — ${user.name}`;
    let portrait = user.character?.img ?? "";
    if (!portrait && user.avatar && user.avatar !== CONST.DEFAULT_TOKEN) portrait = user.avatar;
    const clues = listPlayerClues(user);
    return {
      id: user.id,
      name: user.name,
      tooltip,
      initials: makeInitials(characterName),
      color: user.color?.css ?? String(user.color ?? "#666666"),
      portrait,
      active: user.active,
      profiler: isProfiler(user),
      clueCount: clues.length,
      newCount: clues.filter((playerClue) => playerClue.isNew).length,
      selected: user.id === this.selectedPlayerId
    };
  }

  #prepareTabs(playerUser, profiler, pendingTransfers, playerTheories) {
    const counts = {
      clues: listPlayerClues(playerUser).length,
      transfers: pendingTransfers.length,
      theories: playerTheories.filter((theory) => theory.pending).length,
      zones: 0
    };
    return TABS.filter((tabId) => tabId !== "theories" || profiler).map((tabId) => ({
      id: tabId,
      label: localize(`GameMasterWindow.PlayerTabs.${tabId}`),
      count: counts[tabId],
      urgent: (tabId === "transfers" || tabId === "theories") && counts[tabId] > 0,
      on: tabId === this.tab
    }));
  }

  #prepareCluesTab(context, playerUser) {
    const scope = this.playerScope;
    const showTree = Boolean(scope) && !getTreeLayout(FOLDER_SCOPES.user).hidden;
    const collection = buildClueCollection(playerUser, {
      ...this.clueState,
      search: LOCALE_SEARCH(this.clueState.search),
      selectedIds: this.selectedOriginIds,
      collapsedGroups: this.collapsedGroups
    }, { asGameMaster: true, isOwnList: false, boardAvailable: false });
    this.clueState.folderId = collection.folderId;
    this.clueState.caseFilter = collection.caseFilter;
    let folderTree = null;
    if (showTree) folderTree = prepareFolderTree(scope, { selectedFolderId: collection.folderId });
    collection.emptyTitle = localize("GameMasterWindow.NoCluesTitle");
    collection.emptyText = localize("GameMasterWindow.NoCluesText");
    collection.emptyAction = "toggleDrawer";
    collection.emptyActionLabel = localize("GameMasterWindow.Give");
    // Снятые извне улики (удалены, передача отменена) не остаются в выделении.
    const ownedIds = new Set(listPlayerClues(playerUser).map((playerClue) => playerClue.originId));
    for (const originId of [...this.selectedOriginIds]) {
      if (!ownedIds.has(originId)) this.selectedOriginIds.delete(originId);
    }
    Object.assign(context, {
      collection,
      clueSearch: this.clueState.search,
      caseOptions: buildCaseFilterOptions(playerUser, this.clueState.caseFilter),
      groupOptions: buildGroupOptions(this.clueState.group),
      showTree,
      folderTree,
      selectionCount: this.selectedOriginIds.size
    });
  }

  /** Передачи игрока: ждущие ответа и (по галочке) завершённые из журнала. */
  #prepareTransfers(playerUser, pendingTransfers) {
    const characterOf = (userId, fallbackName = "") => {
      const user = game.users.get(userId);
      if (user) return getUserCharacterName(user);
      return fallbackName;
    };
    const rows = pendingTransfers.map((transfer) => {
      const recipientName = characterOf(transfer.to);
      const directionInfo = describeDirection(transfer.from === playerUser.id);
      return {
        id: transfer.id,
        senderId: transfer.from,
        ...directionInfo,
        title: format(directionInfo.titleKey, { clues: describeTransferClues(transfer) }),
        line2: `${characterOf(transfer.from, transfer.senderName)} → ${recipientName} · ${formatDateTime(transfer.createdAt)}`,
        statusClass: "pending",
        statusText: format("GameMasterWindow.WaitingFor", { name: recipientName }),
        pending: true,
        at: transfer.createdAt
      };
    });
    if (this.showDoneTransfers) {
      for (const entry of listEventLog()) {
        if (entry.type !== LOG_EVENTS.transferAccepted && entry.type !== LOG_EVENTS.transferDeclined) continue;
        const details = entry.details ?? {};
        const incoming = entry.user.id === playerUser.id;
        const outgoing = details.sender === playerUser.name;
        if (!incoming && !outgoing) continue;
        const clues = (details.clues ?? []).map((clueName) => format("Common.Quoted", { text: clueName })).join(", ");
        const directionInfo = describeDirection(!incoming);
        const senderUser = game.users.find((user) => user.name === details.sender);
        let senderName = details.sender ?? "";
        if (senderUser) senderName = getUserCharacterName(senderUser);
        let statusClass = "bad";
        let statusText = localize("GameMasterWindow.TransferDeclined");
        if (entry.type === LOG_EVENTS.transferAccepted) {
          statusClass = "ok";
          statusText = localize("GameMasterWindow.TransferAccepted");
        }
        rows.push({
          id: entry.id,
          ...directionInfo,
          title: format(directionInfo.titleKey, { clues }),
          line2: `${senderName} → ${getUserCharacterName(entry.user)} · ${formatDateTime(entry.at)}`,
          statusClass,
          statusText,
          pending: false,
          at: entry.at
        });
      }
    }
    return rows.sort((first, second) => Number(second.pending) - Number(first.pending) || second.at - first.at);
  }

  /** Версии профайлера по всем делам, новые сверху. */
  #listPlayerTheories(playerUser) {
    const theories = [];
    for (const caseData of listCases()) {
      if (!canSeeCase(caseData, playerUser)) continue;
      for (const theory of Object.values(caseData.theories)) {
        if (theory.authorId !== playerUser.id) continue;
        const solution = caseData.solution ?? { suspectIds: [], clueIds: [] };
        const solutionSize = solution.suspectIds.length + solution.clueIds.length;
        const hits = solution.suspectIds.filter((suspectId) => theory.suspectIds.includes(suspectId)).length
          + solution.clueIds.filter((originId) => theory.clueIds.includes(originId)).length;
        const suspectNames = theory.suspectIds.map((suspectId) => getSuspect(suspectId)?.name ?? caseData.archivedSuspects?.[suspectId]?.name ?? "?");
        const caseOpen = caseData.status === CASE_STATUS.open;
        let statusClass = "pending";
        let statusText = localize("Theories.Pending");
        if (theory.verdict === THEORY_VERDICTS.correct) {
          statusClass = "ok";
          statusText = localize("Theories.Verdict.correct");
        } else if (theory.verdict === THEORY_VERDICTS.wrong) {
          statusClass = "bad";
          statusText = localize("Theories.Verdict.wrong");
        }
        theories.push({
          id: theory.id,
          caseId: caseData.id,
          caseCode: caseData.code,
          caseTitle: caseData.title,
          caseClosed: !caseOpen,
          when: formatDateTime(theory.createdAt),
          title: suspectNames.join(", ") || localize("Theories.NoSuspects"),
          motive: theory.motive,
          method: theory.method,
          cluesLine: format("GameMasterWindow.TheoryClues", { count: theory.clueIds.length }),
          hasSolution: solutionSize > 0,
          match: `${hits}/${solutionSize}`,
          matchPercent: Math.round((hits / Math.max(1, solutionSize)) * 100),
          statusClass,
          statusText,
          pending: !theory.verdict && caseOpen,
          createdAt: theory.createdAt
        });
      }
    }
    return theories.sort((first, second) => second.createdAt - first.createdAt);
  }

  #prepareZones(playerUser) {
    return listAllZones()
      .map(({ scene, tile, zone, templateName }) => {
        const zoneState = getZoneState(playerUser, tile.id);
        let attemptsLabel = format("GameMasterWindow.AttemptsOf", { used: zoneState.attempts, max: zone.detection.maxAttempts });
        if (!zone.detection.maxAttempts) attemptsLabel = format("GameMasterWindow.AttemptsUnlimited", { used: zoneState.attempts });
        return {
          tileId: tile.id,
          sceneName: scene.name,
          templateName,
          attemptsLabel,
          found: zoneState.found,
          touched: zoneState.attempts > 0 || zoneState.found
        };
      })
      .filter((zoneEntry) => !this.onlyTouchedZones || zoneEntry.touched);
  }

  /** Сетка «игроки × уровни» одной улики. */
  #prepareLevels(originId) {
    const holderClues = listClueHolders(originId).map((user) => ({ user, playerClue: getPlayerClue(user, originId) })).filter((holder) => holder.playerClue);
    if (!holderClues.length) {
      this.levelsOriginId = null;
      return null;
    }
    const levelCount = Math.max(...holderClues.map((holder) => getClueLevels(holder.playerClue).length));
    const heads = [];
    for (let number = 1; number <= levelCount; number += 1) heads.push({ label: String(number), title: getLevelLabel(number) });
    let nextNumber = null;
    const rows = holderClues.map(({ user, playerClue }) => {
      const levels = getClueLevels(playerClue);
      const nextLevel = getNextClosedLevel(playerClue);
      if (nextLevel && (nextNumber === null || nextLevel.number < nextNumber)) nextNumber = nextLevel.number;
      const cells = heads.map((head, index) => {
        const level = levels[index];
        const open = Boolean(level?.open);
        let stateLabel = localize("GameMasterWindow.LevelClosed");
        if (open) stateLabel = localize("GameMasterWindow.LevelOpen");
        return { number: index + 1, open, disabled: !level || index === 0, title: `${head.title}: ${stateLabel}` };
      });
      return {
        userId: user.id,
        characterName: getUserCharacterName(user),
        userName: user.name,
        cells,
        status: `${levels.filter((level) => level.open).length}/${levels.length}`
      };
    });
    const holderIds = new Set(holderClues.map((holder) => holder.user.id));
    const missingNames = getPlayerUsers().filter((user) => !holderIds.has(user.id)).map((user) => getUserCharacterName(user));
    let nextLabel = localize("GameMasterWindow.AllLevelsOpen");
    if (nextNumber !== null) nextLabel = format("GameMasterWindow.OpenLevelForAll", { number: nextNumber });
    let missing = "";
    if (missingNames.length) missing = format("GameMasterWindow.MissingHolders", { names: missingNames.join(", ") });
    return {
      title: format("GameMasterWindow.LevelsTitle", { clue: holderClues[0].playerClue.name }),
      width: Math.max(330, 190 + levelCount * 38),
      heads,
      rows,
      nextNumber,
      allOpen: nextNumber === null,
      nextLabel,
      missing
    };
  }

  /** Состав всех дел и «дело → шаблоны» для фильтров библиотеки и выдачи. */
  #resolveLibraryCaseFilter(filter, caseClueSets) {
    if (filter === "all") return null;
    let caseIds = listCases({ includeClosed: false }).map((caseData) => caseData.id);
    if (filter.startsWith("case:")) caseIds = [filter.slice("case:".length)];
    const clueIds = new Set();
    for (const caseId of caseIds) {
      for (const clueId of caseClueSets.sets.get(caseId) ?? []) clueIds.add(clueId);
    }
    return clueIds;
  }

  #buildLibraryCaseOptions(selectedValue) {
    const options = [{ value: ACTIVE_CASES, label: localize("GameMasterWindow.FilterActiveCases") }];
    for (const caseData of listCases({ includeClosed: false })) {
      options.push({ value: `case:${caseData.id}`, label: format("ClueCollection.CaseOption", { code: caseData.code, title: caseData.title }) });
    }
    options.push({ value: "all", label: localize("GameMasterWindow.FilterAll") });
    if (!options.some((option) => option.value === selectedValue)) selectedValue = ACTIVE_CASES;
    for (const option of options) option.selected = option.value === selectedValue;
    return { options, selectedValue };
  }

  /**
   * Шаблоны библиотеки после фильтров.
   * @param {{search: string, folderId: string, caseFilter: string}} filters
   */
  #filterTemplates(filters) {
    const caseClueSets = buildCaseClueSets();
    const filterClueIds = this.#resolveLibraryCaseFilter(filters.caseFilter, caseClueSets);
    const folders = this.libraryScope.readFolders();
    const searchText = LOCALE_SEARCH(filters.search);
    const openCases = listCases({ includeClosed: false });
    return listClueTemplates().filter((template) => {
      // Улики закрытых и чужих дел скрыты; улики вне дел видны всегда — иначе новая улика пропала бы из виду.
      const caseVisible = !filterClueIds || filterClueIds.has(template.id) || !caseClueSets.inAnyCase.has(template.id);
      if (!caseVisible) return false;
      if (searchText) return [template.name, ...template.tags].join(" ").toLocaleLowerCase(game.i18n.lang).includes(searchText);
      return matchesSelectedFolder(folders, template.folderId ?? null, filters.folderId);
    }).map((template) => {
      const caseData = openCases.find((entry) => caseClueSets.sets.get(entry.id)?.has(template.id)) ?? null;
      return { template, caseData, folders };
    });
  }

  #prepareLibrary() {
    const scope = this.libraryScope;
    const folders = scope.readFolders();
    this.library.folderId = validateSelectedFolder(folders, this.library.folderId);
    const caseFilter = this.#buildLibraryCaseOptions(this.library.caseFilter);
    this.library.caseFilter = caseFilter.selectedValue;
    const showTree = !getTreeLayout(FOLDER_SCOPES.library).hidden;
    let folderTree = null;
    if (showTree) folderTree = prepareFolderTree(scope, { selectedFolderId: this.library.folderId });
    const rows = this.#filterTemplates(this.library).map(({ template, caseData }) => {
      const clueType = getClueType(template.typeId);
      const folderPath = getFolderPath(folders, template.folderId);
      return {
        id: template.id,
        name: template.name,
        img: template.img,
        typeIcon: clueType.icon,
        typeName: clueType.name,
        line2: [folderPath || localize("ClueFolders.None"), localize(`ZoneMode.${template.detection.zoneMode}`), ...template.tags].join(" · "),
        path: folderPath || localize("ClueFolders.None"),
        caseCode: caseData?.code ?? "",
        caseTitle: caseData?.title ?? "",
        levelCount: template.levels.length + 1
      };
    });
    return {
      search: this.library.search,
      caseOptions: caseFilter.options,
      showTree,
      folderTree,
      rows,
      isEmpty: listClueTemplates().length === 0
    };
  }

  /** Панель выдачи из библиотеки. */
  #prepareDrawer(playerUser) {
    const scope = this.libraryScope;
    const folders = scope.readFolders();
    this.drawer.folderId = validateSelectedFolder(folders, this.drawer.folderId);
    const caseFilter = this.#buildLibraryCaseOptions(this.drawer.caseFilter);
    this.drawer.caseFilter = caseFilter.selectedValue;
    const itemFolders = scope.readItemFolders();
    const folderOptions = [{ value: ALL_FOLDERS, label: format("GameMasterWindow.AllFolders", { count: Object.keys(itemFolders).length }) }];
    for (const node of flattenFolderNodes(buildFolderNodes(folders, itemFolders))) {
      folderOptions.push({ value: node.id, label: `${"— ".repeat(node.depth - 1)}${node.name} (${node.itemCount})` });
    }
    for (const option of folderOptions) option.selected = option.value === this.drawer.folderId;
    const ownedIds = new Set(listPlayerClues(playerUser).map((playerClue) => playerClue.originId));
    const items = this.#filterTemplates(this.drawer).map(({ template }) => {
      const has = ownedIds.has(template.id);
      let note = getClueType(template.typeId).name;
      if (has) {
        this.drawer.picked.delete(template.id);
        note = localize("Transfer.AlreadyHave");
      }
      return {
        id: template.id,
        name: template.name,
        img: template.img,
        has,
        checked: this.drawer.picked.has(template.id),
        note
      };
    });
    const characterName = getUserCharacterName(playerUser);
    return {
      title: format("GameMasterWindow.GiveTo", { name: characterName }),
      search: this.drawer.search,
      folderOptions,
      caseOptions: caseFilter.options,
      items,
      pickedCount: this.drawer.picked.size,
      giveLabel: format("GameMasterWindow.GivePicked", { count: this.drawer.picked.size, name: characterName })
    };
  }

  /** Журнал событий: выбранный игрок (его события и события о нём) или все. */
  #prepareJournal(playerUser) {
    let entries = listEventLog();
    let scope = localize("EventLog.AllPlayers");
    let scopeIcon = "fa-users";
    let emptyText = localize("EventLog.Empty");
    if (playerUser) {
      const playerName = playerUser.name;
      entries = entries.filter((entry) => {
        const details = entry.details ?? {};
        return entry.user.id === playerUser.id || details.recipient === playerName || details.player === playerName || details.sender === playerName;
      });
      scope = format("GameMasterWindow.JournalScope", { name: getUserCharacterName(playerUser) });
      scopeIcon = "fa-user";
      emptyText = localize("GameMasterWindow.NoPlayerEvents");
    }
    return {
      scope,
      scopeIcon,
      count: entries.length,
      emptyText,
      events: entries.slice(0, JOURNAL_LIMIT).map((entry) => describeLogEntry(entry))
    };
  }

  /* -------------------------------------------- */
  /*  Отрисовка и слушатели                       */
  /* -------------------------------------------- */

  /** @inheritDoc */
  async _preRender(context, options) {
    await super._preRender(context, options);
    // Поле ввода с фокусом (поиск) переживает перерисовку: фокус и курсор возвращаются после неё.
    const activeElement = document.activeElement;
    if (this.element?.contains(activeElement) && activeElement.dataset?.field) {
      this.pendingFocus = { field: activeElement.dataset.field, start: activeElement.selectionStart, end: activeElement.selectionEnd };
    }
  }

  /** @inheritDoc */
  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.#createHeaderSlot();
    this.#attachDelegatedListeners();

    this.subscribe("updateUser", (user, changes) => {
      if ("active" in changes || "character" in changes || "name" in changes || "color" in changes || changes.flags?.[MODULE_ID]) this.queuePartRender("main");
    });
    const onJournalChanged = (journalEntry) => {
      const moduleFlags = journalEntry.flags?.[MODULE_ID];
      if (moduleFlags?.template || moduleFlags?.case || moduleFlags?.suspect) this.queuePartRender("main");
    };
    this.subscribe("createJournalEntry", onJournalChanged);
    this.subscribe("updateJournalEntry", onJournalChanged);
    this.subscribe("deleteJournalEntry", onJournalChanged);
    const onTileChanged = (tileDocument, changes) => {
      if (tileDocument.flags?.[MODULE_ID] || changes?.flags?.[MODULE_ID]) this.queuePartRender("main");
    };
    this.subscribe("createTile", onTileChanged);
    this.subscribe("updateTile", onTileChanged);
    this.subscribe("deleteTile", onTileChanged);
    this.subscribe("updateSetting", (setting) => {
      const watchedKeys = [SETTING_KEYS.clueTypes, SETTING_KEYS.profilers, SETTING_KEYS.libraryFolders, SETTING_KEYS.showSetupWarning];
      if (watchedKeys.some((key) => setting.key === `${MODULE_ID}.${key}`)) this.queuePartRender("main");
    });
  }

  /** @inheritDoc */
  async _onRender(context, options) {
    await super._onRender(context, options);
    await this.#renderHeader(context.header);
    this.#restoreFocus();
    if (this.mode === "library") {
      attachFolderTree(this.element.querySelector(".gm-library-split"), {
        getScope: () => this.libraryScope,
        onSelect: (folderId) => {
          this.library.folderId = folderId;
          this.render();
        },
        onDrop: async (event, folderId) => {
          const templateId = event.dataTransfer.getData(TEMPLATE_DRAG_TYPE);
          if (templateId) await moveItemsToFolder(this.libraryScope, [templateId], folderId);
        }
      });
      attachContextMenu(this.element.querySelector(".template-list"), ".template-row", (rowElement) => this.#buildTemplateMenu(rowElement));
      return;
    }
    attachFolderTree(this.element.querySelector(".gm-clues"), {
      getScope: () => this.playerScope,
      onSelect: (folderId) => {
        this.clueState.folderId = folderId;
        this.render();
      },
      onDrop: (event, folderId) => this.#onDropOnPlayerFolder(event, folderId)
    });
    attachContextMenu(this.element.querySelector("[data-clue-collection]"), ".clue-row", (rowElement) => this.#buildClueMenu(rowElement));
  }

  /** Своё место в шапке окна, сразу после заголовка. Перетаскивание окна за эти кнопки не начинается. */
  #createHeaderSlot() {
    const slotElement = document.createElement("div");
    slotElement.className = "dsr-header-slot";
    slotElement.addEventListener("pointerdown", (event) => event.stopPropagation());
    slotElement.addEventListener("dblclick", (event) => event.stopPropagation());
    this.window.title.after(slotElement);
    this.headerSlot = slotElement;
  }

  async #renderHeader(headerContext) {
    if (!this.headerSlot) return;
    this.headerSlot.innerHTML = await renderTemplate(HEADER_TEMPLATE, headerContext);
  }

  #restoreFocus() {
    if (!this.pendingFocus) return;
    const { field, start, end } = this.pendingFocus;
    this.pendingFocus = null;
    const fieldElement = this.element.querySelector(`[data-field="${field}"]`);
    if (!fieldElement) return;
    fieldElement.focus();
    if (typeof start === "number" && typeof fieldElement.setSelectionRange === "function") fieldElement.setSelectionRange(start, end ?? start);
  }

  /** Поля, галочки и перетаскивание — делегированием на окно: вешаются один раз. */
  #attachDelegatedListeners() {
    const renderAfterTyping = foundry.utils.debounce(() => this.render(), SEARCH_DEBOUNCE_MS);
    this.element.addEventListener("input", (event) => {
      const fieldElement = event.target.closest?.("input[data-field]");
      if (!fieldElement || fieldElement.type === "checkbox") return;
      this.#applyField(fieldElement.dataset.field, fieldElement.value);
      renderAfterTyping();
    });
    this.element.addEventListener("change", (event) => {
      const target = event.target;
      if (target.matches?.("input[data-select]")) {
        this.#toggleSelected(target.closest("[data-origin-id]")?.dataset.originId, target.checked);
        this.render();
        return;
      }
      if (target.matches?.("input[data-pick]")) {
        if (!this.drawer) return;
        if (target.checked) {
          this.drawer.picked.add(target.value);
        } else {
          this.drawer.picked.delete(target.value);
        }
        this.render();
        return;
      }
      if (target.matches?.("select[data-field]")) {
        this.#applyField(target.dataset.field, target.value);
        this.render();
        return;
      }
      if (target.matches?.("input[type='checkbox'][data-field]")) {
        this.#applyField(target.dataset.field, target.checked);
        this.render();
      }
    });

    this.element.addEventListener("dragstart", (event) => {
      const templateElement = event.target.closest?.("[data-drag-template]");
      if (templateElement) {
        const templateId = templateElement.dataset.templateId;
        event.dataTransfer.setData(TEMPLATE_DRAG_TYPE, templateId);
        // Для броска на сцену: Foundry передаёт канве JSON из text/plain (п. 6 — улика на сцене становится зоной).
        event.dataTransfer.setData("text/plain", JSON.stringify({ type: TEMPLATE_CANVAS_DROP_TYPE, templateId }));
        event.dataTransfer.effectAllowed = "copyMove";
        return;
      }
      const clueElement = event.target.closest?.(".clue-row[data-origin-id]");
      if (clueElement && this.selectedPlayerId) {
        event.dataTransfer.setData("text/plain", JSON.stringify({ type: "DetectiveStoryClue", originId: clueElement.dataset.originId, ownerUserId: this.selectedPlayerId }));
        clueElement.classList.add("dragging");
      }
    });
    this.element.addEventListener("dragend", (event) => {
      event.target.closest?.(".clue-row")?.classList.remove("dragging");
      this.#clearDropTargets();
    });
    this.element.addEventListener("dragover", (event) => {
      const dropElement = event.target.closest?.(".rail-btn[data-user-id], [data-player-drop]");
      if (!dropElement || (!isTemplateDrag(event) && !isFolderDrag(event))) return;
      event.preventDefault();
      if (dropElement.classList.contains("dsr-drop-target")) return;
      this.#clearDropTargets();
      dropElement.classList.add("dsr-drop-target");
    });
    this.element.addEventListener("dragleave", (event) => {
      const dropElement = event.target.closest?.(".dsr-drop-target");
      if (dropElement && !dropElement.contains(event.relatedTarget)) dropElement.classList.remove("dsr-drop-target");
    });
    this.element.addEventListener("drop", (event) => {
      const dropElement = event.target.closest?.(".rail-btn[data-user-id], [data-player-drop]");
      this.#clearDropTargets();
      if (!dropElement) return;
      const userId = dropElement.dataset.userId;
      if (isFolderDrag(event)) {
        event.preventDefault();
        copyFolderByDrop(event, userId);
        return;
      }
      if (!isTemplateDrag(event)) return;
      event.preventDefault();
      grantTemplateByDrop(event.dataTransfer.getData(TEMPLATE_DRAG_TYPE), userId);
    });
  }

  #clearDropTargets() {
    for (const markedElement of this.element.querySelectorAll(".dsr-drop-target")) markedElement.classList.remove("dsr-drop-target");
  }

  /** Значение поля в состояние окна. */
  #applyField(field, value) {
    if (field === "clueSearch") this.clueState.search = value;
    else if (field === "caseFilter") this.clueState.caseFilter = value;
    else if (field === "group") this.clueState.group = value;
    else if (field === "showDoneTransfers") this.showDoneTransfers = value;
    else if (field === "onlyTouchedZones") this.onlyTouchedZones = value;
    else if (field === "librarySearch") this.library.search = value;
    else if (field === "libraryCase") this.library.caseFilter = value;
    else if (field === "zoneSearch") this.zoneSearch = value;
    else if (this.drawer && field === "drawerSearch") this.drawer.search = value;
    else if (this.drawer && field === "drawerFolder") this.drawer.folderId = value;
    else if (this.drawer && field === "drawerCase") this.drawer.caseFilter = value;
  }

  #toggleSelected(originId, selected) {
    if (!originId) return;
    if (selected) {
      this.selectedOriginIds.add(originId);
      this.lastSelectedOriginId = originId;
    } else {
      this.selectedOriginIds.delete(originId);
    }
  }

  /** Улику игрока бросили на его папку: переезжают и все отмеченные, если она среди них. */
  async #onDropOnPlayerFolder(event, folderId) {
    if (isTemplateDrag(event)) {
      await grantTemplateByDrop(event.dataTransfer.getData(TEMPLATE_DRAG_TYPE), this.selectedPlayerId);
      return;
    }
    let dropData;
    try {
      dropData = JSON.parse(event.dataTransfer.getData("text/plain"));
    } catch {
      return;
    }
    if (dropData?.type !== "DetectiveStoryClue" || dropData.ownerUserId !== this.selectedPlayerId) return;
    let originIds = [dropData.originId];
    if (this.selectedOriginIds.has(dropData.originId)) originIds = [...this.selectedOriginIds];
    await moveItemsToFolder(this.playerScope, originIds, folderId);
  }

  /* -------------------------------------------- */
  /*  Меню                                        */
  /* -------------------------------------------- */

  /** @param {HTMLElement} rowElement */
  #buildClueMenu(rowElement) {
    const playerUser = this.selectedPlayer;
    const originId = rowElement.dataset.originId;
    const playerClue = getPlayerClue(playerUser, originId);
    if (!playerClue) return [];
    const locked = isClueLockedByClosedCase(originId);
    const call = (handler) => () => handler.call(this, null, rowElement);
    const menuItems = [
      { icon: "fa-solid fa-file-magnifying-glass", label: localize("ClueList.Open"), callback: () => openClueView(playerUser, originId) },
      { icon: "fa-solid fa-pen", label: localize("Common.Edit"), callback: call(GameMasterWindow.#onEditClue), disabled: locked, reason: localize("Case.ClueLocked") }
    ];
    if (getClueLevels(playerClue).length > 1) {
      menuItems.push({ icon: "fa-solid fa-layer-group", label: localize("Levels.Manage"), callback: () => this.#showLevels(originId) });
    }
    menuItems.push({ icon: "fa-solid fa-folder-tree", label: localize("ClueFolders.MoveTo"), callback: () => this.#moveClues([originId]) });
    menuItems.push({ separator: true });
    menuItems.push({ icon: "fa-solid fa-trash", label: localize("Common.Delete"), callback: () => this.#deleteClues([originId]), danger: true, disabled: locked, reason: localize("Case.ClueLocked") });
    return menuItems;
  }

  /** Меню строки библиотеки: выдать, править, уровни у игроков, переместить, удалить. */
  #buildTemplateMenu(rowElement) {
    const templateId = rowElement.dataset.templateId;
    const hasExtraLevels = Number(rowElement.dataset.levelCount) > 1;
    let levelsReason = localize("Levels.NoHolders");
    if (!hasExtraLevels) levelsReason = localize("Levels.NoExtraLevels");
    const call = (handler) => () => handler.call(this, null, rowElement);
    return [
      { icon: "fa-solid fa-gift", label: localize("Grant.ToPlayers"), callback: call(GameMasterWindow.#onGrantTemplate) },
      { icon: "fa-solid fa-pen", label: localize("Common.Edit"), callback: () => openTemplateEditor(templateId) },
      { separator: true },
      {
        icon: "fa-solid fa-layer-group",
        label: localize("Levels.ForHolders"),
        callback: () => this.#showLevels(templateId),
        disabled: !hasExtraLevels || !listClueHolders(templateId).length,
        reason: levelsReason
      },
      {
        icon: "fa-solid fa-folder-tree",
        label: localize("ClueFolders.MoveTo"),
        callback: async () => {
          const folderId = await pickFolderDialog(this.libraryScope);
          if (folderId !== undefined) await moveItemsToFolder(this.libraryScope, [templateId], folderId);
        }
      },
      { separator: true },
      { icon: "fa-solid fa-trash", label: localize("Common.Delete"), callback: () => this.#deleteTemplate(templateId), danger: true }
    ];
  }

  /** Панель уровней показывается в режиме игроков: из библиотеки окно переключается туда. */
  #showLevels(originId) {
    this.levelsOriginId = originId;
    if (this.mode !== "players") {
      this.mode = "players";
      const holder = listClueHolders(originId)[0];
      if (holder) this.#selectPlayer(holder.id);
    }
    this.render();
  }

  #selectPlayer(userId) {
    if (userId === this.selectedPlayerId) return;
    this.selectedPlayerId = userId;
    this.selectedOriginIds.clear();
    this.lastSelectedOriginId = null;
    this.clueState.folderId = ALL_FOLDERS;
    if (this.drawer) this.drawer.picked.clear();
  }

  /* -------------------------------------------- */
  /*  Действия шапки                              */
  /* -------------------------------------------- */

  static #onSetMode(event, target) {
    this.mode = "players";
    if (target.dataset.mode === "library") this.mode = "library";
    this.popover = null;
    this.render();
  }

  static #onTogglePopover(event, target) {
    const popover = target.dataset.popover;
    if (this.popover === popover) {
      this.popover = null;
    } else {
      this.popover = popover;
    }
    this.render();
  }

  static async #onToggleZoneLabels() {
    await setSetting(SETTING_KEYS.zoneLabels, !getSetting(SETTING_KEYS.zoneLabels));
    // Кнопка «Подписи зон» на панели сцены тоже должна показать новое состояние.
    ui.controls?.render();
    this.render();
  }

  static async #onOpenGuide() {
    const pack = game.packs.get(`${MODULE_ID}.gm-guide`);
    if (!pack) return;
    const index = await pack.getIndex();
    if (index.size === 1) {
      const guideEntry = await pack.getDocument(index.contents[0]._id);
      guideEntry?.sheet.render(true);
      return;
    }
    pack.render(true);
  }

  static #onToggleJournal() {
    this.journalOpen = !this.journalOpen;
    this.render();
  }

  static async #onDisableWarning() {
    this.popover = null;
    await setSetting(SETTING_KEYS.showSetupWarning, false);
    ui.notifications.info(localize("Permissions.Disabled"));
    this.render();
  }

  /** «Настройки»: типы улик, профайлеры, права, экспорт, импорт, журнал, сброс. */
  static #onOpenSettingsMenu(event, target) {
    const bounds = target.getBoundingClientRect();
    showBoardContextMenu(Math.max(8, bounds.right - 260), bounds.bottom + 4, [
      { icon: "fa-solid fa-tags", label: localize("ClueTypes.WindowTitle"), callback: () => openClueTypesWindow() },
      { icon: "fa-solid fa-user-secret", label: localize("Settings.Profilers.Name"), callback: () => new ProfilersConfig().render({ force: true }) },
      { icon: "fa-solid fa-user-lock", label: localize("Permissions.Title"), callback: () => new PermissionsWarning().render({ force: true }) },
      { separator: true },
      { icon: "fa-solid fa-file-export", label: localize("DataTools.Export"), callback: () => downloadExport() },
      { icon: "fa-solid fa-file-import", label: localize("DataTools.Import"), callback: () => runImportFlow() },
      { separator: true },
      { icon: "fa-solid fa-broom", label: localize("EventLog.Clear"), callback: () => confirmClearLog() },
      { icon: "fa-solid fa-trash", label: localize("DataTools.Reset"), callback: () => runResetFlow(), danger: true }
    ], undefined, "dsr-ui");
  }

  /* -------------------------------------------- */
  /*  Игрок                                       */
  /* -------------------------------------------- */

  static #onSelectPlayer(event, target) {
    this.#selectPlayer(target.dataset.userId);
    this.levelsOriginId = null;
    this.render();
  }

  static #onSetTab(event, target) {
    if (!TABS.includes(target.dataset.tab)) return;
    this.tab = target.dataset.tab;
    this.render();
  }

  static #onOpenPlayerList() {
    if (this.selectedPlayer) openClueList(this.selectedPlayer);
  }

  static #onToggleDrawer() {
    if (this.drawer) {
      this.drawer = null;
    } else {
      this.drawer = { search: "", folderId: ALL_FOLDERS, caseFilter: ACTIVE_CASES, picked: new Set() };
      this.levelsOriginId = null;
    }
    this.render();
  }

  static async #onGiveFromDrawer() {
    const playerUser = this.selectedPlayer;
    if (!playerUser || !this.drawer?.picked.size) return;
    const addedCount = await grantCluesFromTemplates([...this.drawer.picked], [playerUser.id]);
    this.drawer.picked.clear();
    ui.notifications.info(format("Grant.Done", { count: addedCount }));
    this.render();
  }

  /** Меню «…» у имени игрока. */
  static #onOpenPlayerMenu(event, target) {
    const playerUser = this.selectedPlayer;
    if (!playerUser) return;
    const bounds = target.getBoundingClientRect();
    const menuItems = [
      { icon: "fa-solid fa-check-double", label: localize("GameMasterWindow.MarkAllRead"), callback: () => this.#markAllRead(playerUser) },
      { icon: "fa-solid fa-copy", label: localize("GameMasterWindow.CopyClues"), callback: () => this.#copyClues(playerUser) },
      { icon: "fa-solid fa-user", label: localize("GameMasterWindow.OpenCharacter"), callback: () => playerUser.character?.sheet.render(true), disabled: !playerUser.character, reason: localize("GameMasterWindow.NoCharacter") },
      { icon: "fa-solid fa-rotate-left", label: localize("GameMasterWindow.ResetAllZones"), callback: () => this.#resetAllZones(playerUser) },
      { separator: true },
      { icon: "fa-solid fa-trash", label: localize("GameMasterWindow.TakeAllClues"), callback: () => this.#takeAllClues(playerUser), danger: true }
    ];
    showBoardContextMenu(bounds.left, bounds.bottom + 4, menuItems, undefined, "dsr-ui");
  }

  async #markAllRead(playerUser) {
    const changes = {};
    for (const playerClue of listPlayerClues(playerUser)) {
      if (playerClue.isNew) changes[`flags.${MODULE_ID}.clues.${playerClue.originId}.isNew`] = false;
    }
    if (!foundry.utils.isEmpty(changes)) await playerUser.update(changes);
    ui.notifications.info(format("GameMasterWindow.MarkedRead", { name: getUserCharacterName(playerUser) }));
  }

  /** Копия улик (отмеченных или всех) другим игрокам — как выдача от ГМ, без личных заметок. */
  async #copyClues(playerUser) {
    let sourceClues = listPlayerClues(playerUser);
    if (this.selectedOriginIds.size) sourceClues = sourceClues.filter((playerClue) => this.selectedOriginIds.has(playerClue.originId));
    if (!sourceClues.length) {
      ui.notifications.info(localize("GameMasterWindow.NoCluesTitle"));
      return;
    }
    const recipientIds = await pickRecipients({ title: format("GameMasterWindow.CopyCluesTitle", { count: sourceClues.length }), confirmLabel: localize("Grant.Confirm") });
    if (!recipientIds) return;
    let addedCount = 0;
    for (const recipientId of recipientIds) {
      const recipient = game.users.get(recipientId);
      if (!recipient || recipient.isGM || recipient.id === playerUser.id) continue;
      const clueRecords = sourceClues.map((playerClue) => ({
        ...foundry.utils.deepClone(playerClue),
        receivedAt: Date.now(),
        receivedFrom: { source: CLUE_SOURCES.gameMaster, name: "" },
        notes: "",
        isNew: true,
        folderId: null
      }));
      addedCount += (await addCluesToUser(recipient, clueRecords)).length;
    }
    ui.notifications.info(format("Grant.Done", { count: addedCount }));
  }

  async #resetAllZones(playerUser) {
    await resetAllZonesForUser(playerUser);
    ui.notifications.info(localize("Notify.AttemptsReset"));
  }

  async #takeAllClues(playerUser) {
    const playerClues = listPlayerClues(playerUser);
    const removableIds = playerClues.filter((playerClue) => !isClueLockedByClosedCase(playerClue.originId)).map((playerClue) => playerClue.originId);
    if (!removableIds.length) return;
    const lockedCount = playerClues.length - removableIds.length;
    let content = `<p>${format("GameMasterWindow.TakeAllConfirm", { count: removableIds.length, name: foundry.utils.escapeHTML(getUserCharacterName(playerUser)) })}</p>`;
    if (lockedCount) content += `<p>${format("GameMasterWindow.LockedStay", { count: lockedCount })}</p>`;
    const confirmed = await DialogV2.confirm({ window: { title: localize("GameMasterWindow.TakeAllClues") }, content, rejectClose: false });
    if (!confirmed) return;
    await deleteUserEntries(playerUser, "clues", removableIds);
    this.selectedOriginIds.clear();
  }

  /* -------------------------------------------- */
  /*  Улики игрока                                */
  /* -------------------------------------------- */

  static async #onToggleTree() {
    let scopeType = FOLDER_SCOPES.user;
    if (this.mode === "library") scopeType = FOLDER_SCOPES.library;
    await setTreeLayout(scopeType, { hidden: !getTreeLayout(scopeType).hidden });
    this.render();
  }

  static #onSetView(event, target) {
    this.clueState.view = VIEW_MODES.list;
    if (target.dataset.view === VIEW_MODES.grid) this.clueState.view = VIEW_MODES.grid;
    this.render();
  }

  static #onToggleGroup(event, target) {
    const groupKey = target.dataset.groupKey;
    if (this.collapsedGroups.has(groupKey)) {
      this.collapsedGroups.delete(groupKey);
    } else {
      this.collapsedGroups.add(groupKey);
    }
    this.render();
  }

  /** Клик — карточка улики; Ctrl+клик — в выделение, Shift+клик — диапазон. */
  static #onOpenClue(event, target) {
    const originId = target.closest("[data-origin-id]")?.dataset.originId;
    const playerUser = this.selectedPlayer;
    if (!originId || !playerUser) return;
    if (event?.ctrlKey || event?.metaKey || event?.shiftKey) {
      event.preventDefault();
      this.#selectByClick(originId, event.shiftKey);
      return;
    }
    openClueView(playerUser, originId);
  }

  #selectByClick(originId, extendRange) {
    const visibleIds = [...this.element.querySelectorAll(".clue-collection .clue-row")].map((rowElement) => rowElement.dataset.originId);
    const anchorIndex = visibleIds.indexOf(this.lastSelectedOriginId);
    const targetIndex = visibleIds.indexOf(originId);
    if (extendRange && anchorIndex >= 0 && targetIndex >= 0) {
      const [fromIndex, toIndex] = [Math.min(anchorIndex, targetIndex), Math.max(anchorIndex, targetIndex)];
      for (const rangeId of visibleIds.slice(fromIndex, toIndex + 1)) this.selectedOriginIds.add(rangeId);
      this.lastSelectedOriginId = originId;
    } else if (this.selectedOriginIds.has(originId)) {
      this.selectedOriginIds.delete(originId);
      this.lastSelectedOriginId = null;
    } else {
      this.selectedOriginIds.add(originId);
      this.lastSelectedOriginId = originId;
    }
    this.render();
  }

  static #onEditClue(event, target) {
    const originId = target.closest("[data-origin-id]")?.dataset.originId;
    if (!originId || !this.selectedPlayer) return;
    if (isClueLockedByClosedCase(originId)) {
      ui.notifications.warn(localize("Case.ClueLocked"));
      return;
    }
    openPlayerClueEditor(this.selectedPlayer, originId);
  }

  static #onClueMenu(event, target) {
    const rowElement = target.closest(".clue-row");
    const bounds = target.getBoundingClientRect();
    showBoardContextMenu(bounds.left, bounds.bottom + 2, this.#buildClueMenu(rowElement), undefined, "dsr-ui");
  }

  static #onOpenLevels(event, target) {
    const originId = target.closest("[data-origin-id]")?.dataset.originId;
    if (!originId) return;
    if (this.levelsOriginId === originId) {
      this.levelsOriginId = null;
    } else {
      this.levelsOriginId = originId;
    }
    this.drawer = null;
    this.render();
  }

  static #onCloseLevels() {
    this.levelsOriginId = null;
    this.render();
  }

  /** Клетка уровня: закрытая открывает все уровни до неё, открытая закрывает её и всё выше. */
  static async #onToggleLevelCell(event, target) {
    const user = game.users.get(target.closest("[data-user-id]")?.dataset.userId);
    const levelNumber = Number(target.dataset.level);
    const originId = this.levelsOriginId;
    const playerClue = getPlayerClue(user, originId);
    if (!playerClue || levelNumber < 2) return;
    const levels = getClueLevels(playerClue);
    if (levels[levelNumber - 1]?.open) {
      for (const level of [...levels].reverse()) {
        if (level.number >= levelNumber && level.open) await setClueLevelOpen(user, originId, level.number, false);
      }
      return;
    }
    for (const level of levels) {
      if (level.number >= 2 && level.number <= levelNumber && !level.open) await setClueLevelOpen(user, originId, level.number, true);
    }
  }

  static async #onOpenNextLevelForAll() {
    const originId = this.levelsOriginId;
    const levelsContext = this.#prepareLevels(originId);
    if (!levelsContext || levelsContext.nextNumber === null) return;
    let changedCount = 0;
    for (const user of listClueHolders(originId)) {
      const level = getClueLevels(getPlayerClue(user, originId))[levelsContext.nextNumber - 1];
      if (level && !level.open && await setClueLevelOpen(user, originId, level.number, true)) changedCount += 1;
    }
    ui.notifications.info(format("Levels.HoldersDone", { count: changedCount }));
  }

  /** Полоса выделения: открыть следующий уровень у каждой отмеченной улики. */
  static async #onOpenNextLevelSelected() {
    const playerUser = this.selectedPlayer;
    let changedCount = 0;
    for (const originId of this.selectedOriginIds) {
      const playerClue = getPlayerClue(playerUser, originId);
      if (!playerClue) continue;
      const nextLevel = getNextClosedLevel(playerClue);
      if (nextLevel && await setClueLevelOpen(playerUser, originId, nextLevel.number, true)) changedCount += 1;
    }
    if (!changedCount) {
      ui.notifications.info(localize("GameMasterWindow.NothingToOpen"));
      return;
    }
    ui.notifications.info(format("GameMasterWindow.LevelsOpened", { count: changedCount }));
  }

  static async #onMoveSelected() {
    await this.#moveClues([...this.selectedOriginIds]);
  }

  static async #onDeleteSelected() {
    await this.#deleteClues([...this.selectedOriginIds]);
  }

  static #onClearSelection() {
    this.selectedOriginIds.clear();
    this.lastSelectedOriginId = null;
    this.render();
  }

  async #moveClues(originIds) {
    const scope = this.playerScope;
    if (!scope || !originIds.length) return;
    const folderId = await pickFolderDialog(scope);
    if (folderId === undefined) return;
    await moveItemsToFolder(scope, originIds, folderId);
    this.selectedOriginIds.clear();
  }

  /** Удалить улики у игрока; закреплённые закрытым делом остаются. */
  async #deleteClues(originIds) {
    const playerUser = this.selectedPlayer;
    if (!playerUser || !originIds.length) return;
    const removableIds = originIds.filter((originId) => !isClueLockedByClosedCase(originId));
    if (!removableIds.length) {
      ui.notifications.warn(localize("Case.ClueLocked"));
      return;
    }
    let content;
    if (removableIds.length === 1) {
      const playerClue = getPlayerClue(playerUser, removableIds[0]);
      content = `<p>${format("ClueList.DeleteConfirm", { clue: foundry.utils.escapeHTML(playerClue?.name ?? ""), player: foundry.utils.escapeHTML(playerUser.name) })}</p>`;
    } else {
      content = `<p>${format("GameMasterWindow.DeleteSelectedConfirm", { count: removableIds.length, name: foundry.utils.escapeHTML(getUserCharacterName(playerUser)) })}</p>`;
    }
    if (removableIds.length < originIds.length) content += `<p>${format("GameMasterWindow.LockedStay", { count: originIds.length - removableIds.length })}</p>`;
    const confirmed = await DialogV2.confirm({ window: { title: localize("ClueList.DeleteTitle") }, content, rejectClose: false });
    if (!confirmed) return;
    await deleteUserEntries(playerUser, "clues", removableIds);
    for (const originId of removableIds) this.selectedOriginIds.delete(originId);
  }

  /* -------------------------------------------- */
  /*  Передачи, версии, зоны                      */
  /* -------------------------------------------- */

  #findPendingTransfer(target) {
    const rowElement = target.closest("[data-transfer-id]");
    return listPendingTransfers().find((transfer) => transfer.id === rowElement?.dataset.transferId && transfer.from === rowElement?.dataset.senderId) ?? null;
  }

  /** ГМ подтверждает передачу за получателя: копии ложатся получателю, отправитель видит расписку. */
  static async #onConfirmTransfer(event, target) {
    const transfer = this.#findPendingTransfer(target);
    const recipient = game.users.get(transfer?.to);
    if (!transfer || !recipient) return;
    await answerTransfer(transfer, true, recipient);
    ui.notifications.info(format("GameMasterWindow.TransferConfirmed", { name: getUserCharacterName(recipient) }));
  }

  static async #onCancelTransfer(event, target) {
    const transfer = this.#findPendingTransfer(target);
    if (!transfer) return;
    await cancelTransfer(transfer);
    ui.notifications.info(localize("GameMasterWindow.TransferCancelled"));
  }

  static #onCompareTheory(event, target) {
    openCaseJournal({ caseId: target.closest("[data-case-id]").dataset.caseId });
  }

  static async #onDecideTheory(event, target) {
    const cardElement = target.closest("[data-theory-id]");
    await decideTheory(cardElement.dataset.caseId, cardElement.dataset.theoryId, target.dataset.verdict);
  }

  static async #onResetZone(event, target) {
    if (!this.selectedPlayer) return;
    await resetZoneForUsers([this.selectedPlayer.id], target.closest("[data-tile-id]").dataset.tileId);
    ui.notifications.info(localize("Notify.AttemptsReset"));
  }

  static async #onResetZoneAllPlayers(event, target) {
    await resetZoneForUsers(getPlayerUsers().map((playerUser) => playerUser.id), target.closest("[data-tile-id]").dataset.tileId);
    ui.notifications.info(localize("Notify.AttemptsReset"));
  }

  static async #onResetAllZones() {
    if (this.selectedPlayer) await this.#resetAllZones(this.selectedPlayer);
  }

  /* -------------------------------------------- */
  /*  Библиотека                                  */
  /* -------------------------------------------- */

  /** Новая улика — сразу в открытой папке библиотеки (п. Б8). */
  static #onNewTemplate() {
    openTemplateEditor(undefined, { folderId: toRealFolderId(this.library.folderId) });
  }

  static #onEditTemplate(event, target) {
    openTemplateEditor(target.closest("[data-template-id]").dataset.templateId);
  }

  static async #onGrantTemplate(event, target) {
    const templateId = target.closest("[data-template-id]").dataset.templateId;
    const recipientIds = await pickRecipients({ title: localize("Grant.PickTitle"), confirmLabel: localize("Grant.Confirm") });
    if (!recipientIds) return;
    const addedCount = await grantCluesFromTemplates([templateId], recipientIds);
    ui.notifications.info(format("Grant.Done", { count: addedCount }));
  }

  static #onTemplateMenu(event, target) {
    const bounds = target.getBoundingClientRect();
    showBoardContextMenu(bounds.left, bounds.bottom + 2, this.#buildTemplateMenu(target.closest(".template-row")), undefined, "dsr-ui");
  }

  async #deleteTemplate(templateId) {
    const template = getClueTemplate(templateId);
    if (!template) return;
    const confirmed = await DialogV2.confirm({
      window: { title: localize("Library.DeleteTitle") },
      content: `<p>${format("Library.DeleteConfirm", { name: foundry.utils.escapeHTML(template.name) })}</p>`,
      rejectClose: false
    });
    if (confirmed) await deleteClueTemplate(templateId);
  }
}

/**
 * Выбор шаблонов галочками (с поиском).
 * @returns {Promise<string[]|null>}
 */
export async function pickTemplates() {
  const templates = listClueTemplates().map((template) => ({
    id: template.id,
    name: template.name,
    img: template.img,
    searchIndex: [template.name, ...template.tags].join(" ").toLocaleLowerCase(game.i18n.lang)
  }));
  if (!templates.length) {
    ui.notifications.info(localize("Library.Empty"));
    return null;
  }
  const content = await renderTemplate(`${TEMPLATE_PATH}/apps/template-picker.hbs`, { templates });
  const templateIds = await DialogV2.wait({
    window: { title: localize("Grant.PickTemplatesTitle"), icon: "fa-solid fa-book" },
    classes: ["detective-story", "template-picker"],
    content,
    render: (event, dialog) => {
      const searchInput = dialog.element.querySelector("input[name='templateSearch']");
      searchInput?.addEventListener("input", () => {
        const searchText = searchInput.value.trim().toLocaleLowerCase(game.i18n.lang);
        for (const rowElement of dialog.element.querySelectorAll("[data-search]")) {
          rowElement.hidden = Boolean(searchText) && !rowElement.dataset.search.includes(searchText);
        }
      });
    },
    buttons: [
      {
        action: "confirm",
        label: localize("Grant.Confirm"),
        icon: "fa-solid fa-gift",
        default: true,
        callback: (event, button) => [...button.form.querySelectorAll("input[name='template']:checked")].map((input) => input.value)
      },
      { action: "cancel", label: localize("Common.Cancel"), icon: "fa-solid fa-xmark" }
    ],
    rejectClose: false
  });
  if (!Array.isArray(templateIds) || !templateIds.length) return null;
  return templateIds;
}

/** Импорт: выбор файла, сводка, решение по конфликтам id. */
async function runImportFlow() {
  const fileText = await selectJsonFile();
  if (fileText === null) return;
  let importData;
  try {
    importData = parseImportText(fileText);
  } catch (error) {
    if (error instanceof InvalidImportError) {
      ui.notifications.error(localize(`DataTools.Errors.${error.message}`));
      return;
    }
    throw error;
  }
  const summary = summarizeImport(importData);
  const conflictCount = countImportConflicts(importData);
  const content = await renderTemplate(`${TEMPLATE_PATH}/apps/import-summary.hbs`, { summary, conflictCount });
  const buttons = [];
  if (conflictCount) {
    buttons.push({ action: CONFLICT_MODES.replace, label: localize("DataTools.Replace"), icon: "fa-solid fa-arrows-rotate" });
    buttons.push({ action: CONFLICT_MODES.skip, label: localize("DataTools.Skip"), icon: "fa-solid fa-forward", default: true });
  } else {
    buttons.push({ action: CONFLICT_MODES.skip, label: localize("DataTools.Import"), icon: "fa-solid fa-file-import", default: true });
  }
  buttons.push({ action: "cancel", label: localize("Common.Cancel"), icon: "fa-solid fa-xmark" });
  const decision = await DialogV2.wait({
    window: { title: localize("DataTools.ImportTitle"), icon: "fa-solid fa-file-import" },
    classes: ["detective-story"],
    content,
    buttons,
    rejectClose: false
  });
  if (decision !== CONFLICT_MODES.replace && decision !== CONFLICT_MODES.skip) return;
  await applyImport(importData, decision);
  ui.notifications.info(localize("DataTools.ImportDone"));
}

/** Сброс данных модуля с подтверждением (и галочкой «также данные игроков»). */
async function runResetFlow() {
  const content = await renderTemplate(`${TEMPLATE_PATH}/apps/reset-confirm.hbs`, {});
  const choice = await DialogV2.wait({
    window: { title: localize("DataTools.ResetTitle"), icon: "fa-solid fa-triangle-exclamation" },
    classes: ["detective-story"],
    content,
    buttons: [
      {
        action: "reset",
        label: localize("DataTools.Reset"),
        icon: "fa-solid fa-trash",
        callback: (event, button) => ({ includePlayerData: button.form.elements.includePlayerData.checked })
      },
      { action: "cancel", label: localize("Common.Cancel"), icon: "fa-solid fa-xmark", default: true }
    ],
    rejectClose: false
  });
  if (!choice || typeof choice !== "object") return;
  await resetModuleData(choice);
  ui.notifications.info(localize("DataTools.ResetDone"));
}

async function confirmClearLog() {
  const confirmed = await DialogV2.confirm({
    window: { title: localize("EventLog.ClearTitle") },
    content: `<p>${localize("EventLog.ClearConfirm")}</p>`,
    rejectClose: false
  });
  if (confirmed) await clearEventLog();
}

/** @returns {Promise<string|null>} текст выбранного файла */
function selectJsonFile() {
  return new Promise((resolve) => {
    const inputElement = document.createElement("input");
    inputElement.type = "file";
    inputElement.accept = ".json,application/json";
    inputElement.addEventListener("change", async () => {
      const selectedFile = inputElement.files?.[0];
      if (!selectedFile) {
        resolve(null);
        return;
      }
      resolve(await foundry.utils.readTextFromFile(selectedFile));
    });
    inputElement.addEventListener("cancel", () => resolve(null));
    inputElement.click();
  });
}

export function openGameMasterWindow() {
  if (!game.user.isGM) return null;
  return openSingleton("detective-story-gm-window", () => new GameMasterWindow());
}
