import { addDays, diffDays, eachDay, weekday } from './core/dates';
import { DAILY_PLAN_DAYS, planDailyStudy } from './core/dailyPlan';
import { isBigPaper } from './core/dayFrame';
import { habitDoneOn } from './core/routine';
import {
  bestDay,
  chapterDeadline,
  DayLoad,
  layoutDay,
  planSuggestions,
  prepExamsOn,
  priority,
  proposeDays,
  readiness,
  REVISION_SESSION_MINS,
  stepsFor,
  tuitionsOn,
} from './core/engine';
import { planExamSlots, summarizeSlots } from './core/examPlan';
import { planSeriesSlots } from './core/examSeries';
import { shortDate } from './core/shortDate';
import { CHAPTER_STATUSES, EXAM_PREP_DAYS, EXAM_SERIES, PLANNING_HORIZON_DAYS, REVISION_INTERVALS } from './core/types';
import { read, write } from './db';
import { badRequest, conflict, invalidField, notFound, unprocessable } from './errors';
import {
  copy,
  examsFrom,
  insertTasks,
  liveHomeworkIds,
  liveTasksFrom,
  logFor,
  newId,
  openHomework,
  requireChapter,
  requireTask,
  slippedTasks,
  startFromNow,
  studentDay,
  tasksInRange,
} from './queries';
import { bool, dateKey, intIn, list, oneOf, text, timeMinutes, unique } from './validate';

/** Days ahead used to judge free room when moving work between days. */
const LOAD_WINDOW_DAYS = 45;
const VIEWABLE_PAST_DAYS = 60;
/** How far ahead the calendar can show a day (half-yearly and final papers can be four months ahead). */
const VIEWABLE_AHEAD_DAYS = 135;
const MIN_STRIP_DAYS = 14;
const MAX_STRIP_DAYS = 135;
/** How far back missed tasks still produce a "move it" suggestion. */
const MISSED_LOOKBACK_DAYS = 7;

const maxDate = (a, b) => (a > b ? a : b);

/* ---------- Tests ---------- */

/**
 * School homework has its own daily slot, so only study work competes for Test prep minutes.
 * Homework still takes its time on the timeline, so it is kept in the load for fit checks.
 */
const isStudyWork = (task) => Boolean(task.examId) || (task.kind !== 'homework' && task.daily?.type !== 'night');

/** Upcoming tests with days left, chapter statuses and how many are revised. */
export function upcomingExams(data, today) {
  const byKey = new Map(data.chapters.map((chapter) => [chapter.key, chapter]));
  const statusByKey = new Map(data.chapters.map((chapter) => [chapter.key, chapter.status]));
  return examsFrom(data, today).map((exam) => ({
    ...copy(exam),
    daysLeft: diffDays(today, exam.date),
    readiness: readiness(exam.chapterKeys, statusByKey),
    chapters: exam.chapterKeys.flatMap((key) => {
      const chapter = byKey.get(key);
      return chapter ? [{ key, name: chapter.name, status: chapter.status }] : [];
    }),
  }));
}

export function listExams() {
  const data = read();
  return upcomingExams(data, studentDay(data).today);
}

/**
 * Puts self study, homework and revision slots for a test on the calendar.
 * Chapters that already have open slots in the test's preparation window are left alone.
 */
export function planForExam(draft, exam, ctx) {
  const windowStart = addDays(exam.date, -EXAM_PREP_DAYS);
  const skipChapterKeys = new Set(
    liveTasksFrom(draft, ctx.today)
      // Daily revision and self study don't count: the test still needs its own steps.
      .filter((task) => task.chapterKey && !task.daily && !task.done && task.date >= windowStart && task.date < exam.date)
      .map((task) => task.chapterKey),
  );
  const { blocks, reason, unplaced } = planExamSlots({
    exam,
    chapters: draft.chapters,
    profile: ctx.profile,
    // School homework has its own daily slot, so only study work competes for Test prep time.
    load: new DayLoad(tasksInRange(draft, ctx.today, exam.date), { exams: draft.exams, counts: isStudyWork, now: ctx.now }),
    today: ctx.today,
    start: ctx.start,
    skipChapterKeys,
  });
  insertTasks(draft, blocks.map((block) => ({ ...block, source: 'app', status: 'accepted' })));
  return summarizeSlots(blocks, reason, unplaced);
}

/** The subject must be one the student takes, and every chapter must belong to it. Returns unique keys. */
function checkSubjectAndChapters(data, profile, subject, chapterKeys) {
  if (!profile.subjects.includes(subject)) throw badRequest('That subject is turned off', 'SUBJECT_NOT_SELECTED');
  const keys = unique(list(chapterKeys, 'chapterKeys', { min: 1, max: 40, message: 'Tick at least one chapter so the planner knows what to revise.' }));
  const fits = keys.every((key) => data.chapters.some((chapter) => chapter.key === key && chapter.subject === subject));
  if (!fits) throw badRequest('Pick chapters from this subject', 'UNKNOWN_CHAPTER');
  return keys;
}

/** Adds a test and plans its study slots on the calendar straight away. */
export function createExam(input) {
  return write((draft) => {
    const ctx = studentDay(draft);
    const { profile, today } = ctx;
    const keys = checkSubjectAndChapters(draft, profile, input.subject, input.chapterKeys);
    const name = text(input.name, 'name', { max: 80, required: 'Give the test a name.' });
    const date = dateKey(input.date, 'date');
    if (date <= today) throw badRequest('Pick a date after today', 'EXAM_IN_PAST');
    const weight = intIn(input.weight, 1, 100, 'weight');
    const exam = { id: newId(draft), type: 'unit', subject: input.subject, name, date, weight, chapterKeys: keys };
    draft.exams.push(exam);
    clearDailyStudyForTests(draft, ctx);
    return { exam: copy(exam), planned: planForExam(draft, exam, ctx) };
  });
}

