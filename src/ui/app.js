/**
 * M09 — Điều phối DOM, sự kiện Accordion, Sửa tại chỗ, Kéo thả, Ghim/Lưu trữ,
 * Nhân bản mẫu, Ghi chú nhanh, OLED Dark Mode, Chuỗi giữ lửa Heatmap,
 * Cảnh báo đóng băng, Dự báo đích, Nhật ký giờ & Đồng bộ đám mây.
 * Phục vụ: F01–F12, AC01–AC09, R101, R104
 */

import {
  createProject,
  createSubTask,
  createCountdown,
  formatDateKey,
  generateId
} from '../core/models.js';
import {
  calculateMasterProgress,
  applyQuickAction,
  levelUpProject,
  updateProjectDetails,
  updateSubTaskDetails,
  cloneProjectTemplate,
  reorderArray,
  reorderSubTasks,
  togglePinProject,
  toggleArchiveProject,
  checkProjectFrozen,
  forecastProjectCompletion,
  calculateStreakAndHeatmap,
  splitSubTasksByCompletion,
  filterVisibleProjects,
  calculateCountdownStatus
} from '../core/calculator.js';
import { computeGlowStyle } from '../core/glow.js';
import {
  loadLocalState,
  saveLocalState,
  mergeRemoteState,
  hasUnpushedLocalChanges,
  initCloudSync,
  loadCloudConfig,
  saveCloudConfig,
  createDefaultSeedState,
  normalizeAppState,
  recordDailyActivity
} from '../services/sync.js';

let appState = loadLocalState();
let cloudController = {
  pushState: async () => false,
  pullNow: async () => null,
  disconnect: () => {}
};
let countdownTickInterval = null;

// Trạng thái đang sửa tại chỗ (Inline Edit): { type: 'project'|'subtask', projectId, subId? }
let editingTarget = null;

// Trạng thái đang kéo thả (Drag & Drop)
let dragContext = null;

// Ngăn kéo "Đã hoàn thành" đang mở (theo projectId, mặc định thu gọn để gọn mắt)
const openCompletedDrawers = new Set();

// Từ khóa tìm kiếm nhanh trên thanh chọn dự án
let projectSearchQuery = '';

// Biểu tượng đang chọn trong form thêm/sửa mốc Đếm Ngược Ngày
let countdownSelectedEmoji = '🎯';

// Ghi nhận mã lỗi đồng bộ đám mây gần nhất (VD: 'permission-denied' khi Firestore hết hạn Test Mode)
let lastCloudErrorCode = null;

// Ngăn xếp lưu ảnh chụp trạng thái để hỗ trợ Hoàn Tác (Undo History Stack)
const undoStack = [];
const MAX_UNDO_DEPTH = 30;

/**
 * Lưu ảnh chụp trạng thái hiện tại vào ngăn xếp hoàn tác trước khi thay đổi dữ liệu
 * @param {Object} state
 */
function pushUndoSnapshot(state) {
  try {
    undoStack.push(JSON.parse(JSON.stringify(state)));
    if (undoStack.length > MAX_UNDO_DEPTH) {
      undoStack.shift();
    }
    updateUndoButtonUI();
  } catch (err) {
    console.warn('[Undo] Không thể lưu snapshot:', err);
  }
}

/**
 * Cập nhật giao diện nút Hoàn tác trên thanh điều khiển chính
 */
function updateUndoButtonUI() {
  const btn = document.getElementById('btnUndoAction');
  if (!btn) return;
  if (undoStack.length > 0) {
    btn.removeAttribute('disabled');
    btn.title = `Hoàn tác thao tác vừa rồi (Ctrl + Z) — Còn ${undoStack.length} bước có thể hoàn lại`;
  } else {
    btn.setAttribute('disabled', 'true');
    btn.title = 'Chưa có thao tác nào để hoàn tác (Ctrl + Z)';
  }
}

/**
 * Hoàn tác thao tác thay đổi dữ liệu gần nhất (Undo Last Action)
 */
export function undoLastAction() {
  if (undoStack.length === 0) {
    showToast('ℹ Chưa có thao tác nào trước đó để hoàn tác.');
    return;
  }
  const prevState = undoStack.pop();
  const now = Date.now();
  const activeIds = new Set((prevState.projects || []).map((p) => p.id));
  const activeCdIds = new Set((prevState.countdowns || []).map((c) => c.id));
  const cleanedState = {
    ...prevState,
    activeTimer: null,
    deletedProjectIds: (prevState.deletedProjectIds || []).filter((id) => !activeIds.has(id)),
    deletedCountdownIds: (prevState.deletedCountdownIds || []).filter((id) => !activeCdIds.has(id)),
    projects: (prevState.projects || []).map((p) => ({ ...p, updatedAt: now })),
    countdowns: (prevState.countdowns || []).map((c) => ({ ...c, updatedAt: now }))
  };
  editingTarget = null;
  updateUndoButtonUI();
  commitState(cleanedState, { pushCloud: true, recordHistory: false, touchTimestamp: true });
  showToast('↩ Đã hoàn tác thao tác vừa rồi thành công!');
}

/**
 * Khử độc chuỗi HTML chống XSS tuyệt đối trước khi đưa vào thuộc tính / template (R104)
 * @param {string} raw
 * @returns {string}
 */
export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Định dạng dòng ghi chú nhanh: khử độc XSS trước, sau đó chuyển các URL http/https thành thẻ link an toàn (R104)
 * @param {string} rawNote
 * @returns {string}
 */
export function formatSafeNoteHtml(rawNote) {
  const escaped = escapeHtml(rawNote);
  return escaped.replace(
    /(https?:\/\/[^\s<>"']+)/gi,
    '<a href="$1" target="_blank" rel="noopener noreferrer" class="sub-bar__note-link">$1 ↗</a>'
  );
}

let activeToastTimeout = null;

/**
 * Hiển thị thông báo ngắn (Toast), chỉ giữ 1 thông báo mới nhất (không cộng dồn gây vướng)
 * @param {string} message
 * @param {{ showUndo?: boolean, onAction?: () => void, label?: string }} [actionOptions]
 */
function showToast(message, actionOptions = null) {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  // Xóa bỏ thông báo cũ ngay lập tức để không bị cộng dồn popup, chỉ giữ duy nhất thông báo mới nhất
  if (activeToastTimeout) {
    clearTimeout(activeToastTimeout);
    activeToastTimeout = null;
  }
  container.innerHTML = '';

  const toast = document.createElement('div');
  toast.className = 'toast';

  const msgSpan = document.createElement('span');
  msgSpan.className = 'toast__message';
  msgSpan.textContent = message;
  toast.appendChild(msgSpan);

  if (actionOptions?.showUndo || actionOptions?.onAction) {
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'toast__action-btn';
    actionBtn.textContent = actionOptions.label || '↩ Hoàn tác';
    actionBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toast.remove();
      if (activeToastTimeout) {
        clearTimeout(activeToastTimeout);
        activeToastTimeout = null;
      }
      if (typeof actionOptions.onAction === 'function') {
        actionOptions.onAction();
      } else {
        undoLastAction();
      }
    });
    toast.appendChild(actionBtn);
  }

  container.appendChild(toast);
  activeToastTimeout = setTimeout(() => {
    toast.remove();
    activeToastTimeout = null;
  }, actionOptions?.showUndo ? 4500 : 2500);
}

/**
 * Áp dụng chế độ giao diện Sáng (Positivus) hoặc Tối thuần (OLED Dark) lên thẻ <html>
 * @param {string} theme
 */
function applyThemeUI(theme) {
  const cleanTheme = theme === 'oled_dark' ? 'oled_dark' : 'positivus';
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', cleanTheme);
    const btnTheme = document.getElementById('btnToggleTheme');
    if (btnTheme) {
      btnTheme.textContent = cleanTheme === 'oled_dark' ? '☀️ Positivus' : '🌙 OLED Dark';
      btnTheme.title = cleanTheme === 'oled_dark'
        ? 'Chuyển về giao diện sáng Positivus'
        : 'Chuyển sang giao diện đêm OLED Dark tôn hiệu ứng phát sáng Neon';
    }
  }
}

/**
 * Lưu trạng thái mới vào LocalStorage, đồng bộ lên Firestore và cập nhật giao diện
 * @param {Object} nextState
 * @param {{ pushCloud?: boolean, recordHistory?: boolean, touchTimestamp?: boolean }} [options]
 */
function commitState(nextState, { pushCloud = true, recordHistory = true, touchTimestamp = true } = {}) {
  if (recordHistory && appState) {
    pushUndoSnapshot(appState);
  }
  const nextUpdatedAt = touchTimestamp
    ? Date.now()
    : (Number(nextState?.updatedAt) || Number(appState?.updatedAt) || 1000);

  appState = saveLocalState({
    ...nextState,
    updatedAt: nextUpdatedAt
  });
  applyThemeUI(appState.theme);
  renderDashboard(appState);
  if (pushCloud) {
    cloudController.pushState(appState);
  }
}

/**
 * Đóng / mở Accordion của một thanh dự án Master-bar (F03, M09)
 * Không tăng updatedAt vì đây chỉ là thao tác xem giao diện cục bộ.
 * @param {string} projectId
 */
export function toggleAccordion(projectId) {
  const nextExpanded = appState.expandedProjectId === projectId ? null : projectId;
  commitState(
    {
      ...appState,
      expandedProjectId: nextExpanded
    },
    { pushCloud: false, recordHistory: false, touchTimestamp: false }
  );
}

/**
 * Cập nhật 4 thẻ thống kê tổng quan KPI trên đầu trang (chỉ tính các dự án chưa lưu trữ hoặc toàn bộ)
 * @param {Object} state
 */
function renderKpiSummary(state) {
  const allProjects = Array.isArray(state.projects) ? state.projects : [];
  const activeProjects = allProjects.filter((p) => !p.archived);
  const targetList = activeProjects.length > 0 ? activeProjects : allProjects;

  let sumPercent = 0;
  let completedSub = 0;
  let totalSub = 0;
  let totalSpentMinutes = 0;

  for (const proj of allProjects) {
    const calc = calculateMasterProgress(proj);
    completedSub += calc.completedSubTasks;
    totalSub += calc.totalSubTasks;
    totalSpentMinutes += calc.spentMinutes;
  }

  for (const proj of targetList) {
    const calc = calculateMasterProgress(proj);
    sumPercent += calc.percent;
  }

  const avgPercent = targetList.length > 0
    ? Math.round((sumPercent / targetList.length) * 10) / 10
    : 0;
  const totalHours = Math.round((totalSpentMinutes / 60) * 10) / 10;

  const elProjects = document.getElementById('kpiTotalProjects');
  const elAvg = document.getElementById('kpiAvgProgress');
  const elSub = document.getElementById('kpiCompletedSubTasks');
  const elHours = document.getElementById('kpiTotalHours');

  if (elProjects) elProjects.textContent = `${activeProjects.length}`;
  if (elAvg) elAvg.textContent = `${avgPercent.toFixed(1)}%`;
  if (elSub) elSub.textContent = `${completedSub} / ${totalSub}`;
  if (elHours) elHours.textContent = `${totalHours.toFixed(1)}h`;
}

