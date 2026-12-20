import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, reauthenticateWithPopup, signInWithPopup, signOut }
  from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { collection, doc, getDocFromServer, getDocsFromServer, getFirestore, limit, onSnapshot,
  orderBy, query, runTransaction, serverTimestamp, startAfter }
  from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const app = initializeApp({
  apiKey: "AIzaSyBp8syUAkkSiGZQGkpvdka8q3ueil53mV4",
  authDomain: "hanja-5-master-seojining.firebaseapp.com",
  projectId: "hanja-5-master-seojining",
  appId: "1:115222864849:web:794631c45814c5ef7236f0",
});
const auth = getAuth(app);
auth.languageCode = "ko";
const db = getFirestore(app);
const directions = ["character", "meaning"];
const {readProgress, scoreAnswer, totalEarned, markId, goal} = globalThis.HanjaQuiz;
const withdrawalUnit = 1000;
const withdrawalPageSize = 20;

const defaultNames = {primary: "첫째", second: "둘째"};

const pinWindow = 5 * 60 * 1000;
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
const randomHex = size => hex(crypto.getRandomValues(new Uint8Array(size)));

async function pinVerifier(pin, salt) {
  if (!/^[0-9]{4}$/.test(pin)) throw new Error("invalid-pin");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name:"PBKDF2", salt:encoder.encode("hanja-manager-v1/" + salt), iterations:600000, hash:"SHA-256",
  }, key, 256);
  return hex(new Uint8Array(bits));
}

