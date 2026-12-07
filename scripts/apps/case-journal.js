import { MODULE_ID, TEMPLATE_PATH } from "../constants.js";
import { localize, format, fullKey } from "../i18n.js";
import { DetectiveApplication, openSingleton } from "./base-application.js";
import { canCreateCases, canManageCases, canEditSuspects, getPlayerUsers, isProfiler } from "../permissions.js";
import {
  listCases,
  getCase,
  createCase,
  updateCaseDetails,
  setCaseClosed,
  setCaseCode,
  checkCaseCode,
  generateCaseCode,
  normalizeCaseCode,
  deleteCase,
  pinClueToCase,
  unpinClueFromCase,
  linkSuspectToCase,
  unlinkSuspectFromCase,
  canSeeCase,
  canManageCase,
  setCaseMembers,
  isTimelineEventVisible,
  CASE_STATUS
} from "../data/cases.js";
import { listSuspects, getSuspect } from "../data/suspects.js";
import { buildCaseProgress } from "../data/case-progress.js";
import { userHasClue } from "../data/player-clues.js";
import { getClueTemplate } from "../data/clue-templates.js";
import { getClueType } from "../data/clue-types.js";
import { getChangedSectionKeys } from "../data/user-flags.js";
import { getFolderScope, moveItemsToFolder, pinFolderToCase, FOLDER_SCOPES } from "../data/clue-folders.js";
import { resolveFolderId, getFolderPath } from "../data/folder-tree.js";
import { EmbeddedTimeline, openTimeline } from "./timeline.js";
import { EmbeddedTheories, openCloseCaseDialog, describeVersion, hasSolution } from "./case-theories.js";
import { EmbeddedProgress } from "./case-progress.js";
import { openSuspectDossier } from "./suspect-dossier.js";
import { openClueView } from "./clue-view.js";
import { showBoardContextMenu } from "../board/threads.js";
import {
  pickItemsDialog,
  enrichText,
  makeInitials,
  colorFromName,
  realPortrait,
  buildUserAvatar,
  formatRelativeTime,
  formatDateTime
} from "./view-helpers.js";
import {
  prepareFolderTree,
  attachFolderTree,
  matchesSelectedFolder,
  validateSelectedFolder,
  pickFolderDialog,
  readFolderDrag,
  toRealFolderId,
  ALL_FOLDERS
} from "./folder-tree.js";

const { DialogV2 } = foundry.applications.api;
const { renderTemplate } = foundry.applications.handlebars;

const APPLICATION_ID = "detective-story-case-journal";
const HEADER_TEMPLATE = `${TEMPLATE_PATH}/apps/case-journal-header.hbs`;
/** Перетаскивание улики внутри дела (между его папками). */
const PINNED_DRAG_TYPE = "application/x-detective-story-pinned";
/** Режимы окна: кнопки в шапке. */
const MODES = { cases: "cases", suspects: "suspects", archive: "archive" };
/** В архиве вместо дела можно выбрать «Удалённые досье». */
const DOSSIERS = "__dossiers";
/** Вкладки, которые показывает встроенное окно. */
const EMBEDDED_SUBTABS = { timeline: EmbeddedTimeline, theories: EmbeddedTheories, progress: EmbeddedProgress };
/** Сколько участников видно кружками в шапке дела, остальные — «+N». */
const AVATAR_LIMIT = 5;

/**
 * Журнал дел: режимы «Дела», «Подозреваемые», «Архив» в шапке. В делах — список слева и карточка дела с вкладками
 * «Обзор», «Улики», «Таймлайн», «Версии», «Прогресс» (последние две — у ГМ и профайлера). Таймлайн, версии и прогресс —
 * те же окна, встроенные в журнал; таймлайн можно вынести в отдельное окно.
 */
export class CaseJournalApplication extends DetectiveApplication {
  constructor(options = {}) {
    super({ ...options, id: APPLICATION_ID });
    this.mode = MODES.cases;
    this.selectedCaseId = null;
    this.caseSubtab = "overview";
    this.editingDetails = false;
    this.selectedCaseFolderId = ALL_FOLDERS;
    this.clueSearch = "";
    this.suspectFilter = "active";
    this.suspectSearch = "";
    /** Встроенное окно открытой вкладки (таймлайн, версии, прогресс). */
    this.activePanel = null;
    this.activePanelKey = null;
  }

  static DEFAULT_OPTIONS = {
    classes: ["dsr-ui", "case-journal-window"],
    window: { icon: "fa-solid fa-briefcase", resizable: true, title: fullKey("CaseJournal.Title") },
    position: { width: 1000, height: 700 },
    actions: {
      setMode: CaseJournalApplication.#onSetMode,
      selectCase: CaseJournalApplication.#onSelectCase,
      selectDossiers: CaseJournalApplication.#onSelectDossiers,
      createCase: () => openNewCaseDialog(),
      caseMenu: CaseJournalApplication.#onCaseMenu,
      changeCode: CaseJournalApplication.#onChangeCode,
      editDetails: CaseJournalApplication.#onEditDetails,
      cancelDetails: CaseJournalApplication.#onCancelDetails,
      saveDetails: CaseJournalApplication.#onSaveDetails,
      closeCase: CaseJournalApplication.#onCloseCase,
      reopenCase: CaseJournalApplication.#onReopenCase,
      selectSubtab: CaseJournalApplication.#onSelectSubtab,
      popoutTimeline: CaseJournalApplication.#onPopoutTimeline,
      editMembers: CaseJournalApplication.#onEditMembers,
      linkSuspects: CaseJournalApplication.#onLinkSuspects,
      unlinkSuspect: CaseJournalApplication.#onUnlinkSuspect,
      openSuspect: CaseJournalApplication.#onOpenSuspect,
      createSuspect: () => openSuspectDossier(null),
      openPinnedClue: CaseJournalApplication.#onOpenPinnedClue,
      movePinnedClue: CaseJournalApplication.#onMovePinnedClue,
      unpinClue: CaseJournalApplication.#onUnpinClue
    }
  };

