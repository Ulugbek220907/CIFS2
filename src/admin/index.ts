import { supabase } from '../supabase';
import { clearNode, escapeHtml } from '../dom';
import { renderMathText } from '../math';
import {
  getCustomThemeTitle,
  getThemeNotesUrl,
  getMockExam,
  getMockExams,
  getQuizThemeTitle,
  getSubjectOutline,
  getSubjectAliases,
  getSubjectThemes,
  isLinkSubject,
  resolveTheme,
  subjects,
  themes,
} from '../constants';
import { initThemeTitles, loadThemeTitlesForAdmin, setAllCustomThemeTitles } from '../themeTitles';
import { initThemeNotes, loadThemeNotes, setAllThemeNotes } from '../themeNotes';
import { openAcsManager } from './acsManager';
import { openLinksManager } from './linksManager';
import {
  analyticsSince,
  computeAnalyticsFunnel,
  parseAnalyticsSummary,
  viewFromEvents,
  viewFromSummary,
  type AnalyticsEvent,
  type AnalyticsKpis,
  type AnalyticsTimeRange,
  type AnalyticsView,
} from './analyticsSummary';
import {
  adjustQuestionCounts,
  countAvailableQuestions,
  countOwnQuestions,
  countThemeQuestions,
  parseQuestionCounts,
  removeExamFromCounts,
  totalQuestions,
  type QuestionCountRow,
} from './questionCounts';
import {
  MOCK_TARGET_PREFIX,
  QUESTION_COLUMNS,
  QUESTION_PAGE_SIZE,
  buildKeysetFilter,
  buildSearchFilter,
  cursorOf,
  normalizeSearchTerm,
  questionMatchesFilters,
  questionTarget,
  type QuestionFilters,
} from './questionQuery';
import { readSession, writeSession } from '../storage';
import { ACS_SUBJECT } from '../acsModel';

// The telemetry maths lives in analyticsSummary.ts; these are re-exported so existing imports keep working.
export { computeAnalyticsKpis, computeAnalyticsFunnel, computeSubjectBreakdown } from './analyticsSummary';
export type { AnalyticsEvent, AnalyticsKpis, AnalyticsTimeRange, FunnelStage, SubjectBreakdownItem } from './analyticsSummary';
import { normalizeNotesUrl } from '../notesLink';
import { deleteMockExam, initMockExams, loadMockExams, saveMockExam } from '../mockExams';
import {
  describeCoverage,
  MOCK_EXAM_DEFAULT_QUESTIONS,
  MOCK_EXAM_MAX_QUESTIONS,
  MOCK_EXAM_MIN_QUESTIONS,
  MOCK_EXAM_TITLE_MAX,
  normalizeMockExamInput,
} from '../mockExam';
import type { MockExam, Question, Subject, Theme } from '../types';
import 'katex/dist/katex.min.css';
import '../admin.css';

type AdminPhase = 'loading' | 'login' | 'dashboard';

/** Supabase caps each response at 1000 rows; the fallback reads events in pages of that size. */
const ANALYTICS_PAGE_SIZE = 1000;
/** Safety cap on how many pages the fallback reads (100,000 events). */
const ANALYTICS_MAX_PAGES = 100;
/** The subjects an admin can add questions and themes to (ACS has its own listening/argument pages instead). */
const quizSubjects = subjects.filter((subject) => subject !== ACS_SUBJECT && !isLinkSubject(subject));
const EMPTY_KPIS: AnalyticsKpis = {
  totalVisitors: 0,
  totalVisits: 0,
  quizzesStarted: 0,
  quizzesCompleted: 0,
  completionRate: 0,
  avgScore: null,
  avgTimeSeconds: null,
};

interface MockDraft {
  title: string;
  after_theme: number;
  source_themes: Theme[];
  question_count: number;
}

interface AdminState {
  phase: AdminPhase;
  userEmail: string | null;
  error: string | null;
  busy: boolean;
  /** The pages of the question library loaded so far (already filtered by the database). */
  questions: Question[];
  /** How many questions match the filters in total (null until the first page has answered). */
  questionTotal: number | null;
  questionsLoading: boolean;
  questionsLoadingMore: boolean;
  /** True once the last page has been read. */
  questionsDone: boolean;
  questionsError: string | null;
  /** Question totals per subject / theme / mock exam, from the database (null until loaded). */
  questionCounts: QuestionCountRow[] | null;
  filterSubject: Subject | 'All';
  /** 'All', a theme, or `mock:<id>` for one mock exam's own questions. */
  filterTheme: string;
  searchTerm: string;
  editingId: string | null;
  sidebarTab: 'single' | 'bulk';
  themeManagerOpen: boolean;
  themeManagerSubject: Subject;
  mockManagerOpen: boolean;
  mockManagerSubject: Subject;
  mockEditingId: string | null;
  mockDraft: MockDraft;
  mockSaving: boolean;
  /** The numbers the Telemetry Command Center shows (null until the first answer or a cached copy). */
  analyticsView: AnalyticsView | null;
  analyticsLoading: boolean;
  analyticsError: string | null;
  /** True when the fallback path hit its safety cap, so older events are not counted. */
  analyticsTruncated: boolean;
  analyticsTimeRange: AnalyticsTimeRange;
  showSubjectBreakdown: boolean;
}

interface QuestionFormValues {
  subject: Subject;
  /** Where the question goes: a theme, or `mock:<id>` for a mock exam's own question. */
  theme: string;
  question_text: string;
  option_0: string;
  option_1: string;
  option_2: string;
  option_3: string;
  correct_index: string;
  explanation: string;
}

interface BulkImportQuestion {
  subject: Subject;
  theme: Theme | null;
  /** Set (and theme null) when the question belongs to a mock exam. */
  mock_exam_id?: string;
  question_text: string;
  options: string[];
  correct_index: number;
  explanation: string;
}

interface BulkImportPayload {
  questions: BulkImportQuestion[];
}

const defaultQuestionForm: QuestionFormValues = {
  subject: subjects[0],
  theme: themes[0],
  question_text: '',
  option_0: '',
  option_1: '',
  option_2: '',
  option_3: '',
  correct_index: '0',
  explanation: '',
};

function isSubject(value: unknown): value is Subject {
  return (
    typeof value === 'string' &&
    ((subjects as readonly string[]).includes(value) || value === 'Foundations of Economics')
  );
}

function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (themes as readonly string[]).includes(value);
}

function parseQuestionTarget(value: string): { theme: Theme | null; mock_exam_id: string | null } {
  if (value.startsWith(MOCK_TARGET_PREFIX)) {
    return { theme: null, mock_exam_id: value.slice(MOCK_TARGET_PREFIX.length) };
  }
  return { theme: value as Theme, mock_exam_id: null };
}

function renderMockTargetOptions(subject: Subject, selected?: string): string {
  const exams = getMockExams(subject);
  if (exams.length === 0) return '';
  const options = exams
    .map((exam) => {
      const value = `${MOCK_TARGET_PREFIX}${exam.id}`;
      return `<option value="${escapeHtml(value)}" ${selected === value ? 'selected' : ''}>${escapeHtml(exam.title)}</option>`;
    })
    .join('');
  return `<optgroup label="Mock exams">${options}</optgroup>`;
}

function renderThemeSelectOptions(subject: Subject, selectedTheme?: string): string {
  const options = getSubjectThemes(subject);
  const themeOptions = options
    .map((item) => {
      const isSelected = selectedTheme === item.theme;
      const label = item.title !== item.theme ? `${item.theme}: ${item.title}` : item.theme;
      return `<option value="${item.theme}" ${isSelected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    })
    .join('');
  return themeOptions + renderMockTargetOptions(subject, selectedTheme);
}

function getFilterThemeOptions(filterSubject: Subject | 'All', selectedTheme: string): string {
  if (filterSubject === 'All') {
    return themes
      .map((theme) => `<option value="${theme}" ${selectedTheme === theme ? 'selected' : ''}>${theme}</option>`)
      .join('');
  }
  const subjectThemes = getSubjectThemes(filterSubject);
  const themeOptions = subjectThemes
    .map((item) => {
      const label = item.title !== item.theme ? `${item.theme}: ${item.title}` : item.theme;
      return `<option value="${item.theme}" ${selectedTheme === item.theme ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    })
    .join('');
  return themeOptions + renderMockTargetOptions(filterSubject, selectedTheme);
}

/** Readable name for the active theme filter (turns `mock:<id>` into the exam title). */
function describeFilterTheme(filterTheme: string): string {
  if (!filterTheme.startsWith(MOCK_TARGET_PREFIX)) return filterTheme;
  const exam = getMockExam(filterTheme.slice(MOCK_TARGET_PREFIX.length));
  return exam ? `Mock: ${exam.title}` : 'Mock exam';
}

function getThemeBadgeLabel(question: Question): string {
  if (question.mock_exam_id) {
    const exam = getMockExam(question.mock_exam_id);
    return exam ? `Mock: ${exam.title}` : 'Mock exam';
  }
  const theme = question.theme ?? 'Theme 1';
  const title = getQuizThemeTitle(question.subject, theme);
  return title !== theme ? `${theme}: ${title}` : theme;
}

function normalizeBulkImportPayload(parsed: unknown): BulkImportQuestion[] {
  const rawQuestions = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as BulkImportPayload).questions)
      ? (parsed as BulkImportPayload).questions
      : null;

  if (!rawQuestions) {
    throw new Error('JSON must be an array of questions or an object with a questions array.');
  }

  return rawQuestions.map((item, index) => {
    if (typeof item !== 'object' || item === null) {
      throw new Error(`Question ${index + 1} must be an object.`);
    }

    const source = item as Record<string, unknown>;
    const subject = source.subject;
    const theme = source.theme;
    const questionText = source.question_text;
    const options = source.options;
    const correctIndex = source.correct_index;
    const explanation = source.explanation;

    if (!isSubject(subject)) {
      throw new Error(`Question ${index + 1} has an invalid subject.`);
    }

    // `theme` is a theme (name, number or custom title) or the title of one of this subject's mock exams.
    const resolvedTheme = typeof theme === 'string' ? resolveTheme(subject, theme) : null;
    const mockExam =
      !resolvedTheme && typeof theme === 'string'
        ? getMockExams(subject).find((exam) => exam.title.toLowerCase() === theme.trim().toLowerCase())
        : undefined;
    if (!mockExam && (!resolvedTheme || !isTheme(resolvedTheme))) {
      throw new Error(`Question ${index + 1} has an invalid theme or mock exam: "${String(theme)}".`);
    }

    if (typeof questionText !== 'string' || !questionText.trim()) {
      throw new Error(`Question ${index + 1} is missing question_text.`);
    }

    if (!Array.isArray(options) || options.length !== 4 || options.some((option) => typeof option !== 'string' || !option.trim())) {
      throw new Error(`Question ${index + 1} must include 4 non-empty options.`);
    }

    if (typeof correctIndex !== 'number' || !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
      throw new Error(`Question ${index + 1} has an invalid correct_index.`);
    }

    if (typeof explanation !== 'string' || !explanation.trim()) {
      throw new Error(`Question ${index + 1} is missing explanation.`);
    }

    return {
      subject,
      theme: mockExam ? null : (resolvedTheme as Theme),
      ...(mockExam ? { mock_exam_id: mockExam.id } : {}),
      question_text: questionText.trim(),
      options: options.map((option) => option.trim()),
      correct_index: correctIndex,
      explanation: explanation.trim(),
    };
  });
}

async function readJsonFile(file: File): Promise<unknown> {
  const text = await file.text();
  return JSON.parse(text) as unknown;
}

const DEFAULT_ADMIN_EMAILS: readonly string[] = ['ulugbekisoqov22@gmail.com'];

export function isAuthorizedAdmin(
  user: { email?: string | null; app_metadata?: Record<string, unknown> } | null | undefined,
): boolean {
  if (!user) return false;
  const appMeta = user.app_metadata;
  if (appMeta && (appMeta.role === 'admin' || appMeta.is_admin === true)) {
    return true;
  }
  const email = user.email?.toLowerCase().trim();
  return Boolean(email && DEFAULT_ADMIN_EMAILS.includes(email));
}

function questionToForm(question: Question): QuestionFormValues {
  return {
    subject: question.subject,
    theme: questionTarget(question),
    question_text: question.question_text,
    option_0: question.options[0] ?? '',
    option_1: question.options[1] ?? '',
    option_2: question.options[2] ?? '',
    option_3: question.options[3] ?? '',
    correct_index: String(question.correct_index),
    explanation: question.explanation,
  };
}

function fillQuestionForm(form: HTMLFormElement, values: QuestionFormValues): void {
  const subject = form.elements.namedItem('subject') as HTMLSelectElement | null;
  const theme = form.elements.namedItem('theme') as HTMLSelectElement | null;
  const questionText = form.elements.namedItem('question_text') as HTMLTextAreaElement | HTMLInputElement | null;
  const explanation = form.elements.namedItem('explanation') as HTMLTextAreaElement | HTMLInputElement | null;

  if (subject) {
    subject.value = values.subject;
    if (theme) {
      theme.innerHTML = renderThemeSelectOptions(values.subject, values.theme);
    }
  }
  if (theme) theme.value = values.theme;
  if (questionText) questionText.value = values.question_text;
  if (explanation) explanation.value = values.explanation;

  const correctRadios = form.elements.namedItem('correct_index');
  if (correctRadios instanceof RadioNodeList) {
    correctRadios.value = values.correct_index;
  } else if (correctRadios instanceof HTMLInputElement) {
    correctRadios.checked = correctRadios.value === values.correct_index;
  }

  (['option_0', 'option_1', 'option_2', 'option_3'] as const).forEach((field) => {
    const element = form.elements.namedItem(field) as HTMLInputElement | null;
    if (element) {
      element.value = values[field];
    }
  });
}