/**
 * Changes a test's name, date, weight, subject or chapters. A half-yearly or final paper can
 * also change its time (`paperStart`, `paperEnd`, or `paperStart: null` to clear it), and
 * `studyLeave` for its whole exam. Study blocks already in the plan stay; scheduling from the
 * syllabus then plans around the new date and chapters.
 */
export function updateExam(id, patch) {
  if (!patch || !Object.keys(patch).length) throw badRequest('Send at least one field to change');
  return write((draft) => {
    const { profile, today } = studentDay(draft);
    const exam = draft.exams.find((item) => item.id === id);
    if (!exam) throw notFound('Test not found', 'EXAM_NOT_FOUND');
    const name = patch.name === undefined ? exam.name : text(patch.name, 'name', { max: 80, required: 'Give the test a name.' });
    const date = patch.date === undefined ? exam.date : dateKey(patch.date, 'date');
    // A test that is today can still be renamed; only a newly picked date has to be in the future.
    if (date !== exam.date && date <= today) throw badRequest('Pick a date after today', 'EXAM_IN_PAST');
    const weight = patch.weight === undefined ? exam.weight : intIn(patch.weight, 1, 100, 'weight');
    const subject = patch.subject ?? exam.subject;
    if (subject !== exam.subject && patch.chapterKeys === undefined) throw badRequest('Pick chapters from the new subject', 'UNKNOWN_CHAPTER');
    const chapterKeys =
      patch.subject !== undefined || patch.chapterKeys !== undefined
        ? checkSubjectAndChapters(draft, profile, subject, patch.chapterKeys ?? exam.chapterKeys)
        : exam.chapterKeys;
    const timed = patch.paperStart !== undefined || patch.paperEnd !== undefined;
    if ((timed || patch.studyLeave !== undefined) && !isBigPaper(exam)) {
      throw badRequest('Only half-yearly and final papers have their own time', 'NOT_A_TERM_PAPER');
    }
    Object.assign(exam, { name, date, weight, subject, chapterKeys });
    if (timed && patch.paperStart === null) {
      delete exam.start;
      delete exam.end;
    } else if (timed) {
      Object.assign(exam, paperTime({ paperStart: patch.paperStart, paperEnd: patch.paperEnd }));
    }
    if (patch.studyLeave !== undefined) {
      const studyLeave = bool(patch.studyLeave, 'studyLeave');
      for (const paper of draft.exams) if (paper === exam || (exam.seriesId && paper.seriesId === exam.seriesId)) paper.studyLeave = studyLeave;
    }
    return copy(exam);
  });
}

/* ---------- Datesheet: every exam as a group of papers ---------- */

/** What an exam on the datesheet is. Half-yearly and final exams plan like `EXAM_SERIES`; the rest like a unit test. */
export const DATESHEET_KINDS = ['unit', 'periodic', 'halfYearly', 'final', 'other'];

/** The datesheet group a paper belongs to: its exam's name ("Unit test 1") and kind. */
export function datesheetLabel(input, prefix = '') {
  const seriesName = text(input?.series, `${prefix}series`, { max: 60, required: 'Give this exam a name, for example "Unit test 1".' });
  const kind = oneOf(input?.kind, DATESHEET_KINDS, `${prefix}kind`);
  return { seriesName, kind };
}

/**
 * Stored fields for the papers of one exam. Half-yearly and final papers get the exam's type,
 * a shared `prepFrom` (preparation starts weeks before the first paper), the paper time if
 * given (`start`, `end`: the paper replaces school that day) and `studyLeave` (no school on
 * days between papers; on unless switched off). The others plan like unit tests.
 */
export function datesheetPapers(draft, label, papers, timing = {}) {
  const seriesId = newId(draft);
  const big = EXAM_SERIES[label.kind];
  const firstPaper = papers.map((paper) => paper.date).sort()[0];
  const termFields = big
    ? { prepFrom: addDays(firstPaper, -big.prepDays), studyLeave: timing.studyLeave ?? true, ...(timing.start !== undefined ? { start: timing.start, end: timing.end } : {}) }
    : {};
  return papers.map((paper) => ({
    id: newId(draft),
    type: big ? label.kind : 'unit',
    seriesId,
    ...label,
    ...termFields,
    ...paper,
  }));
}

/** Half-yearly and final papers are written between 06:00 and 18:00 and last 1 to 4 hours. */
const PAPER_EARLIEST = 6 * 60;
const PAPER_LATEST = 18 * 60;

/** A paper time from "HH:MM" `paperStart` and `paperEnd`, or `{}` when neither is given. */
export function paperTime(input) {
  if (input?.paperStart === undefined && input?.paperEnd === undefined) return {};
  const start = timeMinutes(input.paperStart, 'paperStart');
  const end = timeMinutes(input.paperEnd, 'paperEnd');
  if (end <= start) throw invalidField('paperEnd', 'The paper has to end after it starts');
  if (end - start < 60 || end - start > 240) throw invalidField('paperEnd', 'A paper lasts between 1 and 4 hours');
  if (start < PAPER_EARLIEST || end > PAPER_LATEST) throw invalidField('paperStart', 'Papers are written between 06:00 and 18:00');
  return { start, end };
}

/**
 * Plans study slots for newly stored papers. The papers of a half-yearly or final exam share
 * one mixed timetable; every other paper gets its own plan, soonest first.
 */