  static PARTS = {
    main: { template: `${TEMPLATE_PATH}/apps/case-journal.hbs`, scrollable: [".cj-cases", ".cj-scroll", ".cj-suspect-grid"] }
  };

  /** @inheritDoc */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const allCases = listCases().filter((caseData) => canSeeCase(caseData));
    const closedCount = allCases.filter((caseData) => caseData.status === CASE_STATUS.closed).length;
    context.header = {
      modes: [
        { id: MODES.cases, icon: "fa-solid fa-briefcase", label: localize("CaseJournal.Tabs.cases"), on: this.mode === MODES.cases },
        { id: MODES.suspects, icon: "fa-solid fa-user-secret", label: localize("CaseJournal.Tabs.suspects"), on: this.mode === MODES.suspects },
        { id: MODES.archive, icon: "fa-solid fa-box-archive", label: localize("CaseJournal.Tabs.archive"), on: this.mode === MODES.archive, count: closedCount }
      ]
    };
    context.isSuspects = this.mode === MODES.suspects;
    context.canEditSuspects = canEditSuspects();
    if (context.isSuspects) {
      Object.assign(context, this.#prepareSuspects());
      return context;
    }
    const isArchive = this.mode === MODES.archive;
    let status = CASE_STATUS.open;
    if (isArchive) status = CASE_STATUS.closed;
    const listedCases = allCases.filter((caseData) => caseData.status === status);
    if (!(isArchive && this.selectedCaseId === DOSSIERS) && !listedCases.some((caseData) => caseData.id === this.selectedCaseId)) {
      this.selectedCaseId = listedCases[0]?.id ?? null;
      this.editingDetails = false;
    }
    const dossierGroups = this.#groupArchivedSuspects(allCases);
    let heading = localize("CaseJournal.OpenCases");
    let emptyText = localize("Case.NoOpenCases");
    if (isArchive) {
      heading = localize("CaseJournal.ClosedCases");
      emptyText = localize("Case.ArchiveEmpty");
    }
    context.sidebar = {
      heading,
      cases: listedCases.map((caseData) => this.#toCaseCard(caseData)),
      emptyText,
      canCreate: !isArchive && canCreateCases(),
      showDossiers: isArchive && canManageCases(),
      dossierCount: dossierGroups.reduce((total, group) => total + group.suspects.length, 0),
      dossiersSelected: this.selectedCaseId === DOSSIERS
    };
    if (this.selectedCaseId === DOSSIERS) {
      context.dossierGroups = dossierGroups;
    } else {
      context.selectedCase = await this.#prepareSelectedCase();
    }
    return context;
  }

  /** Карточка дела в списке слева. @param {object} caseData */
  #toCaseCard(caseData) {
    const isClosed = caseData.status === CASE_STATUS.closed;
    let pendingTheories = 0;
    if (game.user.isGM && !isClosed) pendingTheories = Object.values(caseData.theories).filter((theory) => !theory.verdict).length;
    let clueCount = Object.keys(caseData.pinned).length;
    if (!canManageCase(caseData)) clueCount = Object.keys(caseData.pinned).filter((originId) => userHasClue(game.user, originId)).length;
    let when = formatRelativeTime(caseData.createdAt);
    if (isClosed) when = formatRelativeTime(caseData.closedAt);
    return {
      id: caseData.id,
      code: caseData.code,
      title: caseData.title,
      closed: isClosed,
      selected: caseData.id === this.selectedCaseId,
      memberCount: caseData.memberIds.length,
      memberNames: caseData.memberIds.map((userId) => game.users.get(userId)?.name).filter(Boolean).join(", "),
      clueCount,
      pendingTheories,
      when
    };
  }

  /**
   * Удалённые досье по делам: снимок, чьё досье снова существует (например, после импорта), не считается.
   * @param {object[]} allCases
   */
  #groupArchivedSuspects(allCases) {
    const groups = [];
    for (const caseData of allCases) {
      const suspects = Object.values(caseData.archivedSuspects)
        .filter((snapshot) => !getSuspect(snapshot.id))
        .sort((first, second) => first.name.localeCompare(second.name, game.i18n.lang))
        .map((snapshot) => this.#toSuspectChip(snapshot, { archived: true }));
      if (suspects.length) groups.push({ id: caseData.id, code: caseData.code, title: caseData.title, closed: caseData.status === CASE_STATUS.closed, suspects });
    }
    return groups;
  }