/**
 * Render thanh lọc Ghim & Lưu trữ (Filter Tabs)
 * @param {Object} state
 */
function renderFilterTabs(state) {
  const projects = Array.isArray(state.projects) ? state.projects : [];
  const activeCount = projects.filter((p) => !p.archived).length;
  const pinnedCount = projects.filter((p) => p.pinned && !p.archived).length;
  const archivedCount = projects.filter((p) => p.archived).length;

  const elActive = document.getElementById('countActiveProjects');
  const elPinned = document.getElementById('countPinnedProjects');
  const elArchived = document.getElementById('countArchivedProjects');

  if (elActive) elActive.textContent = `${activeCount}`;
  if (elPinned) elPinned.textContent = `${pinnedCount}`;
  if (elArchived) elArchived.textContent = `${archivedCount}`;

  const currentFilter = state.filterView || 'active';
  document.querySelectorAll('#projectFilterBar .filter-tab').forEach((btn) => {
    btn.classList.toggle('filter-tab--active', btn.dataset.filter === currentFilter);
  });
}

/**
 * Render Thẻ Chuỗi Giữ Lửa (Streak) & Biểu Đồ Nhiệt (Heatmap 28 ngày)
 * @param {Object} state
 */
function renderStreakAndHeatmap(state) {
  const streakData = calculateStreakAndHeatmap(state.activityLog || {}, Date.now(), 28);

  const badgeEl = document.getElementById('streakCurrentBadge');
  const bestEl = document.getElementById('streakBestValue');
  const activeDaysEl = document.getElementById('streakActiveDaysValue');
  const gridEl = document.getElementById('heatmapGrid');

  if (badgeEl) badgeEl.textContent = `🔥 ${streakData.currentStreak} ngày`;
  if (bestEl) bestEl.textContent = `${streakData.bestStreak} ngày`;
  if (activeDaysEl) activeDaysEl.textContent = `${streakData.totalActiveDays} ngày`;

  if (gridEl) {
    gridEl.innerHTML = streakData.cells
      .map(
        (cell) => `
        <div
          class="heatmap-cell heatmap-cell--lv-${cell.level} ${cell.isToday ? 'heatmap-cell--today' : ''}"
          title="Ngày ${escapeHtml(cell.label)} (${escapeHtml(cell.dateKey)}): ${cell.minutes} phút · ${cell.count} lần cập nhật"
        >
          <span class="heatmap-cell__day">${escapeHtml(cell.label.slice(0, 2))}</span>
        </div>
      `
      )
      .join('');
  }
}

/**
 * Render Thanh điều hướng chọn nhanh từng dự án riêng lẻ (Single-Project Switcher — Ảnh 3)
 * @param {Object} state
 * @param {{ focusedProject: Object | null, isFocusMode: boolean }} viewInfo
 */
function renderProjectNavBar(state, viewInfo) {
  const navPillsEl = document.getElementById('projectNavPills');
  const toggleBtn = document.getElementById('btnProjectFocusToggle');
  const bannerEl = document.getElementById('focusModeBanner');
  const bannerTextEl = document.getElementById('focusModeBannerText');
  const clearSearchBtn = document.getElementById('btnClearProjectSearch');

  if (clearSearchBtn) {
    clearSearchBtn.hidden = !projectSearchQuery.trim();
  }

  const allProjects = Array.isArray(state.projects) ? state.projects : [];
  const activeProjects = allProjects.filter((p) => !p.archived);
  const navProjects = state.filterView === 'archived'
    ? allProjects.filter((p) => p.archived)
    : [
        ...activeProjects.filter((p) => p.pinned),
        ...activeProjects.filter((p) => !p.pinned)
      ];

  if (navPillsEl) {
    const allPillHtml = `
      <button
        type="button"
        class="project-nav-pill ${!viewInfo.isFocusMode ? 'project-nav-pill--active' : ''}"
        role="tab"
        aria-selected="${!viewInfo.isFocusMode ? 'true' : 'false'}"
        data-nav-project-id="__all__"
      >
        <span>Tất cả</span>
        <span class="project-nav-pill__pct">${navProjects.length}</span>
      </button>
    `;

    const projectPillsHtml = navProjects
      .map((proj) => {
        const calc = calculateMasterProgress(proj);
        const dotColor = (!proj.themeColor || proj.themeColor.toLowerCase() === '#b9ff66')
          ? (proj.mode === 'time_pool' ? '#7c3aed' : '#2563eb')
          : proj.themeColor;
        const isFocused = viewInfo.isFocusMode && viewInfo.focusedProject?.id === proj.id;
        return `
          <button
            type="button"
            class="project-nav-pill ${isFocused ? 'project-nav-pill--active' : ''}"
            role="tab"
            aria-selected="${isFocused ? 'true' : 'false'}"
            data-nav-project-id="${escapeHtml(proj.id)}"
            title="Chỉ hiển thị riêng dự án: ${escapeHtml(proj.title)}"
          >
            <span class="project-nav-pill__dot" style="background:${escapeHtml(dotColor)}"></span>
            <span>${escapeHtml(proj.title)}</span>
            <span class="project-nav-pill__pct">${calc.percent.toFixed(0)}%</span>
          </button>
        `;
      })
      .join('');

    navPillsEl.innerHTML = allPillHtml + projectPillsHtml;
  }

  if (toggleBtn) {
    if (viewInfo.isFocusMode) {
      toggleBtn.textContent = '← Hiện tất cả';
      toggleBtn.classList.add('project-nav-cta--exit');
      toggleBtn.title = 'Thoát chế độ xem riêng và hiển thị lại toàn bộ dự án';
    } else {
      toggleBtn.textContent = '🎯 Xem 1 dự án';
      toggleBtn.classList.remove('project-nav-cta--exit');
      toggleBtn.title = 'Tập trung hiển thị duy nhất 1 dự án ra màn hình';
    }
  }

  if (bannerEl && bannerTextEl) {
    if (viewInfo.isFocusMode && viewInfo.focusedProject) {
      bannerEl.hidden = false;
      bannerTextEl.textContent = `🎯 Đang xem riêng dự án: ${viewInfo.focusedProject.title}`;
    } else {
      bannerEl.hidden = true;
    }
  }
}

/**
 * Sắp xếp danh sách mốc Đếm Ngược Ngày: Hôm nay & sắp tới (gần nhất trước), đã qua xếp sau
 * @param {Array} countdowns
 * @param {number} nowMs
 * @returns {Array<{ item: Object, info: Object }>}
 */
function getSortedCountdowns(countdowns = [], nowMs = Date.now()) {
  const list = Array.isArray(countdowns) ? countdowns : [];
  return list
    .map((item) => ({ item, info: calculateCountdownStatus(item, nowMs) }))
    .sort((a, b) => {
      const aPast = a.info.daysRemaining < 0 ? 1 : 0;
      const bPast = b.info.daysRemaining < 0 ? 1 : 0;
      if (aPast !== bPast) return aPast - bPast;
      if (aPast === 0) return a.info.daysRemaining - b.info.daysRemaining;
      return b.info.daysRemaining - a.info.daysRemaining;
    });
}

/**
 * Cập nhật đồng hồ số ngày & giờ:phút:giây của Mốc Đếm Ngược chính mỗi giây (không render lại DOM danh sách)
 * @param {Object} [state]
 */
function updateCountdownHeroClock(state = appState) {
  const heroEl = document.getElementById('countdownHeroDisplay');
  const titleEl = document.getElementById('countdownHeroTitle');
  const numEl = document.getElementById('countdownHeroNumber');
  const unitEl = document.getElementById('countdownHeroUnit');
  const subClockEl = document.getElementById('countdownHeroSubClock');
  const dateEl = document.getElementById('countdownHeroDate');
  const progressEl = document.getElementById('countdownHeroProgress');
  const badgeEl = document.getElementById('countdownStatusBadge');

  if (!heroEl) return;

  const nowMs = Date.now();
  const sorted = getSortedCountdowns(state.countdowns, nowMs);
  const activeEntry =
    sorted.find((e) => e.item.id === state.activeCountdownId) || sorted[0] || null;

  heroEl.classList.remove('countdown-hero--today', 'countdown-hero--past');

  if (!activeEntry) {
    if (titleEl) titleEl.textContent = '🎯 Đặt mốc thời gian quan trọng';
    if (numEl) numEl.textContent = '--';
    if (unitEl) unitEl.textContent = 'NGÀY CÒN LẠI';
    if (subClockEl) subClockEl.textContent = 'Bấm "+ Thêm mốc mới" bên dưới để bắt đầu đếm ngược';
    if (dateEl) dateEl.textContent = '📅 Chưa có mốc đích nào';
    if (progressEl) progressEl.style.width = '0%';
    if (badgeEl) badgeEl.textContent = 'Chưa có mốc';
    return;
  }

  const { item, info } = activeEntry;
  if (titleEl) titleEl.textContent = `${item.emoji || '🎯'} ${item.title}`;
  if (dateEl) dateEl.textContent = `📅 Đích đến: ${info.weekdayLabel}, ${info.formattedTargetDate}`;
  if (progressEl) progressEl.style.width = `${info.progressPercent}%`;
  if (badgeEl) badgeEl.textContent = info.statusBadge;

  const hh = String(info.hours).padStart(2, '0');
  const mm = String(info.minutes).padStart(2, '0');
  const ss = String(info.seconds).padStart(2, '0');

  if (info.status === 'today') {
    heroEl.classList.add('countdown-hero--today');
    if (numEl) numEl.textContent = '0';
    if (unitEl) unitEl.textContent = 'HÔM NAY!';
    if (subClockEl) subClockEl.textContent = '🔥 Đã đến đúng ngày mục tiêu — Chúc bạn tỏa sáng!';
  } else if (info.status === 'past') {
    heroEl.classList.add('countdown-hero--past');
    if (numEl) numEl.textContent = `${info.absDays}`;
    if (unitEl) unitEl.textContent = 'NGÀY ĐÃ QUA';
    if (subClockEl) subClockEl.textContent = `Mốc này đã đi qua ${info.absDays} ngày trước`;
  } else {
    if (numEl) numEl.textContent = `${info.daysRemaining}`;
    if (unitEl) unitEl.textContent = 'NGÀY CÒN LẠI';
    if (subClockEl) {
      subClockEl.textContent = info.exactDays > 0
        ? `Chi tiết: ${info.exactDays} ngày · ${hh}:${mm}:${ss} đến 00:00`
        : `Chi tiết: ${hh} giờ ${mm} phút ${ss} giây đến 00:00`;
    }
  }
}