export function planPapers(draft, papers, ctx) {
  const { profile, today } = ctx;
  const bigExams = new Map();
  const single = [];
  for (const paper of papers) {
    if (paper.prepFrom) bigExams.set(paper.seriesId, [...(bigExams.get(paper.seriesId) ?? []), paper]);
    else single.push(paper);
  }
  const results = [];
  for (const group of bigExams.values()) {
    const lastPaper = group.map((paper) => paper.date).sort().at(-1);
    const { blocks, unplaced, reason } = planSeriesSlots({
      papers: group,
      chapters: draft.chapters,
      profile,
      // School homework has its own daily slot, so only study work competes for Test prep time.
      load: new DayLoad(tasksInRange(draft, today, lastPaper), { exams: draft.exams, counts: isStudyWork, now: ctx.now }),
      today,
      start: ctx.start,
      prepFrom: group[0].prepFrom,
    });
    insertTasks(draft, blocks.map((block) => ({ ...block, source: 'app', status: 'accepted' })));
    results.push({ ...summarizeSlots(blocks, reason), unplaced });
  }
  for (const paper of [...single].sort((a, b) => (a.date < b.date ? -1 : 1))) results.push(planForExam(draft, paper, ctx));
  const firstDates = results.map((result) => result.firstDate).filter(Boolean).sort();
  return {
    added: results.reduce((sum, result) => sum + result.added, 0),
    unplaced: results.reduce((sum, result) => sum + (result.unplaced ?? 0), 0),
    firstDate: firstDates[0] ?? null,
  };
}

/**
 * Adds every paper of one exam from the student's datesheet, each with its own date, subject and
 * syllabus, and plans them. A half-yearly or final may also have a paper time (`paperStart`,
 * `paperEnd`, "HH:MM") and `studyLeave` (only going to school for papers; on by default).
 */
export function createDatesheet(input) {
  const label = datesheetLabel(input);
  const big = Boolean(EXAM_SERIES[label.kind]);
  const timing = big ? { ...paperTime(input), ...(input.studyLeave === undefined ? {} : { studyLeave: bool(input.studyLeave, 'studyLeave') }) } : {};
  return write((draft) => {
    const ctx = studentDay(draft);
    const { profile, today } = ctx;
    const papers = list(input.papers, 'papers', { min: 1, max: 20, message: 'Add at least one paper' });
    const seen = new Set();
    const valid = papers.map((paper, index) => {
      const field = (name) => `papers.${index}.${name}`;
      const name = text(paper.name, field('name'), { max: 80, required: 'Give each paper a name.' });
      const date = dateKey(paper.date, field('date'));
      if (date <= today) throw badRequest(`${name} must be after today`, 'EXAM_IN_PAST');
      const slot = `${paper.subject}|${date}`;
      if (seen.has(slot)) throw badRequest(`${name} is listed twice on the same day`, 'DUPLICATE_PAPER');
      seen.add(slot);
      const chapterKeys = checkSubjectAndChapters(draft, profile, paper.subject, paper.chapterKeys);
      const weight = intIn(paper.weight ?? EXAM_SERIES[label.kind]?.weight ?? 20, 1, 100, field('weight'));
      return { subject: paper.subject, name, date, weight, chapterKeys };
    });
    const stored = datesheetPapers(draft, label, valid, timing);
    draft.exams.push(...stored);
    clearDailyStudyForTests(draft, ctx);
    return { exams: stored.map(copy), planned: planPapers(draft, stored, ctx) };
  });
}

/* ---------- Marks ---------- */

const MAX_OUT_OF = 1000;
const percentOf = ({ score, outOf }) => Math.round((score / outOf) * 100);

function marksValue(value, field, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || (value * 2) % 1 !== 0) throw invalidField(field, 'Use a number; half marks like 32.5 are fine');
  const min = field === 'outOf' ? 1 : 0;
  if (value < min || value > max) throw invalidField(field, field === 'outOf' ? `Use a total from 1 to ${max}` : `Marks can be 0 to ${max}`);
  return value;
}

/** Tests that have happened (today's included), newest first, with any marks entered. */
export function recentResults(data, today, limit = 20) {
  return data.exams
    .filter((exam) => exam.date <= today)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, limit)
    .map((exam) => ({
      id: exam.id,
      subject: exam.subject,
      name: exam.name,
      date: exam.date,
      result: exam.result ? { ...exam.result, percent: percentOf(exam.result) } : null,
    }));
}

/** Saves the marks for a test that has happened (`{ score, outOf }`), or clears them with `null`. */
export function setExamResult(id, result) {
  return write((draft) => {
    const { today } = studentDay(draft);
    const exam = draft.exams.find((item) => item.id === id);
    if (!exam) throw notFound('Test not found', 'EXAM_NOT_FOUND');
    if (exam.date > today) throw badRequest('Add marks once the test has happened', 'EXAM_NOT_TAKEN');
    if (result === null) {
      exam.result = null;
    } else {
      const outOf = marksValue(result?.outOf, 'outOf', MAX_OUT_OF);
      exam.result = { score: marksValue(result?.score, 'score', outOf), outOf };
    }
    return copy(exam);
  });
}

/** Removes a test and its unfinished slots; time already studied stays in the history. */
export function removeExam(id) {
  write((draft) => {
    const index = draft.exams.findIndex((exam) => exam.id === id);
    if (index < 0) throw notFound('Test not found', 'EXAM_NOT_FOUND');
    draft.exams.splice(index, 1);
    draft.tasks = draft.tasks.filter((task) => task.examId !== id || task.done);
    for (const task of draft.tasks) if (task.examId === id) task.examId = null;
  });
  return null;
}

