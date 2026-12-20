(() => {
  const modes = Object.freeze({
    character: {name: "한자 → 훈음", question: "이 한자의 훈음은 무엇일까요?"},
    meaning: {name: "훈음 → 한자", question: "이 훈음에 해당하는 한자는 무엇일까요?"},
  });
  const goal = 3;
  // The first five grades share a document. Use each character's own grade.
  const rewardPlan = {
    "8급": {size: 30, rate: 2, bonus: 200},
    "7급": {size: 20, rate: 3, bonus: 300},
    "6급": {size: 20, rate: 4, bonus: 300},
    "준5급": {size: 30, rate: 5, bonus: 400},
    "5급": {size: 150, rate: 6, bonus: 400},
    "준4급": {size: 150, rate: 7, bonus: 500},
    "4급": {size: 200, rate: 8, bonus: 500},
    "준3급": {size: 200, rate: 9, bonus: 600},
    "3급": {size: 200, rate: 10, bonus: 600},
  };
  const clean = meaning => meaning.replace(/\[[^\]]*\]|\([\p{Script=Han}]+\)/gu, "").trim();
  const normalize = value => value.normalize("NFKC").replace(/[\s()[\]·]/gu, "");

  function readings(entry) {
    const studyMeanings = clean(entry.meaning).split("·");
    const sounds = new Set([entry.reading, ...entry.sounds.split("·")]);
    const pairs = studyMeanings.flatMap(meaning =>
      [...sounds].filter(Boolean).map(sound => normalize(meaning + sound)));
    for (const alternate of entry.other.split(" / ").filter(Boolean)) {
      const separator = alternate.lastIndexOf(" ");
      const alternateMeanings = clean(alternate.slice(0, separator)).split("·");
      for (const meaning of alternateMeanings) {
        for (const sound of alternate.slice(separator + 1).split("·")) {
          pairs.push(normalize(meaning + sound));
        }
      }
    }
    return new Set(pairs);
  }

  function prepare(raw) {
    return raw.map(entry => ({
      ...entry,
      label: clean(entry.meaning) + " " + entry.reading,
      written: entry.char.normalize("NFKC"),
      accepted: readings(entry),
    }));
  }

  function emptyProgress() {
    return {character: {}, meaning: {}, correctCounts: {character: 0, meaning: 0}, marks: {}};
  }

  function readCorrectCounts(value) {
    const safe = count => Number.isSafeInteger(count) && count >= 0 ? count : 0;
    return {character: safe(value?.character), meaning: safe(value?.meaning)};
  }

  // Six unique milestones per ID. The last digit is 1–3 (character) or 4–6 (meaning).
  function markId(id, mode, step) {
    return id * 10 + (mode === "meaning" ? goal : 0) + step;
  }

  function readProgress(saved, entries, keepAttempts = false) {
    const result = emptyProgress();
    result.correctCounts = readCorrectCounts(saved?.correctCounts);
    const paid = new Map();
    for (const {id, grade} of entries) {
      if (!paid.has(grade)) {
        const list = saved?.marks?.[grade];
        paid.set(grade, new Set(Array.isArray(list) ? list : []));
      }
      for (const mode of Object.keys(modes)) {
        const count = saved?.[mode]?.[id];
        if (Number.isInteger(count) && count >= (keepAttempts ? 0 : 1) && count <= goal) {
          result[mode][id] = count;
        }
        // A saved streak proves every preceding step, even on pre-reward documents.
        for (let step = 1; step <= goal; step++) {
          const key = markId(id, mode, step);
          if (step > streak(result, mode, id) && !paid.get(grade).has(key)) break;
          (result.marks[grade] ??= []).push(key);
        }
      }
    }
    return result;
  }

  function parseProgress(value, entries) {
    return readProgress(JSON.parse(value ?? "null"), entries);
  }

  function earnings(progress, label, mode) {
    const {rate, size, bonus} = rewardPlan[label];
    const marks = progress.marks[label] ?? [];
    if (mode) return rate * marks.filter(key => (key % 10 > goal) === (mode === "meaning")).length;
    return marks.length * rate + (marks.length === size * goal * 2 ? bonus : 0);
  }

  function totalEarned(progress) {
    return Object.keys(progress.marks).reduce((sum, label) => sum + earnings(progress, label), 0);
  }

  function streak(progress, mode, id) {
    return progress[mode][id] ?? 0;
  }

  function record(progress, mode, id, correct) {
    if (correct) progress.correctCounts[mode]++;
    const before = streak(progress, mode, id);
    const after = before >= goal ? goal : (correct ? before + 1 : 0);
    if (after) progress[mode][id] = after;
    else delete progress[mode][id];
    return after;
  }

  function scoreAnswer(progress, mode, {id, grade}, correct) {
    const count = record(progress, mode, id, correct);
    const key = markId(id, mode, count);
    const marks = progress.marks[grade] ??= [];
    if (!correct || marks.includes(key)) return {count, gain: 0, bonus: 0};
    marks.push(key);
    const {rate, size, bonus} = rewardPlan[grade];
    return {count, gain: rate, bonus: marks.length === size * goal * 2 ? bonus : 0};
  }

  function completed(entries, progress, mode) {
    return entries.filter(({id}) => mode
      ? streak(progress, mode, id) === goal
      : Object.keys(modes).every(direction => streak(progress, direction, id) === goal));
  }

  function shuffle(items, random) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }

  function makeQuestion(entries, progress, mode, random = Math.random) {
    const available = entries.filter(({id}) => streak(progress, mode, id) < goal);
    if (available.length === 0) return null;
    const answer = available[Math.floor(random() * available.length)];
    return questionFor(entries, answer, mode, random);
  }

  function questionFor(entries, answer, mode, random) {
    const answerLabel = normalize(answer.label);
    const candidates = shuffle(entries.filter(entry =>
      entry.written !== answer.written &&
      !answer.accepted.has(normalize(entry.label)) &&
      !entry.accepted.has(answerLabel)), random);
    const used = new Set([mode === "character" ? answerLabel : answer.written]);
    const choices = [answer];
    for (const entry of candidates) {
      const value = mode === "character" ? normalize(entry.label) : entry.written;
      if (used.has(value)) continue;
      choices.push(entry);
      if (choices.length === 4) break;
      used.add(value);
    }
    if (choices.length !== 4) throw new Error("보기 4개를 만들 수 없습니다.");
    return {mode, answer, choices: shuffle(choices, random)};
  }

  // One pass covers the selected pool. A seed reproduces the order on a second
  // device without re-writing a thousand IDs on every answer. Choices stay random.
  const reviewSize = 20;
  function startReview(pool, mode, saved = null, random = Math.random) {
    const fresh = (pass, revision) => ({
      pass, revision, seed: Math.floor(random() * 0x100000000), start: 0,
      answers: "", retry: [], retryAnswers: "",
    });
    const base = saved ?? fresh(1, 1);
    const valid = n => Number.isSafeInteger(n) && n >= 0;
    if (!pool.length || !Object.hasOwn(modes, mode) ||
        !valid(base.pass) || !base.pass || !valid(base.revision) || !base.revision ||
        !valid(base.seed) || base.seed >= 0x100000000 ||
        !valid(base.start) || base.start >= pool.length || base.start % reviewSize ||
        typeof base.answers !== "string" || !/^[012]*$/.test(base.answers) ||
        base.answers.length > pool.length || base.answers.length < base.start ||
        base.answers.length > base.start + reviewSize ||
        !Array.isArray(base.retry) || base.retry.length > reviewSize ||
        new Set(base.retry).size !== base.retry.length ||
        typeof base.retryAnswers !== "string" || !/^[01]*$/.test(base.retryAnswers) ||
        base.retryAnswers.length > base.retry.length ||
        (base.retry.length && base.answers.length !== Math.min(pool.length, base.start + reviewSize)) ||
        base.retry.some((n, i) => !valid(n) || base.answers[n] !== (base.retryAnswers[i] === "1" ? "2" : "0"))) {
      throw new Error("Invalid review progress.");
    }
    let seed = base.seed;
    const deck = shuffle([...pool].sort((a,b) => a.id - b.id), () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    });
    function round(state) {
      const {answers, retry, retryAnswers, start, pass, revision} = state;
      const retrying = retry.length > 0;
      const results = retrying ? retryAnswers : answers.slice(start);
      const size = retrying ? retry.length : Math.min(reviewSize, deck.length - start);
      const done = results.length === size;
      const index = retrying ? retry[results.length] : answers.length;
      const missed = [];
      for (let i = 0; i < answers.length; i++) if (answers[i] === "0") missed.push(i);
      const advance = change => round({...state, ...change, revision:revision + 1});
      return {
        mode, state, pass, size, done, scope: pool.length, retry: retrying,
        covered: answers.length, left: pool.length - answers.length,
        answered: results.length, correct: results.replaceAll("0", "").length,
        errors: results.split("0").length - 1, unresolved: missed.length,
        firstCorrect: answers.split("1").length - 1,
        question() {
          if (done) throw new Error("Review batch finished.");
          return questionFor(pool, deck[index], mode, random);
        },
        answer(selected) {
          if (done) throw new Error("Review batch finished.");
          const correct = selected.id === deck[index].id;
          if (!retrying) return advance({answers:answers + Number(correct)});
          // 0 = missed, 1 = right on first try, 2 = corrected in review.
          return advance({
            retryAnswers:retryAnswers + Number(correct),
            answers:correct ? answers.slice(0, index) + "2" + answers.slice(index + 1) : answers,
          });
        },
        retryMissed() {
          if (!done || !missed.length) throw new Error("No review mistakes.");
          return advance({retry:shuffle(missed, random).slice(0, reviewSize), retryAnswers:""});
        },
        next() {
          if (!done) throw new Error("Finish this review batch first.");
          if (answers.length === pool.length) return startReview(pool, mode, fresh(pass + 1, revision + 1), random);
          return advance({start:answers.length, retry:[], retryAnswers:""});
        },
      };
    }
    return round(base);
  }

  globalThis.HanjaQuiz = {modes, goal, prepare, emptyProgress, readCorrectCounts, readProgress, parseProgress,
    streak, record, completed, makeQuestion, reviewSize, startReview, rewardPlan, scoreAnswer, earnings, totalEarned, markId};
})();