/**
 * Render toàn bộ thẻ Bộ Đếm Ngược Ngày (Hero + Danh sách mốc đã lưu)
 * @param {Object} state
 */
function renderCountdownDock(state = appState) {
  updateCountdownHeroClock(state);

  const countEl = document.getElementById('countdownTotalCount');
  const listEl = document.getElementById('countdownList');
  if (!listEl) return;

  const sorted = getSortedCountdowns(state.countdowns, Date.now());
  const activeId =
    (sorted.some((e) => e.item.id === state.activeCountdownId) && state.activeCountdownId) ||
    sorted[0]?.item.id ||
    null;

  if (countEl) countEl.textContent = `${sorted.length}`;

  if (sorted.length === 0) {
    listEl.innerHTML = `<p class="countdown-empty">Chưa có mốc đếm ngược nào. Bấm "+ Thêm mốc mới" để tạo mốc đầu tiên!</p>`;
    return;
  }

  listEl.innerHTML = sorted
    .map(({ item, info }) => {
      const isActive = item.id === activeId;
      const badgeClass = info.status === 'past' ? 'countdown-item__badge--past' : '';
      const shortBadge = info.status === 'today'
        ? 'Hôm nay'
        : info.status === 'past'
          ? `-${info.absDays}d`
          : `${info.daysRemaining} ngày`;

      return `
        <div
          class="countdown-item ${isActive ? 'countdown-item--active' : ''}"
          data-countdown-action="select"
          data-countdown-id="${escapeHtml(item.id)}"
          role="button"
          tabindex="0"
          title="Nhấn để phóng to mốc này lên màn hình chính"
        >
          <div class="countdown-item__info">
            <span class="countdown-item__title">${escapeHtml(item.emoji || '🎯')} ${escapeHtml(item.title)}</span>
            <span class="countdown-item__date">${escapeHtml(info.formattedTargetDate)} · ${escapeHtml(info.weekdayLabel)}</span>
          </div>
          <div class="countdown-item__right">
            <span class="countdown-item__badge ${badgeClass}">${escapeHtml(shortBadge)}</span>
            <button
              type="button"
              class="countdown-item__icon-btn"
              data-countdown-action="edit"
              data-countdown-id="${escapeHtml(item.id)}"
              title="Sửa mốc đếm ngược"
              aria-label="Sửa mốc đếm ngược"
            >✏️</button>
            <button
              type="button"
              class="countdown-item__icon-btn"
              data-countdown-action="delete"
              data-countdown-id="${escapeHtml(item.id)}"
              title="Xóa mốc đếm ngược"
              aria-label="Xóa mốc đếm ngược"
            >🗑</button>
          </div>
        </div>
      `;
    })
    .join('');
}

/**
 * Chuyển sang chế độ chỉ xem riêng 1 dự án (Feature 03)
 * @param {string | null} projectId
 */
export function setFocusedProject(projectId) {
  const nextId = projectId && projectId !== '__all__' ? projectId : null;
  editingTarget = null;
  if (nextId) {
    projectSearchQuery = '';
    const searchEl = document.getElementById('projectSearchInput');
    if (searchEl) searchEl.value = '';
  }
  commitState(
    {
      ...appState,
      focusedProjectId: nextId,
      expandedProjectId: nextId ? nextId : appState.expandedProjectId
    },
    { pushCloud: false, recordHistory: false, touchTimestamp: false }
  );
}

/**
 * Render một thẻ đầu việc nhỏ (Sub-bar) — dùng chung cho danh sách đang làm & ngăn kéo Đã hoàn thành
 * @param {Object} proj
 * @param {Object} sub
 * @param {number} subIdx
 * @returns {string}
 */
function renderSubBarCardHtml(proj, sub, subIdx) {
  const isDone = Number(sub.progressPercent) >= 100;
  const isEditingSub =
    editingTarget?.type === 'subtask' &&
    editingTarget?.projectId === proj.id &&
    editingTarget?.subId === sub.id;

  if (isEditingSub) {
    return `
      <form class="sub-bar sub-bar--editing" data-form="inline-edit-subtask" data-project-id="${escapeHtml(proj.id)}" data-sub-id="${escapeHtml(sub.id)}">
        <div class="inline-edit-box__row">
          <div class="inline-edit-box__field inline-edit-box__field--grow">
            <label>Tên đầu việc (Sub-bar)</label>
            <input type="text" name="editSubTitle" class="form-input" value="${escapeHtml(sub.title)}" required />
          </div>
          <div class="inline-edit-box__field">
            <label>Trọng số (×)</label>
            <input type="number" name="editSubWeight" class="form-input" min="0.5" max="100" step="0.5" value="${escapeHtml(sub.weight)}" required />
          </div>
          <div class="inline-edit-box__field">
            <label>Dự kiến (phút)</label>
            <input type="number" name="editSubEstimated" class="form-input" min="5" max="5000" step="5" value="${escapeHtml(sub.estimatedMinutes)}" required />
          </div>
        </div>
        <div class="inline-edit-box__row">
          <div class="inline-edit-box__field inline-edit-box__field--grow">
            <label>📝 Ghi chú nhanh / Đường dẫn tài liệu</label>
            <input type="text" name="editSubNote" class="form-input" value="${escapeHtml(sub.note || '')}" placeholder="VD: Đọc chương 3 hoặc dán link https://..." />
          </div>
        </div>
        <div class="inline-edit-box__actions">
          <button type="submit" class="sub-bar__action-btn sub-bar__action-btn--done">✓ Lưu đầu việc</button>
          <button type="button" class="sub-bar__action-btn" data-action="cancel-inline-edit">✕ Hủy</button>
        </div>
      </form>
    `;
  }

  const noteBlockHtml = sub.note
    ? `<div class="sub-bar__note">📝 ${formatSafeNoteHtml(sub.note)}</div>`
    : '';

  return `
    <div
      class="sub-bar ${isDone ? 'sub-bar--done' : ''}"
      data-subtask-id="${escapeHtml(sub.id)}"
      data-project-id="${escapeHtml(proj.id)}"
      data-sub-index="${subIdx}"
      draggable="true"
    >
      <div class="sub-bar__header">
        <div class="sub-bar__title-wrap">
          <span class="drag-handle" title="Giữ và kéo để đổi thứ tự đầu việc">⠿</span>
          <span
            class="sub-bar__title"
            data-dblclick-edit="subtask"
            data-project-id="${escapeHtml(proj.id)}"
            data-sub-id="${escapeHtml(sub.id)}"
            title="Nhấp đúp để sửa nhanh tên, trọng số, ghi chú"
          >${escapeHtml(sub.title)}</span>
          <span
            class="sub-bar__meta-tag"
            data-dblclick-edit="subtask"
            data-project-id="${escapeHtml(proj.id)}"
            data-sub-id="${escapeHtml(sub.id)}"
          >Trọng số: ×${escapeHtml(sub.weight)}</span>
          <span
            class="sub-bar__meta-tag"
            data-dblclick-edit="subtask"
            data-project-id="${escapeHtml(proj.id)}"
            data-sub-id="${escapeHtml(sub.id)}"
          >${escapeHtml(sub.spentMinutes)}/${escapeHtml(sub.estimatedMinutes)} phút</span>
        </div>
        <span class="sub-bar__percent">${escapeHtml(sub.progressPercent.toFixed(1))}%</span>
      </div>

      <div class="sub-bar__track">
        <div class="sub-bar__fill" style="width: ${escapeHtml(sub.progressPercent)}%"></div>
      </div>

      ${noteBlockHtml}

      <div class="sub-bar__actions">
        <div class="sub-bar__quick-btns">
          ${!isDone ? `
            <button type="button" class="sub-bar__action-btn" data-action="quick-add" data-project-id="${escapeHtml(proj.id)}" data-sub-id="${escapeHtml(sub.id)}" data-delta="10">
              +10%
            </button>
            <button type="button" class="sub-bar__action-btn" data-action="quick-add" data-project-id="${escapeHtml(proj.id)}" data-sub-id="${escapeHtml(sub.id)}" data-delta="25">
              +25%
            </button>
            <button type="button" class="sub-bar__action-btn sub-bar__action-btn--done" data-action="quick-add" data-project-id="${escapeHtml(proj.id)}" data-sub-id="${escapeHtml(sub.id)}" data-delta="100">
              ✓ Hoàn thành
            </button>
          ` : ''}
          ${sub.progressPercent > 0 ? `
            <button type="button" class="sub-bar__action-btn sub-bar__action-btn--minus" data-action="quick-add" data-project-id="${escapeHtml(proj.id)}" data-sub-id="${escapeHtml(sub.id)}" data-delta="-10" title="${isDone ? 'Giảm -10% để đưa đầu việc quay lại danh sách đang làm' : 'Giảm -10% nếu lỡ bấm nhầm'}">
              ${isDone ? '↩ -10% (Mở lại)' : '-10%'}
            </button>
          ` : ''}
        </div>

        <div class="sub-bar__quick-btns">
          <button type="button" class="sub-bar__action-btn" data-action="move-subtask" data-project-id="${escapeHtml(proj.id)}" data-sub-index="${subIdx}" data-dir="-1" title="Đưa lên trên">↑</button>
          <button type="button" class="sub-bar__action-btn" data-action="move-subtask" data-project-id="${escapeHtml(proj.id)}" data-sub-index="${subIdx}" data-dir="1" title="Đưa xuống dưới">↓</button>
          <button type="button" class="sub-bar__action-btn" data-action="start-edit-subtask" data-project-id="${escapeHtml(proj.id)}" data-sub-id="${escapeHtml(sub.id)}" title="Sửa tên, trọng số, phút &amp; ghi chú">
            ✏️ Sửa
          </button>
          <button type="button" class="sub-bar__action-btn" data-action="delete-subtask" data-project-id="${escapeHtml(proj.id)}" data-sub-id="${escapeHtml(sub.id)}" title="Xóa việc nhỏ">
            🗑
          </button>
        </div>
      </div>
    </div>
  `;
}

/**
 * Render toàn bộ danh sách Master-bar và Sub-bar (F01–F12 + Ngăn kéo hoàn thành + Xem 1 dự án + Đếm ngược ngày)
 * @param {Object} state
 */