/* ---------- Auto-scheduling ---------- */

export function blockToTask(block) {
  return {
    date: block.date,
    subject: block.subject,
    title: block.title,
    kind: block.kind,
    mins: block.mins,
    deadline: block.deadline,
    score: block.score,
    why: block.why,
    chapterKey: block.chapterKey ?? null,
    homeworkId: block.homeworkId ?? null,
    source: 'app',
    status: 'suggested',
  };
}

/* ---------- Daily plan: self study and revision every day ---------- */

/**
 * What each coming day still needs: 'full' (revision and self study), 'revision' (test-prep
 * days), 'study' (revision is already there) or 'night' (a rest day: night revision only).
 */
function dailyPlanDays(data, ctx) {
  const stored = data.dailyPlan ?? {};
  const days = [];
  for (const date of eachDay(ctx.start, addDays(ctx.today, DAILY_PLAN_DAYS - 1))) {
    const needed = data.dailyLogs?.[date]?.rest ? 'rest' : prepExamsOn(data.exams, date).length ? 'revision' : 'full';
    if (!stored[date]) days.push({ date, mode: needed === 'rest' ? 'night' : needed });
    else if (stored[date] === 'revision' && needed === 'full') days.push({ date, mode: 'study' });
  }
  return days;
}

/**
 * Makes way on a day that becomes a rest day (its open self study and daily revision go; night
 * revision stays), or plans it afresh when it stops being one.
 */
export function clearDailyPlanFor(draft, date, { rest }) {
  const stored = draft.dailyPlan ?? {};
  const goes = (task) => task.date === date && task.daily && !task.done && (!rest || task.daily.type !== 'night');
  draft.tasks = draft.tasks.filter((task) => !goes(task));
  if (rest && stored[date]) stored[date] = 'rest';
  if (!rest) delete stored[date];
  draft.dailyPlan = stored;
}

/** True when a day in the coming week has not had its daily plan yet. */
export function needsDailyPlan(data, ctx) {
  return dailyPlanDays(data, ctx).length > 0;
}

/**
 * Fills the coming week: daily revision every day, and self study filling the study slot on
 * days without test preparation. Each day is filled once; tasks the student skips or moves
 * are not put back.
 */
export function topUpDailyPlan(draft, ctx) {
  const days = dailyPlanDays(draft, ctx);
  if (!days.length) return summarize([]);
  const load = new DayLoad(tasksInRange(draft, days[0].date, days.at(-1).date), { exams: draft.exams, now: ctx.now });
  const blocks = planDailyStudy({ profile: ctx.profile, chapters: draft.chapters, tasks: draft.tasks, load, days });
  insertTasks(draft, blocks.map((block) => ({ ...block, source: 'app', status: 'accepted' })));
  // Remember what each day got; days more than two weeks old are forgotten.
  const kept = Object.entries(draft.dailyPlan ?? {}).filter(([date]) => date >= addDays(ctx.today, -14));
  const stored = { revision: 'revision', night: 'rest' };
  draft.dailyPlan = Object.fromEntries([...kept, ...days.map(({ date, mode }) => [date, stored[mode] ?? 'full'])]);
  return summarize(blocks);
}

/**
 * A new test turns the days before it into test preparation: their daily self study that is
 * still open makes way for it (daily revision stays). Removing the test later brings self
 * study back on those days.
 */
function clearDailyStudyForTests(draft, ctx) {
  const stored = draft.dailyPlan ?? {};
  const prepDays = new Set(Object.keys(stored).filter((date) => date >= ctx.start && stored[date] === 'full' && prepExamsOn(draft.exams, date).length));
  if (!prepDays.size) return;
  draft.tasks = draft.tasks.filter((task) => !(task.daily?.type === 'study' && !task.done && prepDays.has(task.date)));
  for (const date of prepDays) stored[date] = 'revision';
}

export function summarize(blocks) {
  const firstDate = blocks.reduce((first, block) => (!first || block.date < first ? block.date : first), null);
  return { added: blocks.length, firstDate };
}

/** Suggests study blocks before upcoming tests that the student can accept, swap or skip. */
function suggestForStudent(draft, ctx) {
  const liveTasks = liveTasksFrom(draft, ctx.today);
  const plannedChapterDates = new Map();
  for (const task of liveTasks) {
    if (!task.chapterKey) continue;
    plannedChapterDates.set(task.chapterKey, [...(plannedChapterDates.get(task.chapterKey) ?? []), task.date]);
  }
  const blocks = planSuggestions({
    profile: ctx.profile,
    today: ctx.today,
    start: ctx.start,
    load: new DayLoad(liveTasks, { exams: draft.exams, now: ctx.now }),
    homework: openHomework(draft),
    exams: examsFrom(draft, ctx.today),
    chapters: draft.chapters,
    plannedHomeworkIds: liveHomeworkIds(draft),
    plannedChapterDates,
  });
  insertTasks(draft, blocks.map(blockToTask));
  return summarize(blocks);
}

/* ---------- Plan ---------- */

/** Days the calendar should show by default: two weeks, or up to the last test or planned slot. */
function defaultStripDays(data, today) {
  const lastDate = [...examsFrom(data, today).map((exam) => exam.date), ...liveTasksFrom(data, today).map((task) => task.date)].reduce(
    (last, date) => (date > last ? date : last),
    today,
  );
  return Math.min(MAX_STRIP_DAYS, Math.max(MIN_STRIP_DAYS, diffDays(today, lastDate) + 1));
}

