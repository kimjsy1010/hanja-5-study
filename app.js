(() => {
  const {modes, goal, prepare, emptyProgress, parseProgress, readProgress, streak, completed, makeQuestion,
    reviewSize, startReview, rewardPlan, scoreAnswer, earnings, totalEarned, markId} = HanjaQuiz;
  const withdrawalUnit = 1000;
  const withdrawalDate = new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul",
  });
  // Existing progress and reward totals are stored once for the first 250 characters.
  const progressGroups = [
    {id: "grade5", label: "5급", raw: window.HANJA_DATA},
    ...Object.entries(window.HANJA_LEVEL_DATA ?? {}).map(([id, raw]) => ({id, label: raw[0].grade, raw})),
  ].map(({id, label, raw}) => ({
    id, label, entries: prepare(raw), legacy: id === "grade5",
    key: id === "grade5" ? "hanja-five-progress-v1" : `hanja-progress-${id}-v1`,
  }));
  const [basic, ...advanced] = progressGroups;
  const basicGrades = [
    ["grade8", "8급"], ["grade7", "7급"], ["grade6", "6급"], ["jun5", "준5급"], ["grade5", "5급"],
  ].map(([id, label]) => ({
    id, label, group: basic, entries: basic.entries.filter(entry => entry.grade === label),
  }));
  const grades = [
    ...basicGrades,
    ...advanced.map(group => ({id: group.id, label: group.label, group, entries: group.entries})),
  ];
  let grade = null;
  let entries = [];
  const app = document.getElementById("app");
  const home = document.getElementById("home-template");
  const libraryButton = document.getElementById("open-library");
  const learnerControls = document.getElementById("learner-controls");
  const profileSwitch = document.getElementById("profile-switch");
  const currentLearner = document.getElementById("current-learner");
  const mastery = document.getElementById("header-mastery");
  const cloudPanel = document.getElementById("cloud-panel");
  const cloudStatus = document.getElementById("cloud-status");
  const cloudMessage = document.getElementById("cloud-message");
  const cloudAction = document.getElementById("cloud-action");
  const cloudRetry = document.getElementById("cloud-retry");
  const cloudImport = document.getElementById("cloud-import");
  let progress = emptyProgress();
  let storageAvailable = true;
  const memoryProgress = new Map();
  let account = {phase: "guest", uid: null};
  let cloud;
  let cloudBusy = false;
  let view = "grades";
  let question;
  let options = [];
  let busy = false;
  let answered = false;
  let withdrawalMessage = "";

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function button(label, className, action) {
    const element = node("button", className, label);
    element.type = "button";
    element.addEventListener("click", action);
    return element;
  }

  function loadGuest(target) {
    if (!target) return null;
    if (!storageAvailable) return memoryProgress.get(target.id) ?? null;
    try {
      return parseProgress(localStorage.getItem(target.key), target.entries);
    } catch {
      storageAvailable = false;
      return memoryProgress.get(target.id) ?? null;
    }
  }

  function refreshProgress() {
    if (!account.uid && grade) refreshGuest(grade.group);
    progress = progressFor(grade?.group) ?? emptyProgress();
  }

  function refreshGuest(target) {
    memoryProgress.set(target.id, loadGuest(target) ?? emptyProgress());
  }

  function progressFor(target) {
    if (!target || account.phase === "initializing") return null;
    return account.uid ? account.progressByLevel?.[target.id] : memoryProgress.get(target.id);
  }

  function gradeStates() {
    const states = new Map();
    let locked = false;
    for (const candidate of grades) {
      const saved = progressFor(candidate.group);
      const known = saved ? completed(candidate.entries, saved).length : null;
      const done = known === candidate.entries.length;
      states.set(candidate, {known, done, locked});
      // Earlier versions allowed out-of-order study. A later result cannot skip a gap.
      if (!done) locked = true;
    }
    return states;
  }

  function guestGradeProgress() {
    const saved = loadGuest(grade.group);
    if (!saved) return null;
    const selected = readProgress(saved, grade.entries);
    for (const mode of Object.keys(modes)) {
      for (const {id} of grade.entries) {
        if (selected.marks[grade.label]?.includes(markId(id, mode, 1))) selected[mode][id] ??= 0;
      }
    }
    return selected;
  }

  async function storeAnswer(active, selected) {
    const target = grade.group;
    const correct = selected.id === active.answer.id;
    if (account.uid) {
      if (account.phase !== "ready") throw new Error("Study account unavailable.");
      const result = await cloud.answer(target, active.mode, active.answer.id, correct, true);
      return {correct, ...result};
    }
    const update = () => {
      const local = loadGuest(target) ?? emptyProgress();
      const result = scoreAnswer(local, active.mode, active.answer, correct);
      memoryProgress.set(target.id, local);
      if (grade?.group === target && !account.uid) progress = local;
      if (storageAvailable) {
        try {
          localStorage.setItem(target.key, JSON.stringify(local));
        } catch {
          storageAvailable = false;
        }
      }
      return {correct, ...result};
    };
    if (navigator.locks && location.protocol !== "file:") {
      return navigator.locks.request(target.key, update);
    }
    return update();
  }

  function earnedTotal(snapshots = progressGroups.map(progressFor)) {
    return snapshots.every(Boolean)
      ? snapshots.reduce((sum, saved) => sum + totalEarned(saved), 0)
      : null;
  }

  function won(amount) {
    return amount == null ? "—" : amount.toLocaleString("ko-KR") + "원";
  }

  function withdrawalSummary(total) {
    const withdrawn = account.uid ? account.withdrawals?.total : 0;
    // Progress and withdrawal updates arrive separately from other devices.
    const balance = total == null || withdrawn == null || total < withdrawn ? null : total - withdrawn;
    const max = Math.floor((balance ?? 0) / withdrawalUnit) * withdrawalUnit;
    return {withdrawn, balance, max};
  }

  function updateWallet(total) {
    const {withdrawn, balance, max} = withdrawalSummary(total);
    const note = app.querySelector("[data-withdrawal-note]");
    app.querySelector("[data-withdrawn]").textContent = won(withdrawn);
    app.querySelector("[data-balance]").textContent = won(balance);
    app.querySelector("[data-withdraw]").disabled =
      !cloud || account.phase !== "ready" || account.withdrawals?.status !== "ready" || max < withdrawalUnit;
    app.querySelector("[data-withdrawal-history]").disabled =
      account.phase === "initializing" || Boolean(account.uid && account.withdrawals?.status !== "ready");
    note.textContent = withdrawalMessage || (account.phase === "initializing"
      ? "계정 연결을 확인하는 중이에요."
      : !account.uid
      ? "출금 기록을 저장하려면 Google로 로그인하세요."
      : account.withdrawals?.status === "error"
      ? "출금 기록을 불러오지 못했어요. 새로고침해 주세요."
      : balance == null
      ? "출금 잔액을 확인하는 중이에요."
      : "1,000원 단위로 출금할 수 있어요.");
  }

  function updateHeader() {
    learnerControls.hidden = !account.profile;
    learnerControls.dataset.profile = account.profile ?? "";
    profileSwitch.disabled = account.phase !== "ready" || cloudBusy || (view === "quiz" && busy);
    const name = account.names?.[account.profile] ?? "";
    if (currentLearner.textContent !== name) currentLearner.textContent = name;
    document.getElementById("brand").setAttribute("aria-label",
      view === "profiles" ? "한자 마스터 프로필 선택" : "한자 마스터 급수 선택");
    libraryButton.hidden = !grade;
    libraryButton.disabled = !canStudy();
    const current = progressFor(grade?.group);
    mastery.textContent = current ? completed(entries, current).length : "—";
    const total = earnedTotal();
    for (const number of app.querySelectorAll("[data-correct]")) {
      const field = number.dataset.correct;
      const amount = field === "total" ? total : (current ? earnings(current, grade.label, field) : null);
      number.textContent = won(amount);
    }
    if (view === "profiles") {
      updateProfileCards();
    } else if (view === "grades") {
      updateWallet(total);
      const states = gradeStates();
      for (const [candidate, {known, done, locked}] of states) {
        const card = app.querySelector(`[data-grade="${candidate.id}"]`);
        const showLock = locked && known !== null;
        const select = card.querySelector(".grade-select");
        select.disabled = locked || known === null;
        card.classList.toggle("grade-next", !select.disabled && !done);
        card.classList.toggle("grade-done", done && !locked);
        card.classList.toggle("grade-locked", showLock);
        card.querySelector(".grade-complete").hidden = !done || locked;
        card.querySelector(".grade-lock").hidden = !showLock;
        card.querySelector(".grade-requirement").hidden = !showLock;
        card.querySelector(".grade-mastery").hidden = showLock && !known;
        card.querySelector(".grade-scope").hidden = showLock && known > 0;
        card.querySelector("[data-grade-mastery]").textContent = known ?? "—";
        card.querySelector("progress").value = known ?? 0;
      }
      syncCardReviews(states);
    }
  }

  function storageNotice() {
    if (account.uid) return node("p", "storage-note", "같은 Google 계정으로 로그인하면 다른 기기에서도 이어서 공부할 수 있습니다.");
    return node("p", "storage-note", storageAvailable
      ? "학습 진도는 이 브라우저에 저장됩니다."
      : "이 브라우저에 진도를 저장할 수 없습니다. 이 창을 닫으면 현재 기록이 사라집니다.");
  }

  function setView(name, ...children) {
    view = name;
    app.replaceChildren(...children);
    updateHeader();
  }

  function focus(element) {
    element.tabIndex = -1;
    element.focus();
  }

  async function manageChildren(event) {
    const trigger = event.currentTarget;
    if (trigger.disabled || !cloud || account.phase !== "ready" || account.profile !== null) return;
    trigger.disabled = true;
    trigger.textContent = "계정 확인 중…";
    cloudMessage.hidden = true;
    let gate;
    try {
      gate = await cloud.verifyParent();
    } catch (error) {
      if (!trigger.isConnected) return;
      cloudMessage.hidden = false;
      cloudMessage.textContent = error.code === "auth/popup-blocked"
        ? "Google 계정 확인을 위해 팝업을 허용해 주세요."
        : "현재 로그인한 Google 계정을 다시 확인해야 자녀를 관리할 수 있어요.";
      return;
    } finally {
      trigger.disabled = false;
      trigger.textContent = "자녀 관리";
    }
    if (!trigger.isConnected || account.profile !== null) return;
    const dialog = node("dialog", "withdraw-dialog profile-editor");
    const title = node("h2", "", "자녀 관리");
    title.id = "family-title";
    const toolbar = node("div", "profile-tools");
    const close = button("닫기", "quiet", () => dialog.close());
    const toolbarActions = node("div", "family-actions");
    toolbarActions.append(button("PIN 변경", "quiet", () => showPin(true)), close);
    toolbar.append(title, toolbarActions);
    const body = node("div", "family-body");
    const status = node("p", "family-status");
    status.setAttribute("role", "status");
    let saving = false;
    let editing = false;
    function lock(message) {
      if (!dialog.open) return;
      dialog.close();
      cloudMessage.textContent = message;
      cloudMessage.hidden = false;
    }

    function showPin(change) {
      if (saving) return;
      dialog.classList.remove("family-manager");
      dialog.classList.add("pin-gate");
      dialog.setAttribute("aria-labelledby", "pin-title");
      const heading = node("h2");
      heading.id = "pin-title";
      const hint = node("p", "pin-hint");
      const dots = node("div", "pin-dots");
      dots.setAttribute("role", "img");
      const notice = node("p", "pin-message");
      notice.setAttribute("role", "status");
      const pad = node("div", "pin-pad");
      let step = change ? "current" : gate.setup ? "setup" : "unlock";
      let digits = "", first = "";
      const labels = {
        setup:["관리자 PIN 설정", "이 계정에서 사용할 숫자 4자리를 정해 주세요."],
        unlock:["관리자 PIN 입력", "자녀 관리를 열려면 숫자 4자리를 입력해 주세요."],
        current:["현재 PIN 확인", "지금 쓰는 관리자 PIN을 입력해 주세요."],
        new:["새 PIN 설정", "새로 사용할 숫자 4자리를 정해 주세요."],
        repeat:["한 번 더 입력", "방금 입력한 숫자 4자리를 다시 눌러 주세요."],
      };
      function refresh(message = "") {
        [heading.textContent, hint.textContent] = labels[step];
        dots.setAttribute("aria-label", "4자리 중 " + digits.length + "자리 입력");
        dots.replaceChildren(...Array.from({length:4}, (_, i) => node("span", i < digits.length ? "filled" : "")));
        notice.textContent = message;
        for (const key of pad.children) key.disabled = saving;
        // Disabling a tapped key during verification moves keyboard focus to the page.
        if (!saving && dialog.open && !dialog.contains(document.activeElement)) focus(heading);
      }
      async function enter(key) {
        if (saving || !dialog.open || !pad.isConnected) return;
        if (key === "지우기") digits = digits.slice(0, -1);
        else digits += key;
        if (digits.length !== 4) return refresh();
        const value = digits;
        digits = "";
        if (step === "setup" || step === "new") {
          first = value;
          step = "repeat";
          return refresh();
        }
        if (step === "repeat" && value !== first) {
          first = "";
          step = change ? "new" : "setup";
          return refresh("두 번호가 달라요. 다시 정해 주세요.");
        }
        saving = true;
        first = "";
        refresh("확인 중…");
        try {
          if (change && step === "repeat") {
            await cloud.changePin(value);
            if (dialog.open) lock("관리자 PIN을 변경했어요. 새 PIN으로 다시 열어 주세요.");
            return;
          }
          await cloud.unlockManager(value, step === "repeat");
          if (!dialog.open) return;
          if (step === "current") {
            step = "new";
            return;
          }
          dialog.onkeydown = null;
          dialog.classList.remove("pin-gate");
          dialog.classList.add("family-manager");
          dialog.setAttribute("aria-labelledby", "family-title");
          dialog.replaceChildren(toolbar, body, status);
          if (gate.setup) status.textContent = "관리자 PIN을 설정했어요.";
          saving = false;
          render();
          close.focus();
        } catch (error) {
          if (!dialog.open) return;
          if (error.message === "wrong-pin") {
            saving = false;
            refresh("번호가 맞지 않아요. " + error.remaining + "번 더 입력할 수 있어요.");
          } else if (error.message === "pin-locked") {
            lock("PIN 입력이 잠겼어요. 다섯 번째 오류로부터 5분 후 다시 시도해 주세요.");
          } else if (error.message === "pin-changed") {
            lock("다른 기기에서 PIN을 설정하거나 바꿨어요. 자녀 관리를 다시 열어 주세요.");
          } else {
            lock("PIN을 확인하지 못했어요. 연결을 확인하고 자녀 관리를 다시 열어 주세요.");
          }
        } finally {
          saving = false;
          if (dialog.open && pad.isConnected && step === "new") refresh();
        }
      }
      for (const key of ["1","2","3","4","5","6","7","8","9","취소","0","지우기"]) {
        pad.append(button(key, key.length > 1 ? "pin-action" : "", () =>
          key === "취소" ? dialog.close() : enter(key)));
      }
      dialog.onkeydown = event => {
        if (event.altKey || event.metaKey || event.ctrlKey || event.repeat) return;
        if (/^[0-9]$/.test(event.key) || event.key === "Backspace") {
          event.preventDefault();
          enter(event.key === "Backspace" ? "지우기" : event.key);
        }
      };
      dialog.replaceChildren(heading, hint, dots, notice, pad);
      refresh();
      focus(heading);
    }
    function render() {
      if (saving || editing || !dialog.open || dialog.classList.contains("pin-gate")) return;
      if (account.phase !== "ready") return dialog.close();
      const active = node("div", "family-list");
      const archived = node("div", "family-list");
      const hidden = account.archived;
      const ids = Object.keys(account.names);
      for (const id of ids) {
        const name = account.names[id];
        const removed = hidden.includes(id);
        const item = node("div", "family-item");
        const controls = node("div", "family-actions");
        const action = (label, key) => {
          const control = button(label, "quiet", () => edit(key, id));
          control.setAttribute("aria-label", name + " " + label);
          return control;
        };
        if (removed) controls.append(action("복원", "restore"));
        else controls.append(action("이름 변경", "rename"), action("목록에서 빼기", "archive"));
        item.append(node("strong", "", name), controls);
        (removed ? archived : active).append(item);
      }
      const add = button("+ 자녀 추가", "primary", () => edit("add"));
      const row = node("div", "profile-tools");
      row.append(node("h3", "", "공부하는 자녀 " + (ids.length - hidden.length) + "명"), add);
      body.replaceChildren(row, active);
      if (hidden.length) body.append(node("h3", "", "보관 중 " + hidden.length + "명"), archived);
      body.append(node("p", "family-note", "목록에서 빼도 학습과 복습 진도, 적립금, 출금 내역은 보관돼요."));
    }

    function edit(action, id) {
      const original = account;
      const name = id ? account.names[id] : "";
      const entry = action === "add" || action === "rename";
      const label = {add:"자녀 추가", rename:"이름 변경", archive:"목록에서 빼기", restore:"복원"}[action];
      const help = {
        add:"새 자녀는 8급부터 시작해요. 적립금과 출금액은 0원이에요.",
        rename:"이름을 바꿔도 지금까지의 기록은 그대로예요.",
        archive:name + " 프로필을 모든 기기의 공부 목록에서 뺄까요? 기록은 보관되고 나중에 복원할 수 있어요.",
        restore:name + " 프로필을 공부 목록으로 복원할까요? 기존 기록으로 이어서 공부할 수 있어요.",
      };
      editing = true;
      status.textContent = "";
      const form = node("form", "withdraw-form");
      form.append(node("h3", "", label), node("p", "", help[action]));
      const input = node("input");
      if (entry) {
        const field = node("label", "", "자녀 이름 (최대 12자)");
        field.htmlFor = input.id = "child-name";
        input.maxLength = 12;
        input.required = true;
        input.autocomplete = "off";
        input.value = name;
        form.append(field, input);
      }
      const error = node("p", "profile-error");
      error.setAttribute("role", "alert");
      const actions = node("div", "withdraw-controls");
      const cancel = button("취소", "quiet", () => { editing = false; render(); });
      const save = node("button", "primary", entry ? "저장" : label);
      save.type = "submit";
      actions.append(cancel, save);
      form.append(error, actions);
      form.onsubmit = async event => {
        event.preventDefault();
        if (saving) return;
        saving = close.disabled = save.disabled = cancel.disabled = true;
        error.textContent = "";
        try {
          await cloud.manageProfile(action, id, input.value, original);
          editing = false;
          status.textContent = (entry ? input.value.trim() : name) + " · " + label + " 완료";
        } catch (reason) {
          if (reason.message === "family-changed") {
            editing = false;
            status.textContent = "다른 기기에서 목록을 변경했어요. 새 목록을 확인해 주세요.";
          } else if (reason.message === "verify-parent" || reason.code === "permission-denied") {
            editing = false;
            dialog.close();
            cloudMessage.textContent = "자녀 관리를 다시 열어 Google 계정을 확인해 주세요.";
            cloudMessage.hidden = false;
          } else {
            error.textContent = reason.message === "invalid-name"
              ? "이름을 입력해 주세요. 보관 중인 이름과도 달라야 해요."
              : "변경을 저장하지 못했어요. 연결을 확인해 주세요.";
          }
        } finally {
          saving = close.disabled = save.disabled = cancel.disabled = false;
          render();
        }
      };
      body.replaceChildren(form);
      (entry ? input : cancel).focus();
      if (entry) input.select();
    }
    dialog.addEventListener("cancel", e => { if (saving) e.preventDefault(); });
    const hide = () => { if (document.hidden) dialog.close(); };
    const expire = () => lock("관리 시간이 끝났어요. 자녀 관리를 다시 열어 주세요.");
    const timeout = setTimeout(expire, Math.max(0, gate.expires - Date.now()));
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", expire);
    dialog.addEventListener("close", () => {
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", expire);
      dialog.onkeydown = null;
      cloud.closeManager();
      dialog.remove();
    });
    dialog.addEventListener("family-update", render);
    app.append(dialog);
    showPin(false);
    dialog.showModal();
  }

  function profileCard(id) {
    const card = button("", "profile-card", () => cloud.selectProfile(id));
    card.dataset.learner = id;
    const banner = node("span", "profile-banner");
    const sky = node("span", "profile-sky");
    sky.setAttribute("aria-hidden", "true");
    banner.append(node("strong", "profile-name"), sky);
    const stats = node("span", "profile-stats");
    for (const [label, className] of [["익힌 한자", "profile-known"], ["누적 적립금", "profile-earned"]]) {
      const row = node("span");
      row.append(label, node("strong", className));
      stats.append(row);
    }
    card.append(banner, stats, node("span", "profile-start", "공부 시작"));
    return card;
  }

  function updateProfileCards() {
    const ready = account.phase === "ready" && Boolean(account.profiles);
    const message = app.querySelector(".profile-loading");
    const cards = app.querySelector(".profile-grid");
    message.hidden = ready && account.profiles.length > 0;
    message.textContent = ready ? "자녀 관리에서 공부할 자녀를 추가하거나 복원해 주세요."
      : account.phase === "error" ? "프로필을 불러오지 못했어요. 다시 연결해 주세요." : "프로필을 불러오는 중…";
    cards.hidden = !ready;
    app.querySelector(".manage-children").hidden = !ready;
    app.querySelector(".family-manager")?.dispatchEvent(new Event("family-update"));
    if (!ready) return;
    const ids = account.profiles.map(p => p.id);
    if (cards.children.length !== ids.length || ids.some((id, i) => cards.children[i].dataset.learner !== id)) {
      cards.replaceChildren(...ids.map(profileCard));
    }
    for (const {id, progressByLevel} of account.profiles) {
      const card = cards.querySelector('[data-learner="' + id + '"]');
      const saved = progressGroups.map(target => progressByLevel[target.id]);
      const known = progressGroups.reduce((count, target, index) =>
        count + completed(target.entries, saved[index]).length, 0);
      card.querySelector(".profile-name").textContent = account.names[id];
      card.querySelector(".profile-known").textContent = known.toLocaleString("ko-KR") + "자";
      card.querySelector(".profile-earned").textContent = won(earnedTotal(saved));
    }
  }

  function showProfiles() {
    grade = null;
    entries = [];
    question = null;
    progress = emptyProgress();
    const page = node("section", "profile-picker");
    const heading = node("h1", "", "누가 공부할까요?");
    const tools = node("div", "profile-tools");
    tools.append(heading, button("자녀 관리", "quiet manage-children", manageChildren));
    const loading = node("p", "profile-loading");
    loading.setAttribute("role", "status");
    const cards = node("div", "profile-grid");
    page.append(tools, loading, cards);
    setView("profiles", page);
    updateCloudPanel();
    focus(heading);
  }

  function openWithdrawal() {
    const {withdrawn, max} = withdrawalSummary(earnedTotal());
    if (account.phase !== "ready" || !cloud || account.withdrawals?.status !== "ready" || max < withdrawalUnit) return;
    const owner = account.uid;
    const learner = account.profile;
    const dialog = node("dialog", "withdraw-dialog");
    dialog.setAttribute("aria-labelledby", "withdraw-title");
    const form = node("form", "withdraw-form");
    const title = node("h2", "", "적립금 출금");
    title.id = "withdraw-title";
    const note = node("p", "", "출금은 보호자에게 받은 용돈을 앱에 기록하는 기능이에요.");
    const limit = node("p", "withdraw-limit", "출금 가능 금액 " + won(max));
    const label = node("label", "", "출금할 금액 (원)");
    label.htmlFor = "withdraw-amount";
    const amount = node("input");
    amount.id = "withdraw-amount";
    amount.type = "number";
    amount.inputMode = "numeric";
    amount.required = true;
    amount.min = withdrawalUnit;
    amount.step = withdrawalUnit;
    amount.max = max;
    amount.value = withdrawalUnit;
    const decrease = button("−", "quiet", () => { amount.stepDown(); updateControls(); });
    decrease.setAttribute("aria-label", "1,000원 줄이기");
    const increase = button("+", "quiet", () => { amount.stepUp(); updateControls(); });
    increase.setAttribute("aria-label", "1,000원 늘리기");
    const stepper = node("div", "withdraw-stepper");
    stepper.append(decrease, amount, increase);
    const controls = node("div", "withdraw-controls");
    const cancel = button("취소", "quiet", () => dialog.close());
    const submit = node("button", "primary", "출금 기록하기");
    submit.type = "submit";
    controls.append(cancel, submit);
    let saving = false;

    function updateControls() {
      const value = amount.valueAsNumber;
      decrease.disabled = saving || value <= withdrawalUnit;
      increase.disabled = saving || value >= max;
      submit.disabled = saving || !amount.validity.valid;
    }

    amount.addEventListener("input", updateControls);
    dialog.addEventListener("close", () => dialog.remove());
    dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (saving || !form.reportValidity()) return;
      const value = amount.valueAsNumber;
      saving = true;
      cancel.disabled = amount.disabled = true;
      submit.textContent = "기록 중…";
      updateControls();
      let message;
      try {
        await cloud.withdraw(value, withdrawn);
        message = won(value) + " 출금을 기록했어요.";
      } catch (error) {
        message = error.message === "withdrawal-changed"
          ? "다른 기기에서 출금 기록이 바뀌었어요. 잔액을 확인해 주세요."
          : error.message === "withdrawal-balance"
          ? "출금할 수 있는 잔액이 부족해요."
          : "출금 결과를 확인하지 못했어요. 잔액을 확인한 뒤 다시 시도해 주세요.";
      }
      dialog.close();
      if (account.uid === owner && account.profile === learner) {
        withdrawalMessage = message;
        updateHeader();
      }
    });
    form.append(title, note, limit, label, stepper, controls);
    dialog.append(form);
    app.append(dialog);
    updateControls();
    dialog.showModal();
    amount.focus();
  }

  function openWithdrawalHistory() {
    const dialog = node("dialog", "withdraw-dialog withdrawal-history");
    dialog.setAttribute("aria-labelledby", "withdrawal-history-title");
    const title = node("h2", "", "출금 내역");
    title.id = "withdrawal-history-title";
    const close = button("닫기", "quiet", () => dialog.close());
    const toolbar = node("div", "history-toolbar");
    toolbar.append(title, close);
    const status = node("p", "history-status");
    status.setAttribute("role", "status");
    const items = node("ul", "history-list");
    const more = button("더 보기", "quiet history-more", loadEntries);
    more.hidden = true;
    let cursor = null;

    async function loadEntries() {
      more.disabled = true;
      status.textContent = "출금 내역을 불러오는 중이에요.";
      try {
        const {entries, nextCursor} = await cloud.getWithdrawalHistory(cursor);
        if (!dialog.open) return;
        for (const {amount, date} of entries) {
          const item = node("li");
          const time = node("time", "", withdrawalDate.format(date));
          time.dateTime = date.toISOString();
          item.append(time, node("strong", "", won(amount)));
          items.append(item);
        }
        cursor = nextCursor;
        status.textContent = items.childElementCount ? "" : "아직 날짜별 출금 내역이 없어요.";
        more.textContent = "더 보기";
        more.hidden = cursor === null;
      } catch {
        if (!dialog.open) return;
        status.textContent = "출금 내역을 불러오지 못했어요.";
        more.textContent = "다시 시도";
        more.hidden = false;
      } finally {
        more.disabled = false;
      }
    }

    dialog.append(toolbar);
    const earlier = account.withdrawals?.earlierTotal ?? 0;
    if (earlier) {
      const note = node("p", "history-earlier");
      note.append("날짜 기록을 시작하기 전 출금액 ", node("strong", "", won(earlier)));
      dialog.append(note);
    }
    dialog.append(items, status, more);
    dialog.addEventListener("close", () => dialog.remove());
    app.append(dialog);
    dialog.showModal();
    if (account.uid && cloud) loadEntries();
    else status.textContent = "Google로 로그인하면 출금 내역을 볼 수 있어요.";
  }

  // A saved pass belongs to a single learner, scope and direction. Keep its
  // summary across views so returning to the grid doesn't restart every listener.
  const cardReviews = new Map();

  function clearCardReviews() {
    for (const item of cardReviews.values()) item.stop?.();
    cardReviews.clear();
  }

  function renderCardReviews(candidate) {
    if (view !== "grades") return;
    const card = app.querySelector(`[data-grade="${candidate.id}"]`);
    const list = card.querySelector(".grade-reviews");
    const rows = [];
    const saved = [...cardReviews.values()].filter(item => item.grade === candidate);
    const records = saved.filter(item => item.summary).sort((a,b) => Number(b.all) - Number(a.all));
    const compact = records.length > 2;
    let previousScope;
    for (const item of records) {
      const {pass, covered, scope, retrying, finished} = item.summary;
      const row = button("", "grade-review", () => {
        if (row.isConnected && cardReviews.get(item.key) === item) selectGrade(candidate, item);
      });
      row.dataset.reviewKey = item.key;
      const direction = modes[item.mode].name;
      const range = item.all ? "전체" : "신출";
      const count = formatCount(covered);
      const total = formatCount(scope);
      if (compact && previousScope !== item.all) {
        rows.push(node("span", "review-group", range + " " + total + "자"));
        previousScope = item.all;
      }
      const prefix = candidate === grades[0] || compact ? "" : range + " · ";
      const heading = node("span", "review-context", prefix + (compact ? direction.replaceAll(" ", "") : direction));
      const counts = node("span", "review-counts");
      const status = retrying ? "회차 오답" : finished ? "회 완료" : "회차";
      const passLabel = compact ? pass + "회" + (retrying ? " 오답" : finished ? "✓" : "") : pass + status;
      counts.append(node("b", "", passLabel),
        node("span", "", compact ? count + "자" : `${count} / ${total}자`));
      const action = finished && !retrying ? "결과 보기" : "이어 풀기";
      row.setAttribute("aria-label", `${candidate.label} ${range} ${direction} 복습 ${pass}${status}, ${total}자 중 ${count}자, ${action}`);
      row.append(heading, counts);
      rows.push(row);
    }
    if (saved.some(item => item.error)) rows.push(node("span", "review-unavailable", "복습 진도 확인 필요"));
    list.classList.toggle("review-multiple", compact);
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    card.classList.toggle("has-reviews", rows.length > 0);
    const mastered = card.classList.contains("grade-done") && rows.length > 0;
    const masteryLine = card.querySelector(".grade-mastery");
    masteryLine.firstChild.textContent = mastered ? "신출 " : "익힌 한자 ";
    masteryLine.lastChild.textContent = mastered ? "자 모두 익힘" : " / " + candidate.entries.length;
  }

  function syncCardReviews(states) {
    const wanted = new Set();
    for (const [candidate, {locked, known}] of states) {
      if (locked || known === null || (account.uid && account.phase !== "ready")) continue;
      const saved = progressFor(candidate.group);
      const finished = Object.keys(modes).filter(mode =>
        candidate.entries.every(({id}) => streak(saved, mode, id) === goal));
      for (const all of candidate === grades[0] ? [false] : [true, false]) {
        for (const mode of finished) {
          const key = reviewKey(mode, all, candidate);
          wanted.add(key);
          if (cardReviews.has(key)) continue;
          const item = {key, grade:candidate, all, mode};
          cardReviews.set(key, item);
          const receive = (state, error = false) => {
            if (cardReviews.get(key) !== item) return;
            item.error = error;
            item.summary = null;
            if (state) {
              try {
                const pool = all ? examEntries(candidate) : candidate.entries;
                const round = startReview(pool, mode, state);
                item.summary = {
                  pass:round.pass, covered:round.covered, scope:round.scope,
                  retrying:round.retry && !round.done, finished:!round.left,
                };
              } catch { item.error = true; }
            }
            renderCardReviews(candidate);
          };
          if (account.uid) {
            item.stop = cloud.watchReview(key, receive, () => receive(null, true));
          } else {
            item.refresh = () => {
              try { receive(loadReview(key)); } catch { receive(null, true); }
            };
            item.refresh();
          }
        }
      }
    }
    for (const [key, item] of cardReviews) {
      if (wanted.has(key)) continue;
      item.stop?.();
      cardReviews.delete(key);
    }
    for (const candidate of grades) renderCardReviews(candidate);
  }

  function showGrades(moveFocus = true) {
    if (account.uid && account.profile === null) {
      showProfiles();
      return;
    }
    grade = null;
    entries = [];
    question = null;
    progress = emptyProgress();
    if (!account.uid) progressGroups.forEach(refreshGuest);
    const page = node("section", "grade-picker");
    const intro = node("div", "grade-intro");
    const heading = node("h1", "", "어떤 급수를 공부할까요?");
    intro.append(heading, node("span", "reward-goal", "전 급수 완료 시 총 50,000원"));
    const wallet = node("section", "grade-wallet");
    wallet.setAttribute("aria-label", "적립금");
    const totals = node("div", "wallet-totals");
    for (const [label, key, value] of [
      ["전체 누적 적립금", "data-correct", "total"],
      ["누적 출금액", "data-withdrawn", ""],
      ["잔액", "data-balance", ""],
    ]) {
      const item = key === "data-withdrawn"
        ? button("", "wallet-tile wallet-history", openWithdrawalHistory)
        : node("div", key === "data-balance" ? "wallet-tile wallet-balance" : "wallet-tile");
      if (key === "data-withdrawn") {
        item.dataset.withdrawalHistory = "";
        item.setAttribute("aria-haspopup", "dialog");
      }
      const amount = node("strong", "wallet-amount", "—");
      amount.setAttribute(key, value);
      item.append(node("span", "wallet-label", label), amount);
      totals.append(item);
    }
    const withdraw = button("출금하기", "primary", openWithdrawal);
    withdraw.dataset.withdraw = "";
    const note = node("p", "wallet-note");
    note.dataset.withdrawalNote = "";
    note.setAttribute("role", "status");
    wallet.append(totals, withdraw, note);
    const grid = node("div", "grade-grid");
    for (const [index, candidate] of grades.entries()) {
      const choice = node("div", "grade-choice");
      const select = button("", "grade-select", () => selectGrade(candidate));
      choice.dataset.grade = candidate.id;
      const title = node("span", "grade-title");
      const complete = node("span", "grade-complete", "✓ 복습");
      complete.setAttribute("aria-label", "학습 완료, 복습하기");
      complete.hidden = true;
      const lock = node("span", "grade-lock");
      lock.setAttribute("role", "img");
      lock.setAttribute("aria-label", "잠김");
      const requirement = node("span", "grade-requirement",
        index === 0 ? "" : grades[index - 1].label + " 완료 후 열림");
      title.append(node("strong", "", candidate.label), complete, lock);
      const known = node("b", "", "—");
      known.dataset.gradeMastery = "";
      const status = node("span", "grade-mastery");
      status.append("익힌 한자 ", known, ` / ${candidate.entries.length}`);
      const meter = node("progress", "grade-meter");
      meter.max = candidate.entries.length;
      meter.value = 0;
      meter.setAttribute("aria-hidden", "true");
      const scope = `신출 한자 ${candidate.entries.length}자`;
      const reward = node("span", "grade-reward");
      const {rate, bonus} = rewardPlan[candidate.label];
      reward.append("단계당 ", node("b", "", won(rate)), " · 완료 ", node("b", "", "+" + won(bonus)));
      const reviews = node("span", "grade-reviews");
      reviews.hidden = true;
      select.append(title, node("span", "grade-scope", scope), status, requirement, meter, reward);
      choice.append(select, reviews);
      grid.append(choice);
    }
    const sources = node("a", "grade-sources", "자료 출처");
    sources.href = "./data-sources.txt";
    page.append(intro, wallet, grid, sources);
    setView("grades", page);
    cloudMessage.hidden = true;
    updateCloudPanel();
    if (moveFocus) focus(heading);
  }

  function selectGrade(candidate, review = null) {
    if (!canStudy(candidate)) return;
    grade = candidate;
    entries = candidate.entries;
    question = null;
    cloudMessage.hidden = true;
    if (review) {
      refreshProgress();
      const loading = node("p", "empty-panel", "복습 진도를 불러오고 있어요.");
      loading.setAttribute("role", "status");
      setView("review-loading", loading);
      beginReview(review.mode, review.all, {resume:true});
    } else showHome();
    updateCloudPanel();
  }

  function canStudy(candidate = grade) {
    if (!candidate || account.profile === null || ["initializing", "loading", "error"].includes(account.phase)) return false;
    const state = gradeStates().get(candidate);
    return state && state.known !== null && !state.locked;
  }

  function showHome(moveFocus = true) {
    question = null;
    refreshProgress();
    const fragment = home.content.cloneNode(true);
    fragment.querySelector(".hero-copy").prepend(button("급수 선택", "grade-back", () => showGrades()));
    fragment.querySelector(".hero-label").textContent = `대한검정회 신출 한자 ${entries.length}자`;
    fragment.getElementById("hero-title").textContent = `${grade.label} 학습`;
    const {rate, bonus} = rewardPlan[grade.label];
    fragment.querySelector(".score-note").textContent =
      `글자마다 각 방향에서 연속 1·2·3회를 처음 달성할 때마다 ${rate}원씩 받아요. 양방향을 모두 마치면 보너스 ${bonus}원!`;
    fragment.getElementById("storage-note").replaceWith(storageNotice());
    const rewardLabel = grade.label;
    const finished = [];
    for (const mode of Object.keys(modes)) {
      fragment.querySelector(`[data-score-label="${mode}"]`).textContent =
        `${rewardLabel} · ${modes[mode].name}`;
      const count = completed(entries, progress, mode).length;
      const bar = fragment.querySelector(`[data-progress="${mode}"]`);
      bar.max = entries.length;
      bar.value = count;
      fragment.querySelector(`[data-progress-text="${mode}"]`).textContent =
        `${progressFor(grade.group) ? count : "—"} / ${entries.length}`;
      const start = fragment.querySelector(`[data-mode="${mode}"]`);
      start.disabled = !canStudy();
      if (count === entries.length) {
        finished.push(mode);
        start.disabled = true;
        start.textContent = "복습 불러오는 중…";
      } else {
        start.addEventListener("click", () => nextQuestion(mode));
      }
    }
    if (finished.length) {
      const allDone = finished.length === Object.keys(modes).length;
      const hero = fragment.querySelector(".hero");
      const help = fragment.querySelector(".hero-help");
      if (allDone) {
        fragment.getElementById("hero-title").textContent = grade.label + " 복습";
        fragment.querySelector(".hero-label").textContent = "두 방향 모두 학습 완료";
        help.textContent = `선택한 글자를 모두 풀면 1회 완료! ${reviewSize}문제씩 나눠 풀어요.`;
        fragment.querySelector(".score-note").textContent = account.uid
          ? "복습은 자동 저장돼요. 적립금과 학습 진도는 그대로예요."
          : "복습은 이 브라우저에 저장돼요. 추가 적립은 없어요.";
        const next = grades[grades.indexOf(grade) + 1];
        if (next && canStudy(next)) {
          fragment.querySelector(".storage-note").replaceWith(
            button(next.label + " 공부하기", "quiet next-grade", () => selectGrade(next)));
        } else {
          fragment.querySelector(".storage-note").remove();
        }
      } else {
        help.textContent = "완료한 방향은 적립 없이 복습할 수 있어요.";
      }
      if (grade !== grades[0]) {
        hero.classList.add("has-review-scope");
        const scopes = node("fieldset", "review-scope");
        scopes.disabled = true;
        scopes.append(node("legend", "", "복습 범위"));
        for (const [id, label, size] of [
          ["review-grade", grade.label + " 신출", entries.length],
          ["review-all", "시험 범위 전체", examEntries().length],
        ]) {
          const choice = node("label");
          const radio = node("input");
          radio.type = "radio";
          radio.id = id;
          radio.name = "review-scope";
          radio.checked = id === "review-grade";
          choice.append(radio, label, node("strong", "", size.toLocaleString("ko-KR") + "자"));
          scopes.append(choice);
        }
        hero.querySelector(".hero-art").replaceWith(scopes);
      }
    }
    setView("home", fragment);
    if (finished.length) showReviewProgress(finished);
    if (moveFocus) focus(document.getElementById("hero-title"));
  }

  function exampleLine(entry) {
    const line = node("p", "examples");
    if (entry.exampleType) line.append(node("span", "study-caption", entry.exampleType), " ");
    entry.examples.forEach((word, index) => {
      if (index) line.append(node("span", "separator", " · "));
      const item = node("span", "example");
      for (const char of word) {
        if (char.normalize("NFKC") === entry.written || char === entry.exampleVariant) {
          item.append(node("strong", "example-hanja", char));
        }
        else item.append(char);
      }
      line.append(item);
    });
    return line;
  }

  function studyEntry(entry, caption) {
    const row = node("div", "study-entry");
    const content = node("div", "study-entry-content");
    if (caption) content.append(node("p", "study-caption", caption));
    const identity = node("div", "study-identity");
    identity.append(node("p", "study-label", entry.label));
    if (entry.radical) {
      identity.append(node("span", "study-radical", `부수 ${entry.radical} · ${entry.radicalName}`));
    }
    if (entry.exampleVariant) identity.append(node("span", "study-radical", `예시 표기 ${entry.exampleVariant}`));
    content.append(identity);
    if (entry.hint) {
      const hint = node("p", "study-hint");
      hint.append(node("strong", "study-hint-type", entry.hintType), " ", entry.hint);
      content.append(hint);
    }
    content.append(exampleLine(entry));
    row.append(node("span", "study-hanja", entry.char), content);
    return row;
  }

  function showLibrary() {
    refreshProgress();
    const known = completed(entries, progress);
    const page = node("section", "library");
    const heading = node("h1", "", "내가 익힌 한자");
    page.append(button("홈", "quiet", () => showHome()), heading,
      node("p", "page-note", `${grade.label} · 두 방향에서 모두 익힌 한자 ${known.length} / ${entries.length}`));
    if (known.length) {
      const list = node("ul", "library-grid");
      for (const entry of known) {
        const item = node("li", "library-item");
        item.append(studyEntry(entry, entry.grade));
        list.append(item);
      }
      page.append(list);
    } else {
      const empty = node("div", "empty-panel");
      empty.append(node("span", "empty-mark", "習"),
        node("p", "", "같은 글자를 두 방향에서 각각 3번 연속 맞히면 여기에 모입니다."),
        button("학습 모드 선택", "primary", () => showHome()));
      page.append(empty);
    }
    setView("library", page);
    focus(heading);
  }

  function renderComplete(mode) {
    const page = node("section", "empty-panel completed-panel");
    const heading = node("h1", "", `${modes[mode].name} 완료!`);
    const other = mode === "character" ? "meaning" : "character";
    page.append(node("span", "empty-mark", "成"), heading,
      node("p", "", `이 방향에서 한자 ${entries.length}자를 모두 익혔어요.`));
    if (completed(entries, progress, other).length < entries.length) {
      page.append(button(modes[other].name + " 시작", "primary", () => nextQuestion(other)));
    } else {
      const next = grades[grades.indexOf(grade) + 1];
      if (next && canStudy(next)) page.append(button(next.label + " 공부하기", "primary", () => selectGrade(next)));
    }
    page.append(button("적립 없이 복습하기", "quiet", () => beginReview(mode)),
      button("내가 익힌 한자", "quiet", showLibrary),
      button("홈", "quiet", () => showHome()));
    setView("complete", page);
    focus(heading);
  }

  function examEntries(candidate = grade) {
    return grades.slice(0, grades.indexOf(candidate) + 1).flatMap(item => item.entries);
  }

  function reviewKey(mode, all, candidate = grade) {
    return candidate.id + (all ? "-all-" : "-grade-") + mode;
  }

  function loadReview(key) {
    if (account.uid) return cloud.loadReview(key);
    return JSON.parse(localStorage.getItem("hanja-review-v1-" + key) ?? "null");
  }

  async function saveReview(round) {
    const key = reviewKey(round.mode, round.scope > entries.length);
    if (account.uid) return cloud.saveReview(key, round.state);
    const localKey = "hanja-review-v1-" + key;
    const write = () => {
      const previous = JSON.parse(localStorage.getItem(localKey) ?? "null");
      if ((previous?.revision ?? 0) !== round.state.revision - 1) throw new Error("review-changed");
      localStorage.setItem(localKey, JSON.stringify(round.state));
      cardReviews.get(key)?.refresh?.();
    };
    if (navigator.locks && location.protocol !== "file:") return navigator.locks.request(localKey, write);
    write();
  }

  function reviewError(error) {
    const notice = node("p", "review-error", error.message === "review-changed"
      ? "다른 기기에서 복습을 이어 갔어요. 최신 진도를 불러오세요."
      : account.uid ? "복습 진도를 동기화하지 못했어요. 연결을 확인해 주세요."
      : "복습을 저장할 수 없어요. 브라우저 저장 공간을 확인해 주세요.");
    notice.setAttribute("role", "alert");
    notice.append(button("다시 불러오기", "quiet", () => showHome()));
    app.querySelector(".review-error")?.remove();
    app.prepend(notice);
  }

  function formatCount(n) {
    return n.toLocaleString("ko-KR");
  }

  async function showReviewProgress(finished) {
    const hero = app.querySelector(".hero");
    const allOption = hero.querySelector("#review-all");
    const records = new Map();
    const keys = finished.flatMap(mode => allOption
      ? [reviewKey(mode, false), reviewKey(mode, true)] : [reviewKey(mode, false)]);
    function render() {
      for (const mode of finished) {
        const round = records.get(reviewKey(mode, allOption?.checked));
        const start = app.querySelector(`[data-mode="${mode}"]`);
        const card = start.closest(".mode-card");
        const meter = card.querySelector("progress");
        const complete = round && !round.left && (!round.retry || round.done);
        const newPass = complete && !round.unresolved;
        const pass = round?.pass ?? 1;
        const size = allOption?.checked ? examEntries().length : entries.length;
        card.querySelector(".mode-progress span").textContent = complete
          ? pass + "회 복습 완료" : pass + "회 복습";
        card.querySelector(".mode-progress strong").textContent =
          `${formatCount(round?.covered ?? 0)} / ${formatCount(size)}자`;
        meter.setAttribute("aria-label", modes[mode].name + " 복습 진도");
        meter.max = size;
        meter.value = round?.covered ?? 0;
        start.disabled = !canStudy();
        start.textContent = !round ? modes[mode].name + " 복습"
          : newPass ? (pass + 1) + "회 복습 시작"
          : complete ? pass + "회 결과 · 오답 복습"
          : round.retry && !round.done ? pass + "회 오답 이어 풀기"
          : pass + "회 이어 풀기";
        start.onclick = () => beginReview(mode, allOption?.checked, {newPass});
      }
    }
    try {
      const saved = await Promise.all(keys.map(loadReview));
      if (!hero.isConnected) return;
      for (let i = 0; i < keys.length; i++) {
        if (!saved[i]) continue;
        const [,scope,mode] = keys[i].split("-");
        const round = startReview(scope === "all" ? examEntries() : entries, mode, saved[i]);
        records.set(keys[i], round);
      }
      if (allOption) {
        const active = all => finished.some(mode => {
          const round = records.get(reviewKey(mode, all));
          return round && (round.left || round.unresolved);
        });
        const hasAny = all => finished.some(mode => records.has(reviewKey(mode, all)));
        if ((active(true) && !active(false)) || (hasAny(true) && !hasAny(false))) allOption.checked = true;
        hero.querySelector(".review-scope").disabled = false;
        hero.addEventListener("change", render);
      }
      render();
    } catch (error) {
      if (hero.isConnected) reviewError(error);
    }
  }

  async function openReview(round) {
    const page = app.firstElementChild;
    if (!canStudy() || page.hasAttribute("aria-busy")) return;
    page.setAttribute("aria-busy", "true");
    try {
      await saveReview(round);
      if (page.isConnected) nextQuestion(round.mode, round);
    } catch (error) {
      if (page.isConnected) reviewError(error);
    } finally {
      page.removeAttribute("aria-busy");
    }
  }

  async function beginReview(mode, wholeExam = false, {newPass = false, resume = false} = {}) {
    if (!canStudy() || completed(entries, progress, mode).length !== entries.length) {
      if (resume) showGrades();
      return;
    }
    const page = app.firstElementChild;
    if (page.hasAttribute("aria-busy")) return;
    page.setAttribute("aria-busy", "true");
    try {
      // Re-read at start: another tablet may have advanced while the menu was open.
      const saved = await loadReview(reviewKey(mode, wholeExam));
      if (!page.isConnected) return;
      if (resume && (!saved || !canStudy())) return showGrades();
      const round = startReview(wholeExam ? examEntries() : entries, mode, saved);
      // A card can cross a batch boundary, keeping missed letters, but never starts a new pass.
      const advance = round.left ? (resume || !round.unresolved) : (newPass && !round.unresolved);
      if (!saved || (round.done && advance)) {
        const next = saved ? round.next() : round;
        await saveReview(next);
        if (page.isConnected) nextQuestion(mode, next);
      } else if (round.done) reviewResults(round);
      else nextQuestion(mode, round);
    } catch (error) {
      if (page.isConnected) {
        if (resume) page.hidden = true;
        reviewError(error);
      }
    } finally {
      page.removeAttribute("aria-busy");
    }
  }

  function reviewResults(round) {
    question = null;
    const page = node("section", "empty-panel completed-panel review-results");
    const heading = node("h1", "", !round.left ? round.pass + "회 복습 완료!" :
      (round.retry ? "오답 복습 결과" : "복습 결과"));
    page.append(node("p", "review-label", `${grade.label} · ${modes[round.mode].name} · 적립 없음`),
      heading, node("p", "review-total", `${round.size}문제 중 ${round.correct}문제 정답`));
    page.append(node("p", "", `${round.pass}회 진도 ${formatCount(round.covered)} / ${formatCount(round.scope)}자 · 처음에 맞힌 글자 ${round.firstCorrect}자 · 남은 오답 ${round.unresolved}자`));
    if (round.unresolved) {
      page.append(button(`틀린 ${Math.min(reviewSize,round.unresolved)}자 다시 풀기`, "primary",
        () => openReview(round.retryMissed())));
    }
    const label = round.left ? `다음 ${Math.min(reviewSize, round.left)}문제` : `${round.pass + 1}회 복습 시작`;
    page.append(button(label, round.unresolved ? "quiet" : "primary", () => openReview(round.next())),
      button("홈", "quiet", () => showHome()));
    page.append(node("p", "review-foot", round.left
      ? "진도를 저장했어요. 다음에 이어서 풀 수 있어요."
      : round.unresolved ? "다음 회차를 시작하면 이번 오답 목록은 지워져요." : "선택한 범위를 모두 풀었어요. 다음 회차에서는 순서가 바뀌어요."));
    setView("review-results", page);
    focus(heading);
  }

  function nextQuestion(mode, review = null) {
    refreshProgress();
    if (!canStudy()) {
      showGrades();
      return;
    }
    question = review ? review.question() : makeQuestion(entries, progress, mode);
    if (!question) {
      renderComplete(mode);
      return;
    }
    answered = false;
    busy = false;
    const page = node("section", `quiz ${mode === "character" ? "mode-blue" : "mode-green"}`);
    const toolbar = node("div", "quiz-toolbar");
    const progressLabel = node("p", "quiz-progress");
    const score = node("p", "quiz-score");
    if (review) {
      page.classList.add("review-quiz");
      score.textContent = `${review.pass}회 ${review.retry ? "오답 복습" : "복습"} · 적립 없음`;
    } else {
      const scoreCount = node("strong", "", "0원");
      scoreCount.dataset.correct = "total";
      score.append("전체 누적 적립금 ", scoreCount);
    }
    const progressBar = node("progress", "quiz-progress-bar");
    progressBar.max = review ? review.scope : entries.length;
    progressBar.setAttribute("aria-label", review ? "이번 회차에서 복습한 한자 수" : "이 방향에서 익힌 한자 수");
    const update = (current = review) => {
      if (current) {
        progressLabel.textContent = `${formatCount(current.covered)} / ${formatCount(current.scope)}자`;
        progressBar.value = current.covered;
        return;
      }
      const count = completed(entries, progress, mode).length;
      progressLabel.textContent = `익힌 한자 ${count} / ${entries.length}`;
      progressBar.value = count;
    };
    update();
    toolbar.append(button("홈", "quiet", () => showHome()), node("h1", "", `${grade.label} · ${modes[mode].name}`), progressLabel);
    const card = node("div", "question-card");
    const heading = node("h2", "", modes[mode].question);
    const clue = node("p", mode === "character" ? "clue glyph" : "clue",
      mode === "character" ? question.answer.char : question.answer.label);
    clue.id = "clue";
    heading.setAttribute("aria-describedby", clue.id);
    card.append(heading, clue);
    const list = node("div", "choices");
    const feedback = node("section", "feedback");
    feedback.hidden = true;
    const active = question;
    options = active.choices.map((entry, index) => {
      const option = button("", "choice", () => reveal(active, entry, feedback, update, review));
      option.append(node("span", "choice-number", index + 1),
        node("span", mode === "meaning" ? "choice-value hanja-choice" : "choice-value",
          mode === "meaning" ? entry.char : entry.label));
      list.append(option);
      return option;
    });
    page.append(toolbar, progressBar, score, card, list, feedback);
    setView("quiz", page);
    focus(heading);
  }

  async function reveal(active, selected, feedback, update, review) {
    if (busy || answered || view !== "quiz" || active !== question) return;
    if (!canStudy()) {
      showGrades();
      return;
    }
    // Review saves only its own checkpoint. Paid study never sees this answer.
    if (review) {
      busy = true;
      const next = review.answer(selected);
      const page = feedback.closest(".quiz");
      const homeButton = page.querySelector(".quiz-toolbar button");
      homeButton.disabled = true;
      profileSwitch.disabled = true;
      page.setAttribute("aria-busy", "true");
      const score = page.querySelector(".quiz-score");
      const caption = score.textContent;
      score.textContent = "복습 저장 중…";
      try {
        await saveReview(next);
      } catch (error) {
        if (question === active && page.isConnected) reviewError(error);
        return;
      } finally {
        homeButton.disabled = false;
        page.removeAttribute("aria-busy");
        if (question === active && page.isConnected) {
          busy = false;
          score.textContent = caption;
          updateHeader();
        }
      }
      if (question !== active || !page.isConnected) return;
      answered = true;
      const correct = selected.id === active.answer.id;
      const title = node("h2", "feedback-title", correct ? "정답이에요!" : "정답을 확인해 보세요");
      const status = `저장 완료 · 이번 묶음 ${next.answered} / ${next.size}문제 · 정답 ${next.correct}개`;
      const proceed = button(next.done ? "복습 결과 보기" : "다음 문제", "primary",
        () => next.done ? reviewResults(next) : nextQuestion(active.mode, next));
      showFeedback(active, selected, feedback, () => update(next), title, status, proceed);
      return;
    }
    busy = true;
    profileSwitch.disabled = true;
    let result;
    try {
      result = await storeAnswer(active, selected);
    } catch {
      if (view !== "quiz" || question !== active) return;
      busy = false;
      updateHeader();
      const notice = node("p", "storage-note", account.uid
        ? "계정에 답을 저장하지 못했습니다. 인터넷 연결을 확인하고 보기를 다시 눌러 주세요."
        : "답을 기록하지 못했습니다. 보기를 다시 눌러 주세요.");
      notice.setAttribute("role", "status");
      feedback.replaceChildren(notice);
      feedback.hidden = false;
      return;
    }
    if (view !== "quiz" || question !== active) {
      updateHeader();
      return;
    }
    answered = true;
    busy = false;
    updateHeader();
    const {correct, count, gain, bonus} = result;
    const cleared = correct && count === goal && completed(entries, progress).length === entries.length;
    const next = cleared ? grades[grades.indexOf(grade) + 1] : null;
    const title = node("h2", "feedback-title", correct ? (count === goal ? "이 방향에서 익혔어요!" : "정답이에요!") : "정답을 확인해 보세요");
    if (cleared) title.textContent = grade.label + " 완료!";
    if (correct) title.append(node("span", "score-gain", gain ? "+" + won(gain) : "이미 적립한 단계예요"));
    if (bonus) title.append(node("span", "score-gain", "완료 보너스 +" + won(bonus)));
    const status = count === goal && !correct
      ? "이 글자는 다른 기기에서 이미 익혔어요."
      : count === goal
      ? (completed([active.answer], progress).length
        ? "두 방향 모두 완료했어요. ‘내가 익힌 한자’에 추가됐어요."
        : "3회 연속 정답이에요. 이 방향의 출제에서 빠집니다.")
      : (correct ? `이 글자에서 ${count}회 연속 정답` : "연속 정답은 다시 0회예요. 적립금은 그대로예요.");
    const continueButton = next
      ? button(next.label + " 공부하기", "primary", () => selectGrade(next))
      : button(cleared ? "완료 화면 보기" : "다음 문제", "primary", () => nextQuestion(active.mode));
    showFeedback(active, selected, feedback, update, title,
      next ? next.label + "이 열렸어요!" : status, continueButton);
  }

  function showFeedback(active, selected, feedback, update, title, status, continueButton) {
    const correct = selected.id === active.answer.id;
    feedback.className = `feedback ${correct ? "correct" : "incorrect"}`;
    const details = node("div", "feedback-details");
    details.tabIndex = 0;
    details.setAttribute("role", "region");
    details.setAttribute("aria-label", "정답과 예시 풀이");
    details.append(studyEntry(active.answer, "정답"));
    if (!correct) details.append(studyEntry(selected, "내가 고른 답"));
    if (!account.uid && !storageAvailable) details.append(storageNotice());
    feedback.replaceChildren(title, node("p", "feedback-status", status),
      details, continueButton);
    for (const [index, option] of options.entries()) {
      const entry = active.choices[index];
      option.disabled = true;
      if (entry.id === active.answer.id) {
        option.classList.add("option-correct");
        option.append(node("span", "choice-status", "정답"));
      } else if (entry.id === selected.id) {
        option.classList.add("option-incorrect");
        option.append(node("span", "choice-status", "선택한 답"));
      }
    }
    update();
    feedback.hidden = false;
    focus(title);
  }

  document.getElementById("brand").addEventListener("click", () => showGrades());
  profileSwitch.addEventListener("click", () => cloud.selectProfile(null));
  libraryButton.addEventListener("click", showLibrary);
  window.addEventListener("keydown", event => {
    if (view !== "quiz" || answered || busy || event.repeat || event.altKey || event.ctrlKey ||
        event.metaKey || !/^[1-4]$/.test(event.key)) return;
    event.preventDefault();
    options[Number(event.key) - 1].click();
  });
  window.addEventListener("storage", event => {
    if (!account.uid && (event.key === null || event.key.startsWith("hanja-review-v1-"))) {
      for (const [key, item] of cardReviews) {
        if (!event.key || event.key === "hanja-review-v1-" + key) item.refresh?.();
      }
    }
    const relevant = progressGroups.filter(candidate => event.key === candidate.key || event.key === null);
    if (!relevant.length) return;
    relevant.forEach(refreshGuest);
    if (!account.uid && grade && !canStudy()) {
      showGrades(false);
      return;
    }
    if (!account.uid && grade) progress = progressFor(grade.group) ?? emptyProgress();
    updateCloudPanel();
    if (view === "home" && !account.uid && relevant.includes(grade.group)) showHome(false);
    else updateHeader();
  });

  function updateCloudPanel() {
    if (cloudPanel.hidden) return;
    const {phase, uid} = account;
    const messages = {
      initializing: "계정 연결을 확인하는 중…",
      guest: "다른 기기에서도 이어서 공부하려면 로그인하세요.",
      loading: "Google 계정의 학습 진도를 불러오는 중…",
      ready: account.profile === null ? "Google 계정에 연결됐어요." : "Google 계정에 학습 기록을 저장해요.",
      error: "계정의 학습 진도를 불러오지 못했습니다.",
      unavailable: "계정 연결을 시작하지 못했습니다. 새로고침 후 다시 시도해 주세요.",
    };
    cloudStatus.textContent = messages[phase];
    cloudAction.textContent = uid ? "로그아웃" : "Google 로그인";
    cloudAction.disabled = !cloud || phase === "initializing" || cloudBusy;
    cloudRetry.hidden = phase !== "error";
    cloudRetry.disabled = cloudBusy;
    const local = grade && phase === "ready" && account.profile === "primary" && guestGradeProgress();
    cloudImport.hidden = !local || !Object.keys(modes).some(mode =>
      Object.keys(local[mode]).some(id => progress[mode][id] === undefined));
    cloudImport.disabled = cloudBusy;
  }

  function onAccountChange(next) {
    const switched = account.uid !== next.uid || account.profile !== next.profile;
    if (switched || (next.uid && next.phase !== "ready")) clearCardReviews();
    if (switched) {
      withdrawalMessage = "";
      app.querySelector("dialog[open]")?.close();
      cloudMessage.hidden = true;
      question = null;
      busy = false;
      answered = false;
    }
    const previousPhase = account.phase;
    const previousProgress = progressFor(grade?.group);
    account = next;
    if (!next.uid) progressGroups.forEach(refreshGuest);
    progress = progressFor(grade?.group) ?? emptyProgress();
    updateCloudPanel();
    if (next.uid && next.profile === null) {
      if (view !== "profiles" || switched) showProfiles();
      else updateHeader();
      return;
    }
    if (switched || view === "profiles" || (grade && next.phase === "ready" && !canStudy())) {
      showGrades();
      return;
    }
    const activeChanged = previousProgress !== progressFor(grade?.group);
    if (grade && view === "home" && (activeChanged || previousPhase !== next.phase)) showHome(false);
    else if (view === "library" && activeChanged) showLibrary();
    else updateHeader();
  }

  async function cloudInteraction(action) {
    if (!cloud || cloudBusy) return;
    cloudBusy = true;
    cloudMessage.hidden = true;
    updateCloudPanel();
    updateHeader();
    try {
      const message = await action();
      if (message) {
        cloudMessage.textContent = message;
        cloudMessage.hidden = false;
      }
    } catch (error) {
      cloudMessage.textContent = error.code === "auth/popup-blocked"
        ? "브라우저에서 팝업을 허용하고 Google 로그인을 다시 눌러 주세요."
        : "계정 작업을 완료하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.";
      cloudMessage.hidden = false;
    } finally {
      cloudBusy = false;
      updateCloudPanel();
      updateHeader();
    }
  }

  cloudAction.addEventListener("click", () => cloudInteraction(() => account.uid
    ? cloud.logout()
    : cloud.login().then(() => undefined)));
  cloudRetry.addEventListener("click", () => cloudInteraction(() => cloud.retry()));
  cloudImport.addEventListener("click", () => cloudInteraction(async () => {
    const imported = await cloud.importGuest(grade.group, guestGradeProgress() ?? emptyProgress());
    return imported ? `이 브라우저의 학습 기록 ${imported}개를 가져왔습니다.` : "가져올 새 학습 기록이 없습니다.";
  }));
  const usesCloud = /^https?:$/.test(location.protocol);
  if (usesCloud) {
    account = {phase: "initializing", uid: null};
    cloudPanel.hidden = false;
  }
  showGrades(false);
  if (usesCloud) {
    updateCloudPanel();
    import("./firebase-sync.js?v=manager-pin-1").then(({connectDashboard}) => {
      cloud = connectDashboard(progressGroups, onAccountChange, {withProfiles:true});
      updateCloudPanel();
      updateHeader();
    }).catch(() => onAccountChange({phase: "unavailable", uid: null}));
  }
})();
