import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut }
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

function connectDocuments(onChange, {withWithdrawals = false, withProfiles = false} = {}) {
  const profiles = withProfiles ? Object.keys(defaultNames) : ["primary"];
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

  function profileRoot(id) {
    if (id === "primary") return "studyProgress";
    if (id === "second") return "studyProgressSecond";
    throw new Error("Choose a learner first.");
  }

  function referenceFor(owner, target, id) {
    const root = profileRoot(id);
    return target.legacy
      ? doc(db, root, owner)
      : doc(db, root, owner, "levels", target.id);
  }

  function withdrawalPath(owner, id) {
    return [profileRoot(id), owner, "rewards", "withdrawals"];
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
      state.names = names;
      if (!profile && phase === "ready") {
        state.profiles = profiles.map(id => ({id, progressByLevel: progressFor(id)}));
      }
    }
    onChange(state);
  }

  function accept(id, target, saved, current) {
    const byLevel = savedLevels.get(id);
    if (current !== generation || saved.revision <= (byLevel.get(target.id)?.revision ?? -1)) return;
    byLevel.set(target.id, saved);
    if (phase === "ready" && (!profile || profile === id)) publish("ready");
  }

  function watchWallet(owner, id, current) {
    const setWallet = next => {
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

  async function load(user) {
    const current = ++generation;
    for (const unwatch of watches) unwatch();
    watches = [];
    savedLevels.clear();
    wallets.clear();
    for (const id of profiles) savedLevels.set(id, new Map());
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
      const reads = profiles.flatMap(id => levels.map(async target => {
        const reference = referenceFor(owner, target, id);
        const saved = readDocument(await getDocFromServer(reference), target);
        return {id, target, reference, saved};
      }));
      const [documents, nameSnapshot] = await Promise.all([
        Promise.all(reads), withProfiles ? getDocFromServer(namesRef(owner)) : null,
      ]);
      if (current !== generation) return;
      names = nameSnapshot?.data() ?? defaultNames;
      for (const {id, target, saved} of documents) accept(id, target, saved, current);
      watches = documents.map(({id, target, reference}) => onSnapshot(reference, snapshot => {
        if (!snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites) {
          accept(id, target, readDocument(snapshot, target), current);
        }
      }, () => {
        if (current === generation) publish("error");
      }));
      if (withWithdrawals) {
        for (const id of profiles) watches.push(watchWallet(owner, id, current));
      }
      if (withProfiles) {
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
    return doc(db, profileRoot(profile), uid, "reviews", key);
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
          (id !== null && !profiles.includes(id))) throw new Error("Choose an available profile.");
      profile = id;
      publish(phase);
    },
    async renameProfiles(next, original) {
      const owner = uid;
      const current = generation;
      if (!withProfiles || !owner || phase !== "ready" || profile || auth.currentUser?.uid !== owner) {
        throw new Error("No active family.");
      }
      const reference = namesRef(owner);
      await runTransaction(db, async transaction => {
        const previous = (await transaction.get(reference)).data() ?? defaultNames;
        if (current !== generation || auth.currentUser?.uid !== owner) throw new Error("Study account changed.");
        if (profiles.some(id => previous[id] !== original[id])) throw new Error("names-changed");
        transaction.set(reference, next);
      });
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