/** Day strip: load, limit and markers for a run of days. */
export function planStrip(from, requestedDays) {
  const data = read();
  const { profile, today } = studentDay(data);
  const days = requestedDays === undefined ? defaultStripDays(data, today) : intIn(requestedDays, 1, MAX_STRIP_DAYS, 'days');
  const first = from ?? today;
  const last = addDays(first, days - 1);
  const tasks = tasksInRange(data, first, last);
  const load = new DayLoad(tasks, { exams: data.exams });
  const examDates = new Set(examsFrom(data, first).map((exam) => exam.date));
  const suggestedDates = new Set(tasks.filter((task) => task.status === 'suggested').map((task) => task.date));
  return [...eachDay(first, last)].map((date) => ({
    date,
    plannedMins: load.planned(date),
    limitMins: load.limit(profile, date),
    overloaded: load.isOverloaded(profile, date),
    hasExam: examDates.has(date),
    hasSuggested: suggestedDates.has(date),
  }));
}

/** On an overloaded day, the lowest-priority open task and the best day to move it to. */
function relief(load, profile, today, date, dayTasks) {
  const candidate = dayTasks.filter((task) => task.status === 'accepted' && !task.done).sort((a, b) => a.score - b.score)[0];
  if (!candidate) return null;
  const from = date === today ? addDays(today, 1) : today;
  const to = candidate.deadline > date ? candidate.deadline : addDays(date, 6);
  const toDate = bestDay(load, profile, candidate.mins, from, to, date, candidate);
  return toDate ? { taskId: candidate.id, title: candidate.title, toDate } : null;
}

/** One day laid out around school, tuition and meals. */
export function planDay(date) {
  dateKey(date, 'date');
  const data = read();
  const { profile, today, start } = studentDay(data);
  if (date < addDays(today, -VIEWABLE_PAST_DAYS) || date > addDays(today, VIEWABLE_AHEAD_DAYS)) {
    throw badRequest('That day is outside the planner window', 'DATE_OUT_OF_RANGE');
  }
  const windowTasks = tasksInRange(data, date < today ? date : today, addDays(today, VIEWABLE_AHEAD_DAYS));
  const load = new DayLoad(windowTasks, { exams: data.exams });
  const dayTasks = windowTasks.filter((task) => task.date === date);
  const layout = layoutDay(profile, date, dayTasks, data.exams);
  const { frame } = layout;
  const plannedMins = load.planned(date);
  const limitMins = frame.limit;
  const overloaded = plannedMins > limitMins;
  return {
    date,
    today,
    ageMode: profile.ageMode,
    plannedMins,
    limitMins,
    overloaded,
    tuitionDay: tuitionsOn(profile, weekday(date)).length > 0,
    // The timeline shows fixed blocks and tasks; the day's Homework and study slots are in `slots`.
    // Habits show whether they are ticked for the day; breaks between tasks are rows too.
    rows: layout.rows
      .filter((row) => row.type !== 'slot')
      .map((row) =>
        row.type === 'task'
          ? { type: 'task', start: row.start, end: row.end, task: copy(row.task) }
          : row.kind === 'habit'
            ? { ...row, done: habitDoneOn(logFor(data, date), row.habitId) }
            : { ...row },
      ),
    rest: Boolean(logFor(data, date)?.rest),
    slots: layout.slots,
    // What kind of day it is: school, a half day, no school (and why), study leave or an exam paper.
    frame: copy({
      dayType: frame.dayType,
      reason: frame.reason,
      papers: frame.papers,
      tests: frame.tests,
      examPeriod: frame.examPeriod?.name ?? null,
      changed: frame.changed,
      dropped: frame.dropped,
      removed: frame.removed,
      freeMins: frame.free,
    }),
    overflow: layout.overflow.map(copy),
    moveSuggestion: overloaded ? relief(load, profile, today, date, dayTasks) : null,
    suggestedCount: windowTasks.filter((task) => task.status === 'suggested' && task.date >= today).length,
    dayOptions: [...eachDay(start, addDays(today, PLANNING_HORIZON_DAYS))],
  };
}

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
/** How far from today the month calendar goes, in days. */
const MONTH_RANGE_DAYS = 400;

/**
 * One month for the calendar: each day's kind (school, half day, no school, study leave, exam
 * paper) and why, its tests and papers, whether it is in a test's preparation window, and
 * how much is planned against its limit. `viewable` days can be opened in the day plan.
 */
export function planMonth(month) {
  if (typeof month !== 'string' || !MONTH_KEY.test(month)) throw invalidField('month', 'Use YYYY-MM');
  const data = read();
  const { profile, today } = studentDay(data);
  const first = `${month}-01`;
  if (Math.abs(diffDays(today, first)) > MONTH_RANGE_DAYS) throw badRequest('That month is outside the planner window', 'DATE_OUT_OF_RANGE');
  const last = addDays(`${addDays(first, 31).slice(0, 7)}-01`, -1);
  const load = new DayLoad(tasksInRange(data, first, last), { exams: data.exams });
  return [...eachDay(first, last)].map((date) => {
    const frame = load.frame(profile, date);
    const preparing = prepExamsOn(data.exams, date);
    return {
      date,
      dayType: frame.dayType,
      reason: frame.reason,
      tests: data.exams
        .filter((exam) => exam.date === date)
        .map(({ id, name, subject, type, kind, seriesName }) => ({ id, name, subject, kind: kind ?? type, seriesName: seriesName ?? null })),
      prep: preparing.some(isBigPaper) ? 'big' : preparing.length ? 'unit' : null,
      examPeriod: Boolean(frame.examPeriod),
      plannedMins: load.planned(date),
      limitMins: frame.limit,
      capacityMins: frame.capacity,
      overloaded: load.isOverloaded(profile, date),
      rest: Boolean(logFor(data, date)?.rest),
      changed: Boolean(frame.changed),
      viewable: date >= addDays(today, -VIEWABLE_PAST_DAYS) && date <= addDays(today, VIEWABLE_AHEAD_DAYS),
    };
  });
}