function showToast(
  message: string,
  type: 'success' | 'error' | 'info' = 'success',
  action?: { label: string; onClick: () => void }
): void {
  let container = document.querySelector('.admin-toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'admin-toast-container';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.className = `admin-toast admin-toast-${type}`;

  const iconSvg =
    type === 'success'
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`
      : type === 'error'
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`
      : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`;

  let actionHtml = '';
  if (action) {
    actionHtml = `<button type="button" class="admin-toast-action">${escapeHtml(action.label)}</button>`;
  }

  toast.innerHTML = `
    <span class="admin-toast-icon">${iconSvg}</span>
    <span class="admin-toast-message">${escapeHtml(message)}</span>
    ${actionHtml}
    <button type="button" class="admin-toast-close" aria-label="Dismiss">&times;</button>
  `;

  const dismiss = (): void => {
    toast.classList.add('hiding');
    window.setTimeout(() => {
      toast.remove();
      if (container && container.children.length === 0) {
        container.remove();
      }
    }, 250);
  };

  const timer = window.setTimeout(dismiss, 4500);

  toast.querySelector('.admin-toast-close')?.addEventListener('click', () => {
    window.clearTimeout(timer);
    dismiss();
  });

  if (action) {
    toast.querySelector('.admin-toast-action')?.addEventListener('click', () => {
      window.clearTimeout(timer);
      dismiss();
      action.onClick();
    });
  }

  container.appendChild(toast);
}

/** Typesetting a question's maths is the costly part of drawing it, so a drawn card is kept until its data changes. */
const rowCache = new WeakMap<Question, { label: string; html: string }>();

function renderQuestionRow(question: Question, isEditing: boolean): string {
  const label = getThemeBadgeLabel(question);
  let cached = rowCache.get(question);
  if (!cached || cached.label !== label) {
    const letters = ['A', 'B', 'C', 'D'];
    cached = {
      label,
      html: `
    <article class="question-card-item" data-card-id="${question.id}">
      <div class="question-meta-row">
        <div class="question-tags">
          <span class="tag-subject">${escapeHtml(question.subject)}</span>
          <span class="tag-theme">${escapeHtml(label)}</span>
        </div>
        <div class="question-card-actions">
          <button class="action-btn-sm" type="button" data-action="edit-question" data-id="${question.id}">Edit</button>
          <button class="action-btn-sm danger" type="button" data-action="delete-question" data-id="${question.id}">Delete</button>
        </div>
      </div>
      <div class="question-prompt">${renderMathText(question.question_text)}</div>
      <div class="question-options-list">
        ${question.options
          .map((option, index) => {
            const isCorrect = index === question.correct_index;
            const letter = letters[index] ?? '';
            return `
              <div class="question-option-item ${isCorrect ? 'correct' : ''}">
                <span><strong>${letter}.</strong> ${renderMathText(option)}</span>
                ${isCorrect ? '<span class="correct-badge">Correct</span>' : ''}
              </div>
            `;
          })
          .join('')}
      </div>
      <div class="question-explanation-box">
        <strong>Explanation:</strong> ${renderMathText(question.explanation)}
      </div>
    </article>
  `,
    };
    rowCache.set(question, cached);
  }
  return isEditing ? cached.html.replace('class="question-card-item"', 'class="question-card-item editing"') : cached.html;
}

function currentFilters(state: AdminState): QuestionFilters {
  return { subject: state.filterSubject, theme: state.filterTheme, search: state.searchTerm };
}

/** The pulsing placeholder cards shown while the first page is on its way. */
function renderFeedSkeleton(): string {
  return Array.from({ length: 3 }, () => '<article class="question-card-item is-skeleton" aria-hidden="true"><span class="sk sk-line sk-short"></span><span class="sk sk-line"></span><span class="sk sk-line"></span><span class="sk sk-line sk-mid"></span></article>').join('');
}

function renderFeedCards(state: AdminState): string {
  if (state.questionsError && state.questions.length === 0) {
    return `
      <div class="empty-state-box feed-error" role="alert">
        <h3>Could not load the questions</h3>
        <p>${escapeHtml(state.questionsError)}</p>
        <button class="action-btn-sm primary" type="button" data-action="retry-questions">Try again</button>
      </div>
    `;
  }
  if (state.questionsLoading && state.questions.length === 0) {
    return renderFeedSkeleton();
  }
  if (state.questions.length === 0) {
    return `
      <div class="empty-state-box">
        <h3>No matching questions</h3>
        <p>Try modifying your search or filters, or add a new question using the form on the left.</p>
      </div>
    `;
  }
  return state.questions.map((question) => renderQuestionRow(question, state.editingId === question.id)).join('');
}

/** Under the cards: "loading more", an error, or the end marker (nothing while more pages are waiting). */
function renderFeedFooter(state: AdminState): string {
  if (state.questions.length === 0) return '';
  if (state.questionsLoadingMore) {
    return '<div class="feed-status" role="status"><span class="feed-spinner" aria-hidden="true"></span>Loading more questions…</div>';
  }
  if (state.questionsError) {
    return `<div class="feed-status feed-status-error" role="alert">Could not load more questions. <button class="action-btn-sm" type="button" data-action="retry-questions">Try again</button></div>`;
  }
  if (state.questionsDone) {
    const total = state.questions.length;
    return `<div class="feed-status feed-end">${total === 1 ? 'That is the only question' : `You have reached the end · ${total} questions`}</div>`;
  }
  return '';
}

function renderLibraryCount(state: AdminState): string {
  const total = state.questionTotal === null ? '…' : String(state.questionTotal);
  return `Showing <strong>${state.questions.length}</strong> of ${total}`;
}

function updateFeedView(state: AdminState, root: HTMLElement): void {
  const feed = root.querySelector<HTMLElement>('#question-feed-container');
  const footer = root.querySelector<HTMLElement>('#question-feed-footer');
  const countDisplay = root.querySelector<HTMLElement>('#library-count-display');
  const totalCountEl = root.querySelector<HTMLElement>('#stat-total-questions');
  const visibleCountEl = root.querySelector<HTMLElement>('#stat-visible-questions');
  const activeFilterEl = root.querySelector<HTMLElement>('#stat-active-filter');

  if (feed) feed.innerHTML = renderFeedCards(state);
  if (footer) footer.innerHTML = renderFeedFooter(state);
  if (feed) feed.setAttribute('aria-busy', String(state.questionsLoading));
  if (countDisplay) countDisplay.innerHTML = renderLibraryCount(state);
  if (totalCountEl) totalCountEl.textContent = state.questionCounts ? String(totalQuestions(state.questionCounts)) : '…';
  if (visibleCountEl) visibleCountEl.textContent = state.questionTotal === null ? '…' : String(state.questionTotal);
  if (activeFilterEl) {
    activeFilterEl.textContent = `${state.filterSubject} · ${describeFilterTheme(state.filterTheme)}`;
  }
  const filterThemeSelect = root.querySelector<HTMLSelectElement>('#filter-theme');
  if (filterThemeSelect) {
    filterThemeSelect.innerHTML = `<option value="All">All themes</option>${getFilterThemeOptions(state.filterSubject, state.filterTheme)}`;
  }
}

const MOCK_DEFAULT_AFTER_THEME = 4;

function defaultMockDraft(): MockDraft {
  return {
    title: '',
    after_theme: MOCK_DEFAULT_AFTER_THEME,
    source_themes: themes.slice(0, MOCK_DEFAULT_AFTER_THEME),
    question_count: MOCK_EXAM_DEFAULT_QUESTIONS,
  };
}

function mockDraftFromExam(exam: MockExam): MockDraft {
  return {
    title: exam.title,
    after_theme: exam.after_theme,
    source_themes: exam.source_themes.slice(),
    question_count: exam.question_count,
  };
}

function describeMockPosition(subject: Subject, afterTheme: number): string {
  if (afterTheme <= 0) return 'Before Theme 1';
  const theme = themes[afterTheme - 1];
  if (!theme) return 'At the end of the list';
  const custom = getCustomThemeTitle(subject, theme);
  return custom ? `After ${theme}: ${custom}` : `After ${theme}`;
}

function describeMockAvailability(own: number, fromThemes: number, needed: number): { text: string; short: boolean } {
  const available = own + fromThemes;
  const breakdown = fromThemes > 0 ? ` (${own} own + ${fromThemes} from themes)` : ' (own questions)';
  if (available < needed) {
    return {
      text: `Only ${available} of ${needed} questions available${breakdown}. Students will see "in preparation".`,
      short: true,
    };
  }
  return { text: `${available} questions available${breakdown}`, short: false };
}

/** The live hint under the question count: how many questions the exam can draw on. */
function getMockDraftHint(state: AdminState): { text: string; warning: boolean } {
  const { source_themes: sourceThemes, question_count: questionCount } = state.mockDraft;
  const counts = state.questionCounts ?? [];
  const own = countOwnQuestions(counts, state.mockEditingId);
  const fromThemes = countAvailableQuestions(counts, getSubjectAliases(state.mockManagerSubject), sourceThemes);
  const available = own + fromThemes;

  if (sourceThemes.length === 0 && own === 0) {
    return {
      text: state.mockEditingId
        ? 'No questions yet. Add questions to this exam, or tick themes to fill it from.'
        : 'Save the exam first, then add its own questions. Or tick themes to fill it from.',
      warning: true,
    };
  }
  const parts = [`${own} own`, `${fromThemes} from the ticked themes`].join(' + ');
  if (Number.isFinite(questionCount) && available < questionCount) {
    return {
      text: `Only ${available} of ${questionCount} questions available (${parts}). Students will see "in preparation" until more are added.`,
      warning: true,
    };
  }
  return { text: `${available} ${available === 1 ? 'question' : 'questions'} available (${parts})`, warning: false };
}

function renderMockExamRow(state: AdminState, exam: MockExam): string {
  const counts = state.questionCounts ?? [];
  const own = countOwnQuestions(counts, exam.id);
  const fromThemes = countAvailableQuestions(counts, getSubjectAliases(exam.subject), exam.source_themes);
  const availability = describeMockAvailability(own, fromThemes, exam.question_count);
  const isEditing = state.mockEditingId === exam.id;
  const id = escapeHtml(exam.id);
  return `
    <li class="mock-row ${isEditing ? 'is-editing' : ''}">
      <div class="mock-row-main">
        <h4 class="mock-row-title">${escapeHtml(exam.title)}</h4>
        <p class="mock-row-meta">${escapeHtml(describeMockPosition(exam.subject, exam.after_theme))}</p>
        <p class="mock-row-meta">${escapeHtml(exam.source_themes.length > 0 ? `Fills from ${describeCoverage(exam.source_themes)}` : 'Own questions only')} &middot; ${exam.question_count} questions</p>
        <p class="mock-row-availability ${availability.short ? 'is-warning' : ''}">${escapeHtml(availability.text)}</p>
      </div>
      <div class="mock-row-actions">
        <button class="action-btn-sm primary" type="button" data-action="add-mock-questions" data-id="${id}" aria-label="Add questions to ${escapeHtml(exam.title)}">Add questions</button>
        <button class="action-btn-sm" type="button" data-action="edit-mock" data-id="${id}" aria-label="Edit ${escapeHtml(exam.title)}">Edit</button>
        <button class="action-btn-sm danger" type="button" data-action="delete-mock" data-id="${id}" aria-label="Delete ${escapeHtml(exam.title)}">Delete</button>
      </div>
    </li>
  `;
}

/** Read-only strip showing the subject's theme order with its mock exams slotted in. */
function renderMockOutline(subject: Subject): string {
  const items = getSubjectOutline(subject).map((item) => {
    if (item.kind === 'mock') {
      const label = escapeHtml(item.exam.title);
      return `<li class="mock-outline-item is-mock" title="${label}"><span class="mock-outline-tag">Mock</span><span class="mock-outline-label">${label}</span></li>`;
    }
    const label = escapeHtml(item.title);
    return `<li class="mock-outline-item" title="${escapeHtml(item.theme)}: ${label}"><span class="mock-outline-tag">${item.themeNumber}</span><span class="mock-outline-label">${label}</span></li>`;
  });
  return `<ol class="mock-outline" aria-label="Quiz list order for this subject">${items.join('')}</ol>`;
}

function renderMockManagerModal(state: AdminState): string {
  const subject = state.mockManagerSubject;
  const exams = getMockExams(subject);
  const draft = state.mockDraft;
  const editing = state.mockEditingId !== null;
  const hint = getMockDraftHint(state);
  const countValue = Number.isFinite(draft.question_count) ? String(draft.question_count) : '';

  const positionOptions = [0, ...themes.map((_, index) => index + 1)]
    .map((position) => `<option value="${position}" ${draft.after_theme === position ? 'selected' : ''}>${escapeHtml(describeMockPosition(subject, position))}</option>`)
    .join('');

  const themeBoxes = themes
    .map((theme) => {
      const custom = getCustomThemeTitle(subject, theme);
      const count = countThemeQuestions(state.questionCounts ?? [], getSubjectAliases(subject), theme);
      return `
        <label class="mock-theme-option">
          <input type="checkbox" name="source_themes" value="${escapeHtml(theme)}" ${draft.source_themes.includes(theme) ? 'checked' : ''} />
          <span class="mock-theme-text">
            <span class="mock-theme-number">${escapeHtml(theme)}</span>
            ${custom ? `<span class="mock-theme-name" title="${escapeHtml(custom)}">${escapeHtml(custom)}</span>` : ''}
          </span>
          <span class="mock-theme-count">${count} q</span>
        </label>
      `;
    })
    .join('');

  return `
    <div class="theme-modal-backdrop mock-modal-backdrop" id="mock-manager-modal" role="dialog" aria-modal="true" aria-labelledby="mock-modal-title">
      <div class="theme-modal-card mock-modal-card">
        <div class="theme-modal-header">
          <div>
            <h2 id="mock-modal-title">Manage Mock Exams</h2>
            <p>Slot a mock exam between themes. It uses the questions you add to it, and can fill any remaining slots from themes.</p>
          </div>
          <button class="theme-modal-close" type="button" data-action="close-mock-manager" aria-label="Close modal">&times;</button>
        </div>
        <div class="theme-modal-body mock-modal-body">
          <div class="theme-manager-subject-select">
            <label for="mock-mgr-subject">Select Subject</label>
            <select id="mock-mgr-subject">
              ${quizSubjects.map((s) => `<option value="${escapeHtml(s)}" ${subject === s ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
            </select>
          </div>

          <div class="mock-layout">
            <section class="mock-section" aria-labelledby="mock-list-title">
              <h3 class="mock-section-title" id="mock-list-title">Mock exams <span class="mock-count-pill">${exams.length}</span></h3>
              ${exams.length > 0
                ? `<ul class="mock-list">${exams.map((exam) => renderMockExamRow(state, exam)).join('')}</ul>`
                : `<div class="mock-empty"><strong>No mock exams yet</strong><span>Use the form to add the first one for this subject.</span></div>`}
              <h3 class="mock-section-title mock-preview-title" id="mock-preview-title">Quiz list order</h3>
              ${renderMockOutline(subject)}
            </section>

            <section class="mock-section mock-form-card" aria-labelledby="mock-form-title">
              <div class="mock-form-head">
                <h3 class="mock-section-title" id="mock-form-title">
                  ${editing ? 'Edit mock exam <span class="edit-mode-badge">Editing</span>' : 'Add a mock exam'}
                </h3>
                ${editing ? '<button class="action-btn-sm" type="button" data-action="cancel-edit-mock">Cancel edit</button>' : ''}
              </div>
              <form id="mock-exam-form" class="mock-form" autocomplete="off">
                <div class="mock-field">
                  <label for="mock-title">Title</label>
                  <input id="mock-title" type="text" name="title" maxlength="${MOCK_EXAM_TITLE_MAX}" placeholder="Mock Exam 1" value="${escapeHtml(draft.title)}" required />
                </div>
                <div class="mock-field">
                  <label for="mock-after">Position in the theme list</label>
                  <select id="mock-after" name="after_theme">${positionOptions}</select>
                </div>
                <fieldset class="mock-field mock-fieldset">
                  <legend>Fill remaining slots from themes <span class="mock-optional">(optional)</span></legend>
                  <div class="mock-helper-row">
                    <button class="action-btn-sm" type="button" data-action="mock-themes-upto">Themes up to this position</button>
                    <button class="action-btn-sm" type="button" data-action="mock-themes-all">All themes</button>
                    <button class="action-btn-sm" type="button" data-action="mock-themes-clear">Clear</button>
                  </div>
                  <p class="mock-hint mock-fieldset-note">The exam always includes its own questions. Ticked themes only top it up to the number of questions below.</p>
                  <div class="mock-theme-grid">${themeBoxes}</div>
                </fieldset>
                <div class="mock-field">
                  <label for="mock-count">Number of questions</label>
                  <input id="mock-count" type="number" name="question_count" min="${MOCK_EXAM_MIN_QUESTIONS}" max="${MOCK_EXAM_MAX_QUESTIONS}" step="1" inputmode="numeric" value="${countValue}" required />
                  <p class="mock-hint ${hint.warning ? 'is-warning' : ''}" id="mock-form-hint" role="status" aria-live="polite">${escapeHtml(hint.text)}</p>
                </div>
              </form>
            </section>
          </div>
        </div>
        <div class="theme-modal-footer">
          <button class="button ghost" type="button" data-action="close-mock-manager">Close</button>
          <button class="button primary" type="submit" form="mock-exam-form" id="btn-save-mock" ${state.mockSaving ? 'disabled' : ''}>${state.mockSaving ? 'Saving...' : editing ? 'Save changes' : 'Add mock exam'}</button>
        </div>
      </div>
    </div>
  `;
}

/** The Telemetry Command Center. A placeholder with the final layout shows until the first numbers arrive. */
function renderTelemetryPanel(state: AdminState): string {
  const view = state.analyticsView;
  const kpis = view?.kpis ?? EMPTY_KPIS;
  const funnel = view?.funnel ?? computeAnalyticsFunnel([], EMPTY_KPIS);
  const subjectBreakdown = view?.breakdown ?? [];
  const skeleton = !view && !state.analyticsError;
  return `
  <!-- Student Telemetry & Conversion Funnel Command Center -->
  <section class="admin-telemetry-panel ${skeleton ? 'is-skeleton' : ''}" aria-label="Student Telemetry and Conversion Funnel" aria-busy="${skeleton}">
    <div class="telemetry-panel-header">
      <div class="telemetry-title-block">
        <div class="telemetry-live-badge">
          <span class="live-dot" aria-hidden="true"></span>
          <span>Telemetry Command Center</span>
        </div>
        <h2>Student Traffic &amp; Quiz Conversion Funnel</h2>
        <p>Real-time analytics on visitors, quiz attempts, and completions.</p>
      </div>
      <div class="telemetry-controls">
        <div class="telemetry-time-range-group" role="group" aria-label="Time range filter">
          <button
            type="button"
            class="telemetry-range-btn ${state.analyticsTimeRange === 'all' ? 'active' : ''}"
            data-action="switch-analytics-range"
            data-range="all"
            aria-pressed="${state.analyticsTimeRange === 'all'}"
          >
            All Time
          </button>
          <button
            type="button"
            class="telemetry-range-btn ${state.analyticsTimeRange === '7d' ? 'active' : ''}"
            data-action="switch-analytics-range"
            data-range="7d"
            aria-pressed="${state.analyticsTimeRange === '7d'}"
          >
            Last 7 Days
          </button>
          <button
            type="button"
            class="telemetry-range-btn ${state.analyticsTimeRange === 'today' ? 'active' : ''}"
            data-action="switch-analytics-range"
            data-range="today"
            aria-pressed="${state.analyticsTimeRange === 'today'}"
          >
            Today
          </button>
        </div>
        <button
          type="button"
          class="telemetry-refresh-btn ${state.analyticsLoading ? 'is-loading' : ''}"
          data-action="refresh-analytics"
          title="Refresh analytics data"
          ${state.analyticsLoading ? 'disabled' : ''}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
          <span>${state.analyticsLoading ? 'Syncing...' : 'Refresh'}</span>
        </button>
      </div>
    </div>

    ${state.analyticsError ? `
      <div class="telemetry-notice-box">
        <div class="telemetry-notice-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        </div>
        <div class="telemetry-notice-content">
          <strong>Telemetry database setup pending</strong>
          <p>Telemetry table was not reachable: <code>${escapeHtml(state.analyticsError)}</code>.</p>
          <p class="telemetry-notice-help">To activate real-time telemetry, run migration file <code>supabase/migrations/0007_site_analytics.sql</code> in your Supabase SQL Editor.</p>
        </div>
      </div>
    ` : `
      ${state.analyticsTruncated ? `
        <div class="telemetry-notice-box">
          <div class="telemetry-notice-content">
            <strong>Showing the most recent ${(ANALYTICS_PAGE_SIZE * ANALYTICS_MAX_PAGES).toLocaleString('en-US')} events</strong>
            <p>There is more history than the dashboard loads at once, so older visits are not counted. Pick "Last 7 Days" or "Today" for exact numbers.</p>
          </div>
        </div>
      ` : ''}

      <!-- 4 Executive KPI Cards -->
      <div class="telemetry-kpi-grid">
        <!-- KPI 1: Entered Webpage -->
        <article class="telemetry-kpi-card" id="kpi-visitors">
          <div class="kpi-card-header">
            <span class="kpi-title">Entered Webpage</span>
            <span class="kpi-icon-badge kpi-visitors" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            </span>
          </div>
          <div class="kpi-main-metric">
            <span class="kpi-number" id="stat-telemetry-visitors">${kpis.totalVisitors}</span>
            <span class="kpi-unit">visitors</span>
          </div>
          <div class="kpi-subtext">
            <span>${kpis.totalVisits} page visits logged</span>
            <span class="kpi-tag">Deduplicated</span>
          </div>
        </article>

        <!-- KPI 2: Started Quiz -->
        <article class="telemetry-kpi-card" id="kpi-starts">
          <div class="kpi-card-header">
            <span class="kpi-title">Started Quiz</span>
            <span class="kpi-icon-badge kpi-starts" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>
            </span>
          </div>
          <div class="kpi-main-metric">
            <span class="kpi-number" id="stat-telemetry-starts">${kpis.quizzesStarted}</span>
            <span class="kpi-unit">attempts</span>
          </div>
          <div class="kpi-subtext">
            <span class="kpi-accent-text">${funnel[1].rate}%</span>
            <span>of visitors started a quiz</span>
          </div>
        </article>

        <!-- KPI 3: Ended Quiz -->
        <article class="telemetry-kpi-card" id="kpi-completions">
          <div class="kpi-card-header">
            <span class="kpi-title">Ended Quiz</span>
            <span class="kpi-icon-badge kpi-completions" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
            </span>
          </div>
          <div class="kpi-main-metric">
            <span class="kpi-number" id="stat-telemetry-completions">${kpis.quizzesCompleted}</span>
            <span class="kpi-unit">completed</span>
          </div>
          <div class="kpi-subtext">
            <span class="kpi-accent-text ${kpis.completionRate >= 70 ? 'positive' : ''}">${kpis.completionRate}%</span>
            <span>completion rate</span>
          </div>
        </article>

        <!-- KPI 4: Quality & Performance -->
        <article class="telemetry-kpi-card" id="kpi-performance">
          <div class="kpi-card-header">
            <span class="kpi-title">Avg Performance</span>
            <span class="kpi-icon-badge kpi-performance" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
            </span>
          </div>
          <div class="kpi-main-metric">
            <span class="kpi-number">${kpis.avgScore !== null ? `${kpis.avgScore}` : '--'}</span>
            <span class="kpi-unit">${kpis.avgScore !== null ? '/ 25 avg' : 'no data'}</span>
          </div>
          <div class="kpi-subtext">
            <span>${kpis.avgTimeSeconds !== null ? `${Math.floor(kpis.avgTimeSeconds / 60)}m ${kpis.avgTimeSeconds % 60}s avg duration` : 'Awaiting completed quizzes'}</span>
          </div>
        </article>
      </div>

      <!-- Visual 3-Stage Conversion Funnel -->
      <div class="telemetry-funnel-card">
        <div class="funnel-card-header">
          <div>
            <h3 class="funnel-title">User Journey &amp; Conversion Funnel</h3>
            <p class="funnel-subtitle">Drop-off progression from site landing to quiz completion</p>
          </div>
          <span class="funnel-summary-badge">
            Overall Conversion: <strong>${kpis.totalVisitors > 0 ? ((kpis.quizzesCompleted / kpis.totalVisitors) * 100).toFixed(1) : '0.0'}%</strong>
          </span>
        </div>

        <div class="telemetry-funnel-stages">
          <!-- Stage 1 -->
          <div class="funnel-stage-item stage-visitors">
            <div class="funnel-stage-head">
              <span class="funnel-step-num">Stage 1</span>
              <span class="funnel-stage-name">Entered Webpage</span>
              <span class="funnel-stage-count">${funnel[0].count}</span>
            </div>
            <div class="funnel-bar-track">
              <div class="funnel-bar-fill stage-1-fill" style="width: 100%;"></div>
            </div>
            <div class="funnel-stage-metrics">
              <span class="funnel-rate-tag">100% of traffic</span>
              <span class="funnel-dropoff-tag zero">Baseline</span>
            </div>
          </div>

          <div class="funnel-stage-arrow" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
          </div>

          <!-- Stage 2 -->
          <div class="funnel-stage-item stage-starts">
            <div class="funnel-stage-head">
              <span class="funnel-step-num">Stage 2</span>
              <span class="funnel-stage-name">Started Quiz</span>
              <span class="funnel-stage-count">${funnel[1].count}</span>
            </div>
            <div class="funnel-bar-track">
              <div class="funnel-bar-fill stage-2-fill" style="width: ${Math.min(100, Math.max(funnel[1].count > 0 ? 8 : 0, funnel[1].rate))}%;"></div>
            </div>
            <div class="funnel-stage-metrics">
              <span class="funnel-rate-tag">${funnel[1].rate}% started</span>
              <span class="funnel-dropoff-tag ${funnel[1].dropOff > 50 ? 'high' : ''}">${funnel[1].dropOff}% drop-off</span>
            </div>
          </div>

          <div class="funnel-stage-arrow" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
          </div>

          <!-- Stage 3 -->
          <div class="funnel-stage-item stage-completions">
            <div class="funnel-stage-head">
              <span class="funnel-step-num">Stage 3</span>
              <span class="funnel-stage-name">Ended Quiz</span>
              <span class="funnel-stage-count">${funnel[2].count}</span>
            </div>
            <div class="funnel-bar-track">
              <div class="funnel-bar-fill stage-3-fill" style="width: ${Math.min(100, Math.max(funnel[2].count > 0 ? 8 : 0, funnel[2].rate))}%;"></div>
            </div>
            <div class="funnel-stage-metrics">
              <span class="funnel-rate-tag">${funnel[2].rate}% finished</span>
              <span class="funnel-dropoff-tag ${funnel[2].dropOff > 50 ? 'high' : ''}">${funnel[2].dropOff}% drop-off</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Subject Breakdown Toggle & Table -->
      <div class="telemetry-breakdown-card">
        <div class="telemetry-breakdown-header">
          <div>
            <h4 class="breakdown-title">Subject &amp; Curriculum Engagement</h4>
            <p class="breakdown-subtitle">Breakdown of quiz starts and completions per academic subject</p>
          </div>
          <button
            type="button"
            class="button secondary telemetry-breakdown-toggle"
            data-action="toggle-subject-breakdown"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
            <span>${state.showSubjectBreakdown ? 'Hide Breakdown' : `View Subject Breakdown (${subjectBreakdown.length})`}</span>
          </button>
        </div>

        ${state.showSubjectBreakdown ? `
          <div class="telemetry-breakdown-body">
            ${subjectBreakdown.length > 0 ? `
              <div class="telemetry-table-wrapper">
                <table class="telemetry-table">
                  <thead>
                    <tr>
                      <th>Subject</th>
                      <th class="num-col">Started</th>
                      <th class="num-col">Completed</th>
                      <th class="num-col">Completion Rate</th>
                      <th>Top Theme</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${subjectBreakdown.map((row) => `
                      <tr>
                        <td class="subject-col">
                          <span class="subject-name-cell">${escapeHtml(row.subject)}</span>
                        </td>
                        <td class="num-col"><strong>${row.starts}</strong></td>
                        <td class="num-col"><strong>${row.completions}</strong></td>
                        <td class="num-col">
                          <span class="badge ${row.completionRate >= 70 ? 'badge-success' : 'badge-neutral'}">
                            ${row.completionRate}%
                          </span>
                        </td>
                        <td class="theme-col">
                          ${row.themes.length > 0 ? `
                            <span class="theme-pill">${escapeHtml(row.themes[0].theme)} (${row.themes[0].starts} starts)</span>
                          ` : '<span class="subtle">None</span>'}
                        </td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            ` : `
              <div class="telemetry-empty-breakdown">
                <p>No subject activity recorded yet in this time frame.</p>
              </div>
            `}
          </div>
        ` : ''}
      </div>
    `}
  </section>
  `;
}


export function bootAdmin(root: HTMLElement): void {
  const state: AdminState = {
    phase: 'loading',
    userEmail: null,
    error: null,
    busy: false,
    questions: [],
    questionTotal: null,
    questionsLoading: false,
    questionsLoadingMore: false,
    questionsDone: false,
    questionsError: null,
    questionCounts: null,
    filterSubject: 'All',
    filterTheme: 'All',
    searchTerm: '',
    editingId: null,
    sidebarTab: 'single',
    themeManagerOpen: false,
    themeManagerSubject: subjects[0],
    mockManagerOpen: false,
    mockManagerSubject: subjects[0],
    mockEditingId: null,
    mockDraft: defaultMockDraft(),
    mockSaving: false,
    analyticsView: null,
    analyticsLoading: false,
    analyticsError: null,
    analyticsTruncated: false,
    analyticsTimeRange: 'all',
    showSubjectBreakdown: false,
  };

  /** Focus and scroll inside the mock modal, so a background render does not interrupt typing. */
  const captureMockView = (): { key: string; start: number | null; end: number | null; scroll: number } | null => {
    const modal = root.querySelector<HTMLElement>('#mock-manager-modal');
    if (!modal) return null;
    const active = document.activeElement;
    let key = '';
    let start: number | null = null;
    let end: number | null = null;
    if (active instanceof HTMLElement && modal.contains(active)) {
      const name = active.getAttribute('name');
      const value = active.getAttribute('value');
      key = active.id ? `#${active.id}` : name ? `[name="${name}"]${value ? `[value="${value}"]` : ''}` : '';
      if (active instanceof HTMLInputElement && active.type === 'text') {
        start = active.selectionStart;
        end = active.selectionEnd;
      }
    }
    return { key, start, end, scroll: modal.querySelector<HTMLElement>('.mock-modal-body')?.scrollTop ?? 0 };
  };

  const restoreMockView = (view: ReturnType<typeof captureMockView>): void => {
    if (!view) return;
    const modal = root.querySelector<HTMLElement>('#mock-manager-modal');
    if (!modal) return;
    const body = modal.querySelector<HTMLElement>('.mock-modal-body');
    if (body) body.scrollTop = view.scroll;
    if (!view.key) return;
    const next = modal.querySelector<HTMLElement>(view.key);
    if (!next) return;
    next.focus({ preventScroll: true });
    if (next instanceof HTMLInputElement && next.type === 'text' && view.start !== null && view.end !== null) {
      next.setSelectionRange(view.start, view.end);
    }
  };

  const render = (): void => {
    const mockView = captureMockView();
    clearNode(root);

    if (state.phase === 'loading') {
      root.innerHTML = `
        <section class="admin-shell centered-shell">
          <div class="spinner" aria-hidden="true"></div>
          <p class="subtle">Loading admin access...</p>
        </section>
      `;
      return;
    }

    if (state.phase === 'login') {
      root.innerHTML = `
        <section class="admin-shell login-shell">
          <article class="panel admin-login-panel">
            <div class="eyebrow">Private access</div>
            <h1>Admin sign-in</h1>
            <p class="subtle">Only pre-created Supabase accounts can log in. Public visitors stay on this form.</p>
            <form id="admin-login" class="admin-form" autocomplete="off">
              <label>
                <span>Email</span>
                <input name="email" type="email" autocomplete="off" required />
              </label>
              <label>
                <span>Password</span>
                <input name="password" type="password" autocomplete="new-password" required />
              </label>
              <button class="button primary" type="submit">Sign in</button>
              ${state.error ? `<p class="feedback bad"><strong>Error</strong><span>${escapeHtml(state.error)}</span></p>` : ''}
            </form>
          </article>
        </section>
      `;
      return;
    }

    // The exam being edited may have been deleted elsewhere; fall back to add mode but keep the typed draft.
    if (state.mockEditingId && getMockExam(state.mockEditingId)?.subject !== state.mockManagerSubject) {
      state.mockEditingId = null;
    }

    const totalCount = state.questionCounts ? String(totalQuestions(state.questionCounts)) : '…';
    const visibleCount = state.questionTotal === null ? '…' : String(state.questionTotal);

    root.innerHTML = `
      <section class="admin-shell">
        <header class="admin-header">
          <div class="admin-brand">
            <div class="admin-badge-icon" aria-hidden="true">C</div>
            <div>
              <h1>CIFS Admin Console <span class="admin-pill-tag">Operate</span></h1>
              <p>Manage curriculum questions, verify options, and bulk import syllabus content.</p>
            </div>
          </div>
          <div class="admin-session">
            <div class="admin-tools" role="group" aria-label="Manage content">
              <button class="admin-action" type="button" data-action="open-mock-manager" title="Add and edit mock exams between themes">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
                <span>Mock exams</span>
              </button>
              <button class="admin-action" type="button" data-action="open-acs-manager" title="Edit the Listening Preparation page of Academic Communication Skills: names, audio and arguments">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>
                <span>ACS content</span>
              </button>
              <button class="admin-action" type="button" data-action="open-links-manager" title="Notion links of the subjects that have no quizzes">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                <span>Subject links</span>
              </button>
              <button class="admin-action" type="button" data-action="open-theme-manager" title="Manage custom names for themes">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
                <span>Theme names</span>
              </button>
            </div>
            <div class="admin-account">
              <span class="admin-user-pill"><span class="admin-user-email">${escapeHtml(state.userEmail ?? '')}</span></span>
              <button class="admin-action admin-action-quiet" type="button" data-action="sign-out">Sign out</button>
            </div>
          </div>
        </header>

        ${renderTelemetryPanel(state)}

        <section class="admin-stats">
          <article class="admin-stat-card">
            <div class="stat-content">
              <span class="stat-label">Total Questions</span>
              <span class="stat-value" id="stat-total-questions">${totalCount}</span>
            </div>
            <div class="stat-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="M6 6h10"/><path d="M6 10h10"/></svg>
            </div>
          </article>
          <article class="admin-stat-card">
            <div class="stat-content">
              <span class="stat-label">Visible Questions</span>
              <span class="stat-value" id="stat-visible-questions">${visibleCount}</span>
            </div>
            <div class="stat-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
            </div>
          </article>
          <article class="admin-stat-card">
            <div class="stat-content">
              <span class="stat-label">Active Filter</span>
              <span class="stat-filter-value" id="stat-active-filter">${escapeHtml(state.filterSubject)} · ${escapeHtml(describeFilterTheme(state.filterTheme))}</span>
            </div>
            <div class="stat-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>
            </div>
          </article>
        </section>

        <section class="admin-workspace">
          <!-- Left Column: Question Creator (Single Question / Bulk Import) -->
          <aside class="admin-sidebar">
            <article class="admin-panel sidebar-creator-panel">
              <nav class="sidebar-tab-switcher" role="tablist" aria-label="Question creation mode">
                <button
                  type="button"
                  class="sidebar-tab-btn ${state.sidebarTab === 'single' ? 'active' : ''}"
                  role="tab"
                  aria-selected="${state.sidebarTab === 'single'}"
                  data-action="switch-sidebar-tab"
                  data-tab="single"
                  id="tab-single-btn"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
                  <span>Single Question</span>
                </button>
                <button
                  type="button"
                  class="sidebar-tab-btn ${state.sidebarTab === 'bulk' ? 'active' : ''}"
                  role="tab"
                  aria-selected="${state.sidebarTab === 'bulk'}"
                  data-action="switch-sidebar-tab"
                  data-tab="bulk"
                  id="tab-bulk-btn"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  <span>Bulk Import</span>
                </button>
              </nav>

              <!-- Single Question Tab -->
              <div id="sidebar-tab-single" class="sidebar-tab-panel ${state.sidebarTab === 'single' ? 'active' : ''}" role="tabpanel" aria-labelledby="tab-single-btn">
                <form id="question-form" class="admin-form" data-mode="${state.editingId ? 'edit' : 'add'}">
                  <div class="panel-form-scrollable">
                    <div class="admin-panel-head">
                      <div>
                        <h2 id="form-title">${state.editingId ? 'Edit Question <span class="edit-mode-badge">Editing</span>' : 'Add Question'}</h2>
                        <p id="form-subtitle">${state.editingId ? 'Updating existing syllabus item' : 'Create a single question manually with options'}</p>
                      </div>
                    </div>

                    <div class="admin-panel-fields">
                      <div class="form-grid-2">
                        <label>
                          <span>Subject</span>
                          <select name="subject" id="question-subject" required>
                            ${quizSubjects.map((subject) => `<option value="${escapeHtml(subject)}">${escapeHtml(subject)}</option>`).join('')}
                          </select>
                        </label>
                        <label>
                          <span>Theme</span>
                          <select name="theme" id="question-theme" required>
                            ${renderThemeSelectOptions(subjects[0])}
                          </select>
                        </label>
                      </div>

                      <label>
                        <span>Question Prompt</span>
                        <textarea name="question_text" rows="2" placeholder="Enter clear, concise question..." required></textarea>
                      </label>

                      <div class="field-group">
                        <div class="field-group-title">Options &amp; Correct Answer</div>
                        <div class="field-hint">Type the 4 options and mark the radio button of the correct answer.</div>
                        <div class="options-composer">
                          <div class="option-composer-item">
                            <span class="option-letter">A</span>
                            <input name="option_0" type="text" placeholder="Option A" required />
                            <label class="option-radio-wrap" title="Mark Option A as correct">
                              <input type="radio" name="correct_index" value="0" checked />
                            </label>
                          </div>
                          <div class="option-composer-item">
                            <span class="option-letter">B</span>
                            <input name="option_1" type="text" placeholder="Option B" required />
                            <label class="option-radio-wrap" title="Mark Option B as correct">
                              <input type="radio" name="correct_index" value="1" />
                            </label>
                          </div>
                          <div class="option-composer-item">
                            <span class="option-letter">C</span>
                            <input name="option_2" type="text" placeholder="Option C" required />
                            <label class="option-radio-wrap" title="Mark Option C as correct">
                              <input type="radio" name="correct_index" value="2" />
                            </label>
                          </div>
                          <div class="option-composer-item">
                            <span class="option-letter">D</span>
                            <input name="option_3" type="text" placeholder="Option D" required />
                            <label class="option-radio-wrap" title="Mark Option D as correct">
                              <input type="radio" name="correct_index" value="3" />
                            </label>
                          </div>
                        </div>
                      </div>

                      <label>
                        <span>Explanation</span>
                        <textarea name="explanation" rows="2" placeholder="Explain why this answer is correct..." required></textarea>
                      </label>

                      ${state.error ? `<p class="feedback bad"><strong>Error</strong><span>${escapeHtml(state.error)}</span></p>` : ''}
                    </div>
                  </div>

                  <div class="form-actions sticky-actions">
                    <button class="button primary" type="submit" id="btn-submit-question">${state.editingId ? 'Save changes' : 'Add question'}</button>
                    <button class="button ghost" type="button" id="btn-cancel-edit" data-action="cancel-edit" style="${state.editingId ? '' : 'display: none;'}">Cancel</button>
                  </div>
                </form>
              </div>

              <!-- Bulk Import Tab -->
              <div id="sidebar-tab-bulk" class="sidebar-tab-panel ${state.sidebarTab === 'bulk' ? 'active' : ''}" role="tabpanel" aria-labelledby="tab-bulk-btn">
                <div class="bulk-import-container">
                  <div class="admin-panel-head">
                    <div>
                      <h2 class="bulk-import-title">Bulk JSON Import</h2>
                      <p class="bulk-import-sub">Import multiple syllabus questions in one go via JSON.</p>
                    </div>
                    <button class="bulk-template-btn" type="button" data-action="bulk-import-template">
                      Download template
                    </button>
                  </div>
                  <div class="bulk-panel-body">
                    <div class="bulk-info-banner">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
                      <span>Upload a JSON file containing a <code>questions</code> array or list of question objects with 4 options each.</span>
                    </div>

                    <label class="bulk-dropzone" title="Click to select a JSON file">
                      <input id="bulk-import-file" class="bulk-import-input" type="file" accept="application/json,.json" />
                      <svg class="bulk-upload-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                        <polyline points="17 8 12 3 7 8"/>
                        <line x1="12" y1="3" x2="12" y2="15"/>
                      </svg>
                      <div class="bulk-dropzone-text">
                        <span class="bulk-dropzone-primary">Click to select JSON file</span>
                        <span class="bulk-dropzone-secondary">Standard questions array format (.json)</span>
                      </div>
                    </label>

                    <div class="bulk-hint-row">
                      <span>Need to add just one question?</span>
                      <button type="button" class="bulk-switch-link" data-action="switch-sidebar-tab" data-tab="single">
                        Add single question manually &rarr;
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </article>
          </aside>

          <!-- Right Column: Library Feed -->
          <main class="admin-main">
            <div class="library-toolbar">
              <div class="library-filters">
                <div class="search-input-wrap">
                  <input id="filter-search" type="search" placeholder="Search questions, options, explanation..." value="${escapeHtml(state.searchTerm)}" />
                </div>
                <select id="filter-subject" class="toolbar-select" aria-label="Filter by subject">
                  <option value="All">All subjects</option>
                  ${subjects.map((subject) => `<option value="${escapeHtml(subject)}" ${state.filterSubject === subject ? 'selected' : ''}>${escapeHtml(subject)}</option>`).join('')}
                </select>
                <select id="filter-theme" class="toolbar-select" aria-label="Filter by theme">
                  <option value="All">All themes</option>
                  ${getFilterThemeOptions(state.filterSubject, state.filterTheme)}
                </select>
              </div>
              <div class="library-count" id="library-count-display">${renderLibraryCount(state)}</div>
            </div>

            <div class="question-feed" id="question-feed-container" aria-busy="${state.questionsLoading}">${renderFeedCards(state)}</div>
            <div class="question-feed-footer" id="question-feed-footer">${renderFeedFooter(state)}</div>
          </main>
        </section>
      </section>
      ${state.themeManagerOpen ? `
        <div class="theme-modal-backdrop" id="theme-manager-modal" role="dialog" aria-modal="true" aria-labelledby="theme-modal-title">
          <div class="theme-modal-card">
            <div class="theme-modal-header">
              <div>
                <h2 id="theme-modal-title">Manage Theme Names</h2>
                <p>Assign custom names and a Notion "Notes From Lecture" link to themes for the selected subject. Leave a field blank to use the standard name or hide the link.</p>
              </div>
              <button class="theme-modal-close" type="button" data-action="close-theme-manager" aria-label="Close modal">&times;</button>
            </div>
            <form id="theme-manager-form">
              <div class="theme-modal-body">
                <div class="theme-manager-subject-select">
                  <label for="theme-mgr-subject">Select Subject</label>
                  <select id="theme-mgr-subject" name="manager_subject">
                    ${quizSubjects.map((s) => `<option value="${escapeHtml(s)}" ${state.themeManagerSubject === s ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
                  </select>
                </div>

                <div class="theme-grid-inputs">
                  ${themes.map((t) => {
                    const currentTitle = getCustomThemeTitle(state.themeManagerSubject, t);
                    const currentNotes = getThemeNotesUrl(state.themeManagerSubject, t);
                    const idKey = t.replace(/\s+/g, '-');
                    return `
                      <div class="theme-input-item">
                        <label for="theme-input-${t.replace(/\s+/g, '-')}">
                          <span>${t}</span>
                          <span class="theme-badge">${currentTitle ? 'Custom' : 'Default'}</span>
                        </label>
                        <input
                          id="theme-input-${t.replace(/\s+/g, '-')}"
                          type="text"
                          name="${t}"
                          value="${escapeHtml(currentTitle)}"
                          placeholder="e.g. Intro to Accounting (or leave blank)"
                        />
                        <label class="theme-notes-label" for="theme-notes-${idKey}">Notes From Lecture link</label>
                        <input
                          id="theme-notes-${idKey}"
                          type="text"
                          inputmode="url"
                          autocomplete="off"
                          autocapitalize="off"
                          spellcheck="false"
                          name="notes:${t}"
                          value="${escapeHtml(currentNotes)}"
                          placeholder="https://notion.so/... (optional)"
                        />
                      </div>
                    `;
                  }).join('')}
                </div>
              </div>
              <div class="theme-modal-footer">
                <button class="button ghost" type="button" data-action="close-theme-manager">Cancel</button>
                <button class="button primary" type="submit" id="btn-save-themes">Save Theme Names</button>
              </div>
            </form>
          </div>
        </div>
      ` : ''}
      ${state.mockManagerOpen ? renderMockManagerModal(state) : ''}
    `;

    if (state.editingId) {
      const active = state.questions.find((question) => question.id === state.editingId);
      if (active) {
        const form = root.querySelector<HTMLFormElement>('#question-form');
        if (form) {
          fillQuestionForm(form, questionToForm(active));
        }
      }
    }

    restoreMockView(mockView);
    armFeedObserver();
  };

  // ---- Question library: one page at a time, the next one fetched as the admin scrolls -------------------------
  /** Bumped whenever the filters change, so an answer to an older request is thrown away. */
  let feedToken = 0;
  let searchTimer = 0;
  /** The search the library on screen was read with, so typing that does not change it never re-reads. */
  let appliedSearch = '';
  let feedAbort: AbortController | null = null;
  let feedObserver: IntersectionObserver | null = null;
  /** Before migration 0009 the questions table has no mock_exam_id column: stop asking for it once we know. */
  let hasMockColumn = true;

  interface QuestionPage {
    rows: Question[];
    count: number | null;
  }

  const readQuestionPage = async (cursor: ReturnType<typeof cursorOf> | null, first: boolean, signal: AbortSignal): Promise<QuestionPage> => {
    const filters = currentFilters(state);
    const run = async (withMock: boolean): Promise<QuestionPage> => {
      let query = supabase
        .from('questions')
        .select(withMock ? `${QUESTION_COLUMNS}, mock_exam_id` : QUESTION_COLUMNS, first ? { count: 'exact' } : undefined)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(QUESTION_PAGE_SIZE)
        .abortSignal(signal);
      if (filters.subject !== 'All') query = query.eq('subject', filters.subject);
      if (filters.theme.startsWith(MOCK_TARGET_PREFIX)) {
        // A mock exam's own questions: none can exist before the column does.
        query = withMock ? query.eq('mock_exam_id', filters.theme.slice(MOCK_TARGET_PREFIX.length)) : query.is('id', null);
      } else if (filters.theme !== 'All') {
        query = query.eq('theme', filters.theme);
      }
      const search = buildSearchFilter(filters.search);
      if (search) query = query.or(search);
      if (cursor) query = query.or(buildKeysetFilter(cursor));
      const { data, error, count } = await query;
      if (error) throw error;
      return { rows: (data ?? []) as unknown as Question[], count: typeof count === 'number' ? count : null };
    };
    try {
      return await run(hasMockColumn);
    } catch (error) {
      if (hasMockColumn && /mock_exam_id/i.test((error as { message?: string })?.message ?? '')) {
        hasMockColumn = false;
        return run(false);
      }
      throw error;
    }
  };

  /**
   * Watches the strip under the last card: when it nears the screen, the next page is fetched. The strip itself is
   * never replaced (only its contents are), and re-arming after every page makes the browser re-check at once, so a
   * tall screen keeps loading until the strip is far enough away.
   */
  const armFeedObserver = (): void => {
    feedObserver?.disconnect();
    feedObserver = null;
    const strip = root.querySelector<HTMLElement>('#question-feed-footer');
    if (!strip || typeof IntersectionObserver === 'undefined') return;
    feedObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadQuestionsPage('more');
      },
      { rootMargin: '1200px 0px' }, // start well before the end, so scrolling never waits
    );
    feedObserver.observe(strip);
  };

  const updateFeedFooter = (): void => {
    const footer = root.querySelector<HTMLElement>('#question-feed-footer');
    const countDisplay = root.querySelector<HTMLElement>('#library-count-display');
    if (footer) footer.innerHTML = renderFeedFooter(state);
    if (countDisplay) countDisplay.innerHTML = renderLibraryCount(state);
  };

  const loadQuestionsPage = async (mode: 'reset' | 'more', manual = false): Promise<void> => {
    if (mode === 'more' && (state.questionsLoading || state.questionsLoadingMore || state.questionsDone || state.questions.length === 0)) {
      return;
    }
    // After a failed page, only the admin's own "Try again" asks again (never an endless automatic retry).
    if (mode === 'more' && state.questionsError && !manual) return;
    if (mode === 'reset') {
      feedAbort?.abort();
      feedToken += 1;
      appliedSearch = normalizeSearchTerm(state.searchTerm);
      state.questions = [];
      state.questionTotal = null;
      state.questionsDone = false;
      state.questionsLoading = true;
      state.questionsLoadingMore = false;
    } else {
      state.questionsLoadingMore = true;
    }
    state.questionsError = null;
    const token = feedToken;
    const controller = new AbortController();
    feedAbort = controller;
    if (mode === 'reset') updateFeedView(state, root);
    else updateFeedFooter();

    try {
      const cursor = mode === 'more' ? cursorOf(state.questions[state.questions.length - 1]) : null;
      const page = await readQuestionPage(cursor, mode === 'reset', controller.signal);
      if (token !== feedToken) return;
      const known = new Set(state.questions.map((question) => question.id));
      const fresh = page.rows.filter((question) => !known.has(question.id));
      state.questionsDone = page.rows.length < QUESTION_PAGE_SIZE;
      if (page.count !== null) state.questionTotal = page.count;
      state.questions = mode === 'reset' ? fresh : [...state.questions, ...fresh];
      state.questionsLoading = false;
      state.questionsLoadingMore = false;
      if (mode === 'reset') {
        updateFeedView(state, root);
      } else {
        // Only the new cards are added: the ones already on screen are not drawn again.
        root.querySelector<HTMLElement>('#question-feed-container')?.insertAdjacentHTML('beforeend', fresh.map((question) => renderQuestionRow(question, false)).join(''));
        updateFeedFooter();
      }
    } catch (error) {
      if (token !== feedToken || (error as { name?: string })?.name === 'AbortError') return;
      state.questionsError = error instanceof Error ? error.message : (error as { message?: string })?.message ?? 'Could not load the questions.';
      state.questionsLoading = false;
      state.questionsLoadingMore = false;
      updateFeedView(state, root);
    } finally {
      if (token === feedToken) armFeedObserver();
    }
  };

  const reloadFeed = (): Promise<void> => loadQuestionsPage('reset');

  const updateCounters = (): void => {
    const total = root.querySelector<HTMLElement>('#stat-total-questions');
    if (total) total.textContent = state.questionCounts ? String(totalQuestions(state.questionCounts)) : '…';
    const visible = root.querySelector<HTMLElement>('#stat-visible-questions');
    if (visible) visible.textContent = state.questionTotal === null ? '…' : String(state.questionTotal);
    const countDisplay = root.querySelector<HTMLElement>('#library-count-display');
    if (countDisplay) countDisplay.innerHTML = renderLibraryCount(state);
  };

  const isMissingFunction = (error: { code?: string; message?: string } | null): boolean =>
    Boolean(error && (error.code === 'PGRST202' || error.code === '42883' || /could not find the function/i.test(error.message ?? '')));

  /** Totals per subject / theme / mock exam: one small answer from the database (a slower way if it is not installed). */
  const loadQuestionCounts = async (): Promise<void> => {
    try {
      const { data, error } = await supabase.rpc('admin_question_counts');
      if (!error) {
        state.questionCounts = parseQuestionCounts(data);
      } else if (isMissingFunction(error)) {
        const rows: QuestionCountRow[] = [];
        const tally = new Map<string, QuestionCountRow>();
        for (let offset = 0; ; offset += 1000) {
          const result = await supabase
            .from('questions')
            .select(hasMockColumn ? 'subject, theme, mock_exam_id' : 'subject, theme')
            .order('id')
            .range(offset, offset + 999);
          if (result.error) throw result.error;
          const batch = (result.data ?? []) as unknown as Array<{ subject: string; theme: string | null; mock_exam_id?: string | null }>;
          for (const row of batch) {
            const key = `${row.subject}|${row.theme ?? ''}|${row.mock_exam_id ?? ''}`;
            const entry = tally.get(key) ?? { subject: row.subject, theme: row.theme ?? null, mock_exam_id: row.mock_exam_id ?? null, count: 0 };
            entry.count += 1;
            tally.set(key, entry);
          }
          if (batch.length < 1000) break;
        }
        rows.push(...tally.values());
        state.questionCounts = rows;
      } else {
        state.questionCounts ??= [];
      }
    } catch {
      state.questionCounts ??= [];
    }
    updateCounters();
  };

  // ---- Telemetry: the database adds the numbers up; the browser only draws them -------------------------------
  let analyticsToken = 0;

  interface CachedAnalytics {
    view: AnalyticsView;
  }

  const readCachedAnalytics = (range: AnalyticsTimeRange): AnalyticsView | null => readSession<CachedAnalytics>(`admin-analytics:${range}`)?.view ?? null;

  /** Replaces just the telemetry panel, so a refresh never redraws (or resets) the rest of the dashboard. */
  const updateTelemetry = (): void => {
    const current = root.querySelector<HTMLElement>('.admin-telemetry-panel');
    if (!current) return;
    const holder = document.createElement('div');
    holder.innerHTML = renderTelemetryPanel(state);
    const next = holder.querySelector<HTMLElement>('.admin-telemetry-panel');
    if (next) current.replaceWith(next);
  };

  /** The slow way, for a database without migration 0015: read every event (page 1 first, the rest in parallel). */
  const readEventsSlowly = async (since: string | null): Promise<{ events: AnalyticsEvent[]; truncated: boolean }> => {
    const readPage = async (page: number, withCount: boolean) => {
      let query = supabase
        .from('site_analytics')
        .select(
          'id, event_type, session_id, subject, theme, score, total_questions, time_taken_seconds, created_at, mock_exam_title:metadata->>mock_exam_title',
          withCount ? { count: 'exact' } : undefined,
        )
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(page * ANALYTICS_PAGE_SIZE, (page + 1) * ANALYTICS_PAGE_SIZE - 1);
      if (since) query = query.gte('created_at', since);
      const { data, error, count } = await query;
      if (error) throw error;
      const rows = ((data ?? []) as unknown as Array<AnalyticsEvent & { mock_exam_title?: string | null }>).map((row) => {
        const { mock_exam_title: mockTitle, ...event } = row;
        const title = mockTitle ?? (typeof event.metadata?.mock_exam_title === 'string' ? event.metadata.mock_exam_title : '');
        return { ...event, metadata: title ? { mock_exam_title: title } : {} } as AnalyticsEvent;
      });
      return { rows, count };
    };
    const first = await readPage(0, true);
    const events = [...first.rows];
    if (first.rows.length < ANALYTICS_PAGE_SIZE) return { events, truncated: false };
    const pages = Math.min(ANALYTICS_MAX_PAGES, Math.ceil((first.count ?? ANALYTICS_PAGE_SIZE * 2) / ANALYTICS_PAGE_SIZE));
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, index) => readPage(index + 1, false)));
    for (const part of rest) events.push(...part.rows);
    return { events, truncated: (first.count ?? 0) > ANALYTICS_PAGE_SIZE * ANALYTICS_MAX_PAGES };
  };

  const loadAnalytics = async (): Promise<void> => {
    const token = (analyticsToken += 1);
    const range = state.analyticsTimeRange;
    state.analyticsLoading = true;
    state.analyticsError = null;
    try {
      const since = analyticsSince(range, new Date());
      const { data, error } = await supabase.rpc('admin_analytics_summary', { p_since: since });
      if (token !== analyticsToken) return;
      let view: AnalyticsView | null = null;
      if (!error) {
        const summary = parseAnalyticsSummary(data);
        if (summary) {
          view = viewFromSummary(summary);
          state.analyticsTruncated = false;
        }
      }
      if (!view) {
        if (error && !isMissingFunction(error)) throw error;
        const { events, truncated } = await readEventsSlowly(since);
        if (token !== analyticsToken) return;
        view = viewFromEvents(events);
        state.analyticsTruncated = truncated;
      }
      state.analyticsView = view;
      writeSession<CachedAnalytics>(`admin-analytics:${range}`, { view });
    } catch (err) {
      if (token !== analyticsToken) return;
      state.analyticsError = err instanceof Error ? err.message : (err as { message?: string })?.message ?? 'Telemetry request failed';
      state.analyticsView = null;
    } finally {
      if (token === analyticsToken) state.analyticsLoading = false;
    }
  };

  /** Paints the dashboard shell at once, then fills each section the moment its own data arrives. */
  const refresh = async (): Promise<void> => {
    state.busy = true;
    // Both the stored-session boot and the login form land here, so names load on either path.
    initThemeTitles();
    initMockExams();
    initThemeNotes();
    state.analyticsView = readCachedAnalytics(state.analyticsTimeRange); // last answer, if any, while the new one is fetched
    state.analyticsLoading = true;
    state.questionsLoading = true;
    render();
    armFeedObserver();

    void loadAnalytics().then(updateTelemetry);
    void loadQuestionCounts().then(() => {
      if (state.mockManagerOpen) render();
    });
    const firstPage = reloadFeed();
    try {
      const [themeUploadError] = await Promise.all([
        loadThemeTitlesForAdmin(),
        loadMockExams().then(() => updateFeedView(state, root)),
        loadThemeNotes(),
      ]);
      updateFeedView(state, root); // names are in: badge labels and the theme filter can use them
      if (themeUploadError) {
        showToast(themeUploadError, 'error');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not load the theme names.', 'error');
    }
    await firstPage;
    state.busy = false;
  };

  const syncSession = async (): Promise<void> => {
    // When non-persistent, wipe any legacy localStorage tokens from older sessions
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('sb-') || key.includes('supabase.auth'))) {
          localStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore if localStorage is unavailable
    }

    const { data } = await supabase.auth.getSession();
    const user = data.session?.user;
    if (!user || !isAuthorizedAdmin(user)) {
      state.phase = 'login';
      state.userEmail = null;
      state.error = null;
      render();
      return;
    }

    state.phase = 'dashboard';
    state.userEmail = user.email ?? null;
    await refresh();
  };

  void syncSession();

  const resetMockForm = (): void => {
    state.mockEditingId = null;
    state.mockDraft = defaultMockDraft();
  };

  const focusMockTitle = (): void => {
    root.querySelector<HTMLInputElement>('#mock-title')?.focus();
  };

  /** Copies the form into state.mockDraft. Never re-renders, so typing is not interrupted. */
  const syncMockDraft = (form: HTMLFormElement): void => {
    const data = new FormData(form);
    const rawCount = String(data.get('question_count') ?? '').trim();
    state.mockDraft = {
      title: String(data.get('title') ?? ''),
      after_theme: Number(data.get('after_theme')),
      source_themes: data.getAll('source_themes').map(String).filter(isTheme),
      question_count: rawCount === '' ? Number.NaN : Number(rawCount),
    };
  };

  const refreshMockHint = (): void => {
    const hintEl = root.querySelector<HTMLElement>('#mock-form-hint');
    if (!hintEl) return;
    const hint = getMockDraftHint(state);
    hintEl.textContent = hint.text;
    hintEl.classList.toggle('is-warning', hint.warning);
  };

  const setMockSourceThemes = (selected: readonly string[]): void => {
    const form = root.querySelector<HTMLFormElement>('#mock-exam-form');
    if (!form) return;
    form.querySelectorAll<HTMLInputElement>('input[name="source_themes"]').forEach((box) => {
      box.checked = selected.includes(box.value);
    });
    syncMockDraft(form);
    refreshMockHint();
  };

  const syncMockSaveButton = (): void => {
    const saveBtn = root.querySelector<HTMLButtonElement>('#btn-save-mock');
    if (!saveBtn) return;
    saveBtn.disabled = state.mockSaving;
    saveBtn.textContent = state.mockSaving ? 'Saving...' : state.mockEditingId ? 'Save changes' : 'Add mock exam';
  };

  document.addEventListener('keydown', function onMockEscape(event) {
    if (!root.isConnected) {
      document.removeEventListener('keydown', onMockEscape);
      return;
    }
    if (event.key === 'Escape' && state.mockManagerOpen) {
      state.mockManagerOpen = false;
      render();
    }
  });

  root.addEventListener('submit', (event) => {
    const form = event.target as HTMLFormElement | null;
    if (!form) {
      return;
    }

    if (form.id === 'admin-login') {
      event.preventDefault();
      const data = new FormData(form);
      const email = String(data.get('email') ?? '');
      const password = String(data.get('password') ?? '');

      form.classList.add('is-submitting');
      const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span>Signing in...`;
      }
      const existingError = form.querySelector('.feedback.bad');
      if (existingError) {
        existingError.remove();
      }

      void supabase.auth
        .signInWithPassword({ email, password })
        .then(async ({ data, error }) => {
          if (error) {
            form.classList.remove('is-submitting');
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Sign in';
            }
            state.phase = 'login';
            state.error = error.message;
            const errP = document.createElement('p');
            errP.className = 'feedback bad';
            errP.innerHTML = `<strong>Error</strong><span>${escapeHtml(error.message)}</span>`;
            form.appendChild(errP);
            return;
          }

          if (!isAuthorizedAdmin(data.user)) {
            await supabase.auth.signOut();
            form.classList.remove('is-submitting');
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Sign in';
            }
            state.phase = 'login';
            state.error = 'Access denied. This account does not have administrator privileges.';
            const errP = document.createElement('p');
            errP.className = 'feedback bad';
            errP.innerHTML = `<strong>Error</strong><span>Access denied. This account does not have administrator privileges.</span>`;
            form.appendChild(errP);
            return;
          }

          state.phase = 'dashboard';
          state.userEmail = data.user?.email ?? email;
          state.error = null;
          void refresh();
        })
        .catch((error: unknown) => {
          form.classList.remove('is-submitting');
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Sign in';
          }
          const msg = error instanceof Error ? error.message : 'Sign in failed.';
          state.error = msg;
          const errP = document.createElement('p');
          errP.className = 'feedback bad';
          errP.innerHTML = `<strong>Error</strong><span>${escapeHtml(msg)}</span>`;
          form.appendChild(errP);
        });
      return;
    }

    if (form.id === 'mock-exam-form') {
      event.preventDefault();
      if (state.mockSaving) {
        return;
      }

      syncMockDraft(form);
      const result = normalizeMockExamInput(state.mockDraft, themes);
      if (!result.ok) {
        showToast(result.error, 'error');
        return;
      }

      const subject = state.mockManagerSubject;
      const editingId = state.mockEditingId;
      state.mockSaving = true;
      syncMockSaveButton();

      void saveMockExam(subject, result.value, editingId ?? undefined).then(
        (saved) => {
          state.mockSaving = false;
          showToast(
            editingId ? 'Mock exam updated' : 'Mock exam added',
            'success',
            // A new exam is empty, so offer the next step straight away.
            editingId ? undefined : { label: 'Add questions', onClick: () => startMockQuestions(saved) },
          );
          // Back to add mode so several exams can be added in a row, unless the admin moved on meanwhile
          // (switched subject, or started editing a different exam).
          if (state.mockManagerSubject === subject && state.mockEditingId === editingId) {
            resetMockForm();
          }
          render();
          if (state.mockManagerOpen && state.mockManagerSubject === subject) {
            focusMockTitle();
          }
        },
        (err: unknown) => {
          // Keep the modal and the typed draft so nothing is lost.
          state.mockSaving = false;
          syncMockSaveButton();
          showToast(err instanceof Error ? err.message : 'Mock exam was not saved.', 'error');
        },
      );
      return;
    }

    if (form.id === 'theme-manager-form') {
      event.preventDefault();
      const data = new FormData(form);
      const titlesMap: Record<string, string> = {};
      for (const t of themes) {
        titlesMap[t] = String(data.get(t) ?? '').trim();
      }

      // Check every link before writing anything, so one typo cannot leave the names half saved.
      const notesMap: Record<string, string> = {};
      for (const t of themes) {
        const checked = normalizeNotesUrl(data.get(`notes:${t}`));
        if (!checked.ok) {
          showToast(`${t}: ${checked.error}`, 'error');
          form.querySelector<HTMLInputElement>(`input[name="notes:${t}"]`)?.focus();
          return;
        }
        notesMap[t] = checked.value;
      }

      const saveBtn = form.querySelector<HTMLButtonElement>('#btn-save-themes');
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }

      const subject = state.themeManagerSubject;
      void (async () => {
        await setAllCustomThemeTitles(subject, titlesMap);
        try {
          await setAllThemeNotes(subject, notesMap);
        } catch (err) {
          // The names are already saved: say so, so the admin only retries the links.
          throw new Error(`Theme names were saved. ${err instanceof Error ? err.message : 'Lecture notes links were not saved.'}`);
        }
      })().then(
        () => {
          state.themeManagerOpen = false;
          showToast(`Theme names and links saved for ${subject}!`, 'success');
          render();
        },
        (err: unknown) => {
          // Keep the modal open with the typed values so nothing is lost.
          if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.textContent = 'Save Theme Names';
          }
          const msg = err instanceof Error ? err.message : 'Failed to save theme names.';
          showToast(msg, 'error');
        },
      );
      return;
    }

    if (form.id === 'question-form') {
      event.preventDefault();
      const data = new FormData(form);
      const targetValue = String(data.get('theme') ?? '');
      const target = parseQuestionTarget(targetValue);
      const payload = {
        subject: String(data.get('subject') ?? '') as Subject,
        theme: target.theme,
        question_text: String(data.get('question_text') ?? '').trim(),
        options: [
          String(data.get('option_0') ?? '').trim(),
          String(data.get('option_1') ?? '').trim(),
          String(data.get('option_2') ?? '').trim(),
          String(data.get('option_3') ?? '').trim(),
        ],
        correct_index: Number(data.get('correct_index') ?? 0),
        explanation: String(data.get('explanation') ?? '').trim(),
      };

      if (payload.options.some((option) => !option) || !payload.question_text || !payload.explanation) {
        showToast('Please fill out every field before saving.', 'error');
        return;
      }

      form.classList.add('is-submitting');
      const submitBtn = form.querySelector<HTMLButtonElement>('#btn-submit-question');
      const originalText = submitBtn ? submitBtn.textContent || '' : '';
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span>Saving...`;
      }

      const editingId = state.editingId;

      if (editingId) {
        const targetIndex = state.questions.findIndex((q) => q.id === editingId);
        const previousQuestion = targetIndex !== -1 ? state.questions[targetIndex] : undefined;

        if (targetIndex !== -1 && previousQuestion) {
          const updated: Question = { ...previousQuestion, ...payload, mock_exam_id: target.mock_exam_id };
          state.questions[targetIndex] = updated;
          // An edit can move a question out of the current filter (another theme, say): it then leaves the list.
          if (!questionMatchesFilters(updated, currentFilters(state))) {
            state.questions.splice(targetIndex, 1);
            if (state.questionTotal !== null) state.questionTotal = Math.max(0, state.questionTotal - 1);
          }
          if (state.questionCounts) {
            state.questionCounts = adjustQuestionCounts(adjustQuestionCounts(state.questionCounts, previousQuestion, -1), updated, 1);
          }
        }

        state.editingId = null;
        form.reset();
        fillQuestionForm(form, { ...defaultQuestionForm, subject: payload.subject, theme: targetValue });
        form.classList.remove('is-submitting');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Add question';
        }
        const cancelBtn = root.querySelector<HTMLElement>('#btn-cancel-edit');
        if (cancelBtn) cancelBtn.style.display = 'none';
        const formTitle = root.querySelector<HTMLElement>('#form-title');
        if (formTitle) formTitle.textContent = 'Add Question';
        const formSubtitle = root.querySelector<HTMLElement>('#form-subtitle');
        if (formSubtitle) formSubtitle.textContent = 'Create a single question manually with options';
        const scrollable = form.querySelector<HTMLElement>('.panel-form-scrollable');
        if (scrollable) scrollable.scrollTop = 0;

        updateFeedView(state, root);
        const updatedCard = root.querySelector<HTMLElement>(`[data-card-id="${editingId}"]`);
        if (updatedCard) {
          updatedCard.classList.add('just-updated');
        }

        showToast('Question updated successfully!', 'success');

        void supabase
          .from('questions')
          .update({
            subject: payload.subject,
            theme: payload.theme,
            // Only touch the column when a mock exam is involved, so theme-only edits work before migration 0009.
            ...(target.mock_exam_id || previousQuestion?.mock_exam_id ? { mock_exam_id: target.mock_exam_id } : {}),
            question_text: payload.question_text,
            options: payload.options,
            correct_index: payload.correct_index,
            explanation: payload.explanation,
          })
          .eq('id', editingId)
          .then(({ error }) => {
            if (error) {
              // Simplest way back to the truth: read the library and the counts again.
              void reloadFeed();
              void loadQuestionCounts();
              showToast(`Update failed: ${error.message}`, 'error');
            }
          });
      } else {
        void (async () => {
          try {
            const { data, error } = await supabase
              .from('questions')
              .insert({
                subject: payload.subject,
                theme: payload.theme,
                ...(target.mock_exam_id ? { mock_exam_id: target.mock_exam_id } : {}),
                question_text: payload.question_text,
                options: payload.options,
                correct_index: payload.correct_index,
                explanation: payload.explanation,
              })
              .select();

            form.classList.remove('is-submitting');
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = originalText || 'Add question';
            }

            if (error) {
              showToast(`Failed to add question: ${error.message}`, 'error');
              return;
            }

            const created: Question = ((data && data[0]) as Question | undefined) ?? {
              id: 'temp-' + Date.now(),
              ...payload,
              mock_exam_id: target.mock_exam_id,
              created_at: new Date().toISOString(),
            };
            // The new question is the newest, so it goes to the top: but only when the current filter would show it.
            const showsHere = questionMatchesFilters(created, currentFilters(state));
            if (showsHere) {
              state.questions.unshift(created);
              if (state.questionTotal !== null) state.questionTotal += 1;
            }
            if (state.questionCounts) state.questionCounts = adjustQuestionCounts(state.questionCounts, created, 1);

            // Keep the subject and target so several questions can be added to the same theme or mock exam.
            form.reset();
            fillQuestionForm(form, { ...defaultQuestionForm, subject: payload.subject, theme: targetValue });
            const scrollable = form.querySelector<HTMLElement>('.panel-form-scrollable');
            if (scrollable) scrollable.scrollTop = 0;
            updateFeedView(state, root);
            const firstCard = showsHere ? root.querySelector<HTMLElement>('.question-card-item') : null;
            if (firstCard) {
              firstCard.classList.add('just-added');
            }
            showToast(showsHere ? 'New question created successfully!' : 'Question created. It is outside the current filter, so it is not listed here.', 'success');
          } catch (error: unknown) {
            form.classList.remove('is-submitting');
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = originalText || 'Add question';
            }
            showToast(error instanceof Error ? error.message : 'Failed to add question.', 'error');
          }
        })();
      }
      return;
    }
  });

  root.addEventListener('change', (event) => {
    const changed = event.target as HTMLElement | null;
    const mockForm = changed?.closest<HTMLFormElement>('#mock-exam-form');
    if (mockForm) {
      syncMockDraft(mockForm);
      refreshMockHint();
      return;
    }

    const input = event.target as HTMLInputElement | null;
    if (input && input.id === 'bulk-import-file' && input.files?.length) {
      const file = input.files[0];
      const dropzone = root.querySelector<HTMLElement>('.bulk-dropzone');
      dropzone?.classList.add('is-importing');
      showToast('Reading and importing JSON...', 'info');

      void readJsonFile(file)
        .then(async (parsed) => {
          const questions = normalizeBulkImportPayload(parsed);
          if (!questions.length) {
            throw new Error('The JSON file does not contain any questions.');
          }

          const { error } = await supabase.from('questions').insert(questions);
          if (error) {
            throw error;
          }

          await Promise.all([reloadFeed(), loadQuestionCounts()]);
          dropzone?.classList.remove('is-importing');
          input.value = '';
          showToast(`Successfully imported ${questions.length} questions!`, 'success');
        })
        .catch((error: unknown) => {
          dropzone?.classList.remove('is-importing');
          input.value = '';
          showToast(error instanceof Error ? error.message : 'Bulk import failed.', 'error');
        });
      return;
    }

    const select = event.target as HTMLSelectElement | null;
    if (!select || !(select instanceof HTMLSelectElement)) {
      return;
    }

    if (select.name === 'subject' && select.closest('#question-form')) {
      const subject = select.value as Subject;
      const themeSelect = root.querySelector<HTMLSelectElement>('#question-theme');
      if (themeSelect) {
        themeSelect.innerHTML = renderThemeSelectOptions(subject);
      }
      return;
    }

    if (select.id === 'filter-subject') {
      state.filterSubject = select.value as AdminState['filterSubject'];
      if (state.filterSubject !== 'All') {
        const validThemes: string[] = [
          ...getSubjectThemes(state.filterSubject).map((t) => t.theme),
          ...getMockExams(state.filterSubject).map((exam) => `${MOCK_TARGET_PREFIX}${exam.id}`),
        ];
        if (state.filterTheme !== 'All' && !validThemes.includes(state.filterTheme)) {
          state.filterTheme = 'All';
        }
      }
      void reloadFeed();
      return;
    }

    if (select.id === 'filter-theme') {
      state.filterTheme = select.value as AdminState['filterTheme'];
      void reloadFeed();
      return;
    }

    if (select.id === 'mock-mgr-subject') {
      state.mockManagerSubject = select.value as Subject;
      resetMockForm();
      render();
      return;
    }

    if (select.id === 'theme-mgr-subject') {
      state.themeManagerSubject = select.value as Subject;
      render();
      return;
    }
  });

  /** Hands over to the question form, aimed at this exam, with the library filtered to its questions. */
  function startMockQuestions(exam: MockExam): void {
    const target = `${MOCK_TARGET_PREFIX}${exam.id}`;
    state.mockManagerOpen = false;
    state.sidebarTab = 'single';
    state.editingId = null;
    state.filterSubject = exam.subject;
    state.filterTheme = target;
    render();
    void reloadFeed();
    const form = root.querySelector<HTMLFormElement>('#question-form');
    if (form) {
      fillQuestionForm(form, { ...defaultQuestionForm, subject: exam.subject, theme: target });
      form.closest<HTMLElement>('.admin-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      form.querySelector<HTMLTextAreaElement>('textarea[name="question_text"]')?.focus({ preventScroll: true });
    }
    showToast(`Adding questions to "${exam.title}"`, 'info');
  }

  let lastPressTarget: EventTarget | null = null;
  root.addEventListener('mousedown', (event) => {
    lastPressTarget = event.target;
  });

  root.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    // A drag that starts inside the dialog (e.g. selecting text) and ends on the backdrop is not a backdrop click.
    const pressedOn = lastPressTarget;
    lastPressTarget = null;
    const backdropClick = pressedOn === null || pressedOn === target;

    if (target.classList.contains('mock-modal-backdrop')) {
      if (backdropClick) {
        state.mockManagerOpen = false;
        render();
      }
      return;
    }

    if (target.classList.contains('theme-modal-backdrop') && backdropClick) {
      state.themeManagerOpen = false;
      render();
      return;
    }

    const action = target.closest<HTMLElement>('[data-action]');
    if (!action) {
      return;
    }

    if (action.dataset.action === 'switch-analytics-range') {
      const range = action.dataset.range as AnalyticsTimeRange | undefined;
      if (range && state.analyticsTimeRange !== range) {
        state.analyticsTimeRange = range;
        state.analyticsView = readCachedAnalytics(range); // never show another range's numbers under this range's label
        state.analyticsLoading = true;
        updateTelemetry();
        void loadAnalytics().then(updateTelemetry);
      }
      return;
    }

    if (action.dataset.action === 'refresh-analytics') {
      state.analyticsLoading = true;
      updateTelemetry();
      void loadAnalytics().then(updateTelemetry);
      return;
    }

    if (action.dataset.action === 'toggle-subject-breakdown') {
      state.showSubjectBreakdown = !state.showSubjectBreakdown;
      updateTelemetry();
      return;
    }

    if (action.dataset.action === 'retry-questions') {
      void loadQuestionsPage(state.questions.length > 0 ? 'more' : 'reset', true);
      return;
    }

    if (action.dataset.action === 'open-links-manager') {
      openLinksManager((message, type) => showToast(message, type));
      return;
    }

    if (action.dataset.action === 'open-acs-manager') {
      openAcsManager((message, type) => showToast(message, type));
      return;
    }

    if (action.dataset.action === 'open-theme-manager') {
      state.themeManagerOpen = true;
      state.mockManagerOpen = false;
      render();
      return;
    }

    if (action.dataset.action === 'open-mock-manager') {
      state.mockManagerOpen = true;
      state.themeManagerOpen = false;
      resetMockForm();
      render();
      root.querySelector<HTMLElement>('#mock-mgr-subject')?.focus();
      return;
    }

    if (action.dataset.action === 'close-mock-manager') {
      state.mockManagerOpen = false;
      render();
      return;
    }

    if (action.dataset.action === 'edit-mock') {
      const exam = getMockExam(action.dataset.id);
      if (!exam || state.mockSaving) {
        return;
      }
      state.mockManagerSubject = exam.subject;
      state.mockEditingId = exam.id;
      state.mockDraft = mockDraftFromExam(exam);
      render();
      focusMockTitle();
      root.querySelector<HTMLElement>('#mock-form-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    if (action.dataset.action === 'add-mock-questions') {
      const exam = getMockExam(action.dataset.id);
      if (!exam || state.mockSaving) {
        return;
      }
      startMockQuestions(exam);
      return;
    }

    if (action.dataset.action === 'cancel-edit-mock') {
      resetMockForm();
      render();
      focusMockTitle();
      return;
    }

    if (action.dataset.action === 'delete-mock') {
      const exam = getMockExam(action.dataset.id);
      if (!exam || state.mockSaving) {
        return;
      }
      const ownCount = countOwnQuestions(state.questionCounts ?? [], exam.id);
      const ownNote = ownCount > 0 ? ` Its ${ownCount} own ${ownCount === 1 ? 'question' : 'questions'} will be deleted too.` : '';
      if (!window.confirm(`Delete the mock exam "${exam.title}"? Students will no longer see it.${ownNote}`)) {
        return;
      }
      void deleteMockExam(exam.id).then(
        () => {
          // The database deletes the exam's own questions with it; mirror that in the counts and the list.
          const wasListed = state.questions.some((question) => question.mock_exam_id === exam.id);
          const wasFiltered = state.filterTheme === `${MOCK_TARGET_PREFIX}${exam.id}`;
          if (state.questionCounts) state.questionCounts = removeExamFromCounts(state.questionCounts, exam.id);
          if (wasFiltered) {
            state.filterTheme = 'All';
          }
          if (state.mockEditingId === exam.id) {
            resetMockForm();
          }
          showToast('Mock exam deleted', 'success');
          render();
          if (wasListed || wasFiltered) void reloadFeed();
        },
        (err: unknown) => {
          showToast(err instanceof Error ? err.message : 'Mock exam was not deleted.', 'error');
        },
      );
      return;
    }

    if (action.dataset.action === 'mock-themes-upto') {
      if (state.mockDraft.after_theme <= 0) {
        showToast('This position is above Theme 1, so there are no earlier themes to select.', 'info');
        return;
      }
      setMockSourceThemes(themes.slice(0, state.mockDraft.after_theme));
      return;
    }

    if (action.dataset.action === 'mock-themes-all') {
      setMockSourceThemes(themes);
      return;
    }

    if (action.dataset.action === 'mock-themes-clear') {
      setMockSourceThemes([]);
      return;
    }

    if (action.dataset.action === 'close-theme-manager') {
      state.themeManagerOpen = false;
      render();
      return;
    }

    if (action.dataset.action === 'switch-sidebar-tab') {
      const targetTab = action.dataset.tab as 'single' | 'bulk' | undefined;
      if (!targetTab) {
        return;
      }

      state.sidebarTab = targetTab;
      root.querySelectorAll<HTMLElement>('.sidebar-tab-btn').forEach((btn) => {
        const isTarget = btn.dataset.tab === targetTab;
        btn.classList.toggle('active', isTarget);
        btn.setAttribute('aria-selected', String(isTarget));
      });

      const singlePanel = root.querySelector<HTMLElement>('#sidebar-tab-single');
      const bulkPanel = root.querySelector<HTMLElement>('#sidebar-tab-bulk');
      if (singlePanel) singlePanel.classList.toggle('active', targetTab === 'single');
      if (bulkPanel) bulkPanel.classList.toggle('active', targetTab === 'bulk');
      return;
    }

    if (action.dataset.action === 'bulk-import-template') {
      const sample = `{
  "questions": [
    {
      "subject": "Quantitative Methods",
      "theme": "Theme 1",
      "question_text": "What is 2 + 2?",
      "options": ["3", "4", "5", "6"],
      "correct_index": 1,
      "explanation": "2 + 2 equals 4."
    },
    {
      "subject": "Academic Communication Skills",
      "theme": "Theme 2",
      "question_text": "Which sentence is formal?",
      "options": ["Hey, what up?", "Please find the report attached.", "Gonna send it later.", "See ya."],
      "correct_index": 1,
      "explanation": "Formal communication uses polite and professional wording."
    },
    {
      "subject": "Professional Skills & Employability",
      "theme": "Theme 3",
      "question_text": "Which is a strong teamwork skill?",
      "options": ["Interrupting others", "Ignoring deadlines", "Active listening", "Avoiding responsibility"],
      "correct_index": 2,
      "explanation": "Active listening helps teams understand each other clearly."
    },
    {
      "subject": "Critical Thinking & Citizenship",
      "theme": "Theme 4",
      "question_text": "What is the best first step when evaluating a claim?",
      "options": ["Accept it immediately", "Check the evidence", "Ignore it", "Repeat it"],
      "correct_index": 1,
      "explanation": "Critical thinking starts by checking the evidence behind the claim."
    },
    {
      "subject": "Introduction to Business and Economics",
      "theme": "Theme 5",
      "question_text": "What does supply usually describe?",
      "options": ["How much consumers want", "How much producers offer", "Only the price", "Only the market size"],
      "correct_index": 1,
      "explanation": "Supply refers to the amount producers are willing to offer at a given price."
    },
    {
      "subject": "Math for Eco",
      "theme": "Theme 1",
      "question_text": "What is the derivative of f(x) = x^2 with respect to x?",
      "options": ["x", "2x", "x^2", "2"],
      "correct_index": 1,
      "explanation": "Using the power rule, the derivative of x^2 is 2x."
    },
    {
      "subject": "Exploring Economics",
      "theme": "Theme 1",
      "question_text": "What does GDP stand for in macroeconomics?",
      "options": ["Gross Domestic Product", "General Demand Process", "Global Development Plan", "Gross Deposit Profit"],
      "correct_index": 0,
      "explanation": "GDP stands for Gross Domestic Product."
    },
    {
      "subject": "Contemporary Issues in Global Economy",
      "theme": "Theme 1",
      "question_text": "What is globalization primarily characterized by?",
      "options": ["Isolationist policies", "Increased international integration and trade", "Fixed currency standards only", "Reduction in digital communication"],
      "correct_index": 1,
      "explanation": "Globalization involves increased international flow of trade, capital, information, and people."
    },
    {
      "subject": "Financial Accounting",
      "theme": "Theme 1",
      "question_text": "What is the fundamental accounting equation?",
      "options": ["Assets = Liabilities + Equity", "Assets = Liabilities - Equity", "Revenue = Expenses + Profit", "Net Income = Dividends + Retained Earnings"],
      "correct_index": 0,
      "explanation": "The fundamental accounting equation is Assets = Liabilities + Equity."
    },
    {
      "subject": "Fundamentals of Statistics",
      "theme": "Theme 1",
      "question_text": "What is the measure of the spread or dispersion of a dataset relative to its mean?",
      "options": ["Mean", "Median", "Standard deviation", "Mode"],
      "correct_index": 2,
      "explanation": "Standard deviation measures the spread or dispersion of data values relative to their mean."
    },
    {
      "subject": "Essentials of Economics",
      "theme": "Theme 1",
      "question_text": "What does opportunity cost represent?",
      "options": ["The monetary price paid for a good", "The value of the next best alternative forgone", "The total accounting cost incurred", "The sunk cost of past investments"],
      "correct_index": 1,
      "explanation": "Opportunity cost is the value of the next best alternative forgone when making a decision."
    }
  ]
}`;
      const blob = new Blob([sample], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'sample-questions.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      return;
    }

    if (action.dataset.action === 'sign-out') {
      const btn = action as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = 'Signing out...';
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (key && (key.startsWith('sb-') || key.includes('supabase.auth'))) {
            localStorage.removeItem(key);
          }
        }
      } catch {
        // ignore
      }
      void supabase.auth.signOut().then(() => {
        state.phase = 'login';
        state.userEmail = null;
        state.editingId = null;
        state.sidebarTab = 'single';
        state.error = null;
        render();
      });
      return;
    }

    if (action.dataset.action === 'delete-question') {
      const id = action.dataset.id;
      if (!id) {
        return;
      }

      const questionIndex = state.questions.findIndex((q) => q.id === id);
      if (questionIndex === -1) {
        return;
      }
      const deletedQuestion = state.questions[questionIndex];

      const card = root.querySelector<HTMLElement>(`[data-card-id="${id}"]`) || action.closest<HTMLElement>('.question-card-item');
      if (card) {
        card.classList.add('is-deleting');
      }

      state.questions.splice(questionIndex, 1);

      if (state.editingId === id) {
        state.editingId = null;
        const form = root.querySelector<HTMLFormElement>('#question-form');
        if (form) {
          form.reset();
          fillQuestionForm(form, defaultQuestionForm);
        }
        const formTitle = root.querySelector<HTMLElement>('#form-title');
        if (formTitle) formTitle.textContent = 'Add Question';
        const formSubtitle = root.querySelector<HTMLElement>('#form-subtitle');
        if (formSubtitle) formSubtitle.textContent = 'Create a single question with options';
        const submitBtn = form?.querySelector<HTMLButtonElement>('#btn-submit-question');
        if (submitBtn) submitBtn.textContent = 'Add question';
        const cancelBtn = root.querySelector<HTMLElement>('#btn-cancel-edit');
        if (cancelBtn) cancelBtn.style.display = 'none';
      }

      if (state.questionTotal !== null) state.questionTotal = Math.max(0, state.questionTotal - 1);
      if (state.questionCounts) state.questionCounts = adjustQuestionCounts(state.questionCounts, deletedQuestion, -1);
      updateCounters();

      let isUndone = false;
      let deleteFinished: PromiseLike<boolean> = Promise.resolve(false);
      showToast('Question removed from bank', 'info', {
        label: 'Undo',
        onClick: () => {
          isUndone = true;
          // The delete was already sent, so Undo has to put the question back in the database, not only on screen.
          void deleteFinished.then(async (wasDeleted) => {
            if (!wasDeleted) return;
            const { error } = await supabase.from('questions').insert({
              id: deletedQuestion.id,
              subject: deletedQuestion.subject,
              theme: deletedQuestion.theme,
              ...(deletedQuestion.mock_exam_id ? { mock_exam_id: deletedQuestion.mock_exam_id } : {}),
              question_text: deletedQuestion.question_text,
              options: deletedQuestion.options,
              correct_index: deletedQuestion.correct_index,
              explanation: deletedQuestion.explanation,
              created_at: deletedQuestion.created_at,
            });
            if (error) {
              showToast(`Could not restore the question: ${error.message}`, 'error');
              void reloadFeed();
              void loadQuestionCounts();
            }
          });
          state.questions.splice(questionIndex, 0, deletedQuestion);
          if (state.questionTotal !== null) state.questionTotal += 1;
          if (state.questionCounts) state.questionCounts = adjustQuestionCounts(state.questionCounts, deletedQuestion, 1);
          updateFeedView(state, root);
          const restored = root.querySelector<HTMLElement>(`[data-card-id="${id}"]`);
          if (restored) restored.classList.add('just-restored');
          showToast('Question restored', 'success');
        },
      });

      deleteFinished = supabase
        .from('questions')
        .delete()
        .eq('id', id)
        .then(({ error }) => {
          if (!error) return true;
          if (!isUndone) {
            state.questions.splice(questionIndex, 0, deletedQuestion);
            if (state.questionTotal !== null) state.questionTotal += 1;
            if (state.questionCounts) state.questionCounts = adjustQuestionCounts(state.questionCounts, deletedQuestion, 1);
            updateFeedView(state, root);
            showToast(`Delete failed: ${error.message}`, 'error');
          }
          return false;
        });
      return;
    }

    if (action.dataset.action === 'edit-question') {
      const id = action.dataset.id;
      if (!id) {
        return;
      }

      const question = state.questions.find((item) => item.id === id);
      if (!question) {
        return;
      }

      state.editingId = id;
      state.sidebarTab = 'single';

      root.querySelectorAll<HTMLElement>('.sidebar-tab-btn').forEach((btn) => {
        const isTarget = btn.dataset.tab === 'single';
        btn.classList.toggle('active', isTarget);
        btn.setAttribute('aria-selected', String(isTarget));
      });

      const singlePanel = root.querySelector<HTMLElement>('#sidebar-tab-single');
      const bulkPanel = root.querySelector<HTMLElement>('#sidebar-tab-bulk');
      if (singlePanel) singlePanel.classList.add('active');
      if (bulkPanel) bulkPanel.classList.remove('active');

      root.querySelectorAll('.question-card-item').forEach((item) => item.classList.remove('editing'));
      const card = root.querySelector<HTMLElement>(`[data-card-id="${id}"]`) || action.closest<HTMLElement>('.question-card-item');
      if (card) {
        card.classList.add('editing');
      }

      const form = root.querySelector<HTMLFormElement>('#question-form');
      const formPanel = form?.closest<HTMLElement>('.admin-panel');
      const formTitle = root.querySelector<HTMLElement>('#form-title');
      const formSubtitle = root.querySelector<HTMLElement>('#form-subtitle');
      const submitBtn = form?.querySelector<HTMLButtonElement>('#btn-submit-question');
      const cancelBtn = root.querySelector<HTMLElement>('#btn-cancel-edit');

      if (form) {
        fillQuestionForm(form, questionToForm(question));
        const scrollable = form.querySelector<HTMLElement>('.panel-form-scrollable');
        if (scrollable) {
          scrollable.scrollTop = 0;
        }
      }
      if (formTitle) {
        formTitle.innerHTML = `Edit Question <span class="edit-mode-badge">Editing</span>`;
      }
      if (formSubtitle) {
        formSubtitle.textContent = 'Updating existing syllabus item';
      }
      if (submitBtn) {
        submitBtn.textContent = 'Save changes';
      }
      if (cancelBtn) {
        cancelBtn.style.display = 'inline-flex';
      }
      if (formPanel) {
        formPanel.classList.remove('editing-focus');
        void formPanel.offsetWidth;
        formPanel.classList.add('editing-focus');
        formPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }

      form?.querySelector<HTMLTextAreaElement>('textarea[name="question_text"]')?.focus();
      return;
    }

    if (action.dataset.action === 'cancel-edit') {
      state.editingId = null;

      root.querySelectorAll('.question-card-item').forEach((item) => item.classList.remove('editing'));

      const form = root.querySelector<HTMLFormElement>('#question-form');
      const formTitle = root.querySelector<HTMLElement>('#form-title');
      const formSubtitle = root.querySelector<HTMLElement>('#form-subtitle');
      const submitBtn = form?.querySelector<HTMLButtonElement>('#btn-submit-question');
      const cancelBtn = root.querySelector<HTMLElement>('#btn-cancel-edit');

      if (form) {
        form.reset();
        fillQuestionForm(form, defaultQuestionForm);
        const scrollable = form.querySelector<HTMLElement>('.panel-form-scrollable');
        if (scrollable) {
          scrollable.scrollTop = 0;
        }
      }
      if (formTitle) {
        formTitle.textContent = 'Add Question';
      }
      if (formSubtitle) {
        formSubtitle.textContent = 'Create a single question manually with options';
      }
      if (submitBtn) {
        submitBtn.textContent = 'Add question';
      }
      if (cancelBtn) {
        cancelBtn.style.display = 'none';
      }
      return;
    }
  });

  root.addEventListener('input', (event) => {
    const input = event.target as HTMLInputElement | null;
    const mockForm = input?.closest<HTMLFormElement>('#mock-exam-form');
    if (mockForm) {
      syncMockDraft(mockForm);
      refreshMockHint();
      return;
    }

    if (!input || input.id !== 'filter-search') {
      return;
    }

    state.searchTerm = input.value;
    // Searching is done by the database; wait for a pause in typing so it asks once, not once per key.
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      if (normalizeSearchTerm(state.searchTerm) !== appliedSearch) void reloadFeed();
    }, 280);
  });

  root.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      const activeEl = document.activeElement;
      if (activeEl && activeEl.closest('#question-form')) {
        event.preventDefault();
        const form = root.querySelector<HTMLFormElement>('#question-form');
        if (form) {
          form.requestSubmit();
        }
      }
    }
  });
}