function connectDocuments(onChange, {withWithdrawals = false, withProfiles = false} = {}) {
  const originalIds = withProfiles ? Object.keys(defaultNames) : ["primary"];
  let profiles = originalIds;
  const emptyFamily = {revision:0, extra:{}, archived:[]};
  let family = emptyFamily;
  let admin = null;
  const learnerWatches = new Map();
  let profile = withProfiles ? null : "primary";
  let names = defaultNames;
  let levels = [];
  let authReady = false;
  let uid = null;
  let phase = "initializing";
  const savedLevels = new Map();
  let watches = [];
  let generation = 0;
  const wallets = new Map();

  function learnerPath(owner, id) {
    if (id === "primary") return ["studyProgress", owner];
    if (id === "second") return ["studyProgressSecond", owner];
    if (/^child[0-9a-f]{32}$/.test(id)) return ["studyProgress", owner, "children", id];
    throw new Error("Choose a learner first.");
  }

  function referenceFor(owner, target, id) {
    const root = learnerPath(owner, id);
    return target.legacy ? doc(db, ...root) : doc(db, ...root, "levels", target.id);
  }

  function withdrawalPath(owner, id) {
    return [...learnerPath(owner, id), "rewards", "withdrawals"];
  }

  function familyRef(owner) {
    return doc(db, "studyProgress", owner, "settings", "family");
  }

  function namesRef(owner) {
    return doc(db, "studyProgress", owner, "settings", "profiles");
  }

  function readWithdrawals(snapshot) {
    const data = snapshot.data();
    const total = data?.total ?? 0;
    const earlierTotal = data?.earlierTotal ?? total;
    if (![total, earlierTotal].every(value =>
      Number.isSafeInteger(value) && value >= 0 && value % withdrawalUnit === 0) || earlierTotal > total) {
      throw new Error("Invalid withdrawal record.");
    }
    return {total, earlierTotal};
  }

  function readDocument(snapshot, target) {
    const source = snapshot.data();
    const progress = readProgress(source, target.entries, true);
    return {progress, revision: source?.revision ?? 0};
  }

  function progressFor(id) {
    const saved = savedLevels.get(id);
    if (!saved) return {};
    return Object.fromEntries([...saved].map(([key, entry]) => [key, entry.progress]));
  }

  function publish(nextPhase) {
    phase = nextPhase;
    const state = {phase, uid, progressByLevel: progressFor(profile)};
    if (withWithdrawals) state.withdrawals = wallets.get(profile);
    if (withProfiles && uid) {
      state.profile = profile;
      state.names = {...names, ...family.extra};
      state.archived = family.archived;
      state.familyRevision = family.revision;
      if (!profile && phase === "ready") {
        state.profiles = profiles.filter(id => savedLevels.get(id)?.size === levels.length)
          .map(id => ({id, progressByLevel: progressFor(id)}));
      }
    }
    onChange(state);
  }

  function accept(id, target, saved, current) {
    const byLevel = savedLevels.get(id);
    if (current !== generation || !byLevel || saved.revision <= (byLevel.get(target.id)?.revision ?? -1)) return;
    byLevel.set(target.id, saved);
    if (phase === "ready" && (!profile || profile === id)) publish("ready");
  }

  function watchWallet(owner, id, current) {
    const active = savedLevels.get(id);
    const setWallet = next => {
      if (savedLevels.get(id) !== active) return;
      const previous = wallets.get(id);
      if (current !== generation || (previous?.status === next.status && previous.total === next.total)) return;
      if (next.status === "ready" && next.total < previous?.total) return;
      wallets.set(id, next);
      if (profile === id) publish(phase);
    };
    return onSnapshot(doc(db, ...withdrawalPath(owner, id)), {includeMetadataChanges: true}, snapshot => {
      if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
      try {
        setWallet({status: "ready", ...readWithdrawals(snapshot)});
      } catch {
        setWallet({status: "error"});
      }
    }, () => setWallet({status: "error"}));
  }

  function detachLearner(id) {
    for (const stop of learnerWatches.get(id) ?? []) stop();
    learnerWatches.delete(id);
    savedLevels.delete(id);
    wallets.delete(id);
  }

  async function attachLearner(id, owner, current) {
    const saved = new Map();
    savedLevels.set(id, saved);
    const active = () => current === generation && savedLevels.get(id) === saved;
    const records = await Promise.all(levels.map(async target => {
      const ref = referenceFor(owner, target, id);
      return {target, ref, value: readDocument(await getDocFromServer(ref), target)};
    }));
    if (!active()) return;
    const stops = [];
    learnerWatches.set(id, stops);
    for (const {target, ref, value} of records) {
      saved.set(target.id, value);
      stops.push(onSnapshot(ref, snapshot => {
        if (active() && !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites) {
          accept(id, target, readDocument(snapshot, target), current);
        }
      }, () => { if (active()) publish("error"); }));
    }
    if (withWithdrawals) stops.push(watchWallet(owner, id, current));
  }

  // Keep other children's sessions alive when a sibling is added or archived.
  async function applyFamily(next, owner, current) {
    if (current !== generation || next.revision < family.revision) return;
    family = next;
    profiles = [...originalIds, ...Object.keys(next.extra).sort()]
      .filter(id => !next.archived.includes(id));
    for (const id of savedLevels.keys()) if (!profiles.includes(id)) detachLearner(id);
    if (profile && !profiles.includes(profile)) profile = null;
    if (phase === "ready") publish(phase);
    await Promise.all(profiles.filter(id => !savedLevels.has(id)).map(id => attachLearner(id, owner, current)));
    if (current === generation && phase === "ready" && !profile) publish(phase);
  }

  async function load(user) {
    const current = ++generation;
    for (const unwatch of watches) unwatch();
    watches = [];
    for (const id of savedLevels.keys()) detachLearner(id);
    profiles = originalIds;
    family = emptyFamily;
    admin = null;
    uid = user?.uid ?? null;
    profile = withProfiles ? null : "primary";
    names = defaultNames;
    if (!authReady) return;
    if (!uid) {
      publish("guest");
      return;
    }
    if (!levels.length) {
      publish("ready");
      return;
    }
    publish("loading");
    const owner = uid;
    try {
      let directory = emptyFamily;
      if (withProfiles) {
        const [existing, roster] = await Promise.all([
          getDocFromServer(namesRef(owner)), getDocFromServer(familyRef(owner)),
        ]);
        if (current !== generation) return;
        names = existing.data() ?? defaultNames;
        directory = roster.data() ?? emptyFamily;
      }
      await applyFamily(directory, owner, current);
      if (current !== generation) return;
      if (withProfiles) {
        const failed = () => { if (current === generation) publish("error"); };
        watches.push(onSnapshot(familyRef(owner), {includeMetadataChanges:true}, snapshot => {
          if (current !== generation || snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
          const next = snapshot.data() ?? emptyFamily;
          if (next.revision > family.revision) applyFamily(next, owner, current).catch(failed);
        }, failed));
        watches.push(onSnapshot(namesRef(owner), {includeMetadataChanges:true}, snapshot => {
          if (current !== generation || snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
          names = snapshot.data() ?? defaultNames;
          publish(phase);
        }, () => { if (current === generation) publish("error"); }));
      }
      publish("ready");
    } catch {
      if (current === generation) publish("error");
    }
  }

  function reviewRef(key) {
    if (!uid || !profile || phase !== "ready" || auth.currentUser?.uid !== uid) {
      throw new Error("No active review account.");
    }
    return doc(db, ...learnerPath(uid, profile), "reviews", key);
  }

  function watchReview(key, receive, onError) {
    const owner = uid, id = profile, current = generation;
    const active = () => current === generation && profile === id && auth.currentUser?.uid === owner;
    return onSnapshot(reviewRef(key), {includeMetadataChanges:true}, snapshot => {
      if (!active() || snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
      receive(snapshot.data() ?? null);
    }, () => { if (active()) onError(); });
  }

  async function loadReview(key) {
    const owner = uid, id = profile, current = generation;
    const snapshot = await getDocFromServer(reviewRef(key));
    if (current !== generation || id !== profile || auth.currentUser?.uid !== owner) {
      throw new Error("Review account changed.");
    }
    return snapshot.data() ?? null;
  }

  async function saveReview(key, state) {
    const owner = uid, id = profile, current = generation;
    const ref = reviewRef(key);
    return runTransaction(db, async transaction => {
      const previous = (await transaction.get(ref)).data();
      if (current !== generation || id !== profile || auth.currentUser?.uid !== owner) {
        throw new Error("Review account changed.");
      }
      if ((previous?.revision ?? 0) !== state.revision - 1) throw new Error("review-changed");
      transaction.set(ref, state);
    });
  }

  async function update(target, change) {
    const current = generation;
    const owner = uid;
    const id = profile;
    if (phase !== "ready" || !id || !levels.includes(target) || !owner || auth.currentUser?.uid !== owner) {
      throw new Error("No active study account.");
    }
    const reference = referenceFor(owner, target, id);
    const saved = await runTransaction(db, async transaction => {
      if (generation !== current || auth.currentUser?.uid !== owner) throw new Error("Study account changed.");
      const {progress, revision: previous} = readDocument(await transaction.get(reference), target);
      if (generation !== current || auth.currentUser?.uid !== owner) throw new Error("Study account changed.");
      const {changed, result} = change(progress, target.entries);
      const next = previous + Number(changed);
      if (changed) transaction.set(reference, {...progress, revision: next});
      return {progress, revision: next, result};
    });
    if (auth.currentUser?.uid !== owner) throw new Error("Study account changed.");
    accept(id, target, saved, current);
    return saved.result;
  }

  async function withdraw(amount, expectedTotal) {
    const owner = uid;
    const id = profile;
    const current = generation;
    const checkAccount = () => {
      if (!withWithdrawals || phase !== "ready" || !owner || !id || profile !== id ||
          generation !== current || auth.currentUser?.uid !== owner) {
        throw new Error("No active study account.");
      }
    };
    checkAccount();
    if (!Number.isSafeInteger(amount) || amount < withdrawalUnit || amount % withdrawalUnit !== 0) {
      throw new Error("Invalid withdrawal amount.");
    }
    const path = withdrawalPath(owner, id);
    const reference = doc(db, ...path);
    const saved = await runTransaction(db, async transaction => {
      checkAccount();
      const {total: previous, earlierTotal} = readWithdrawals(await transaction.get(reference));
      if (previous !== expectedTotal) throw new Error("withdrawal-changed");
      const documents = await Promise.all(levels.map(target => transaction.get(referenceFor(owner, target, id))));
      checkAccount();
      const progress = documents.map((snapshot, index) => readDocument(snapshot, levels[index]).progress);
      const earned = progress.reduce((sum, saved) => sum + totalEarned(saved), 0);
      const next = previous + amount;
      if (!Number.isSafeInteger(next) || next > earned) throw new Error("withdrawal-balance");
      // A legacy learner can withdraw before answering a new question. Publish the
      // proven steps atomically so getAfter() uses the same balance as the UI.
      documents.forEach((snapshot, index) => {
        const data = snapshot.data();
        if (!data || data.marks || !totalEarned(progress[index])) return;
        transaction.set(referenceFor(owner, levels[index], id),
          {...data, marks: progress[index].marks, revision: data.revision + 1});
      });
      transaction.set(reference, {total: next, earlierTotal});
      transaction.set(doc(db, ...path, "entries", String(next)), {
        total: next, amount, createdAt: serverTimestamp(),
      });
      return {total: next, earlierTotal};
    });
    checkAccount();
    const withdrawals = wallets.get(id);
    if (withdrawals?.status !== "ready" || withdrawals.total < saved.total) {
      wallets.set(id, {status: "ready", ...saved});
      publish(phase);
    }
    return saved.total;
  }

  async function getWithdrawalHistory(before = null) {
    const owner = uid;
    const id = profile;
    const current = generation;
    if (!withWithdrawals || phase !== "ready" || !owner || !id || auth.currentUser?.uid !== owner) {
      throw new Error("No active study account.");
    }
    const constraints = [orderBy("total", "desc"), limit(withdrawalPageSize + 1)];
    if (before !== null) constraints.push(startAfter(before));
    const entries = collection(db, ...withdrawalPath(owner, id), "entries");
    const {docs} = await getDocsFromServer(query(entries, ...constraints));
    if (current !== generation || profile !== id || auth.currentUser?.uid !== owner) throw new Error("Study account changed.");
    const shown = docs.slice(0, withdrawalPageSize).map(snapshot => snapshot.data());
    return {
      entries: shown.map(({amount, createdAt}) => ({amount, date: createdAt.toDate()})),
      nextCursor: docs.length > withdrawalPageSize ? shown.at(-1).total : null,
    };
  }

  function pinRef(session, key) {
    return doc(db, "studyProgress", session.uid, "managerPin", key);
  }

  function checkManager(session, unlocked = false) {
    if (!session || admin !== session || uid !== session.uid || profile !== null ||
        phase !== "ready" || auth.currentUser?.uid !== uid || Date.now() >= session.expires ||
        (unlocked && !session.token)) throw new Error("verify-parent");
  }

  function permit(transaction, session, token = session.token) {
    transaction.set(pinRef(session, "permit"), {ticket:token + ":" + randomHex(16), at:serverTimestamp()});
  }

  async function writePin(session, pin, first) {
    const salt = randomHex(16);
    const verifier = await pinVerifier(pin, salt);
    const status = pinRef(session, "status");
    await runTransaction(db, async transaction => {
      const prior = (await transaction.get(status)).data();
      checkManager(session, !first);
      if (first ? !!prior : prior?.salt !== session.salt) throw new Error("pin-changed");
      if (!first) permit(transaction, session);
      transaction.set(pinRef(session, "vault"), {verifier, salt});
      transaction.set(status, {salt, tries:0, at:serverTimestamp()});
    });
    checkManager(session);
    session.salt = salt;
    return verifier;
  }

  async function unlockManager(pin, setup = false) {
    const session = admin;
    checkManager(session);
    session.token = null;
    if (setup !== !session.salt) throw new Error("pin-changed");
    const candidate = setup ? await writePin(session, pin, true) : await pinVerifier(pin, session.salt);
    const token = randomHex(32);
    const status = pinRef(session, "status");
    // A separate committed attempt is mandatory even when the PIN is wrong.
    const tries = await runTransaction(db, async transaction => {
      const before = (await transaction.get(status)).data();
      checkManager(session);
      if (before?.salt !== session.salt) throw new Error("pin-changed");
      const count = before.tries < 5 ? before.tries + 1 : 1;
      transaction.set(status, {salt:before.salt, tries:count, at:serverTimestamp()});
      transaction.set(pinRef(session, "attempt"), {proof:candidate + token, at:serverTimestamp()});
      return count;
    }).catch(async error => {
      if (error.code === "permission-denied" && (await getDocFromServer(status)).data()?.tries === 5) {
        throw new Error("pin-locked");
      }
      throw error;
    });
    try {
      await runTransaction(db, async transaction => {
        checkManager(session);
        permit(transaction, session, token);
        transaction.set(status, {salt:session.salt, tries:0, at:serverTimestamp()});
      });
    } catch (error) {
      checkManager(session);
      if (error.code !== "permission-denied") throw error;
      if (tries === 5) throw new Error("pin-locked");
      throw Object.assign(new Error("wrong-pin"), {remaining:5 - tries});
    }
    checkManager(session);
    session.token = token;
  }

  onAuthStateChanged(auth, user => {
    authReady = true;
    return load(user);
  });
  return {
    login() {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({prompt: "select_account"});
      return signInWithPopup(auth, provider);
    },
    logout() { return signOut(auth); },
    retry() { return load(auth.currentUser); },
    selectProfile(id) {
      if (!withProfiles || !uid || phase !== "ready" || auth.currentUser?.uid !== uid ||
          (id !== null && (!profiles.includes(id) || savedLevels.get(id)?.size !== levels.length))) {
        throw new Error("Choose an available profile.");
      }
      admin = null;
      profile = id;
      publish(phase);
    },
    async verifyParent() {
      const user = auth.currentUser, current = generation;
      if (!withProfiles || !uid || user?.uid !== uid || profile || phase !== "ready") throw new Error("No family.");
      admin = null;
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({prompt:"select_account"});
      const result = await reauthenticateWithPopup(user, provider);
      if (current !== generation || profile || result.user.uid !== uid) throw new Error("Account changed.");
      const session = {uid, expires:Date.now() + pinWindow, token:null};
      const status = (await getDocFromServer(pinRef(session, "status"))).data();
      if (current !== generation || profile || auth.currentUser?.uid !== uid) throw new Error("Account changed.");
      session.salt = status?.salt;
      admin = session;
      return {setup:!status, expires:session.expires};
    },
    unlockManager,
    async changePin(pin) {
      const session = admin;
      checkManager(session, true);
      await writePin(session, pin, false);
      admin = null;
    },
    closeManager() { admin = null; },
    async manageProfile(action, id, label, expected) {
      const owner = uid, session = admin;
      checkManager(session, true);
      if (action === "add") id = "child" + crypto.randomUUID().replaceAll("-", "");
      const familyDoc = familyRef(owner), namesDoc = namesRef(owner);
      await runTransaction(db, async transaction => {
        const [familySnap, originalSnap] = await Promise.all([transaction.get(familyDoc), transaction.get(namesDoc)]);
        checkManager(session, true);
        const before = familySnap.data() ?? emptyFamily;
        const original = originalSnap.data() ?? defaultNames;
        const all = {...original, ...before.extra};
        if (before.revision !== expected.familyRevision ||
            originalIds.some(key => expected.names[key] !== original[key])) throw new Error("family-changed");
        if ((action === "add") === Object.hasOwn(all, id)) throw new Error("family-changed");
        const next = {revision:before.revision + 1, extra:{...before.extra}, archived:[...before.archived], changed:id};
        if (action === "archive" && !before.archived.includes(id)) next.archived.push(id);
        else if (action === "restore" && before.archived.includes(id)) {
          next.archived = before.archived.filter(key => key !== id);
        } else if (action === "add" || action === "rename") {
          const name = label.trim().normalize("NFC");
          if (!name || name.length > 12 || Object.entries(all).some(([key,value]) =>
            key !== id && value.trim().normalize("NFC") === name)) throw new Error("invalid-name");
          if (originalIds.includes(id)) transaction.set(namesDoc, {...original, [id]:name});
          else next.extra[id] = name;
        } else throw new Error("family-changed");
        permit(transaction, session);
        transaction.set(familyDoc, next);
      });
      return id;
    },
    withdraw,
    getWithdrawalHistory,
    loadReview,
    watchReview,
    saveReview,
    selectLevels(targets) {
      levels = targets;
      return load(auth.currentUser);
    },
    answer(target, direction, id, correct, details = false) {
      return update(target, (progress, entries) => {
        const entry = entries.find(item => item.id === id);
        if (!entry || !directions.includes(direction)) throw new Error("Invalid question.");
        const result = scoreAnswer(progress, direction, entry, correct);
        // An attempted item stays present even when its streak returns to zero.
        progress[direction][id] = result.count;
        return {changed: true, result: details ? result : result.count};
      });
    },
    importGuest(target, guest) {
      if (profile !== "primary") return Promise.reject(new Error("Guest progress belongs to the first learner."));
      return update(target, (progress, entries) => {
        const local = readProgress(guest, entries);
        let imported = 0;
        for (const direction of directions) {
          for (const {id, grade} of entries) {
            if (progress[direction][id] !== undefined) continue;
            const steps = local.marks[grade];
            if (!steps?.includes(markId(id, direction, 1))) continue;
            progress[direction][id] = local[direction][id] ?? 0;
            const marks = progress.marks[grade] ??= [];
            for (let step = 1; step <= goal; step++) {
              const key = markId(id, direction, step);
              if (steps.includes(key) && !marks.includes(key)) marks.push(key);
            }
            imported++;
          }
        }
        return {changed: imported > 0, result: imported};
      });
    },
  };
}

export function connectDashboard(levels, onChange, {withProfiles = false} = {}) {
  const connection = connectDocuments(onChange, {withWithdrawals: true, withProfiles});
  connection.selectLevels(levels);
  return connection;
}

// Keep the earlier single-grade interface available for cached versions of the app.
export function connectProgress(entriesOrChange, legacyChange) {
  const onChange = legacyChange ?? entriesOrChange;
  let level = legacyChange ? {id: "grade5", legacy: true, entries: entriesOrChange} : null;
  const connection = connectDocuments(({progressByLevel, ...account}) =>
    onChange({...account, progress: progressByLevel[level?.id]})
  );
  if (level) connection.selectLevels([level]);
  return {
    login: connection.login,
    logout: connection.logout,
    retry: connection.retry,
    select(target) {
      if (level === target) return;
      level = target;
      return connection.selectLevels(target ? [target] : []);
    },
    answer(direction, id, correct) { return connection.answer(level, direction, id, correct); },
    importGuest(guest) { return connection.importGuest(level, guest); },
  };
}