export function autoSchedule() {
  return write((draft) => suggestForStudent(draft, studentDay(draft)));
}

/** Accepts every suggested block from today onwards. */
export function acceptAll() {
  return write((draft) => {
    const { today } = studentDay(draft);
    let accepted = 0;
    for (const task of draft.tasks) {
      if (task.status === 'suggested' && task.date >= today) {
        task.status = 'accepted';
        accepted += 1;
      }
    }
    return { accepted };
  });
}

/* ---------- Chapters ---------- */

const chapterDto = (chapter) => ({
  key: chapter.key,
  subject: chapter.subject,
  name: chapter.name,
  difficulty: chapter.difficulty,
  status: chapter.status,
  learnedOn: chapter.learnedOn,
  revisions: chapter.revisions,
  snoozedUntil: chapter.snoozedUntil,
  // From the exam syllabus at setup (absent for older plans and added subjects).
  unit: chapter.unit ?? null,
  important: chapter.important === true,
  weightage: chapter.weightage ?? null,
  marks: chapter.marks ?? null,
  grade: chapter.grade ?? null,
  topics: chapter.topics ? copy(chapter.topics) : [],
});

/** Chapters with how many open steps are planned from today on. */
export function chaptersWithPlans(data, today, filter = {}) {
  const plannedCount = new Map();
  for (const task of liveTasksFrom(data, today)) {
    if (task.chapterKey && !task.done) plannedCount.set(task.chapterKey, (plannedCount.get(task.chapterKey) ?? 0) + 1);
  }
  return data.chapters
    .filter((chapter) => (!filter.subject || chapter.subject === filter.subject) && (!filter.status || chapter.status === filter.status))
    .sort((a, b) => a.position - b.position)
    .map((chapter) => ({ ...chapterDto(chapter), plannedCount: plannedCount.get(chapter.key) ?? 0 }));
}

export function listChapters(filter = {}) {
  const data = read();
  return chaptersWithPlans(data, studentDay(data).today, filter);
}

export function setChapterStatus(key, status) {
  oneOf(status, CHAPTER_STATUSES, 'status');
  return write((draft) => {
    const { today } = studentDay(draft);
    const chapter = requireChapter(draft, key);
    const startsLearning = status === 'learning' && !chapter.learnedOn;
    chapter.status = status;
    if (startsLearning) {
      chapter.learnedOn = today;
      chapter.revisions = 0;
    }
    return chapterDto(chapter);
  });
}

/** Study steps for a chapter with proposed days before its next test. */
export function scheduleProposal(key) {
  const data = read();
  const { profile, today, start, now } = studentDay(data);
  const chapter = requireChapter(data, key);
  const liveTasks = liveTasksFrom(data, today);
  const steps = stepsFor(chapter);
  const { exam, deadline } = chapterDeadline(key, examsFrom(data, today), today);
  const days = proposeDays(new DayLoad(liveTasks, { exams: data.exams, now }), profile, steps.map((step) => step.mins), deadline, today, start);
  return {
    chapter: chapterDto(chapter),
    exam: exam ? { id: exam.id, name: exam.name, date: exam.date } : null,
    steps: steps.map((step, index) => ({ index, ...step, proposedDate: days[index] ?? start })),
    alreadyPlanned: liveTasks.filter((task) => task.chapterKey === key && !task.done).map(copy),
    dayOptions: [...eachDay(start, addDays(today, PLANNING_HORIZON_DAYS))],
  };
}

/** Adds the chosen steps to the plan on the chosen days. */
export function scheduleChapter(key, selections) {
  list(selections, 'steps', { min: 1, max: 10, message: 'Tick at least one step to add' });
  return write((draft) => {
    const { today, start } = studentDay(draft);
    const chapter = requireChapter(draft, key);
    const steps = stepsFor(chapter);
    const lastDay = addDays(today, PLANNING_HORIZON_DAYS);
    const seen = new Set();
    for (const selection of selections) {
      dateKey(selection.date, 'date');
      if (!Number.isInteger(selection.index) || selection.index < 0 || selection.index >= steps.length || seen.has(selection.index)) {
        throw badRequest('Pick each step once', 'INVALID_STEP');
      }
      if (selection.date < start || selection.date > lastDay) throw badRequest('Pick days within the next two weeks', 'DATE_OUT_OF_RANGE');
      seen.add(selection.index);
    }
    const { exam, deadline } = chapterDeadline(key, examsFrom(draft, today), today);
    const score = priority(Math.max(1, diffDays(today, exam ? exam.date : addDays(deadline, 1))), exam ? exam.weight : 10, chapter.difficulty);
    const created = insertTasks(
      draft,
      selections.map((selection) => {
        const step = steps[selection.index];
        return {
          date: selection.date,
          subject: chapter.subject,
          title: `${chapter.name}: ${step.title}`,
          kind: step.kind,
          mins: step.mins,
          chapterKey: key,
          deadline: deadline >= selection.date ? deadline : selection.date,
          source: 'me',
          status: 'accepted',
          score,
        };
      }),
    );
    return copy(created);
  });
}

