import { MODULE_ID, TEMPLATE_PATH, SEARCH_DEBOUNCE_MS } from "../constants.js";
import { localize, format } from "../i18n.js";
import { DetectiveApplication, openSingleton } from "./base-application.js";
import { listPlayerClues, getPlayerClue, deletePlayerClue, markPlayerClueSeen } from "../data/player-clues.js";
import { getClueType, getClueTypeList } from "../data/clue-types.js";
import { listActiveCasesFor, isClueLockedByClosedCase } from "../data/cases.js";
import { getPlayerUsers } from "../permissions.js";
import { getSetting, setSetting, SETTING_KEYS } from "../settings.js";
import { postClueToChat } from "../chat.js";
import { isBoardScene } from "../board/board-scenes.js";
import { placeClueOnBoard } from "../board/clue-cards.js";
import { openClueView, EmbeddedClueView } from "./clue-view.js";
import { openPlayerClueEditor } from "./clue-editor.js";
import { openCaseJournal } from "./case-journal.js";
import { startTransfer, startFolderTransfer, respondToTransfer } from "./transfer-dialogs.js";
import { listIncomingTransfers, listPendingTransfers, findDuplicateClues, getUserCharacterName } from "../data/transfers.js";
import { listEventLog, LOG_EVENTS } from "../data/event-log.js";
import { describeLevelProgress } from "../data/clue-levels.js";
import { attachContextMenu } from "./context-menu.js";
import { startZonePlacement, getZonePlacementBlocker } from "../canvas/zone-drop.js";
import { getClueTemplate } from "../data/clue-templates.js";
import { showBoardContextMenu } from "../board/threads.js";
import { editPlayerLevelsDialog } from "./level-dialogs.js";
import { getFolderScope, moveItemsToFolder, getTreeLayout, setTreeLayout, FOLDER_SCOPES } from "../data/clue-folders.js";
import { prepareFolderTree, attachFolderTree, pickFolderDialog, ALL_FOLDERS } from "./folder-tree.js";
import { formatDateTime, makeInitials } from "./view-helpers.js";
import {
  CURRENT_CASES,
  VIEW_MODES,
  buildClueCollection,
  buildCaseFilterOptions,
  buildSortOptions,
  buildGroupOptions
} from "./clue-collection.js";

const HEADER_TEMPLATE = `${TEMPLATE_PATH}/apps/clue-list-header.hbs`;
const TABS = ["clues", "transfers"];
/** Сколько завершённых передач показывать во вкладке «Передачи». */
const SENT_HISTORY_LIMIT = 20;

/**
 * Список улик: игрок видит свои, ГМ — любого игрока (выбор в шапке).
 * Вкладки «Улики» и «Передачи», боковая панель улики (уровни, «Изучить», заметки), выделение для переноса и передачи.
 */
export class ClueListApplication extends DetectiveApplication {
  /**
   * @param {User} ownerUser - чей список
   * @param {object} [options]
   */
  constructor(ownerUser, options = {}) {
    super({ ...options, id: ClueListApplication.APPLICATION_ID });
    this.ownerUser = ownerUser;
    this.tab = "clues";
    this.clueState = {
      caseFilter: CURRENT_CASES,
      search: "",
      typeFilter: "",
      group: "case",
      folderId: ALL_FOLDERS
    };
    this.selectedOriginIds = new Set();
    this.collapsedGroups = new Set();
    this.lastSelectedOriginId = null;
    /** Боковая панель улики (встроенная карточка улики). */
    this.cluePanel = null;
  }

  /** Окно одно: ГМ переключает в нём игроков, игрок видит только свой список. */
  static APPLICATION_ID = "detective-story-clue-list";