  /** Подозреваемый кружком с подписью. @param {object} suspect @param {{archived?: boolean}} [options] */
  #toSuspectChip(suspect, { archived = false } = {}) {
    let sub = suspect.tags?.join(", ") ?? "";
    if (archived) sub = localize("Suspect.Archived");
    return {
      id: suspect.id,
      name: suspect.name,
      sub,
      initials: makeInitials(suspect.name),
      color: colorFromName(suspect.name),
      portrait: realPortrait(suspect.portrait),
      archived,
      shelved: Boolean(suspect.shelved)
    };
  }

  async #prepareSelectedCase() {
    const caseData = getCase(this.selectedCaseId);
    if (!caseData) return null;
    const managesCase = canManageCase(caseData);
    const isClosed = caseData.status === CASE_STATUS.closed;
    const isGameMaster = game.user.isGM;
    const hasClue = (originId) => userHasClue(game.user, originId);
    const visiblePinned = Object.values(caseData.pinned).filter((pinnedClue) => managesCase || hasClue(pinnedClue.originId));
    const visibleEvents = Object.values(caseData.timeline.events).filter((timelineEvent) => isTimelineEventVisible(timelineEvent, hasClue));
    const theories = Object.values(caseData.theories).filter((theory) => isGameMaster || theory.authorId === game.user.id);
    const pendingTheories = theories.filter((theory) => !theory.verdict).length;

    const subtabs = [
      { id: "overview", label: localize("Case.Subtabs.overview") },
      { id: "clues", label: localize("Case.Subtabs.clues"), count: visiblePinned.length },
      { id: "timeline", label: localize("Timeline.Title"), count: visibleEvents.length }
    ];
    if (managesCase) {
      let urgent = false;
      if (isGameMaster && !isClosed) urgent = pendingTheories > 0;
      subtabs.push({ id: "theories", label: localize("Theories.Title"), count: theories.length, urgent });
      subtabs.push({ id: "progress", label: localize("Progress.Title") });
    }
    if (!subtabs.some((subtab) => subtab.id === this.caseSubtab)) this.caseSubtab = "overview";
    for (const subtab of subtabs) subtab.active = subtab.id === this.caseSubtab;

    const members = caseData.memberIds.map((userId) => game.users.get(userId)).filter(Boolean).map((user) => ({
      ...buildUserAvatar(user),
      isProfiler: isProfiler(user),
      isMe: user.id === game.user.id
    }));
    let subline = format("CaseJournal.OpenedSub", { when: formatRelativeTime(caseData.createdAt), count: members.length });
    if (isClosed) subline = format("CaseJournal.ClosedSub", { when: formatRelativeTime(caseData.closedAt), count: members.length });
    if (isClosed && !managesCase) subline = `${subline} · ${localize("CaseJournal.ReadOnly")}`;

    const selectedCase = {
      id: caseData.id,
      code: caseData.code,
      title: caseData.title,
      subline,
      isClosed,
      managesCase,
      canEdit: managesCase && !isClosed,
      canDelete: isGameMaster,
      avatars: members.slice(0, AVATAR_LIMIT),
      moreAvatars: Math.max(0, members.length - AVATAR_LIMIT),
      memberNames: members.map((member) => member.name).join(", "),
      subtabs,
      subtab: this.caseSubtab,
      isOverview: this.caseSubtab === "overview",
      isClues: this.caseSubtab === "clues",
      embeddedSubtab: this.caseSubtab in EMBEDDED_SUBTABS,
      canPopout: this.caseSubtab === "timeline"
    };
    if (selectedCase.isOverview) {
      Object.assign(selectedCase, await this.#prepareOverview(caseData, { members, managesCase, visiblePinned, visibleEvents, theories }));
    }
    if (selectedCase.isClues) Object.assign(selectedCase, this.#prepareClues(caseData, visiblePinned, managesCase));
    return selectedCase;
  }

  async #prepareOverview(caseData, { members, managesCase, visiblePinned, visibleEvents, theories }) {
    const isClosed = caseData.status === CASE_STATUS.closed;
    const isGameMaster = game.user.isGM;
    const suspects = caseData.suspectIds.map((suspectId) => {
      const suspect = getSuspect(suspectId);
      if (suspect) return this.#toSuspectChip(suspect);
      const snapshot = caseData.archivedSuspects[suspectId];
      if (snapshot) return this.#toSuspectChip(snapshot, { archived: true });
      return null;
    }).filter(Boolean);

    const summary = [];
    if (managesCase) {
      let theoriesLabel = localize("Theories.Title");
      if (!isGameMaster) theoriesLabel = localize("CaseJournal.MyTheories");
      summary.push({ subtab: "theories", icon: "fa-solid fa-lightbulb", label: theoriesLabel, count: theories.length });
    }
    let cluesLabel = localize("CaseJournal.CluesInCase");
    if (!managesCase) cluesLabel = localize("CaseJournal.MyCluesInCase");
    summary.push({ subtab: "clues", icon: "fa-solid fa-magnifying-glass", label: cluesLabel, count: visiblePinned.length });
    summary.push({ subtab: "timeline", icon: "fa-solid fa-timeline", label: localize("CaseJournal.TimelineEvents"), count: visibleEvents.length });

    let progress = null;
    if (managesCase && !isClosed) {
      const caseProgress = buildCaseProgress(caseData, { onlyFound: !isGameMaster });
      let value = String(caseProgress.foundByGroup);
      let percent = null;
      if (isGameMaster) {
        value = format("CaseJournal.FoundOf", { found: caseProgress.foundByGroup, total: caseProgress.total });
        percent = 0;
        if (caseProgress.total) percent = Math.round((caseProgress.foundByGroup / caseProgress.total) * 100);
      }
      progress = { value, percent, hasBar: percent !== null };
    }

    let solution = null;
    if (hasSolution(caseData.solution) && isClosed && (isGameMaster || caseData.solution.revealed)) {
      const described = describeVersion(caseData.solution);
      solution = {
        ...described,
        suspects: described.suspects.map((suspect) => ({ ...suspect, initials: makeInitials(suspect.name), color: colorFromName(suspect.name), portrait: realPortrait(suspect.portrait) })),
        text: caseData.solution.text,
        revealed: caseData.solution.revealed
      };
    }

    return {
      description: caseData.description,
      enrichedDescription: await enrichText(caseData.description),
      editingDetails: this.editingDetails,
      members,
      suspects,
      summary,
      progress,
      solution,
      canEditMembers: isGameMaster && !isClosed
    };
  }

  /** Вкладка «Улики»: дерево папок дела и карточки улик. Игрок видит только свои улики и папки с ними (п. 24). */
  #prepareClues(caseData, visiblePinned, managesCase) {
    this.caseFolders = caseData.folders;
    this.selectedCaseFolderId = validateSelectedFolder(caseData.folders, this.selectedCaseFolderId);
    const itemFolders = {};
    const cards = visiblePinned.map((pinnedClue) => {
      const folderId = resolveFolderId(caseData.folders, pinnedClue.folderId) ?? "";
      itemFolders[pinnedClue.originId] = folderId || null;
      const template = getClueTemplate(pinnedClue.originId);
      const clueType = getClueType(template?.typeId);
      const meta = [pinnedClue.pinnedByName, formatRelativeTime(pinnedClue.pinnedAt)].filter(Boolean).join(" · ");
      return {
        originId: pinnedClue.originId,
        name: pinnedClue.name,
        img: pinnedClue.img,
        typeIcon: clueType.icon,
        meta,
        pinnedTitle: formatDateTime(pinnedClue.pinnedAt),
        folderId,
        folderPath: getFolderPath(caseData.folders, pinnedClue.folderId),
        ownedByMe: userHasClue(game.user, pinnedClue.originId),
        searchIndex: pinnedClue.name.toLocaleLowerCase(game.i18n.lang)
      };
    }).sort((first, second) => first.name.localeCompare(second.name, game.i18n.lang));
    const folderTree = prepareFolderTree(getFolderScope(FOLDER_SCOPES.case, caseData.id), {
      selectedFolderId: this.selectedCaseFolderId,
      itemFolders,
      hideEmpty: !managesCase
    });
    const canDrop = managesCase && caseData.status !== CASE_STATUS.closed;
    let emptyText = localize("Case.NoClues");
    if (managesCase) emptyText = localize("Case.NoCluesAll");
    return { folderTree, cards, pinnedCount: cards.length, canDrop, clueSearch: this.clueSearch, emptyText };
  }

  /** Режим «Подозреваемые»: поиск и фильтр «Активные / в архиве / все / в деле» (п. 15). */
  #prepareSuspects() {
    const openCases = listCases({ includeClosed: false }).filter((caseData) => canSeeCase(caseData));
    const filterOptions = [
      { value: "active", label: localize("Suspect.Filter.active") },
      { value: "shelved", label: localize("Suspect.Filter.shelved") },
      { value: "all", label: localize("Suspect.Filter.all") },
      ...openCases.map((caseData) => ({ value: `case:${caseData.id}`, label: format("Suspect.Filter.inCase", { code: caseData.code, title: caseData.title }) }))
    ];
    if (!filterOptions.some((option) => option.value === this.suspectFilter)) this.suspectFilter = "active";
    for (const option of filterOptions) option.selected = option.value === this.suspectFilter;
    let suspects = listSuspects();
    if (this.suspectFilter === "active") suspects = suspects.filter((suspect) => !suspect.shelved);
    if (this.suspectFilter === "shelved") suspects = suspects.filter((suspect) => suspect.shelved);
    if (this.suspectFilter.startsWith("case:")) {
      const linkedIds = getCase(this.suspectFilter.slice("case:".length))?.suspectIds ?? [];
      suspects = suspects.filter((suspect) => linkedIds.includes(suspect.id));
    }
    const allCases = listCases().filter((caseData) => canSeeCase(caseData));
    return {
      suspectFilterOptions: filterOptions,
      suspectSearch: this.suspectSearch,
      suspectCards: suspects.map((suspect) => ({
        ...this.#toSuspectChip(suspect),
        tags: suspect.tags,
        caseCodes: allCases.filter((caseData) => caseData.suspectIds.includes(suspect.id)).map((caseData) => ({ code: caseData.code, title: caseData.title, closed: caseData.status === CASE_STATUS.closed })),
        searchIndex: [suspect.name, ...suspect.tags].join(" ").toLocaleLowerCase(game.i18n.lang)
      }))
    };
  }

  /** Перерисовка по изменениям данных. Пока открыт редактор описания, окно не перерисовывается. */
  #queueRender() {
    if (this.editingDetails) return;
    this.queuePartRender("main");
  }

  /** @inheritDoc */
  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.createHeaderSlot();
    this.#attachDelegatedListeners();
    const onJournalChanged = (journalEntry) => {
      const moduleFlags = journalEntry.flags?.[MODULE_ID];
      if (moduleFlags?.case || moduleFlags?.suspect) this.#queueRender();
    };
    this.subscribe("createJournalEntry", onJournalChanged);
    this.subscribe("updateJournalEntry", onJournalChanged);
    this.subscribe("deleteJournalEntry", onJournalChanged);
    this.subscribe("updateUser", (user, changes) => {
      if ("character" in changes || "name" in changes || "color" in changes) {
        this.#queueRender();
        return;
      }
      if (user.id !== game.user.id) return;
      const changedKeys = getChangedSectionKeys(changes, "clues");
      const selectedCase = getCase(this.selectedCaseId);
      if (!changedKeys || !selectedCase) return;
      const touchedIds = [...changedKeys.changed, ...changedKeys.deleted];
      if (touchedIds.includes("*") || touchedIds.some((originId) => selectedCase.pinned[originId])) this.#queueRender();
    });
    this.subscribe("updateSetting", (setting) => {
      if (setting.key === `${MODULE_ID}.profilers` || setting.key === `${MODULE_ID}.profilersCreateCases`) this.render();
    });
  }

  /** Поиск фильтрует карточки на месте; фильтр подозреваемых перерисовывает окно. Слушатели ставятся один раз. */
  #attachDelegatedListeners() {
    this.element.addEventListener("input", (event) => {
      const field = event.target.dataset?.field;
      if (field === "clueSearch") {
        this.clueSearch = event.target.value;
        this.#applyClueFilter();
      }
      if (field === "suspectSearch") {
        this.suspectSearch = event.target.value;
        this.#applySuspectSearch();
      }
    });
    this.element.addEventListener("change", (event) => {
      if (event.target.dataset?.field !== "suspectFilter") return;
      this.suspectFilter = event.target.value;
      this.render();
    });
    this.element.addEventListener("dragstart", (event) => {
      const pinnedElement = event.target.closest?.(".cj-clue[draggable='true']");
      if (!pinnedElement) return;
      event.dataTransfer.setData(PINNED_DRAG_TYPE, pinnedElement.dataset.originId);
      event.dataTransfer.effectAllowed = "move";
    });
  }

  /** @inheritDoc */
  async _onRender(context, options) {
    // Встроенная вкладка переносится в новый контейнер до базового _onRender: тот возвращает фокус и её полям.
    this.#mountPanel();
    await super._onRender(context, options);
    await this.renderHeaderSlot(HEADER_TEMPLATE, context.header);
    if (context.isSuspects) {
      this.#applySuspectSearch();
      return;
    }
    if (!context.selectedCase?.isClues) return;
    attachFolderTree(this.element.querySelector(".cj-clues"), {
      getScope: () => getFolderScope(FOLDER_SCOPES.case, this.selectedCaseId),
      onSelect: (folderId) => {
        this.selectedCaseFolderId = folderId;
        for (const nodeElement of this.element.querySelectorAll(".cj-clues .folder-node")) {
          nodeElement.classList.toggle("selected", nodeElement.dataset.folderId === folderId);
        }
        this.#applyClueFilter();
      },
      onDrop: (event, folderId) => this.#onDropIntoCase(event, folderId)
    });
    this.#applyClueFilter();
    if (context.selectedCase.canDrop) this.#attachCaseDrop();
  }

  /** Бросить улику или папку на всю область карточек: подсвечивается плитка «Перетащите сюда». */
  #attachCaseDrop() {
    const dropArea = this.element.querySelector(".cj-clue-area");
    const dropHint = this.element.querySelector(".cj-drop-card");
    if (!dropArea) return;
    dropArea.addEventListener("dragover", (event) => {
      event.preventDefault();
      dropHint?.classList.add("drag-over");
    });
    dropArea.addEventListener("dragleave", (event) => {
      if (!dropArea.contains(event.relatedTarget)) dropHint?.classList.remove("drag-over");
    });
    dropArea.addEventListener("drop", (event) => {
      event.preventDefault();
      dropHint?.classList.remove("drag-over");
      // Вне дерева: в открытую папку. В «Все» уже прикреплённая улика остаётся в своей папке.
      let folderId;
      if (this.selectedCaseFolderId !== ALL_FOLDERS) folderId = toRealFolderId(this.selectedCaseFolderId);
      this.#onDropIntoCase(event, folderId);
    });
  }

  /**
   * Вкладки «Таймлайн», «Версии» и «Прогресс» — те же окна, встроенные в журнал. Открыто только одно:
   * при смене вкладки или дела прежнее закрывается (и снимает свои подписки на хуки).
   */
  #mountPanel() {
    const hostElement = this.element.querySelector(".case-panel-host");
    let panelKey = null;
    if (hostElement) panelKey = `${hostElement.dataset.subtab}-${this.selectedCaseId}`;
    if (this.activePanel && this.activePanelKey !== panelKey) {
      this.activePanel.close({ animate: false });
      this.activePanel = null;
    }
    if (!hostElement) return;
    if (this.activePanel) {
      this.activePanel.attachTo(hostElement);
      return;
    }
    const PanelClass = EMBEDDED_SUBTABS[hostElement.dataset.subtab];
    this.activePanel = new PanelClass(this.selectedCaseId, { id: `${this.id}-panel-${panelKey}` });
    this.activePanelKey = panelKey;
    this.activePanel.attachTo(hostElement);
    this.activePanel.render({ force: true });
  }

  /** @inheritDoc */
  _onClose(options) {
    this.activePanel?.close({ animate: false });
    this.activePanel = null;
    super._onClose(options);
  }

  /** Улики выбранной папки и поиска; в «Все» карточка показывает папку. */
  #applyClueFilter() {
    const query = this.clueSearch.trim().toLocaleLowerCase(game.i18n.lang);
    this.element.querySelector(".cj-clue-grid")?.classList.toggle("show-folder", this.selectedCaseFolderId === ALL_FOLDERS);
    for (const clueElement of this.element.querySelectorAll(".cj-clue")) {
      const inFolder = matchesSelectedFolder(this.caseFolders ?? {}, clueElement.dataset.folderId || null, this.selectedCaseFolderId);
      const matchesSearch = !query || clueElement.dataset.search.includes(query);
      clueElement.hidden = !(inFolder && matchesSearch);
    }
  }

  #applySuspectSearch() {
    const query = this.suspectSearch.trim().toLocaleLowerCase(game.i18n.lang);
    for (const cardElement of this.element.querySelectorAll(".cj-suspect-card[data-search]")) {
      cardElement.hidden = Boolean(query) && !cardElement.dataset.search.includes(query);
    }
  }

  /**
   * Бросили в дело: улику из списка (прикрепить в папку), папку из своего списка (прикрепить целиком, п. 9)
   * или улику этого дела (переложить в другую папку).
   * @param {DragEvent} event
   * @param {string|null|undefined} folderId - папка дела; undefined — не менять папку уже прикреплённой улики
   */
  async #onDropIntoCase(event, folderId) {
    const caseScope = getFolderScope(FOLDER_SCOPES.case, this.selectedCaseId);
    if (!caseScope) return;
    const pinnedOriginId = event.dataTransfer.getData(PINNED_DRAG_TYPE);
    if (pinnedOriginId) {
      if (folderId === undefined) return;
      await moveItemsToFolder(caseScope, [pinnedOriginId], folderId);
      return;
    }
    const folderDrag = readFolderDrag(event);
    if (folderDrag) {
      if (folderDrag.scopeType !== FOLDER_SCOPES.user) {
        ui.notifications.warn(localize("ClueFolders.CaseOnlyFromList"));
        return;
      }
      await pinFolderToCase(this.selectedCaseId, game.users.get(folderDrag.scopeOwner), folderDrag.folderId, folderId ?? null);
      return;
    }
    let dropData;
    try {
      dropData = JSON.parse(event.dataTransfer.getData("text/plain"));
    } catch {
      return;
    }
    if (dropData?.type !== "DetectiveStoryClue") return;
    const pinned = await pinClueToCase(this.selectedCaseId, dropData.originId, dropData.ownerUserId, folderId);
    if (pinned === false) ui.notifications.warn(localize("Case.PinOnlyOwn"));
  }

  /** Показать дело: режим «Дела» или «Архив» — по его статусу. @param {string} caseId */
  showCase(caseId) {
    const caseData = getCase(caseId);
    if (!caseData) return;
    this.mode = MODES.cases;
    if (caseData.status === CASE_STATUS.closed) this.mode = MODES.archive;
    this.selectedCaseId = caseId;
    this.editingDetails = false;
  }

  static #onSetMode(event, target) {
    if (this.mode === target.dataset.mode) return;
    this.mode = target.dataset.mode;
    this.editingDetails = false;
    this.render();
  }

  static #onSelectCase(event, target) {
    const caseId = target.closest("[data-case-id]").dataset.caseId;
    if (caseId === this.selectedCaseId) return;
    this.selectedCaseId = caseId;
    this.editingDetails = false;
    this.selectedCaseFolderId = ALL_FOLDERS;
    this.clueSearch = "";
    this.render();
  }

  static #onSelectDossiers() {
    this.selectedCaseId = DOSSIERS;
    this.editingDetails = false;
    this.render();
  }

  static #onSelectSubtab(event, target) {
    this.caseSubtab = target.dataset.subtab;
    this.render();
  }

  static #onPopoutTimeline() {
    if (this.selectedCaseId) openTimeline(this.selectedCaseId);
  }

  /** Меню «⋯» дела: правка, код, участники, удаление. */
  static #onCaseMenu(event, target) {
    const caseData = getCase(this.selectedCaseId);
    if (!caseData) return;
    const isClosed = caseData.status === CASE_STATUS.closed;
    const items = [];
    if (canManageCase(caseData) && !isClosed) {
      items.push({ icon: "fa-solid fa-pen", label: localize("CaseJournal.EditDetails"), callback: () => CaseJournalApplication.#onEditDetails.call(this) });
    }
    if (canManageCase(caseData)) {
      items.push({ icon: "fa-solid fa-hashtag", label: localize("CaseJournal.ChangeCode"), callback: () => changeCaseCodeDialog(caseData.id) });
    }
    if (game.user.isGM && !isClosed) {
      items.push({ icon: "fa-solid fa-users", label: localize("Case.EditMembers"), callback: () => CaseJournalApplication.#onEditMembers.call(this) });
    }
    if (game.user.isGM) {
      items.push({ separator: true });
      items.push({ icon: "fa-solid fa-trash", label: localize("Common.Delete"), danger: true, callback: () => confirmDeleteCase(caseData.id) });
    }
    if (!items.length) return;
    const bounds = target.getBoundingClientRect();
    showBoardContextMenu(bounds.left, bounds.bottom + 4, items, undefined, "dsr-ui");
  }

  static #onChangeCode() {
    if (this.selectedCaseId) changeCaseCodeDialog(this.selectedCaseId);
  }

  static #onEditDetails() {
    this.caseSubtab = "overview";
    this.editingDetails = true;
    this.render();
  }

  static #onCancelDetails() {
    this.editingDetails = false;
    this.render();
  }

  static async #onSaveDetails() {
    const titleInput = this.element.querySelector("input[name='caseTitle']");
    const descriptionEditor = this.element.querySelector("prose-mirror[name='caseDescription']");
    const saved = await updateCaseDetails(this.selectedCaseId, {
      title: titleInput?.value ?? "",
      description: descriptionEditor?.value ?? ""
    });
    // Дело успели закрыть: редактор остаётся открытым, чтобы набранный текст не пропал.
    if (!saved) return;
    this.editingDetails = false;
    this.render();
  }

  static async #onCloseCase() {
    await openCloseCaseDialog(this.selectedCaseId);
  }

  static async #onReopenCase() {
    await setCaseClosed(this.selectedCaseId, false);
    this.mode = MODES.cases;
    this.render();
  }

  /** Участники дела: игроки, которые его ведут (п. 16). Задаёт ГМ. */
  static async #onEditMembers() {
    const caseData = getCase(this.selectedCaseId);
    if (!caseData || !game.user.isGM) return;
    const pickedIds = await pickItemsDialog({
      title: localize("Case.EditMembers"),
      icon: "fa-solid fa-users",
      items: getPlayerUsers().map((user) => ({
        id: user.id,
        name: user.name,
        img: user.character?.img || user.avatar || CONST.DEFAULT_TOKEN,
        selected: caseData.memberIds.includes(user.id)
      })),
      emptyText: localize("GameMasterWindow.NoPlayers"),
      confirmLabel: localize("Common.Save")
    });
    if (pickedIds) await setCaseMembers(this.selectedCaseId, pickedIds);
  }

  /** Привязать подозреваемых: сетка с поиском; архивные — по галочке «Искать в архиве». */
  static async #onLinkSuspects() {
    const caseData = getCase(this.selectedCaseId);
    if (!caseData) return;
    const pickedIds = await pickItemsDialog({
      title: localize("Case.Link"),
      icon: "fa-solid fa-user-plus",
      items: listSuspects()
        .filter((suspect) => !caseData.suspectIds.includes(suspect.id))
        .map((suspect) => toSuspectPickerItem(suspect)),
      toggleLabel: localize("Suspect.SearchShelved"),
      emptyText: localize("Suspect.None"),
      confirmLabel: localize("Case.Link")
    });
    for (const suspectId of pickedIds ?? []) await linkSuspectToCase(this.selectedCaseId, suspectId);
  }

  static async #onUnlinkSuspect(event, target) {
    await unlinkSuspectFromCase(this.selectedCaseId, target.closest("[data-suspect-id]").dataset.suspectId);
  }

  static #onOpenSuspect(event, target) {
    const suspectId = target.closest("[data-suspect-id]").dataset.suspectId;
    if (getSuspect(suspectId)) openSuspectDossier(suspectId);
  }

  static #onOpenPinnedClue(event, target) {
    const originId = target.closest("[data-origin-id]").dataset.originId;
    if (userHasClue(game.user, originId)) openClueView(game.user, originId);
  }

  static async #onMovePinnedClue(event, target) {
    const originId = target.closest("[data-origin-id]").dataset.originId;
    const caseScope = getFolderScope(FOLDER_SCOPES.case, this.selectedCaseId);
    if (!caseScope) return;
    const folderId = await pickFolderDialog(caseScope);
    if (folderId !== undefined) await moveItemsToFolder(caseScope, [originId], folderId);
  }

  static async #onUnpinClue(event, target) {
    await unpinClueFromCase(this.selectedCaseId, target.closest("[data-origin-id]").dataset.originId);
  }
}