/** Adds today's 10-minute spaced revision and advances the chapter's revision count. */
export function addRevision(key) {
  return write((draft) => {
    const { today } = studentDay(draft);
    const chapter = requireChapter(draft, key);
    const interval = REVISION_INTERVALS[chapter.revisions];
    if (!chapter.learnedOn || interval === undefined) throw conflict('No revision is due for this chapter', 'NO_REVISION_DUE');
    const [task] = insertTasks(draft, [
      {
        date: today,
        subject: chapter.subject,
        title: `${chapter.name}: ${interval}-day revision`,
        kind: 'revision',
        mins: REVISION_SESSION_MINS,
        chapterKey: key,
        deadline: today,
        source: 'app',
        status: 'accepted',
        score: 4,
      },
    ]);
    chapter.revisions += 1;
    return { task: copy(task), chapter: chapterDto(chapter) };
  });
}

export function snoozeChapter(key) {
  return write((draft) => {
    const { today } = studentDay(draft);
    const chapter = requireChapter(draft, key);
    chapter.snoozedUntil = addDays(today, 1);
    return chapterDto(chapter);
  });
}

/* ---------- Tasks ---------- */

/**
 * Marks done or not done, moves to another day, or changes the title or length (5 to 240 min). Finishing a homework task can close the
 * homework; finishing a chapter step moves an unstarted chapter to "learning" (Studied), and finishing
 * a practice or homework step for it moves it on to "practiced". Finishing a suggested block keeps it.
 */
export function updateTask(id, patch) {
  if (['done', 'date', 'title', 'mins'].every((field) => patch?.[field] === undefined)) throw badRequest('Send done, date, title or mins');
  return write((draft) => {
    const { today } = studentDay(draft);
    const task = requireTask(draft, id);
    if (patch.date !== undefined && dateKey(patch.date, 'date') < today) throw badRequest('Pick today or a later day', 'DATE_IN_PAST');
    if (patch.date !== undefined && patch.date > addDays(today, PLANNING_HORIZON_DAYS)) throw badRequest('Pick a day in the next two weeks', 'DATE_OUT_OF_RANGE');
    const title = patch.title !== undefined ? text(patch.title, 'title', { max: 140, required: 'Write what the task is' }) : undefined;
    const mins = patch.mins !== undefined ? intIn(patch.mins, 5, 240, 'mins') : undefined;
    const wasDone = task.done;
    if (title !== undefined) task.title = title;
    if (mins !== undefined) task.mins = mins;
    if (patch.done !== undefined) task.done = Boolean(patch.done);
    // Editing a suggested block makes it the student's own.
    if (title !== undefined || mins !== undefined || patch.date !== undefined) task.status = task.status === 'skipped' ? task.status : 'accepted';
    if (task.done && task.status === 'suggested') task.status = 'accepted';
    // A task moved to today starts from now; one moved to another day keeps no such limit.
    if (patch.date !== undefined && patch.date !== task.date) {
      task.date = patch.date;
      startFromNow(task);
    }

    let homework = null;
    let chapter = null;
    if (patch.done === true && !wasDone) {
      const item = task.homeworkId ? draft.homework.find((entry) => entry.id === task.homeworkId) : null;
      // Homework split over several days closes when its last part is done; a single task closes it near the due date.
      const parts = item ? draft.tasks.filter((entry) => entry.homeworkId === item.id && entry.status !== 'skipped') : [];
      const closes = parts.length > 1 ? parts.every((entry) => entry.done) : item && item.due <= addDays(today, 1) && task.mins >= item.mins * 0.8;
      if (item && !item.done && closes) {
        item.done = true;
        item.doneOn = today;
        homework = copy(item);
      }
      const current = task.chapterKey ? draft.chapters.find((entry) => entry.key === task.chapterKey) : null;
      if (current?.status === 'not') {
        Object.assign(current, { status: 'learning', learnedOn: today, revisions: 0 });
        chapter = chapterDto(current);
      }
      if (current?.status === 'learning' && (task.kind === 'practice' || task.kind === 'homework')) {
        current.status = 'practiced';
        chapter = chapterDto(current);
      }
      // A daily revision counts as the chapter's next spaced revision (1, 7 and 30 days).
      if (current && task.daily?.type === 'revision' && current.learnedOn && current.revisions < REVISION_INTERVALS.length) {
        current.revisions += 1;
        chapter = chapterDto(current);
      }
      // Finishing the revision step of a chapter's daily self study marks it revised.
      if (current?.status === 'practiced' && task.daily?.type === 'study' && task.kind === 'revision') {
        current.status = 'revised';
        chapter = chapterDto(current);
      }
    }
    if (patch.date !== undefined) {
      for (const suggestion of draft.suggestions) if (suggestion.taskId === id && suggestion.state === 'pending') suggestion.state = 'accepted';
    }
    return { task: copy(task), homework, chapter };
  });
}

function setTaskStatus(id, status) {
  return write((draft) => {
    const task = requireTask(draft, id);
    task.status = status;
    return copy(task);
  });
}

export const acceptTask = (id) => setTaskStatus(id, 'accepted');
export const skipTask = (id) => setTaskStatus(id, 'skipped');

/** Moves a suggestion to the roomiest other day before its deadline and accepts it. */
export function swapTask(id) {
  return write((draft) => {
    const { profile, today, now } = studentDay(draft);
    const task = requireTask(draft, id);
    const load = new DayLoad(tasksInRange(draft, today, addDays(today, LOAD_WINDOW_DAYS)), { exams: draft.exams, now });
    const latest = task.deadline > task.date ? task.deadline : addDays(task.date, 4);
    const date =
      bestDay(load, profile, task.mins, maxDate(addDays(task.date, 1), today), latest, task.date, task) ??
      bestDay(load, profile, task.mins, today, addDays(task.date, 4), task.date, task);
    if (!date) throw unprocessable('No other day before the deadline has room', 'NO_ROOM');
    startFromNow(Object.assign(task, { date, status: 'accepted' }), now);
    return copy(task);
  });
}