  static DEFAULT_OPTIONS = {
    classes: ["dsr-ui", "clue-list-window"],
    window: { icon: "fa-solid fa-magnifying-glass", resizable: true, title: "DETECTIVE_STORY.ClueList.Title" },
    position: { width: 780, height: 640 },
    actions: {
      openCases: () => openCaseJournal(),
      openCase: (event, target) => openCaseJournal({ caseId: target.dataset.caseId }),
      setTab: ClueListApplication.#onSetTab,
      toggleTree: ClueListApplication.#onToggleTree,
      setView: ClueListApplication.#onSetView,
      toggleGroup: ClueListApplication.#onToggleGroup,
      openClue: ClueListApplication.#onOpenClue,
      clueMenu: ClueListApplication.#onClueMenu,
      placeOnBoard: ClueListApplication.#onPlaceOnBoard,
      transferClue: ClueListApplication.#onTransferClue,
      editClue: ClueListApplication.#onEditClue,
      moveSelected: ClueListApplication.#onMoveSelected,
      transferSelected: ClueListApplication.#onTransferSelected,
      clearSelection: ClueListApplication.#onClearSelection,
      closePanel: ClueListApplication.#onClosePanel,
      popoutClue: ClueListApplication.#onPopoutClue,
      answerTransfer: ClueListApplication.#onAnswerTransfer
    }
  };

  static PARTS = {
    main: {
      template: `${TEMPLATE_PATH}/apps/clue-list.hbs`,
      scrollable: [".clue-collection", ".dsr-folder-tree", ".cl-transfers"]
    }
  };

  get isOwnList() {
    return this.ownerUser.id === game.user.id;
  }

  /** Папки этого списка: игрок раскладывает свои, ГМ — любого игрока. */
  get folderScope() {
    return getFolderScope(FOLDER_SCOPES.user, this.ownerUser.id);
  }

  /** Вид (строки или плитка) запоминается на клиенте. Старое значение rows — это строки. */
  get view() {
    if (getSetting(SETTING_KEYS.clueListView) === VIEW_MODES.grid) return VIEW_MODES.grid;
    return VIEW_MODES.list;
  }

  /**
   * Показать в этом же окне список другого игрока.
   * @param {User} ownerUser
   */
  showOwner(ownerUser) {
    if (ownerUser.id === this.ownerUser.id) return;
    this.ownerUser = ownerUser;
    this.selectedOriginIds.clear();
    this.lastSelectedOriginId = null;
    this.clueState.folderId = ALL_FOLDERS;
    this.clueState.caseFilter = CURRENT_CASES;
    this.#closePanel();
    this.render();
  }

  /* -------------------------------------------- */
  /*  Данные                                      */
  /* -------------------------------------------- */