export function renderDashboard(state = appState) {
  renderKpiSummary(state);
  renderFilterTabs(state);
  renderStreakAndHeatmap(state);
  renderCountdownDock(state);

  const container = document.getElementById('projectsContainer');
  const allProjects = Array.isArray(state.projects) ? state.projects : [];
  const currentFilter = state.filterView || 'active';

  const viewInfo = filterVisibleProjects(allProjects, {
    filterView: currentFilter,
    focusedProjectId: state.focusedProjectId || null,
    searchQuery: projectSearchQuery
  });

  renderProjectNavBar(state, viewInfo);

  if (!container) return;

  const filteredProjects = viewInfo.items;

  if (filteredProjects.length === 0) {
    const emptyMsg = projectSearchQuery.trim()
      ? `Không tìm thấy dự án hoặc đầu việc nào khớp với "${projectSearchQuery.trim()}".`
      : currentFilter === 'archived'
        ? 'Ngăn Lưu trữ (Archive) đang trống. Bạn có thể cất các dự án đã đạt 100% vào đây để gọn không gian!'
        : currentFilter === 'pinned'
          ? 'Chưa có dự án nào được ghim. Hãy bấm nút 📌 Ghim trên thẻ dự án (tối đa 3 dự án trọng tâm).'
          : 'Chưa có thanh dự án nào đang chạy. Hãy bấm "+ Tạo Dự Án Mới" để bắt đầu!';
    container.innerHTML = `
      <div class="kpi-card" style="text-align:center; padding:32px;">
        <p style="color:var(--text-secondary); margin-bottom:8px;">${escapeHtml(emptyMsg)}</p>
      </div>
    `;
    return;
  }

  const nowMs = Date.now();

  container.innerHTML = filteredProjects
    .map((proj) => {
      const calc = calculateMasterProgress(proj);
      const effectiveColor = (!proj.themeColor || proj.themeColor.toLowerCase() === '#b9ff66')
        ? (proj.mode === 'time_pool' ? '#7c3aed' : '#2563eb')
        : proj.themeColor;
      const glow = computeGlowStyle(calc.percent, effectiveColor);
      const isFocusedThis = viewInfo.isFocusMode && viewInfo.focusedProject?.id === proj.id;
      const isExpanded = isFocusedThis || state.expandedProjectId === proj.id;
      const isEditingProj = editingTarget?.type === 'project' && editingTarget?.projectId === proj.id;

      // Cảnh báo đóng băng (>= 3 ngày không có tiến độ) & Dự báo đích (ETA)
      const frozenInfo = checkProjectFrozen(proj, nowMs, 3);
      const forecast = forecastProjectCompletion(proj, nowMs);

      const cssVarInline = Object.entries(glow.cssVars)
        .map(([k, v]) => `${k}:${escapeHtml(v)}`)
        .join(';');

      const modeBadge = proj.mode === 'time_pool'
        ? `<span class="badge badge--mode-pool" data-action="start-edit-project" data-project-id="${escapeHtml(proj.id)}" title="Nhấp để sửa nhanh quỹ giờ mục tiêu">⏳ Quỹ thời gian (${escapeHtml(proj.targetHours)}h)</span>`
        : `<span class="badge badge--mode-fixed">⚖️ Lộ trình cố định</span>`;

      const pinnedBadge = proj.pinned
        ? `<span class="badge badge--pinned" title="Dự án trọng tâm đang được ghim lên đầu">📌 Đang ghim</span>`
        : '';

      const frozenBadge = frozenInfo.isFrozen
        ? `<span class="badge badge--frozen" title="Dự án đã bị bỏ quên ${frozenInfo.idleDays} ngày chưa có thêm tiến độ!">❄️ Đóng băng (${frozenInfo.idleDays} ngày)</span>`
        : '';

      const forecastBadge = `<span class="badge badge--forecast badge--forecast-${forecast.status}">${escapeHtml(forecast.label)}</span>`;

      const spentHours = Math.round((calc.spentMinutes / 60) * 10) / 10;

      const levelUpBtnBadge = proj.mode === 'time_pool'
        ? `
          <button
            type="button"
            class="badge badge--levelup-btn ${calc.isLevelUpReady ? 'badge--levelup-btn--ready' : ''}"
            data-action="open-levelup"
            data-project-id="${escapeHtml(proj.id)}"
            title="Nâng cấp mục tiêu / Mở rộng thêm quỹ thời gian cho dự án"
          >
            🚀 Level Up ${calc.isLevelUpReady ? 'Ngay!' : ''}
          </button>
        `
        : '';

      const metaLeft = proj.mode === 'time_pool'
        ? `Tích lũy: <strong>${spentHours}h / ${proj.targetHours}h</strong> (${calc.spentMinutes} / ${calc.targetMinutes} phút) · Không tụt % khi thêm việc mới`
        : `Hoàn tất: <strong>${calc.completedSubTasks}/${calc.totalSubTasks} đầu việc</strong> · Đã đầu tư ${calc.spentMinutes} phút`;

      const inlineEditProjectHtml = isEditingProj
        ? `
          <form class="inline-edit-box" data-form="inline-edit-project" data-project-id="${escapeHtml(proj.id)}">
            <div class="inline-edit-box__row">
              <div class="inline-edit-box__field inline-edit-box__field--grow">
                <label>Tên dự án</label>
                <input type="text" name="editProjTitle" class="form-input" value="${escapeHtml(proj.title)}" required />
              </div>
              <div class="inline-edit-box__field">
                <label>Chế độ</label>
                <select name="editProjMode" class="form-select">
                  <option value="fixed" ${proj.mode === 'fixed' ? 'selected' : ''}>⚖️ Cố định (Trọng số)</option>
                  <option value="time_pool" ${proj.mode === 'time_pool' ? 'selected' : ''}>⏳ Quỹ thời gian (Giờ)</option>
                </select>
              </div>
              <div class="inline-edit-box__field">
                <label>Quỹ giờ (h)</label>
                <input type="number" name="editProjHours" class="form-input" min="0.5" max="10000" step="0.5" value="${escapeHtml(proj.targetHours)}" />
              </div>
            </div>
            <div class="inline-edit-box__actions">
              <button type="submit" class="sub-bar__action-btn sub-bar__action-btn--done">✓ Lưu thay đổi</button>
              <button type="button" class="sub-bar__action-btn" data-action="cancel-inline-edit">✕ Hủy</button>
            </div>
          </form>
        `
        : '';

      const levelUpBannerHtml = (proj.mode === 'time_pool' && calc.isLevelUpReady)
        ? `
          <div class="levelup-banner" data-levelup-banner="${escapeHtml(proj.id)}">
            <span class="levelup-banner__text">
              ⚡ <strong>Đã chạm 100% Quỹ thời gian (${spentHours}h / ${proj.targetHours}h)!</strong> Bạn có muốn nâng cấp mục tiêu (tăng thêm số giờ hoặc chuyển sang chốt cố định)?
            </span>
            <button type="button" class="btn btn--primary" data-action="open-levelup" data-project-id="${escapeHtml(proj.id)}">
              🚀 Level Up Ngay
            </button>
          </div>
        `
        : '';

      // Tách đầu việc Đang/Sắp làm và ngăn kéo Đã hoàn thành (Feature 01)
      const { active: activeEntries, completed: completedEntries } = splitSubTasksByCompletion(proj.subTasks || []);

      const activeBarsHtml = activeEntries.length > 0
        ? activeEntries.map(({ subTask, originalIndex }) => renderSubBarCardHtml(proj, subTask, originalIndex)).join('')
        : completedEntries.length > 0
          ? `<div class="active-tasks-empty">🎉 Tuyệt vời! Tất cả ${completedEntries.length} đầu việc hiện tại đều đã hoàn thành và được cất gọn trong ngăn kéo bên dưới.</div>`
          : '<p style="color:var(--text-muted); font-size:0.84rem;">Chưa có đầu việc nhỏ nào. Hãy thêm đầu việc bên dưới.</p>';

      let completedDrawerHtml = '';
      if (completedEntries.length > 0) {
        const isDrawerOpen = openCompletedDrawers.has(proj.id);
        const totalCompletedMins = Math.round(
          completedEntries.reduce((acc, item) => acc + (Number(item.subTask.spentMinutes) || 0), 0) * 10
        ) / 10;
        const completedCardsHtml = completedEntries
          .map(({ subTask, originalIndex }) => renderSubBarCardHtml(proj, subTask, originalIndex))
          .join('');

        completedDrawerHtml = `
          <div class="completed-drawer ${isDrawerOpen ? 'completed-drawer--open' : ''}" data-completed-drawer="${escapeHtml(proj.id)}">
            <button
              type="button"
              class="completed-drawer__toggle"
              data-action="toggle-completed-drawer"
              data-project-id="${escapeHtml(proj.id)}"
              aria-expanded="${isDrawerOpen ? 'true' : 'false'}"
            >
              <span class="completed-drawer__left">
                <span class="completed-drawer__check" aria-hidden="true">✓</span>
                <span>Đã hoàn thành</span>
                <span class="completed-drawer__count">${completedEntries.length}/${(proj.subTasks || []).length}</span>
                <span class="completed-drawer__meta">· ${escapeHtml(totalCompletedMins)} phút</span>
              </span>
              <span class="completed-drawer__chevron" aria-hidden="true">▾</span>
            </button>
            <div class="completed-drawer__body">
              <div class="completed-drawer__inner">
                <div class="completed-drawer__list">
                  ${completedCardsHtml}
                </div>
              </div>
            </div>
          </div>
        `;
      }

      return `
        <article
          class="master-card ${isExpanded ? 'master-card--expanded' : ''} ${frozenInfo.isFrozen ? 'master-card--frozen' : ''} ${proj.pinned ? 'master-card--pinned' : ''} master-card--milestone-${glow.milestoneTier}"
          style="${cssVarInline}"
          data-project-card="${escapeHtml(proj.id)}"
          draggable="true"
        >
          <div
            class="master-bar"
            role="button"
            tabindex="0"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
            data-action="toggle-accordion"
            data-project-id="${escapeHtml(proj.id)}"
          >
            <div class="master-bar__top">
              <div class="master-bar__title-group">
                <div class="master-bar__title-row">
                  <span class="drag-handle drag-handle--master" title="Giữ và kéo để sắp xếp thứ tự ưu tiên dự án">⠿</span>
                  <h3
                    class="master-bar__title"
                    data-dblclick-edit="project"
                    data-project-id="${escapeHtml(proj.id)}"
                    title="Nhấp đúp để đổi tên dự án hoặc chỉnh quỹ giờ"
                  >${escapeHtml(proj.title)}</h3>
                  <button
                    type="button"
                    class="btn-icon-inline"
                    data-action="start-edit-project"
                    data-project-id="${escapeHtml(proj.id)}"
                    title="Sửa nhanh tên dự án &amp; quỹ giờ"
                  >✏️</button>
                </div>
                <div class="master-bar__badges">
                  ${pinnedBadge}
                  ${frozenBadge}
                  ${modeBadge}
                  <span class="badge badge--level">Lv.${escapeHtml(proj.level)}</span>
                  <span class="badge badge--milestone">Mốc sáng: ${glow.milestoneTier}%</span>
                  ${forecastBadge}
                  ${levelUpBtnBadge}
                </div>
              </div>

              <div class="master-bar__stats">
                <span class="master-bar__percent">${calc.percent.toFixed(1)}%</span>
                <span class="master-bar__chevron" aria-hidden="true">${isExpanded ? '−' : '+'}</span>
              </div>
            </div>

            <div class="energy-track" role="progressbar" aria-valuenow="${calc.percent}" aria-valuemin="0" aria-valuemax="100">
              <div class="energy-track__markers" aria-hidden="true">
                <span class="energy-track__marker" style="left: 25%"></span>
                <span class="energy-track__marker" style="left: 50%"></span>
                <span class="energy-track__marker" style="left: 75%"></span>
              </div>
              <div class="energy-track__fill"></div>
            </div>

            <div class="master-bar__meta">
              <span>${metaLeft}</span>
              <span>Độ sáng Glow: <code>${glow.blurPx}px</code> · Opacity: <code>${glow.opacity}</code></span>
            </div>
          </div>

          ${inlineEditProjectHtml}
          ${levelUpBannerHtml}

          <div class="accordion-drawer">
            <div class="accordion-drawer__inner">
              <div class="subbars-container">
                <!-- Thanh công cụ quản lý nhanh dự án (Xem riêng, Ghim, Nhân bản, Sắp xếp, Lưu trữ, Xóa) -->
                <div class="project-quick-toolbar">
                  <div class="project-quick-toolbar__left">
                    <button
                      type="button"
                      class="sub-bar__action-btn ${isFocusedThis ? 'sub-bar__action-btn--done' : 'sub-bar__action-btn--timer'}"
                      data-action="focus-single-project"
                      data-project-id="${escapeHtml(proj.id)}"
                      title="${isFocusedThis ? 'Thoát chế độ xem riêng và hiện tất cả dự án' : 'Chỉ hiển thị riêng dự án này lên màn hình'}"
                    >
                      ${isFocusedThis ? '← Hiện tất cả' : '👁 Chỉ xem dự án này'}
                    </button>
                    <button type="button" class="sub-bar__action-btn" data-action="toggle-pin" data-project-id="${escapeHtml(proj.id)}">
                      ${proj.pinned ? '📌 Bỏ ghim' : '📌 Ghim đầu trang'}
                    </button>
                    <button type="button" class="sub-bar__action-btn" data-action="clone-project" data-project-id="${escapeHtml(proj.id)}" title="Sao chép cấu trúc đầu việc và trọng số sang dự án mới">
                      📋 Nhân bản mẫu
                    </button>
                    <button type="button" class="sub-bar__action-btn" data-action="toggle-archive" data-project-id="${escapeHtml(proj.id)}">
                      ${proj.archived ? '📤 Khôi phục' : '📦 Lưu trữ (Archive)'}
                    </button>
                  </div>
                  <div class="project-quick-toolbar__right">
                    <button type="button" class="sub-bar__action-btn" data-action="move-project" data-project-id="${escapeHtml(proj.id)}" data-dir="-1" title="Đưa dự án lên trên">↑ Lên</button>
                    <button type="button" class="sub-bar__action-btn" data-action="move-project" data-project-id="${escapeHtml(proj.id)}" data-dir="1" title="Đưa dự án xuống dưới">↓ Xuống</button>
                    <button type="button" class="btn btn--danger-ghost" data-action="delete-project" data-project-id="${escapeHtml(proj.id)}">
                      🗑 Xóa Dự Án
                    </button>
                  </div>
                </div>

                ${activeBarsHtml}
                ${completedDrawerHtml}

                <form class="add-subtask-form" data-form="add-subtask" data-project-id="${escapeHtml(proj.id)}">
                  <input type="text" name="subTitle" class="form-input" placeholder="Thêm đầu việc nhỏ mới (Sub-bar)..." required />
                  <input type="number" name="subWeight" class="form-input" min="0.5" max="100" step="0.5" value="1" title="Trọng số (Weight)" placeholder="Trọng số" />
                  <input type="number" name="subEstimated" class="form-input" min="5" max="2000" step="5" value="60" title="Số phút dự kiến" placeholder="Phút dự kiến" />
                  <button type="submit" class="btn btn--primary">+ Thêm Việc</button>
                  <input type="text" name="subNote" class="form-input add-subtask-form__note" placeholder="📝 Ghi chú nhanh hoặc dán link tài liệu (tùy chọn)..." />
                </form>
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

/**
 * Gắn toàn bộ sự kiện tương tác trên giao diện
 */
function bindEvents() {
  const projectsContainer = document.getElementById('projectsContainer');

  // Nút chuyển đổi giao diện Sáng Positivus / Đêm OLED Dark
  document.getElementById('btnToggleTheme')?.addEventListener('click', () => {
    const nextTheme = appState.theme === 'oled_dark' ? 'positivus' : 'oled_dark';
    commitState({ ...appState, theme: nextTheme }, { pushCloud: true, recordHistory: false });
    showToast(
      nextTheme === 'oled_dark'
        ? '🌙 Đã bật chế độ OLED Dark — Tôn tối đa hiệu ứng phát sáng Neon!'
        : '☀️ Đã chuyển về chế độ sáng Positivus.'
    );
  });

  // Thanh điều hướng chọn nhanh từng dự án riêng lẻ (Feature 03 — Ảnh 3)
  document.getElementById('projectNavPills')?.addEventListener('click', (e) => {
    const pill = e.target.closest('[data-nav-project-id]');
    if (!pill) return;
    const targetId = pill.dataset.navProjectId;
    setFocusedProject(targetId === '__all__' ? null : targetId);
  });

  document.getElementById('btnProjectFocusToggle')?.addEventListener('click', () => {
    if (appState.focusedProjectId) {
      setFocusedProject(null);
      return;
    }
    const candidates = (appState.projects || []).filter((p) => !p.archived);
    const pick =
      candidates.find((p) => p.id === appState.expandedProjectId) ||
      candidates.find((p) => p.pinned) ||
      candidates[0] ||
      appState.projects?.[0];
    if (pick) {
      setFocusedProject(pick.id);
      showToast(`🎯 Đang chỉ hiển thị dự án "${pick.title}"`);
    }
  });

  document.getElementById('btnExitFocusMode')?.addEventListener('click', () => {
    setFocusedProject(null);
  });

  const searchInputEl = document.getElementById('projectSearchInput');
  searchInputEl?.addEventListener('input', (e) => {
    projectSearchQuery = e.target.value || '';
    if (projectSearchQuery.trim() && appState.focusedProjectId) {
      appState = saveLocalState({ ...appState, focusedProjectId: null });
    }
    renderDashboard(appState);
  });

  document.getElementById('btnClearProjectSearch')?.addEventListener('click', () => {
    projectSearchQuery = '';
    if (searchInputEl) {
      searchInputEl.value = '';
      searchInputEl.focus();
    }
    renderDashboard(appState);
  });

  // Thanh lọc dự án (Đang chạy / Đã ghim / Lưu trữ)
  document.getElementById('projectFilterBar')?.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-filter]');
    if (!tabBtn) return;
    const filterView = tabBtn.dataset.filter;
    editingTarget = null;
    commitState(
      { ...appState, filterView, focusedProjectId: null },
      { pushCloud: false, recordHistory: false, touchTimestamp: false }
    );
  });

  // Nút Hoàn tác trên thanh Top-bar
  document.getElementById('btnUndoAction')?.addEventListener('click', () => {
    undoLastAction();
  });

  // Phím tắt toàn cục Ctrl + Z / Cmd + Z để Hoàn tác nhanh
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
      const activeTag = document.activeElement?.tagName?.toLowerCase();
      if (activeTag !== 'input' && activeTag !== 'textarea' && activeTag !== 'select') {
        e.preventDefault();
        undoLastAction();
      }
    }
  });

  // Sự kiện nhấp đúp (Double Click) để Sửa tại chỗ (Inline Edit)
  projectsContainer?.addEventListener('dblclick', (e) => {
    const editTrigger = e.target.closest('[data-dblclick-edit]');
    if (!editTrigger) return;
    e.stopPropagation();

    const editType = editTrigger.dataset.dblclickEdit;
    const projectId = editTrigger.dataset.projectId;
    const subId = editTrigger.dataset.subId;

    if (editType === 'project') {
      editingTarget = { type: 'project', projectId };
      renderDashboard(appState);
    } else if (editType === 'subtask') {
      editingTarget = { type: 'subtask', projectId, subId };
      renderDashboard(appState);
    }
  });

  // Ủy quyền sự kiện Click trên danh sách dự án
  projectsContainer?.addEventListener('click', (e) => {
    // Nếu bấm vào link tài liệu trong ghi chú nhanh thì mở link bình thường, không đóng mở accordion
    if (e.target.closest('.sub-bar__note-link')) {
      e.stopPropagation();
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (!actionBtn) return;

    const action = actionBtn.dataset.action;
    const projectId = actionBtn.dataset.projectId;
    const subId = actionBtn.dataset.subId;

    if (action === 'toggle-accordion') {
      toggleAccordion(projectId);
      return;
    }

    // Ngăn sự kiện nổi bọt lên thanh Master-bar khi bấm nút bên trong
    e.stopPropagation();

    if (action === 'toggle-completed-drawer') {
      const drawerEl = actionBtn.closest('.completed-drawer');
      const isOpenNow = openCompletedDrawers.has(projectId);
      if (isOpenNow) {
        openCompletedDrawers.delete(projectId);
        drawerEl?.classList.remove('completed-drawer--open');
        actionBtn.setAttribute('aria-expanded', 'false');
      } else {
        openCompletedDrawers.add(projectId);
        drawerEl?.classList.add('completed-drawer--open');
        actionBtn.setAttribute('aria-expanded', 'true');
      }
      return;
    }

    if (action === 'focus-single-project') {
      const nextFocusId = appState.focusedProjectId === projectId ? null : projectId;
      setFocusedProject(nextFocusId);
      return;
    }

    if (action === 'quick-add') {
      const delta = Number(actionBtn.dataset.delta);
      const nowMs = Date.now();
      const targetProj = appState.projects.find((p) => p.id === projectId);
      const targetSub = targetProj?.subTasks.find((s) => s.id === subId);
      const oldPct = targetSub?.progressPercent || 0;

      const nextProjects = appState.projects.map((p) =>
        p.id === projectId ? applyQuickAction(p, subId, delta, nowMs) : p
      );
      const updatedSub = nextProjects.find((p) => p.id === projectId)?.subTasks.find((s) => s.id === subId);
      const newPct = updatedSub?.progressPercent || 0;

      // Nếu là thao tác tăng tiến độ thực sự -> ghi nhận vào Chuỗi giữ lửa & Heatmap
      let nextActivityLog = appState.activityLog;
      if (delta > 0 && oldPct < 100) {
        const est = Number(targetSub?.estimatedMinutes) || 60;
        const actualDelta = Math.min(100, oldPct + delta) - oldPct;
        const eqMinutes = Math.max(2, Math.round((actualDelta / 100) * est));
        nextActivityLog = recordDailyActivity(appState.activityLog, eqMinutes, nowMs);
      }

      commitState({
        ...appState,
        activityLog: nextActivityLog,
        projects: nextProjects
      });

      if (oldPct < 100 && newPct >= 100) {
        showToast(`🎉 Đã hoàn thành "${targetSub?.title}" và cất gọn vào ngăn kéo Đã hoàn thành!`, { showUndo: true });
      } else if (oldPct >= 100 && newPct < 100) {
        showToast(`↩ Đã đưa "${targetSub?.title}" quay lại danh sách đang làm!`, { showUndo: true });
      } else {
        const signText = delta > 0 ? `+${delta}%` : `${delta}%`;
        showToast(`✨ Đã cập nhật ${signText} tiến độ!`, { showUndo: true });
      }
    } else if (action === 'start-edit-project') {
      editingTarget = { type: 'project', projectId };
      renderDashboard(appState);
    } else if (action === 'start-edit-subtask') {
      editingTarget = { type: 'subtask', projectId, subId };
      renderDashboard(appState);
    } else if (action === 'cancel-inline-edit') {
      editingTarget = null;
      renderDashboard(appState);
    } else if (action === 'toggle-pin') {
      const res = togglePinProject(appState.projects, projectId, 3);
      if (!res.success && res.reason === 'MAX_PINNED_REACHED') {
        showToast('⚠ Chỉ được ghim tối đa 3 dự án trọng tâm lên đầu trang!');
        return;
      }
      commitState({ ...appState, projects: res.projects });
      showToast(
        res.pinnedState
          ? '📌 Đã ghim dự án lên đầu trang!'
          : '📌 Đã bỏ ghim dự án.',
        { showUndo: true }
      );
    } else if (action === 'toggle-archive') {
      const target = appState.projects.find((p) => p.id === projectId);
      if (!target) return;
      const nextProjects = appState.projects.map((p) =>
        p.id === projectId ? toggleArchiveProject(p) : p
      );
      commitState({
        ...appState,
        focusedProjectId: appState.focusedProjectId === projectId ? null : appState.focusedProjectId,
        projects: nextProjects
      });
      showToast(
        !target.archived
          ? '📦 Đã cất dự án vào ngăn Lưu trữ (Archive)!'
          : '📤 Đã khôi phục dự án về danh sách Đang chạy!',
        { showUndo: true }
      );
    } else if (action === 'clone-project') {
      const target = appState.projects.find((p) => p.id === projectId);
      if (!target) return;
      const cloned = cloneProjectTemplate(target, Date.now());
      const idx = appState.projects.findIndex((p) => p.id === projectId);
      const nextProjects = [...appState.projects];
      nextProjects.splice(idx + 1, 0, cloned);
      commitState({
        ...appState,
        expandedProjectId: cloned.id,
        focusedProjectId: appState.focusedProjectId ? cloned.id : null,
        projects: nextProjects
      });
      showToast(`📋 Đã nhân bản mẫu "${cloned.title}"!`, { showUndo: true });
    } else if (action === 'move-project') {
      const dir = Number(actionBtn.dataset.dir) || 0;
      const idx = appState.projects.findIndex((p) => p.id === projectId);
      const targetIdx = idx + dir;
      if (idx < 0 || targetIdx < 0 || targetIdx >= appState.projects.length) return;
      const nextProjects = reorderArray(appState.projects, idx, targetIdx);
      commitState({ ...appState, projects: nextProjects });
      showToast('↕ Đã cập nhật thứ tự ưu tiên dự án.', { showUndo: true });
    } else if (action === 'move-subtask') {
      const subIdx = Number(actionBtn.dataset.subIndex);
      const dir = Number(actionBtn.dataset.dir) || 0;
      const targetProj = appState.projects.find((p) => p.id === projectId);
      if (!targetProj || !Array.isArray(targetProj.subTasks) || !targetProj.subTasks[subIdx]) return;
      const currentIsDone = Number(targetProj.subTasks[subIdx].progressPercent) >= 100;
      // Tìm phần tử liền kề cùng nhóm (đang làm hoặc đã hoàn thành) để đổi chỗ luôn thấy ngay trên giao diện
      let targetIdx = subIdx + dir;
      while (targetIdx >= 0 && targetIdx < targetProj.subTasks.length) {
        const candidateDone = Number(targetProj.subTasks[targetIdx].progressPercent) >= 100;
        if (candidateDone === currentIsDone) break;
        targetIdx += dir;
      }
      if (targetIdx < 0 || targetIdx >= targetProj.subTasks.length) return;
      const nextProjects = appState.projects.map((p) =>
        p.id === projectId ? reorderSubTasks(p, subIdx, targetIdx) : p
      );
      commitState({ ...appState, projects: nextProjects });
    } else if (action === 'delete-subtask') {
      const nextProjects = appState.projects.map((p) => {
        if (p.id !== projectId) return p;
        return createProject({
          ...p,
          subTasks: p.subTasks.filter((s) => s.id !== subId),
          updatedAt: Date.now()
        });
      });
      commitState({ ...appState, projects: nextProjects });
      showToast('🗑 Đã xóa đầu việc nhỏ.', { showUndo: true });
    } else if (action === 'delete-project') {
      const nextProjects = appState.projects.filter((p) => p.id !== projectId);
      const nextDeletedIds = Array.from(new Set([...(appState.deletedProjectIds || []), projectId]));
      commitState({
        ...appState,
        deletedProjectIds: nextDeletedIds,
        focusedProjectId: appState.focusedProjectId === projectId ? null : appState.focusedProjectId,
        expandedProjectId: nextProjects[0]?.id || null,
        projects: nextProjects
      });
      showToast('🗑 Đã xóa thanh dự án.', { showUndo: true });
    } else if (action === 'open-levelup') {
      const modal = document.getElementById('modalLevelUp');
      const hiddenId = document.getElementById('levelUpProjectId');
      if (hiddenId) hiddenId.value = projectId;
      modal?.showModal?.();
    }
  });

  // Sự kiện Kéo thả (HTML5 Drag & Drop) cho Master-bar và Sub-bar
  projectsContainer?.addEventListener('dragstart', (e) => {
    const subBarEl = e.target.closest('.sub-bar[draggable="true"]');
    if (subBarEl) {
      e.stopPropagation();
      dragContext = {
        type: 'subtask',
        projectId: subBarEl.dataset.projectId,
        subIndex: Number(subBarEl.dataset.subIndex)
      };
      subBarEl.classList.add('is-dragging');
      return;
    }

    const masterCardEl = e.target.closest('.master-card[draggable="true"]');
    if (masterCardEl) {
      dragContext = {
        type: 'project',
        projectId: masterCardEl.dataset.projectCard
      };
      masterCardEl.classList.add('is-dragging');
    }
  });

  projectsContainer?.addEventListener('dragover', (e) => {
    if (!dragContext) return;
    e.preventDefault();
    if (dragContext.type === 'subtask') {
      const overSub = e.target.closest('.sub-bar[draggable="true"]');
      if (overSub && overSub.dataset.projectId === dragContext.projectId) {
        overSub.classList.add('drag-over-target');
      }
    } else if (dragContext.type === 'project') {
      const overCard = e.target.closest('.master-card[draggable="true"]');
      if (overCard && overCard.dataset.projectCard !== dragContext.projectId) {
        overCard.classList.add('drag-over-target');
      }
    }
  });

  projectsContainer?.addEventListener('dragleave', (e) => {
    const target = e.target.closest('.drag-over-target');
    target?.classList.remove('drag-over-target');
  });

  projectsContainer?.addEventListener('dragend', () => {
    dragContext = null;
    projectsContainer.querySelectorAll('.is-dragging, .drag-over-target').forEach((el) => {
      el.classList.remove('is-dragging', 'drag-over-target');
    });
  });

  projectsContainer?.addEventListener('drop', (e) => {
    if (!dragContext) return;
    e.preventDefault();

    if (dragContext.type === 'subtask') {
      const dropSub = e.target.closest('.sub-bar[draggable="true"]');
      if (dropSub && dropSub.dataset.projectId === dragContext.projectId) {
        const fromIdx = dragContext.subIndex;
        const toIdx = Number(dropSub.dataset.subIndex);
        if (fromIdx !== toIdx) {
          const nextProjects = appState.projects.map((p) =>
            p.id === dragContext.projectId ? reorderSubTasks(p, fromIdx, toIdx) : p
          );
          dragContext = null;
          commitState({ ...appState, projects: nextProjects });
          showToast('↕ Đã sắp xếp lại thứ tự đầu việc nhỏ!', { showUndo: true });
          return;
        }
      }
    } else if (dragContext.type === 'project') {
      const dropCard = e.target.closest('.master-card[draggable="true"]');
      if (dropCard && dropCard.dataset.projectCard !== dragContext.projectId) {
        const fromIdx = appState.projects.findIndex((p) => p.id === dragContext.projectId);
        const toIdx = appState.projects.findIndex((p) => p.id === dropCard.dataset.projectCard);
        if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
          const nextProjects = reorderArray(appState.projects, fromIdx, toIdx);
          dragContext = null;
          commitState({ ...appState, projects: nextProjects });
          showToast('↕ Đã sắp xếp lại thứ tự thanh dự án!', { showUndo: true });
          return;
        }
      }
    }
    dragContext = null;
  });

  // Hỗ trợ nhấn phím Enter / Space trên thanh Master-bar cho Accessibility
  projectsContainer?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const activeTag = document.activeElement?.tagName?.toLowerCase();
      if (activeTag === 'input' || activeTag === 'select' || activeTag === 'textarea' || activeTag === 'button') {
        return;
      }
      const bar = e.target.closest('[data-action="toggle-accordion"]');
      if (bar) {
        e.preventDefault();
        toggleAccordion(bar.dataset.projectId);
      }
    }
  });

  // Xử lý Submit các Form bên trong danh sách dự án (Thêm Sub-bar, Sửa tại chỗ Project, Sửa tại chỗ Sub-bar)
  projectsContainer?.addEventListener('submit', (e) => {
    // 1. Form Sửa tại chỗ Dự Án (Master-bar Inline Edit)
    const editProjForm = e.target.closest('[data-form="inline-edit-project"]');
    if (editProjForm) {
      e.preventDefault();
      const projectId = editProjForm.dataset.projectId;
      const fd = new FormData(editProjForm);
      const title = String(fd.get('editProjTitle') || '').trim();
      const mode = String(fd.get('editProjMode') || 'fixed');
      const targetHours = Number(fd.get('editProjHours')) || 10;

      editingTarget = null;
      const nextProjects = appState.projects.map((p) =>
        p.id === projectId ? updateProjectDetails(p, { title, mode, targetHours }) : p
      );
      commitState({ ...appState, projects: nextProjects });
      showToast('✏️ Đã cập nhật thông tin dự án!', { showUndo: true });
      return;
    }

    // 2. Form Sửa tại chỗ Đầu việc nhỏ (Sub-bar Inline Edit)
    const editSubForm = e.target.closest('[data-form="inline-edit-subtask"]');
    if (editSubForm) {
      e.preventDefault();
      const projectId = editSubForm.dataset.projectId;
      const subId = editSubForm.dataset.subId;
      const fd = new FormData(editSubForm);
      const title = String(fd.get('editSubTitle') || '').trim();
      const weight = Number(fd.get('editSubWeight')) || 1;
      const estimatedMinutes = Number(fd.get('editSubEstimated')) || 60;
      const note = String(fd.get('editSubNote') || '').trim();

      editingTarget = null;
      const nextProjects = appState.projects.map((p) =>
        p.id === projectId
          ? updateSubTaskDetails(p, subId, { title, weight, estimatedMinutes, note })
          : p
      );
      commitState({ ...appState, projects: nextProjects });
      showToast('✏️ Đã lưu thay đổi đầu việc & ghi chú!', { showUndo: true });
      return;
    }

    // 3. Form Thêm đầu việc nhỏ mới (Sub-bar)
    const addSubForm = e.target.closest('[data-form="add-subtask"]');
    if (!addSubForm) return;
    e.preventDefault();

    const projectId = addSubForm.dataset.projectId;
    const formData = new FormData(addSubForm);
    const title = String(formData.get('subTitle') || '').trim();
    const weight = Number(formData.get('subWeight')) || 1;
    const estimatedMinutes = Number(formData.get('subEstimated')) || 60;
    const note = String(formData.get('subNote') || '').trim();

    if (!title) return;

    const newSub = createSubTask({
      title,
      weight,
      estimatedMinutes,
      note,
      progressPercent: 0,
      spentMinutes: 0
    });

    const nextProjects = appState.projects.map((p) => {
      if (p.id !== projectId) return p;
      return createProject({
        ...p,
        subTasks: [...p.subTasks, newSub],
        updatedAt: Date.now()
      });
    });

    commitState({ ...appState, projects: nextProjects });
    addSubForm.reset();
    showToast(`➕ Đã thêm đầu việc "${newSub.title}"`, { showUndo: true });
  });

  // Điều khiển đóng các Modal
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const modal = document.getElementById(btn.dataset.closeModal);
      modal?.close?.();
    });
  });

  // Mở Modal Tạo Dự Án Mới
  document.getElementById('btnOpenNewProjectModal')?.addEventListener('click', () => {
    document.getElementById('modalNewProject')?.showModal?.();
  });

  // Chọn nhanh màu Swatch trong Modal Tạo Dự Án
  document.querySelectorAll('.color-swatch').forEach((swatch) => {
    swatch.addEventListener('click', () => {
      const colorInput = document.getElementById('inputProjectColor');
      if (colorInput && swatch.dataset.color) {
        colorInput.value = swatch.dataset.color;
      }
    });
  });

  // Submit Tạo Dự Án Mới
  document.getElementById('formNewProject')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = document.getElementById('inputProjectTitle')?.value;
    const mode = document.getElementById('inputProjectMode')?.value;
    const targetHours = Number(document.getElementById('inputProjectTargetHours')?.value) || 10;
    const themeColor = document.getElementById('inputProjectColor')?.value || '#2563eb';

    const newProj = createProject({
      title,
      mode,
      targetHours,
      themeColor,
      subTasks: []
    });

    commitState({
      ...appState,
      filterView: 'active',
      focusedProjectId: appState.focusedProjectId ? newProj.id : null,
      expandedProjectId: newProj.id,
      projects: [newProj, ...appState.projects]
    });

    document.getElementById('formNewProject')?.reset();
    document.getElementById('modalNewProject')?.close?.();
    showToast(`🚀 Đã tạo thanh dự án "${newProj.title}"`);
  });

  // Submit Level Up Dự Án (F07)
  document.getElementById('formLevelUp')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const projectId = document.getElementById('levelUpProjectId')?.value;
    const selectedRadio = document.querySelector('input[name="levelUpAction"]:checked');
    const action = selectedRadio ? selectedRadio.value : 'add_hours';
    const extraHours = Number(document.getElementById('inputLevelUpExtraHours')?.value) || 5;

    const nextProjects = appState.projects.map((p) =>
      p.id === projectId ? levelUpProject(p, { action, extraHours }) : p
    );

    commitState({ ...appState, projects: nextProjects });
    document.getElementById('modalLevelUp')?.close?.();
    showToast(
      action === 'switch_fixed'
        ? '⚖️ Đã chuyển dự án sang Chế độ Lộ trình cố định để chốt giai đoạn cuối!'
        : `🚀 Level Up thành công! Đã mở rộng thêm +${extraHours} giờ mục tiêu.`,
      { showUndo: true }
    );
  });

  // ==================== BỘ ĐẾM NGƯỢC NGÀY (DAY COUNTDOWN DOCK — FEATURE 02) ====================
  const formCountdownEl = document.getElementById('formCountdown');
  const toggleCountdownBtn = document.getElementById('btnToggleCountdownForm');
  const inputCdEditId = document.getElementById('countdownEditId');
  const inputCdTitle = document.getElementById('inputCountdownTitle');
  const inputCdDate = document.getElementById('inputCountdownDate');

  const syncCountdownEmojiUI = (emoji) => {
    countdownSelectedEmoji = emoji || '🎯';
    document.querySelectorAll('.countdown-emoji-btn').forEach((b) => {
      b.classList.toggle('countdown-emoji-btn--active', b.dataset.emoji === countdownSelectedEmoji);
    });
  };

  const openCountdownForm = (editItem = null) => {
    if (!formCountdownEl) return;
    formCountdownEl.hidden = false;
    if (toggleCountdownBtn) {
      toggleCountdownBtn.textContent = '✕ Đóng form';
      toggleCountdownBtn.setAttribute('aria-expanded', 'true');
    }
    if (editItem) {
      if (inputCdEditId) inputCdEditId.value = editItem.id;
      if (inputCdTitle) inputCdTitle.value = editItem.title || '';
      if (inputCdDate) inputCdDate.value = editItem.targetDate || formatDateKey(Date.now() + 30 * 86400000);
      syncCountdownEmojiUI(editItem.emoji || '🎯');
    } else {
      if (inputCdEditId) inputCdEditId.value = '';
      if (inputCdTitle) inputCdTitle.value = '';
      if (inputCdDate) inputCdDate.value = formatDateKey(Date.now() + 30 * 86400000);
      syncCountdownEmojiUI('🎯');
    }
    inputCdTitle?.focus();
  };

  const closeCountdownForm = () => {
    if (!formCountdownEl) return;
    formCountdownEl.hidden = true;
    if (inputCdEditId) inputCdEditId.value = '';
    if (toggleCountdownBtn) {
      toggleCountdownBtn.textContent = '+ Thêm mốc mới';
      toggleCountdownBtn.setAttribute('aria-expanded', 'false');
    }
  };

  toggleCountdownBtn?.addEventListener('click', () => {
    if (!formCountdownEl) return;
    if (formCountdownEl.hidden) {
      openCountdownForm(null);
    } else {
      closeCountdownForm();
    }
  });

  document.getElementById('btnCancelCountdownForm')?.addEventListener('click', () => {
    closeCountdownForm();
  });

  // Chọn nhanh mốc ngày (+7 / +30 / +90 / +365 ngày)
  document.querySelectorAll('.countdown-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const days = Number(btn.dataset.days) || 30;
      if (inputCdDate) {
        inputCdDate.value = formatDateKey(Date.now() + days * 86400000);
      }
      document.querySelectorAll('.countdown-preset-btn').forEach((b) => b.classList.remove('preset-btn--active'));
      btn.classList.add('preset-btn--active');
    });
  });

  // Chọn biểu tượng sự kiện
  document.querySelectorAll('.countdown-emoji-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      syncCountdownEmojiUI(btn.dataset.emoji || '🎯');
    });
  });

  // Lưu (Thêm mới hoặc Cập nhật) Mốc Đếm Ngược Ngày
  formCountdownEl?.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = String(inputCdTitle?.value || '').trim();
    const targetDate = String(inputCdDate?.value || '').trim();
    const editId = String(inputCdEditId?.value || '').trim();
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
      showToast('⚠ Vui lòng nhập tên sự kiện và chọn ngày đích hợp lệ!');
      return;
    }

    const nowMs = Date.now();
    const currentList = Array.isArray(appState.countdowns) ? appState.countdowns : [];
    let nextList;
    let activeId;

    if (editId && currentList.some((c) => c.id === editId)) {
      nextList = currentList.map((c) =>
        c.id === editId
          ? createCountdown({
              ...c,
              title,
              targetDate,
              emoji: countdownSelectedEmoji,
              updatedAt: nowMs
            })
          : c
      );
      activeId = editId;
      showToast(`✏️ Đã cập nhật mốc "${title}"!`, { showUndo: true });
    } else {
      const newCd = createCountdown({
        title,
        targetDate,
        emoji: countdownSelectedEmoji,
        createdAt: nowMs,
        updatedAt: nowMs
      });
      nextList = [newCd, ...currentList];
      activeId = newCd.id;
      showToast(`⏳ Đã thêm mốc đếm ngược "${newCd.title}"!`, { showUndo: true });
    }

    commitState({
      ...appState,
      activeCountdownId: activeId,
      countdowns: nextList
    });
    closeCountdownForm();
  });

  // Tương tác trên danh sách các mốc Đếm Ngược Ngày (Chọn phóng to / Sửa / Xóa)
  document.getElementById('countdownList')?.addEventListener('click', (e) => {
    const actionTarget = e.target.closest('[data-countdown-action]');
    if (!actionTarget) return;
    const cdAction = actionTarget.dataset.countdownAction;
    const cdId = actionTarget.dataset.countdownId;
    if (!cdId) return;

    if (cdAction === 'edit') {
      e.stopPropagation();
      const target = (appState.countdowns || []).find((c) => c.id === cdId);
      if (target) openCountdownForm(target);
      return;
    }

    if (cdAction === 'delete') {
      e.stopPropagation();
      const nextCountdowns = (appState.countdowns || []).filter((c) => c.id !== cdId);
      const nextDeletedCdIds = Array.from(new Set([...(appState.deletedCountdownIds || []), cdId]));
      const nextActiveId = appState.activeCountdownId === cdId
        ? (nextCountdowns[0]?.id || null)
        : appState.activeCountdownId;
      commitState({
        ...appState,
        activeCountdownId: nextActiveId,
        deletedCountdownIds: nextDeletedCdIds,
        countdowns: nextCountdowns
      });
      showToast('🗑 Đã xóa mốc đếm ngược.', { showUndo: true });
      return;
    }

    if (cdAction === 'select') {
      commitState(
        { ...appState, activeCountdownId: cdId },
        { pushCloud: false, recordHistory: false, touchTimestamp: false }
      );
    }
  });

  // Modal Đồng bộ đám mây Firebase Firestore (F11)
  document.getElementById('btnOpenCloudModal')?.addEventListener('click', () => {
    const saved = loadCloudConfig();
    if (saved) {
      const syncKeyEl = document.getElementById('inputSyncKey');
      const projIdEl = document.getElementById('inputFirebaseProjectId');
      const apiKeyEl = document.getElementById('inputFirebaseApiKey');
      const appIdEl = document.getElementById('inputFirebaseAppId');
      if (syncKeyEl) syncKeyEl.value = saved.syncKey || '';
      if (projIdEl) projIdEl.value = saved.projectId || '';
      if (apiKeyEl) apiKeyEl.value = saved.apiKey || '';
      if (appIdEl) appIdEl.value = saved.appId || '';
    }
    const rulesLinkEl = document.getElementById('linkFirebaseRules');
    if (rulesLinkEl) {
      const pid = saved?.projectId ? encodeURIComponent(saved.projectId.trim()) : '';
      rulesLinkEl.href = pid
        ? `https://console.firebase.google.com/project/${pid}/firestore/rules`
        : 'https://console.firebase.google.com/';
    }
    const rulesHelpEl = document.getElementById('cloudRulesHelp');
    if (rulesHelpEl && lastCloudErrorCode === 'permission-denied') {
      rulesHelpEl.open = true;
    }
    document.getElementById('modalCloudSync')?.showModal?.();
  });

  // Nút Sao chép nhanh Firestore Security Rules
  document.getElementById('btnCopyFirestoreRules')?.addEventListener('click', async () => {
    const codeText = document.getElementById('firestoreRulesSnippet')?.textContent || '';
    if (!codeText) return;
    try {
      await navigator.clipboard.writeText(codeText);
      showToast('📋 Đã sao chép Firestore Rules! Hãy dán vào Firebase Console → Rules → Publish.');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = codeText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast('📋 Đã sao chép Firestore Rules!');
    }
  });

  document.getElementById('formCloudSync')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const syncKey = document.getElementById('inputSyncKey')?.value.trim() || '';
    const projectId = document.getElementById('inputFirebaseProjectId')?.value.trim() || '';
    const apiKey = document.getElementById('inputFirebaseApiKey')?.value.trim() || '';
    const appId = document.getElementById('inputFirebaseAppId')?.value.trim() || '';

    const cfg = { syncKey, projectId, apiKey, appId };
    saveCloudConfig(cfg);
    document.getElementById('modalCloudSync')?.close?.();
    await connectCloudIfConfigured(cfg);
  });

  document.getElementById('btnDisconnectCloud')?.addEventListener('click', () => {
    cloudController.disconnect();
    saveCloudConfig(null);
    updateSyncStatusUI({ state: 'offline', message: 'Offline · LocalStorage' });
    document.getElementById('modalCloudSync')?.close?.();
    showToast('Đã chuyển sang chế độ lưu trữ cục bộ Offline.');
  });

  // Nút Kéo & Hợp nhất dữ liệu đám mây thủ công ngay lập tức
  document.getElementById('btnForceSyncNow')?.addEventListener('click', async () => {
    const cfg = loadCloudConfig();
    if (!cfg || !cfg.apiKey || !cfg.projectId || !cfg.syncKey) {
      showToast('⚠ Vui lòng nhập Sync Key & thông tin Firebase trước khi đồng bộ!');
      return;
    }
    showToast('🔄 Đang kéo dữ liệu mới nhất từ đám mây...');
    const remoteData = await cloudController.pullNow();
    if (remoteData === null) {
      await cloudController.pushState(appState);
      showToast('☁️ Đã đẩy dữ liệu hiện tại lên kênh đám mây!');
      document.getElementById('modalCloudSync')?.close?.();
    } else if (remoteData === undefined) {
      if (lastCloudErrorCode === 'permission-denied') {
        const rulesHelpEl = document.getElementById('cloudRulesHelp');
        if (rulesHelpEl) rulesHelpEl.open = true;
        showToast('🔒 Firestore đang chặn quyền (hết hạn Test Mode 30 ngày). Xem hướng dẫn dán Rules ngay bên trên!');
      } else {
        showToast('⚠ Không kết nối được đám mây. Kiểm tra mạng rồi thử lại.');
      }
    } else {
      showToast('✅ Đồng bộ xong — dữ liệu các thiết bị đã khớp.');
      document.getElementById('modalCloudSync')?.close?.();
    }
  });

  // Tự động kéo dữ liệu mới từ Firestore khi người dùng mở lại tab trên điện thoại / máy tính hoặc khi có mạng lại
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      cloudController.pullNow?.();
    }
  });

  window.addEventListener('online', () => {
    cloudController.pullNow?.();
  });

  // Xuất file JSON sao lưu
  document.getElementById('btnExportJson')?.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(appState, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `glowbar_backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('⬇ Đã xuất file JSON sao lưu!');
  });

  // Nhập file JSON (Khôi phục dữ liệu 2 chiều)
  const fileInputEl = document.getElementById('inputImportJsonFile');
  document.getElementById('btnImportJson')?.addEventListener('click', () => {
    fileInputEl?.click();
  });

  fileInputEl?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.projects)) {
        showToast('⚠ File JSON không đúng định dạng sao lưu của GlowBar!');
        fileInputEl.value = '';
        return;
      }
      const normalized = normalizeAppState(parsed);
      commitState(normalized, { pushCloud: true, recordHistory: true });
      document.getElementById('modalCloudSync')?.close?.();
      showToast(`✅ Đã nhập thành công ${normalized.projects.length} dự án từ file JSON!`, { showUndo: true });
    } catch (err) {
      console.error('[Import JSON] Lỗi đọc file:', err);
      showToast('⚠ Không thể đọc file JSON. Vui lòng kiểm tra lại file!');
    } finally {
      fileInputEl.value = '';
    }
  });

  // Khôi phục dữ liệu mẫu
  document.getElementById('btnResetDemoData')?.addEventListener('click', () => {
    const seed = createDefaultSeedState();
    commitState(seed);
    document.getElementById('modalCloudSync')?.close?.();
    showToast('↺ Đã khôi phục dữ liệu mẫu ban đầu.', { showUndo: true });
  });
}

function updateSyncStatusUI({ state, message, code = null }) {
  lastCloudErrorCode = state === 'error' ? code : null;
  const dot = document.getElementById('syncStatusDot');
  const txt = document.getElementById('syncStatusText');
  if (dot) dot.dataset.state = state;
  if (txt) txt.textContent = message;

  const rulesHelpEl = document.getElementById('cloudRulesHelp');
  if (rulesHelpEl) {
    const isPermErr = state === 'error' && code === 'permission-denied';
    rulesHelpEl.classList.toggle('cloud-rules-help--alert', isPermErr);
    if (isPermErr) {
      rulesHelpEl.open = true;
    }
  }
}

/**
 * Tạo "dấu vân tay" gọn của phần dữ liệu đồng bộ để biết bản hợp nhất có thực sự thay đổi hay không.
 * Nếu không đổi → bỏ qua render lại (tránh mất chữ người dùng đang gõ dở & tránh toast thừa).
 * @param {Object} state
 * @returns {string}
 */
function computeStateSignature(state) {
  return JSON.stringify([
    (state?.projects || []).map((p) => [p.id, p.updatedAt, p.pinned, p.archived]),
    state?.deletedProjectIds || [],
    (state?.countdowns || []).map((c) => [c.id, c.updatedAt, c.targetDate, c.title, c.emoji]),
    state?.deletedCountdownIds || [],
    state?.activityLog || {}
  ]);
}

async function connectCloudIfConfigured(cfg = loadCloudConfig()) {
  if (!cfg || !cfg.apiKey || !cfg.projectId || !cfg.syncKey) {
    updateSyncStatusUI({ state: 'offline', message: 'Offline · LocalStorage' });
    return;
  }

  cloudController.disconnect();
  cloudController = await initCloudSync(
    {
      apiKey: cfg.apiKey,
      projectId: cfg.projectId,
      appId: cfg.appId
    },
    cfg.syncKey,
    (remoteState) => {
      const merged = mergeRemoteState(appState, remoteState);
      const needPushBack = hasUnpushedLocalChanges(remoteState, merged);
      const changed = computeStateSignature(merged) !== computeStateSignature(appState);
      if (changed) {
        appState = saveLocalState(merged);
        applyThemeUI(appState.theme);
        renderDashboard(appState);
        showToast('☁️ Đã đồng bộ dữ liệu mới từ thiết bị khác!');
      }
      if (needPushBack) {
        cloudController.pushState(appState);
      }
    },
    (status) => updateSyncStatusUI(status)
  );

  // Pull-Before-Push: Kéo dữ liệu trên Firestore về hợp nhất trước, tuyệt đối không ghi đè mù khi mới mở web
  const initialRemote = await cloudController.pullNow();
  if (initialRemote === null) {
    // Chỉ khi phòng đồng bộ trên đám mây hoàn toàn trống (mới tạo lần đầu) thì mới đẩy trạng thái cục bộ lên
    await cloudController.pushState(appState);
  }
}

/**
 * Khởi tạo ứng dụng và đăng ký Service Worker PWA (M09, F12)
 */
export function initApp() {
  applyThemeUI(appState.theme);
  renderDashboard(appState);
  bindEvents();
  connectCloudIfConfigured();

  if (countdownTickInterval) clearInterval(countdownTickInterval);
  countdownTickInterval = setInterval(() => {
    if (Array.isArray(appState.countdowns) && appState.countdowns.length > 0) {
      updateCountdownHeroClock(appState);
    }
  }, 1000);

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
}