/** Moves a task to the nearby day with the most free time. */
export function moveTaskToBestDay(id) {
  return write((draft) => {
    const { profile, today, now } = studentDay(draft);
    const task = requireTask(draft, id);
    const load = new DayLoad(tasksInRange(draft, today, addDays(today, LOAD_WINDOW_DAYS)), { exams: draft.exams, now });
    const date = bestDay(load, profile, task.mins, today, addDays(maxDate(task.date, today), 5), task.date, task);
    if (!date) throw unprocessable('No nearby day has room', 'NO_ROOM');
    task.date = date;
    startFromNow(task, now);
    return copy(task);
  });
}

/* ---------- Suggestions ---------- */

/** Pending "move it" suggestions are only created for slipped tasks that don't have one yet. */
export function needsMoveSuggestions(data, today) {
  const covered = new Set(data.suggestions.filter((item) => item.kind === 'move').map((item) => item.taskId));
  return slippedTasks(data, addDays(today, -MISSED_LOOKBACK_DAYS), today).some((task) => !covered.has(task.id));
}

/** Turns tasks that slipped in the last week into one pending "move" suggestion each (idempotent). */
export function refreshMissedTasks(draft, ctx) {
  const slipped = slippedTasks(draft, addDays(ctx.today, -MISSED_LOOKBACK_DAYS), ctx.today);
  if (!slipped.length) return;
  const load = new DayLoad(tasksInRange(draft, ctx.today, addDays(ctx.today, 7)), { exams: draft.exams, now: ctx.now });
  for (const task of slipped) {
    const date = bestDay(load, ctx.profile, task.mins, ctx.start, addDays(ctx.start, 5), null, task) ?? ctx.start;
    load.add({ ...task, date, status: 'suggested', order: undefined });
    if (draft.suggestions.some((item) => item.kind === 'move' && item.taskId === task.id)) continue;
    draft.suggestions.push({
      id: newId(draft),
      from: 'app',
      who: 'Planner',
      role: 'Missed task',
      subject: task.subject,
      title: task.title,
      mins: task.mins,
      date,
      kind: 'move',
      taskId: task.id,
      chapterKey: task.chapterKey,
      note: `This slipped on ${shortDate(task.date)}. ${shortDate(date)} has room.`,
      state: 'pending',
    });
  }
}

export function suggestionsByState(data, states) {
  return data.suggestions
    .filter((item) => states.includes(item.state))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .slice(0, 100)
    .map(copy);
}

function requireOpen(draft, id) {
  const suggestion = draft.suggestions.find((item) => item.id === id);
  if (!suggestion) throw notFound('Suggestion not found', 'SUGGESTION_NOT_FOUND');
  if (suggestion.state !== 'pending' && suggestion.state !== 'later') throw conflict('This suggestion was already handled', 'SUGGESTION_CLOSED');
  return suggestion;
}

function acceptInDraft(draft, suggestion, date) {
  const target = date ?? suggestion.date;
  if (suggestion.kind === 'move' && suggestion.taskId) {
    const task = draft.tasks.find((item) => item.id === suggestion.taskId);
    if (task) startFromNow(Object.assign(task, { date: target, status: 'accepted' }));
  } else {
    insertTasks(draft, [
      {
        date: target,
        subject: suggestion.subject,
        title: suggestion.title,
        kind: suggestion.kind === 'move' ? 'revision' : suggestion.kind,
        mins: suggestion.mins,
        chapterKey: suggestion.chapterKey,
        deadline: target,
        source: suggestion.from,
        status: 'accepted',
        score: 5,
      },
    ]);
  }
  // Record where it actually went, so "Swapped to …" names the new day.
  suggestion.date = target;
  suggestion.state = 'accepted';
  return copy(suggestion);
}

/** Accept: add or move the block on its suggested day. */
export function acceptSuggestion(id) {
  return write((draft) => acceptInDraft(draft, requireOpen(draft, id)));
}

export function saveSuggestionForLater(id) {
  return write((draft) => {
    const suggestion = requireOpen(draft, id);
    suggestion.state = 'later';
    return copy(suggestion);
  });
}

/** Skip: the plan stays as it is (a missed task is dropped). */
export function skipSuggestion(id) {
  return write((draft) => {
    const suggestion = requireOpen(draft, id);
    if (suggestion.kind === 'move' && suggestion.taskId) {
      const task = draft.tasks.find((item) => item.id === suggestion.taskId);
      if (task) task.status = 'skipped';
    }
    suggestion.state = 'skipped';
    return copy(suggestion);
  });
}

/** Accepts the suggestion on the roomiest of the following six days instead. */
export function swapSuggestion(id) {
  return write((draft) => {
    const { profile, today, now } = studentDay(draft);
    const suggestion = requireOpen(draft, id);
    const from = maxDate(addDays(suggestion.date, 1), today);
    const load = new DayLoad(tasksInRange(draft, from, addDays(from, 6)), { exams: draft.exams, now });
    const asTask = { kind: suggestion.kind === 'move' ? 'revision' : suggestion.kind, examId: null };
    const date = bestDay(load, profile, suggestion.mins, from, addDays(suggestion.date, 6), null, asTask) ?? from;
    return acceptInDraft(draft, suggestion, date);
  });
}