  /** @inheritDoc */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const ownerUser = this.ownerUser;
    const incomingTransfers = listIncomingTransfers(ownerUser);
    context.header = this.#prepareHeader();
    context.owner = this.#prepareOwner();
    context.board = this.#prepareBoard();
    context.tabs = TABS.map((tabId) => {
      let count = listPlayerClues(ownerUser).length;
      if (tabId === "transfers") count = incomingTransfers.length;
      return {
        id: tabId,
        label: localize(`GameMasterWindow.PlayerTabs.${tabId}`),
        count,
        urgent: tabId === "transfers" && count > 0,
        on: tabId === this.tab
      };
    });
    context.isClues = this.tab === "clues";
    context.isTransfers = this.tab === "transfers";
    context.isOwnList = this.isOwnList;
    if (context.isClues) this.#prepareCluesTab(context);
    if (context.isTransfers) {
      context.incoming = this.#prepareIncoming(incomingTransfers);
      context.outgoing = this.#prepareOutgoing();
    }
    if (this.cluePanel) {
      const playerClue = getPlayerClue(ownerUser, this.cluePanel.originId);
      if (playerClue) {
        context.panel = { name: playerClue.name };
      } else {
        this.#closePanel();
      }
    }
    return context;
  }

  #prepareHeader() {
    let playerOptions = null;
    if (game.user.isGM) {
      playerOptions = getPlayerUsers().map((user) => ({
        value: user.id,
        label: `${getUserCharacterName(user)} (${user.name})`,
        selected: user.id === this.ownerUser.id
      }));
    }
    return { playerOptions };
  }

  #prepareOwner() {
    const ownerUser = this.ownerUser;
    const characterName = getUserCharacterName(ownerUser);
    let portrait = ownerUser.character?.img ?? "";
    if (!portrait && ownerUser.avatar && ownerUser.avatar !== CONST.DEFAULT_TOKEN) portrait = ownerUser.avatar;
    return {
      characterName,
      sub: format("ClueList.OwnerSub", { name: ownerUser.name, count: listPlayerClues(ownerUser).length }),
      initials: makeInitials(characterName),
      color: ownerUser.color?.css ?? String(ownerUser.color ?? "#666666"),
      portrait,
      cases: listActiveCasesFor(ownerUser).map((caseData) => ({ id: caseData.id, code: caseData.code, title: caseData.title }))
    };
  }

  /** Доска улик: выставлять карточки можно, только когда открыта сцена-доска. */
  #prepareBoard() {
    const scene = canvas?.scene;
    if (isBoardScene(scene)) {
      return { available: true, label: scene.name, title: localize("ClueList.PlaceOnBoard") };
    }
    return { available: false, label: localize("ClueList.NoBoard"), title: localize("ClueList.OpenBoardFirst") };
  }

  #prepareCluesTab(context) {
    const ownerUser = this.ownerUser;
    const scope = this.folderScope;
    const showTree = Boolean(scope) && !getTreeLayout(FOLDER_SCOPES.user).hidden;
    const board = context.board;
    const collection = buildClueCollection(ownerUser, {
      ...this.clueState,
      search: this.clueState.search.trim().toLocaleLowerCase(game.i18n.lang),
      sort: getSetting(SETTING_KEYS.clueListSort),
      view: this.view,
      selectedIds: this.selectedOriginIds,
      collapsedGroups: this.collapsedGroups
    }, { asGameMaster: game.user.isGM, isOwnList: this.isOwnList, boardAvailable: board.available, boardTitle: board.title });
    this.clueState.folderId = collection.folderId;
    this.clueState.caseFilter = collection.caseFilter;
    collection.emptyTitle = localize("ClueList.EmptyTitle");
    collection.emptyText = localize("ClueList.EmptyText");
    const ownedIds = new Set(listPlayerClues(ownerUser).map((playerClue) => playerClue.originId));
    for (const originId of [...this.selectedOriginIds]) {
      if (!ownedIds.has(originId)) this.selectedOriginIds.delete(originId);
    }
    const typeOptions = [{ value: "", label: localize("ClueList.AllTypes"), selected: !this.clueState.typeFilter }];
    for (const clueType of getClueTypeList()) typeOptions.push({ value: clueType.id, label: clueType.name, selected: clueType.id === this.clueState.typeFilter });
    let folderTree = null;
    if (showTree) folderTree = prepareFolderTree(scope, { selectedFolderId: collection.folderId, canTransfer: this.isOwnList });
    Object.assign(context, {
      collection,
      clueSearch: this.clueState.search,
      caseOptions: buildCaseFilterOptions(ownerUser, this.clueState.caseFilter),
      typeOptions,
      sortOptions: buildSortOptions(getSetting(SETTING_KEYS.clueListSort)),
      groupOptions: buildGroupOptions(this.clueState.group),
      showTree,
      folderTree,
      selectionCount: this.selectedOriginIds.size,
      canSelect: this.isOwnList || game.user.isGM
    });
  }

  /** Входящие предложения: на них отвечает сам игрок (ГМ подтверждает передачи в своём окне). */
  #prepareIncoming(incomingTransfers) {
    return incomingTransfers.map((transfer) => {
      const duplicateIds = findDuplicateClues(transfer, this.ownerUser);
      const senderUser = game.users.get(transfer.from);
      let senderName = transfer.senderName;
      if (senderUser) senderName = getUserCharacterName(senderUser);
      const folderName = transfer.folder?.folders?.[transfer.folder.rootId]?.name ?? "";
      let folderLine = "";
      if (folderName) folderLine = format("ClueList.OfferFolder", { name: folderName });
      return {
        id: transfer.id,
        senderId: transfer.from,
        senderName,
        initials: makeInitials(senderName),
        color: senderUser?.color?.css ?? "#666666",
        when: formatDateTime(transfer.createdAt),
        folderLine,
        clues: Object.entries(transfer.clues ?? {}).map(([originId, transferredClue]) => {
          const content = transferredClue.content ?? {};
          let note = getClueType(content.typeId).name;
          if (duplicateIds.includes(originId)) note = localize("Transfer.AlreadyHave");
          return { name: content.name, img: content.img, typeIcon: getClueType(content.typeId).icon, note };
        }),
        hasDuplicates: duplicateIds.length > 0,
        canAnswer: this.isOwnList
      };
    });
  }

  /** Отправленные: ждущие ответа и завершённые (из журнала событий получателей). */
  #prepareOutgoing() {
    const ownerUser = this.ownerUser;
    const rows = listPendingTransfers()
      .filter((transfer) => transfer.from === ownerUser.id)
      .map((transfer) => {
        const recipientName = getUserCharacterName(game.users.get(transfer.to));
        return {
          id: transfer.id,
          title: describeSentClues(Object.values(transfer.clues ?? {}).map((transferredClue) => transferredClue.content?.name ?? "")),
          line2: `→ ${recipientName} · ${formatDateTime(transfer.createdAt)}`,
          statusClass: "pending",
          statusText: localize("ClueList.SentWaiting"),
          at: transfer.createdAt
        };
      });
    const answeredRows = [];
    for (const entry of listEventLog()) {
      if (entry.type !== LOG_EVENTS.transferAccepted && entry.type !== LOG_EVENTS.transferDeclined) continue;
      if (entry.details?.sender !== ownerUser.name) continue;
      let statusClass = "bad";
      let statusText = localize("GameMasterWindow.TransferDeclined");
      if (entry.type === LOG_EVENTS.transferAccepted) {
        statusClass = "ok";
        statusText = localize("GameMasterWindow.TransferAccepted");
      }
      answeredRows.push({
        id: entry.id,
        title: describeSentClues(entry.details.clues ?? []),
        line2: `→ ${getUserCharacterName(entry.user)} · ${formatDateTime(entry.at)}`,
        statusClass,
        statusText,
        at: entry.at
      });
    }
    answeredRows.sort((first, second) => second.at - first.at);
    return rows.concat(answeredRows.slice(0, SENT_HISTORY_LIMIT));
  }

  /* -------------------------------------------- */
  /*  Отрисовка и слушатели                       */
  /* -------------------------------------------- */

  /** @inheritDoc */
  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.createHeaderSlot();
    this.#attachDelegatedListeners();
    // Свои флаги меняют список целиком; у других игроков важны только передачи (outbox) и ответы на них (receipts).
    // Остальные записи чужих флагов (журнал событий, заметки, попытки) этот список не показывает.
    this.subscribe("updateUser", (user, changes) => {
      if ("character" in changes || "name" in changes) {
        this.queuePartRender("main");
        return;
      }
      const moduleFlags = changes.flags?.[MODULE_ID];
      if (!moduleFlags) return;
      if (user.id === this.ownerUser.id) {
        this.queuePartRender("main");
        return;
      }
      const transferKeys = ["outbox", "-=outbox", "receipts", "-=receipts"];
      if (Object.keys(moduleFlags).some((key) => transferKeys.includes(key))) this.queuePartRender("main");
    });
    this.subscribe("canvasReady", () => this.queuePartRender("main"));
    const onJournalChanged = (journalEntry) => {
      if (journalEntry.flags?.[MODULE_ID]?.case) this.queuePartRender("main");
    };
    this.subscribe("createJournalEntry", onJournalChanged);
    this.subscribe("updateJournalEntry", onJournalChanged);
    this.subscribe("deleteJournalEntry", onJournalChanged);
    this.subscribe("updateSetting", (setting) => {
      if (setting.key === `${MODULE_ID}.${SETTING_KEYS.clueTypes}`) this.queuePartRender("main");
    });
  }

  /** @inheritDoc */
  async _onRender(context, options) {
    // Панель переносится в новый контейнер до базового _onRender: тот возвращает фокус и полю заметок панели.
    if (this.cluePanel) {
      const hostElement = this.element.querySelector(".clue-panel-host");
      if (hostElement) {
        this.cluePanel.attachTo(hostElement);
        if (!this.cluePanel.rendered) await this.cluePanel.render({ force: true });
      }
    }
    await super._onRender(context, options);
    await this.renderHeaderSlot(HEADER_TEMPLATE, context.header);
    if (!context.isClues) return;
    attachFolderTree(this.element.querySelector(".cl-clues"), {
      getScope: () => this.folderScope,
      onSelect: (folderId) => {
        this.clueState.folderId = folderId;
        this.render();
      },
      onDrop: (event, folderId) => this.#onDropOnFolder(event, folderId),
      onTransfer: (folderId) => startFolderTransfer(folderId)
    });
    attachContextMenu(this.element.querySelector("[data-clue-collection]"), ".clue-row", (rowElement) => this.#buildClueMenu(rowElement));
  }

  /** @inheritDoc */
  _onClose(options) {
    super._onClose(options);
    this.#closePanel();
  }

  /** Поля, галочки и перетаскивание — делегированием на окно (вешаются один раз; шапка тоже внутри окна). */
  #attachDelegatedListeners() {
    const renderAfterTyping = foundry.utils.debounce(() => this.render(), SEARCH_DEBOUNCE_MS);
    this.element.addEventListener("input", (event) => {
      const fieldElement = event.target.closest?.("input[data-field='search']");
      if (!fieldElement) return;
      this.clueState.search = fieldElement.value;
      renderAfterTyping();
    });
    this.element.addEventListener("change", async (event) => {
      const target = event.target;
      if (target.matches?.("input[data-select]")) {
        this.#toggleSelected(target.closest("[data-origin-id]")?.dataset.originId, target.checked);
        this.render();
        return;
      }
      if (!target.matches?.("select[data-field]")) return;
      const field = target.dataset.field;
      if (field === "owner") {
        const nextUser = game.users.get(target.value);
        if (nextUser) this.showOwner(nextUser);
        return;
      }
      if (field === "sort") {
        await setSetting(SETTING_KEYS.clueListSort, target.value);
      } else if (field === "caseFilter") {
        this.clueState.caseFilter = target.value;
      } else if (field === "typeFilter") {
        this.clueState.typeFilter = target.value;
      } else if (field === "group") {
        this.clueState.group = target.value;
      }
      this.render();
    });
    this.element.addEventListener("dragstart", (event) => {
      const clueElement = event.target.closest?.(".clue-row[data-origin-id]");
      if (!clueElement) return;
      event.dataTransfer.setData("text/plain", JSON.stringify({ type: "DetectiveStoryClue", originId: clueElement.dataset.originId, ownerUserId: this.ownerUser.id }));
      clueElement.classList.add("dragging");
    });
    this.element.addEventListener("dragend", (event) => {
      event.target.closest?.(".clue-row")?.classList.remove("dragging");
    });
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

  /** Улику из этого же списка бросили на папку: переезжают и все отмеченные, если она среди них. */
  async #onDropOnFolder(event, folderId) {
    let dropData;
    try {
      dropData = JSON.parse(event.dataTransfer.getData("text/plain"));
    } catch {
      return;
    }
    if (dropData?.type !== "DetectiveStoryClue" || dropData.ownerUserId !== this.ownerUser.id) return;
    let originIds = [dropData.originId];
    if (this.selectedOriginIds.has(dropData.originId)) originIds = [...this.selectedOriginIds];
    await moveItemsToFolder(this.folderScope, originIds, folderId);
  }

  /* -------------------------------------------- */
  /*  Панель улики                                */
  /* -------------------------------------------- */

  /** Открыть улику в боковой панели (переход «Подробнее» с доски тоже сюда). @param {string} originId */
  async showClue(originId) {
    if (!getPlayerClue(this.ownerUser, originId)) return;
    this.tab = "clues";
    if (this.cluePanel && this.cluePanel.ownerUser.id === this.ownerUser.id) {
      await this.cluePanel.showClue(originId);
    } else {
      this.#closePanel();
      this.cluePanel = new EmbeddedClueView(this.ownerUser, originId, { id: `${ClueListApplication.APPLICATION_ID}-panel` });
    }
    this.render();
  }

  #closePanel() {
    if (!this.cluePanel) return;
    const panel = this.cluePanel;
    this.cluePanel = null;
    panel.close({ animate: false });
  }

  /** Выделить улику (старое имя: переход «Подробнее» с доски). @param {string} originId */
  highlightClue(originId) {
    return this.showClue(originId);
  }

  /** Esc в активном окне списка снимает выделение. @returns {boolean} обработано */
  clearSelection() {
    if (!this.selectedOriginIds.size) return false;
    this.selectedOriginIds.clear();
    this.lastSelectedOriginId = null;
    this.render();
    return true;
  }

  /* -------------------------------------------- */
  /*  Меню                                        */
  /* -------------------------------------------- */

  #getOriginId(target) {
    return target.closest("[data-origin-id]")?.dataset.originId ?? null;
  }

  /** @param {HTMLElement} rowElement */
  #buildClueMenu(rowElement) {
    const originId = rowElement.dataset.originId;
    const playerClue = getPlayerClue(this.ownerUser, originId);
    if (!playerClue) return [];
    const menuItems = [
      { icon: "fa-solid fa-file-magnifying-glass", label: localize("ClueList.Open"), callback: () => this.showClue(originId) },
      { icon: "fa-solid fa-up-right-from-square", label: localize("Case.Popout"), callback: () => openClueView(this.ownerUser, originId) },
      { icon: "fa-solid fa-comment", label: localize("ClueList.ShowInChat"), callback: () => postClueToChat(playerClue) },
      { separator: true }
    ];
    if (this.isOwnList) {
      const board = this.#prepareBoard();
      menuItems.push({ icon: "fa-solid fa-thumbtack", label: localize("ClueList.PlaceOnBoard"), callback: () => this.#placeOnBoard(originId), disabled: !board.available, reason: board.title });
      menuItems.push({ icon: "fa-solid fa-share", label: localize("ClueList.Transfer"), callback: () => startTransfer([originId]) });
    }
    menuItems.push({ icon: "fa-solid fa-folder-tree", label: localize("ClueFolders.MoveTo"), callback: () => this.#moveClues([originId]) });
    if (game.user.isGM) {
      const locked = isClueLockedByClosedCase(originId);
      menuItems.push({ separator: true });
      if (describeLevelProgress(playerClue).total > 1) {
        menuItems.push({ icon: "fa-solid fa-layer-group", label: localize("Levels.Manage"), callback: () => editPlayerLevelsDialog(this.ownerUser, originId) });
      }
      menuItems.push({ icon: "fa-solid fa-pen", label: localize("Common.Edit"), callback: () => this.#editClue(originId), disabled: locked, reason: localize("Case.ClueLocked") });
      if (getClueTemplate(originId)) {
        const blocker = getZonePlacementBlocker();
        let reason = "";
        if (blocker) reason = localize(blocker);
        menuItems.push({ icon: "fa-solid fa-crosshairs", label: localize("Zone.Place.Menu"), callback: () => startZonePlacement(originId, { application: this }), disabled: Boolean(blocker), reason });
      }
      menuItems.push({ separator: true });
      menuItems.push({ icon: "fa-solid fa-trash", label: localize("Common.Delete"), callback: () => this.#deleteClue(originId), danger: true, disabled: locked, reason: localize("Case.ClueLocked") });
    }
    return menuItems;
  }

  async #placeOnBoard(originId) {
    const playerClue = getPlayerClue(this.ownerUser, originId);
    if (!playerClue || !this.isOwnList) return;
    if (!isBoardScene(canvas?.scene)) {
      ui.notifications.warn(localize("ClueList.OpenBoardFirst"));
      return;
    }
    await placeClueOnBoard(playerClue);
  }

  async #moveClues(originIds) {
    if (!originIds.length) return;
    const folderId = await pickFolderDialog(this.folderScope);
    if (folderId === undefined) return;
    await moveItemsToFolder(this.folderScope, originIds, folderId);
    this.selectedOriginIds.clear();
    this.render();
  }

  #editClue(originId) {
    if (!game.user.isGM) return;
    if (isClueLockedByClosedCase(originId)) {
      ui.notifications.warn(localize("Case.ClueLocked"));
      return;
    }
    openPlayerClueEditor(this.ownerUser, originId);
  }

  async #deleteClue(originId) {
    const playerClue = getPlayerClue(this.ownerUser, originId);
    if (!playerClue || !game.user.isGM) return;
    if (isClueLockedByClosedCase(originId)) {
      ui.notifications.warn(localize("Case.ClueLocked"));
      return;
    }
    const confirmed = await foundry.applications.api.DialogV2.confirm({
      window: { title: localize("ClueList.DeleteTitle") },
      content: `<p>${format("ClueList.DeleteConfirm", { clue: foundry.utils.escapeHTML(playerClue.name), player: foundry.utils.escapeHTML(this.ownerUser.name) })}</p>`,
      rejectClose: false
    });
    if (confirmed) await deletePlayerClue(this.ownerUser, originId);
  }

  /* -------------------------------------------- */
  /*  Действия                                    */
  /* -------------------------------------------- */

  static #onSetTab(event, target) {
    this.tab = target.dataset.tab;
    this.render();
  }

  static async #onToggleTree() {
    await setTreeLayout(FOLDER_SCOPES.user, { hidden: !getTreeLayout(FOLDER_SCOPES.user).hidden });
    this.render();
  }

  static async #onSetView(event, target) {
    let view = VIEW_MODES.list;
    if (target.dataset.view === VIEW_MODES.grid) view = VIEW_MODES.grid;
    await setSetting(SETTING_KEYS.clueListView, view);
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

  /** Клик — улика в боковой панели; Ctrl+клик — в выделение, Shift+клик — диапазон. */
  static #onOpenClue(event, target) {
    const originId = this.#getOriginId(target);
    if (!originId) return;
    const canSelect = this.isOwnList || game.user.isGM;
    if (canSelect && (event?.ctrlKey || event?.metaKey || event?.shiftKey)) {
      event.preventDefault();
      this.#selectByClick(originId, event.shiftKey);
      return;
    }
    this.showClue(originId);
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

  static #onClueMenu(event, target) {
    const rowElement = target.closest(".clue-row");
    const bounds = target.getBoundingClientRect();
    showBoardContextMenu(bounds.left, bounds.bottom + 2, this.#buildClueMenu(rowElement), undefined, "dsr-ui");
  }

  static async #onPlaceOnBoard(event, target) {
    const originId = this.#getOriginId(target);
    if (originId) await this.#placeOnBoard(originId);
  }

  static async #onTransferClue(event, target) {
    const originId = this.#getOriginId(target);
    if (originId && this.isOwnList) await startTransfer([originId]);
  }

  static #onEditClue(event, target) {
    const originId = this.#getOriginId(target);
    if (originId) this.#editClue(originId);
  }

  static async #onMoveSelected() {
    await this.#moveClues([...this.selectedOriginIds]);
  }

  static async #onTransferSelected() {
    if (!this.selectedOriginIds.size || !this.isOwnList) return;
    const sent = await startTransfer([...this.selectedOriginIds]);
    if (!sent) return;
    this.selectedOriginIds.clear();
    this.render();
  }

  static #onClearSelection() {
    this.clearSelection();
  }

  static #onClosePanel() {
    this.#closePanel();
    this.render();
  }

  static #onPopoutClue() {
    if (!this.cluePanel) return;
    openClueView(this.ownerUser, this.cluePanel.originId);
    this.#closePanel();
    this.render();
  }

  static async #onAnswerTransfer(event, target) {
    if (!this.isOwnList) return;
    const transferId = target.closest("[data-transfer-id]")?.dataset.transferId;
    const transfer = listIncomingTransfers().find((pendingTransfer) => pendingTransfer.id === transferId);
    if (!transfer) return;
    target.disabled = true;
    await respondToTransfer(transfer, target.dataset.accept === "true");
  }
}