/** Подозреваемый в сетке выбора: архивные скрыты, пока не отмечено «Искать в архиве». */
function toSuspectPickerItem(suspect) {
  let badge = "";
  if (suspect.shelved) badge = localize("Suspect.ShelvedBadge");
  return { id: suspect.id, name: suspect.name, img: suspect.portrait, tags: suspect.tags, extra: suspect.shelved, badge };
}

/**
 * Поле кода в диалогах: «Другой код» подставляет случайный свободный, под полем — свободен ли код.
 * @param {HTMLElement} root
 * @param {string|null} exceptCaseId - дело, которому меняют код
 */
function attachCodeField(root, exceptCaseId = null) {
  const codeInput = root.querySelector("input[name='code']");
  const statusElement = root.querySelector(".cj-code-status");
  if (!codeInput) return;
  const showStatus = () => {
    const code = normalizeCaseCode(codeInput.value);
    let check = "format";
    if (code) check = checkCaseCode(code, exceptCaseId);
    statusElement.textContent = localize(`CaseJournal.CodeStatus.${check}`);
    statusElement.dataset.state = check;
  };
  codeInput.addEventListener("input", () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
    showStatus();
  });
  root.querySelector("[data-generate-code]")?.addEventListener("click", () => {
    codeInput.value = generateCaseCode();
    showStatus();
  });
  showStatus();
}

