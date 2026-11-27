/**
 * Kiểm thử M05 (`src/core/calculator.js`)
 * Chứng minh: AC01, AC02, AC03, AC05, C02, E01–E05, R102, R103
 */

import { describe, it, assert } from './test-harness.js';
import { createProject, createCountdown, formatDateKey } from '../src/core/models.js';
import {
  calculateMasterProgress,
  applyQuickAction,
  applyTimerMinutes,
  levelUpProject,
  updateProjectDetails,
  updateSubTaskDetails,
  cloneProjectTemplate,
  reorderSubTasks,
  togglePinProject,
  toggleArchiveProject,
  checkProjectFrozen,
  forecastProjectCompletion,
  calculateStreakAndHeatmap,
  splitSubTasksByCompletion,
  filterVisibleProjects,
  calculateCountdownStatus
} from '../src/core/calculator.js';

describe('M05 · calculator.js — Lõi tính toán 2 chế độ & Level Up', () => {
  it('[AC01, F05, E01] Tính chính xác trung bình trọng số ở chế độ Fixed & xử lý dự án rỗng', () => {
    const emptyProj = createProject({ title: 'Rỗng', mode: 'fixed', subTasks: [] });
    assert.equal(calculateMasterProgress(emptyProj).percent, 0);

    const fixedProj = createProject({
      title: 'Dự án Fixed',
      mode: 'fixed',
      subTasks: [
        { id: 'a', title: 'Việc A', weight: 1, progressPercent: 50 },
        { id: 'b', title: 'Việc B', weight: 3, progressPercent: 100 }
      ]
    });
    const res = calculateMasterProgress(fixedProj);
    assert.equal(res.percent, 87.5, '(1*50 + 3*100)/4 phải bằng 87.5%');
  });

  it('[AC02, F06, C02] Chế độ Quỹ thời gian (Time Pool) không bị tụt % khi thêm việc mới', () => {
    const poolProj = createProject({
      title: 'Dự án Time Pool 10h',
      mode: 'time_pool',
      targetHours: 10, // 600 phút
      subTasks: [
        { id: 's1', title: 'Việc 1', spentMinutes: 150, progressPercent: 100 }
      ]
    });
    const beforeAdd = calculateMasterProgress(poolProj);
    assert.equal(beforeAdd.percent, 25, '150 / 600 phút = 25.0%');

    // Thêm Việc 2 và Việc 3 mới phát sinh (0 phút)
    const afterAddProj = createProject({
      ...poolProj,
      subTasks: [
        ...poolProj.subTasks,
        { id: 's2', title: 'Việc mới phát sinh 2', spentMinutes: 0, progressPercent: 0 },
        { id: 's3', title: 'Việc mới phát sinh 3', spentMinutes: 0, progressPercent: 0 }
      ]
    });
    const afterAdd = calculateMasterProgress(afterAddProj);
    assert.equal(afterAdd.percent, 25, 'C02: Thêm việc mới không làm tụt 25.0% đã tích lũy');
  });

  it('[AC03, F07, E04, E05] Kích hoạt Level Up khi đạt 100% quỹ giờ và nâng cấp mục tiêu / đổi chế độ', () => {
    const poolAt100 = createProject({
      title: 'Dự án Chạm Đỉnh',
      mode: 'time_pool',
      targetHours: 10, // 600 phút
      level: 1,
      subTasks: [
        { id: 's1', title: 'Việc 1', weight: 1, spentMinutes: 450, progressPercent: 100 },
        { id: 's2', title: 'Việc C còn dở', weight: 1, spentMinutes: 150, progressPercent: 40 }
      ]
    });

    const check = calculateMasterProgress(poolAt100);
    assert.equal(check.percent, 100);
    assert.equal(check.isLevelUpReady, true, 'Phải bật cờ isLevelUpReady khi đạt 100% mà còn việc < 100%');

    // Cách 1: Cộng thêm +5h (targetHours = 15h = 900 phút, level = 2)
    const leveledAddHours = levelUpProject(poolAt100, { action: 'add_hours', extraHours: 5 });
    assert.equal(leveledAddHours.level, 2);
    assert.equal(leveledAddHours.targetHours, 15);
    const recalcPool = calculateMasterProgress(leveledAddHours);
    assert.equal(recalcPool.percent, 66.7, '600 / 900 phút = 66.7%');
    assert.equal(recalcPool.isLevelUpReady, false);

    // Cách 2 (E05): Chuyển sang chế độ cố định (switch_fixed)
    const leveledFixed = levelUpProject(poolAt100, { action: 'switch_fixed' });
    assert.equal(leveledFixed.mode, 'fixed');
    assert.equal(calculateMasterProgress(leveledFixed).percent, 70, '(100 + 40)/2 = 70%');
  });

  it('[AC05, F10, E03, R102] Nút cộng nhanh (+10%, +25%, 100%) kẹp trần ở 100% và đảm bảo tính bất biến', () => {
    const orig = createProject({
      title: 'Test Quick Action',
      mode: 'time_pool',
      targetHours: 2,
      subTasks: [
        { id: 'sub1', title: 'Việc 1', estimatedMinutes: 100, progressPercent: 85, spentMinutes: 85 }
      ]
    });

    const updated = applyQuickAction(orig, 'sub1', 25);
    assert.equal(orig.subTasks[0].progressPercent, 85, 'R102: Không làm biến đổi object gốc');
    assert.equal(updated.subTasks[0].progressPercent, 100, 'E03: Kẹp trần ở 100%');
    assert.equal(updated.subTasks[0].spentMinutes, 100, 'E03: Chỉ cộng đúng 15 phút còn thiếu, không cộng dư 25 phút');

    const afterTimer = applyTimerMinutes(orig, 'sub1', 10);
    assert.equal(afterTimer.subTasks[0].spentMinutes, 95);
    assert.equal(afterTimer.subTasks[0].progressPercent, 95);

    // Hoàn tác / Giảm tiến độ (delta âm) khi lỡ bấm nhầm
    const rollbacked = applyQuickAction(updated, 'sub1', -15);
    assert.equal(rollbacked.subTasks[0].progressPercent, 85, 'Giảm đúng 15% khi lỡ bấm nhầm');
    assert.equal(rollbacked.subTasks[0].spentMinutes, 85, 'Quy đổi giảm đúng 15 phút');
  });

  it('Sửa tại chỗ, Ghi chú nhanh, Nhân bản mẫu & Kéo thả sắp xếp đảm bảo bất biến (R102)', () => {
    const base = createProject({
      id: 'p1',
      title: 'Dự án Gốc',
      mode: 'time_pool',
      targetHours: 10,
      subTasks: [
        { id: 's1', title: 'Việc 1', weight: 2, estimatedMinutes: 60, progressPercent: 80, spentMinutes: 48, note: 'Ghi chú 1' },
        { id: 's2', title: 'Việc 2', weight: 4, estimatedMinutes: 120, progressPercent: 50, spentMinutes: 60, note: '' }
      ]
    });

    const editedProj = updateProjectDetails(base, { title: 'Dự án Đã Đổi Tên', targetHours: 20 });
    assert.equal(editedProj.title, 'Dự án Đã Đổi Tên');
    assert.equal(editedProj.targetHours, 20);
    assert.equal(base.title, 'Dự án Gốc', 'Bất biến object gốc');

    const editedSub = updateSubTaskDetails(base, 's2', {
      title: 'Việc 2 Mới',
      weight: 5,
      estimatedMinutes: 90,
      note: 'https://docs.example.com'
    });
    assert.equal(editedSub.subTasks[1].title, 'Việc 2 Mới');
    assert.equal(editedSub.subTasks[1].weight, 5);
    assert.equal(editedSub.subTasks[1].note, 'https://docs.example.com');

    const reordered = reorderSubTasks(base, 0, 1);
    assert.equal(reordered.subTasks[0].id, 's2');
    assert.equal(reordered.subTasks[1].id, 's1');

    const cloned = cloneProjectTemplate(base);
    assert.ok(cloned.id !== base.id);
    assert.ok(cloned.title.includes('(Bản sao)'));
    assert.equal(cloned.subTasks.length, 2);
    assert.equal(cloned.subTasks[0].weight, 2);
    assert.equal(cloned.subTasks[0].progressPercent, 0, 'Nhân bản mẫu phải reset tiến độ về 0%');
    assert.equal(cloned.subTasks[0].spentMinutes, 0);
  });

  it('Ghim tối đa 3 dự án, Lưu trữ, Cảnh báo đóng băng (>= 3 ngày) & Dự báo đích (ETA) & Streak Heatmap', () => {
    const list = [
      createProject({ id: 'p1', title: 'P1', pinned: true }),
      createProject({ id: 'p2', title: 'P2', pinned: true }),
      createProject({ id: 'p3', title: 'P3', pinned: true }),
      createProject({ id: 'p4', title: 'P4', pinned: false })
    ];

    const overPin = togglePinProject(list, 'p4', 3);
    assert.equal(overPin.success, false);
    assert.equal(overPin.reason, 'MAX_PINNED_REACHED');

    const unpinP1 = togglePinProject(list, 'p1', 3);
    assert.equal(unpinP1.success, true);
    assert.equal(unpinP1.pinnedState, false);

    const archived = toggleArchiveProject(list[0]);
    assert.equal(archived.archived, true);
    assert.equal(archived.pinned, false, 'Lưu trữ tự động bỏ ghim');

    const nowMs = Date.now();
    const twoDaysAgo = nowMs - 2 * 86400000;
    const threeDaysAgo = nowMs - 3 * 86400000;
    const tenDaysAgo = nowMs - 10 * 86400000;

    const warmProj = createProject({
      title: 'Dự án Mới 2 Ngày',
      createdAt: twoDaysAgo,
      updatedAt: twoDaysAgo,
      lastProgressAt: twoDaysAgo,
      subTasks: [{ title: 'Chưa xong', progressPercent: 20 }]
    });
    assert.equal(checkProjectFrozen(warmProj, nowMs, 3).isFrozen, false, 'Chưa đủ 3 ngày thì chưa đóng băng');

    const freezeProj3Days = createProject({
      title: 'Dự án Đủ 3 Ngày',
      createdAt: threeDaysAgo,
      updatedAt: threeDaysAgo,
      lastProgressAt: threeDaysAgo,
      subTasks: [{ title: 'Chưa xong', progressPercent: 20 }]
    });
    const frozen3 = checkProjectFrozen(freezeProj3Days, nowMs, 3);
    assert.equal(frozen3.isFrozen, true, 'Đủ 3 ngày (>= 3) phải bắt đầu cảnh báo đóng băng');
    assert.equal(frozen3.idleDays, 3);

    const coldProj = createProject({
      title: 'Dự án Nguội 10 Ngày',
      createdAt: tenDaysAgo,
      updatedAt: tenDaysAgo,
      lastProgressAt: tenDaysAgo,
      subTasks: [{ title: 'Chưa xong', progressPercent: 20 }]
    });
    const frozenStatus = checkProjectFrozen(coldProj, nowMs, 3);
    assert.equal(frozenStatus.isFrozen, true);
    assert.equal(frozenStatus.idleDays, 10);

    const activeProj = createProject({
      title: 'Dự án Đang Tăng Tốc',
      mode: 'time_pool',
      targetHours: 10, // 600 phút
      createdAt: nowMs - 2 * 86400000,
      progressHistory: [
        { date: formatDateKey(nowMs), deltaMinutes: 200, deltaPercent: 33.3 }
      ],
      subTasks: [{ title: 'Đang làm', spentMinutes: 200, progressPercent: 50 }]
    });
    const forecast = forecastProjectCompletion(activeProj, nowMs);
    assert.equal(forecast.status, 'active');
    assert.ok(forecast.daysRemaining > 0);
    assert.ok(forecast.label.includes('Dự kiến đích'));

    const streakRes = calculateStreakAndHeatmap(
      {
        [formatDateKey(nowMs - 2 * 86400000)]: { count: 1, minutes: 25 },
        [formatDateKey(nowMs - 86400000)]: { count: 2, minutes: 50 },
        [formatDateKey(nowMs)]: { count: 1, minutes: 30 }
      },
      nowMs,
      28
    );
    assert.equal(streakRes.currentStreak, 3);
    assert.equal(streakRes.cells.length, 28);
  });

  it('[V2.4 · 01] Tách đầu việc Đang làm & Ngăn kéo Đã hoàn thành giữ nguyên chỉ số gốc (R102)', () => {
    const subs = [
      { id: 's1', title: 'HSK1.9', progressPercent: 100 },
      { id: 's2', title: 'HSK1.10', progressPercent: 100 },
      { id: 's3', title: 'HSK1.11', progressPercent: 20 }
    ];
    const { active, completed } = splitSubTasksByCompletion(subs);
    assert.equal(active.length, 1, 'Chỉ có 1 đầu việc đang làm');
    assert.equal(active[0].subTask.id, 's3');
    assert.equal(active[0].originalIndex, 2, 'Giữ nguyên chỉ số gốc trong mảng');
    assert.equal(completed.length, 2, 'Có 2 đầu việc đã hoàn thành vào ngăn kéo');
    assert.equal(completed[0].originalIndex, 0);
    assert.equal(completed[1].originalIndex, 1);
  });

  it('[V2.4 · 02] Bộ Đếm Ngược Ngày (Countdown) tính đúng số ngày theo giờ địa phương cho Tương lai / Hôm nay / Quá khứ (R103)', () => {
    const nowMs = new Date(2026, 10, 28, 14, 30, 0, 0).getTime(); // 28/11/2026 14:30 local
    const futureCd = createCountdown({
      title: 'Thi HSK1',
      targetDate: '2026-12-08',
      createdAt: new Date(2026, 10, 18, 0, 0, 0, 0).getTime()
    });
    const futureRes = calculateCountdownStatus(futureCd, nowMs);
    assert.equal(futureRes.status, 'upcoming');
    assert.equal(futureRes.daysRemaining, 10, 'Từ 28/11 đến 08/12 phải đúng 10 ngày');
    assert.equal(futureRes.formattedTargetDate, '08/12/2026');
    assert.ok(futureRes.progressPercent >= 0 && futureRes.progressPercent <= 100);

    const todayCd = createCountdown({ title: 'Ngày thi', targetDate: '2026-11-28' });
    const todayRes = calculateCountdownStatus(todayCd, nowMs);
    assert.equal(todayRes.status, 'today');
    assert.equal(todayRes.daysRemaining, 0);
    assert.equal(todayRes.progressPercent, 100);

    const pastCd = createCountdown({ title: 'Mốc đã qua', targetDate: '2026-11-25' });
    const pastRes = calculateCountdownStatus(pastCd, nowMs);
    assert.equal(pastRes.status, 'past');
    assert.equal(pastRes.daysRemaining, -3);
    assert.equal(pastRes.absDays, 3);
  });

  it('[V2.4 · 03] Lọc chế độ xem riêng 1 dự án (Single-Project Focus) & Tìm kiếm theo từ khóa', () => {
    const p1 = createProject({ id: 'p1', title: 'Khóa Luận Tốt Nghiệp', subTasks: [{ title: 'AI Model' }] });
    const p2 = createProject({ id: 'p2', title: 'Từ vựng H1', subTasks: [{ title: 'HSK1.11' }] });
    const list = [p1, p2];

    const focused = filterVisibleProjects(list, { focusedProjectId: 'p2' });
    assert.equal(focused.isFocusMode, true);
    assert.equal(focused.items.length, 1, 'Chế độ xem riêng chỉ hiển thị duy nhất 1 dự án');
    assert.equal(focused.items[0].id, 'p2');

    const searched = filterVisibleProjects(list, { searchQuery: 'hsk1.11' });
    assert.equal(searched.isFocusMode, false);
    assert.equal(searched.items.length, 1, 'Tìm kiếm khớp theo tên đầu việc con');
    assert.equal(searched.items[0].id, 'p2');

    const fallback = filterVisibleProjects(list, { focusedProjectId: 'non_existent' });
    assert.equal(fallback.isFocusMode, false);
    assert.equal(fallback.items.length, 2, 'Tự quay về hiển thị toàn bộ khi ID không tồn tại');
  });
});