/** «Нож», «Письмо» → «Нож», «Письмо» в кавычках. @param {string[]} names */
function describeSentClues(names) {
  return names.map((name) => format("Common.Quoted", { text: name })).join(", ");
}

/**
 * Открыть список улик. Окно одно: если оно уже открыто, в нём показывается нужный игрок.
 * @param {User} [ownerUser] - для ГМ без указания игрока остаётся текущий игрок окна или первый игрок
 * @param {{highlightOriginId?: string}} [options] - улика, которую открыть в боковой панели
 */
export function openClueList(ownerUser = game.user, { highlightOriginId } = {}) {
  const existingApplication = foundry.applications.instances.get(ClueListApplication.APPLICATION_ID);
  let targetUser = ownerUser;
  if (game.user.isGM && targetUser.isGM) {
    targetUser = existingApplication?.ownerUser ?? getPlayerUsers()[0];
    if (!targetUser) {
      ui.notifications.info(localize("ClueList.NoPlayers"));
      return null;
    }
  }
  let application = existingApplication;
  if (existingApplication) {
    existingApplication.showOwner(targetUser);
    existingApplication.render({ force: true });
    existingApplication.bringToFront();
  } else {
    application = openSingleton(ClueListApplication.APPLICATION_ID, () => new ClueListApplication(targetUser));
  }
  if (highlightOriginId) application.showClue(highlightOriginId);
  return application;
}