/** Новое дело: название, код (создаётся сам, можно свой), описание, участники (их выбирает ГМ). */
async function openNewCaseDialog() {
  if (!canCreateCases()) return;
  const players = getPlayerUsers().map((user) => buildUserAvatar(user));
  const content = await renderTemplate(`${TEMPLATE_PATH}/apps/case-new.hbs`, {
    code: generateCaseCode(),
    showMembers: game.user.isGM && players.length > 0,
    players
  });
  const caseInput = await DialogV2.wait({
    window: { title: localize("Case.CreateTitle"), icon: "fa-solid fa-briefcase" },
    classes: ["dsr-ui", "dsr-dialog"],
    position: { width: 560 },
    content,
    buttons: [
      { action: "cancel", label: localize("Common.Cancel") },
      {
        action: "create",
        label: localize("CaseJournal.CreateButton"),
        icon: "fa-solid fa-plus",
        default: true,
        callback: (event, button) => {
          const form = button.form;
          return {
            title: form.elements.title.value,
            code: form.elements.code.value,
            description: form.elements.description.value,
            memberIds: [...form.querySelectorAll("input[name='member']:checked")].map((input) => input.value)
          };
        }
      }
    ],
    render: (event, dialog) => {
      attachCodeField(dialog.element);
      const memberNote = dialog.element.querySelector(".cj-member-note");
      const updateNote = () => {
        if (!memberNote) return;
        const checkedCount = dialog.element.querySelectorAll("input[name='member']:checked").length;
        let note = localize("CaseJournal.MembersAll");
        if (checkedCount) note = format("CaseJournal.MembersSome", { count: checkedCount, total: players.length });
        memberNote.textContent = note;
      };
      dialog.element.addEventListener("change", updateNote);
      updateNote();
    },
    rejectClose: false
  });
  if (!caseInput || typeof caseInput !== "object") return;
  const caseId = await createCase(caseInput);
  if (!caseId) return;
  const journal = foundry.applications.instances.get(APPLICATION_ID);
  if (!journal) return;
  journal.showCase(caseId);
  journal.render();
}

/** Сменить код дела. @param {string} caseId */
async function changeCaseCodeDialog(caseId) {
  const caseData = getCase(caseId);
  if (!caseData) return;
  const content = `<div class="cj-code-row">
    <input type="text" name="code" class="dsr-field code" value="${caseData.code}" maxlength="4" autocomplete="off" spellcheck="false" aria-label="${localize("CaseJournal.Code")}">
    <button type="button" class="dsr-btn" data-generate-code><i class="fa-solid fa-rotate" inert></i>${localize("CaseJournal.OtherCode")}</button>
    <span class="cj-code-status"></span>
  </div>
  <p class="cj-hint">${localize("CaseJournal.CodeHint")}</p>`;
  const code = await DialogV2.wait({
    window: { title: localize("CaseJournal.ChangeCode"), icon: "fa-solid fa-hashtag" },
    classes: ["dsr-ui", "dsr-dialog"],
    position: { width: 460 },
    content,
    buttons: [
      { action: "cancel", label: localize("Common.Cancel") },
      { action: "save", label: localize("Common.Save"), icon: "fa-solid fa-check", default: true, callback: (event, button) => button.form.elements.code.value }
    ],
    render: (event, dialog) => attachCodeField(dialog.element, caseId),
    rejectClose: false
  });
  if (typeof code !== "string") return;
  const result = await setCaseCode(caseId, code);
  if (result === "format" || result === "taken") ui.notifications.warn(localize(`CaseJournal.CodeStatus.${result}`));
}

/** @param {string} caseId */
async function confirmDeleteCase(caseId) {
  const caseData = getCase(caseId);
  if (!caseData) return;
  const confirmed = await DialogV2.confirm({
    window: { title: localize("Case.DeleteTitle") },
    classes: ["dsr-ui", "dsr-dialog"],
    content: `<p>${format("Case.DeleteConfirm", { label: foundry.utils.escapeHTML(`${caseData.code} · ${caseData.title}`) })}</p>`,
    rejectClose: false
  });
  if (confirmed) await deleteCase(caseId);
}

/**
 * @param {{caseId?: string}} [options] - сразу показать это дело
 */
export function openCaseJournal({ caseId = null } = {}) {
  const existingApplication = foundry.applications.instances.get(APPLICATION_ID);
  if (existingApplication && caseId) existingApplication.showCase(caseId);
  return openSingleton(APPLICATION_ID, () => {
    const application = new CaseJournalApplication();
    if (caseId) application.showCase(caseId);
    return application;
  });
}
