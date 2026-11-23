import { isSupabaseConfigured, supabase } from './supabase';
import { clearNode, escapeHtml, formatDuration, formatPercent, shuffle, uid } from './dom';
import { renderMathText } from './math';
import {
  cifsSubjects,
  getMockExam,
  getQuizThemeTitle,
  getSubjectAliases,
  getSubjectOutline,
  level4Subjects,
  level5Subjects,
  getSubjectLevel,
  isLinkSubject,
  linkSubjects,
  passPercent,
  quizLength,
  subjectShortName,
  subjects,
  themes,
} from './constants';
import { initThemeTitles, syncThemeTitlesFromRemote } from './themeTitles';
import { initThemeNotes, syncThemeNotesFromRemote } from './themeNotes';
import { initMockExams, syncMockExamsFromRemote } from './mockExams';
import { describeCoverage, pickMockQuestions } from './mockExam';
import { readLocal, readSession, writeLocal, writeSession } from './storage';
import { trackQuizStart, trackQuizComplete } from './telemetry';
import { scrollToTop } from './smoothScroll';
import { ACS_SUBJECT, isAcsKind, isAcsPosition, type AcsKind } from './acsModel';
import { initAcs, getAcsItem, syncAcsFromRemote } from './acs';
import { mountAcsDetail, renderAcsDetail, renderAcsItemList } from './acsView';
import { getSubjectLink, initSubjectLinks, syncSubjectLinksFromRemote } from './subjectLinks';
import type { AnswerReview, MockExam, Question, ResultRow, Subject, Theme } from './types';

export type QuizLevel = 'CIFS' | 'Level 4' | 'Level 5';

/** Which screen a browser-history entry stands for, so Back moves one step at a time. */
type QuizHistoryStep = 'subjects' | 'themes' | 'acs-section' | 'acs-item' | 'quiz';

interface QuizHistoryState {
  quizStep: QuizHistoryStep;
  subject?: Subject;
  /** Academic Communication Skills only: which section / item the entry shows. */
  acsKind?: AcsKind;
  acsPosition?: number;
}

/** How many history entries a step sits above the subject list (so Back and the in-app buttons can walk down). */
const STEP_DEPTH: Record<QuizHistoryStep, number> = { subjects: 0, themes: 1, 'acs-section': 1, 'acs-item': 2, quiz: 2 };

interface AcsLocation {
  kind: AcsKind | null;
  position: number | null;
}

interface QuizConfig {
  subject: Subject;
  theme: Theme;
  /** Set for mock exam attempts; `theme` is then only a placeholder. */
  mockExamId?: string;
}

type QuizPhase = 'setup' | 'loading' | 'question' | 'review' | 'results' | 'error';

export class InsufficientQuestionsError extends Error {
  readonly subject: Subject;
  readonly theme: Theme;
  readonly availableCount: number;
  readonly requiredCount: number;
  readonly mockExamTitle?: string;

  constructor(
    subject: Subject,
    theme: Theme,
    availableCount: number,
    requiredCount: number,
    mockExamTitle?: string,
  ) {
    super(
      mockExamTitle
        ? `Questions for ${subject} (Mock Exam: ${mockExamTitle}) are currently being prepared.`
        : `Questions for ${subject} (${theme}) are currently being prepared.`,
    );
    this.name = 'InsufficientQuestionsError';
    this.subject = subject;
    this.theme = theme;
    this.availableCount = availableCount;
    this.requiredCount = requiredCount;
    this.mockExamTitle = mockExamTitle;
  }
}

class MockExamUnavailableError extends Error {
  constructor() {
    super('This mock exam is no longer available.');
    this.name = 'MockExamUnavailableError';
  }
}

interface QuizState {
  phase: QuizPhase;
  config: QuizConfig | null;
  selectedLevel: QuizLevel;
  selectedSubject: Subject | null;
  /** Academic Communication Skills: the open section and item (null while on the section / subject list). */
  acsKind: AcsKind | null;
  acsPosition: number | null;
  userId: string | null;
  questions: Question[];
  currentIndex: number;
  selectedIndex: number | null;
  review: AnswerReview | null;
  score: number;
  startedAt: number | null;
  error: string | null;
  errorKind?: 'insufficient' | 'connection' | 'generic';
  errorSubject?: Subject;
  errorTheme?: Theme;
  errorMockTitle?: string;
  /** Overrides the default copy of the generic error screen (e.g. a deleted mock exam). */
  errorNotice?: string;
  /** The mock exam being attempted, kept so its title survives the exam being edited or deleted mid-quiz. */
  mockExam: MockExam | null;
  result: ResultRow | null;
  history: ResultRow[];
  busy: boolean;
}

const activeConfigKey = 'last-config';
const questionCachePrefix = 'question-pool:';
const poolCacheTtlMs = 1000 * 60 * 60 * 8;
const historyStorageKey = 'history';

function loadHistory(): ResultRow[] {
  return readLocal<ResultRow[]>(historyStorageKey) ?? [];
}

function saveHistoryResult(result: ResultRow): ResultRow[] {
  const existing = loadHistory();
  const updated = [result, ...existing.filter((item) => item.id !== result.id)].slice(0, 10);
  writeLocal(historyStorageKey, updated);
  return updated;
}

function defaultConfig(): QuizConfig {
  return {
    subject: subjects[0],
    theme: themes[0],
  };
}

function getQuestionCacheKey(subject: Subject, theme: Theme): string {
  return `${questionCachePrefix}${subject}::${theme}`;
}

// Includes the exam's themes and size, so editing an exam never serves a stale pool.
function getMockQuestionCacheKey(subject: Subject, exam: MockExam): string {
  return `${questionCachePrefix}mock::${subject}::${exam.id}::${exam.source_themes.join(',')}::${exam.question_count}`;
}

function mockLabel(title?: string | null): string {
  if (!title) return 'Mock Exam';
  // Avoid "Mock Exam: Mock Exam 1" when the admin already put it in the title.
  return /mock/i.test(title) ? title : `Mock Exam: ${title}`;
}

/** Topic label for a stored attempt; old rows without mock fields fall through to the theme. */
function resultTopicLabel(item: ResultRow): string {
  if (item.mock_exam_id) {
    return mockLabel(item.mock_exam_title ?? getMockExam(item.mock_exam_id)?.title);
  }
  const themeTitle = getQuizThemeTitle(item.subject, item.theme);
  return themeTitle && themeTitle !== item.theme ? `${item.theme}: ${themeTitle}` : item.theme;
}

function loadConfig(): QuizConfig {
  const saved = readSession<QuizConfig>(activeConfigKey);
  if (!saved) {
    return defaultConfig();
  }

  if (saved.subject === ('Foundations of Economics' as Subject)) {
    saved.subject = 'Introduction to Business and Economics';
  }

  if (!subjects.includes(saved.subject) || !themes.includes(saved.theme)) {
    return defaultConfig();
  }

  if (typeof saved.mockExamId !== 'string' || !saved.mockExamId) {
    delete saved.mockExamId;
  }

  return saved;
}

function saveConfig(config: QuizConfig): void {
  writeSession(activeConfigKey, config);
}

function getAnonymousSessionUserId(): string {
  const sessionKey = 'pulse-quiz:user-id';
  let id = readSession<string>(sessionKey);
  if (!id) {
    id = uid();
    writeSession(sessionKey, id);
  }
  return id;
}

async function loadQuestionPool(subject: Subject, theme: Theme): Promise<Question[]> {
  const cacheKey = getQuestionCacheKey(subject, theme);
  const cached = readSession<{ createdAt: number; pool: Question[] }>(cacheKey);
  if (cached && Date.now() - cached.createdAt < poolCacheTtlMs && cached.pool.length >= quizLength) {
    return cached.pool;
  }

  const { data, error } = await supabase
    .from('questions')
    .select('id, subject, theme, question_text, options, correct_index, explanation, created_at')
    .in('subject', getSubjectAliases(subject))
    .eq('theme', theme)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  const pool = (data ?? []) as Question[];
  if (pool.length < quizLength) {
    throw new InsufficientQuestionsError(subject, theme, pool.length, quizLength);
  }

  writeSession(cacheKey, { createdAt: Date.now(), pool });
  return pool;
}

async function loadMockQuestionPool(subject: Subject, exam: MockExam): Promise<Question[]> {
  const cacheKey = getMockQuestionCacheKey(subject, exam);
  const cached = readSession<{ createdAt: number; pool: Question[] }>(cacheKey);
  if (cached && Date.now() - cached.createdAt < poolCacheTtlMs && cached.pool.length >= exam.question_count) {
    return cached.pool;
  }

  // The exam's own questions, plus one request per source theme: PostgREST caps a response at
  // 1000 rows, and a single query across many themes could silently drop questions from some.
  const ownRequest = supabase
    .from('questions')
    .select('id, subject, theme, mock_exam_id, question_text, options, correct_index, explanation, created_at')
    .eq('mock_exam_id', exam.id)
    .order('created_at', { ascending: false });

  const themeRequests = exam.source_themes.map((theme) =>
    supabase
      .from('questions')
      .select('id, subject, theme, question_text, options, correct_index, explanation, created_at')
      .in('subject', getSubjectAliases(subject))
      .eq('theme', theme)
      .order('created_at', { ascending: false }),
  );

  const [ownResult, ...themeResults] = await Promise.all([ownRequest, ...themeRequests]);

  const failed = themeResults.find((result) => result.error);
  if (failed?.error) {
    throw new Error(failed.error.message);
  }
  // Before migration 0009 the column does not exist yet: that just means there are no own questions.
  if (ownResult.error && !/mock_exam_id/i.test(ownResult.error.message)) {
    throw new Error(ownResult.error.message);
  }

  const pool = [
    ...((ownResult.error ? [] : ownResult.data ?? []) as Question[]),
    ...themeResults.flatMap((result) => (result.data ?? []) as Question[]),
  ];
  if (pool.length < exam.question_count) {
    throw new InsufficientQuestionsError(
      subject,
      exam.source_themes[0] ?? themes[0],
      pool.length,
      exam.question_count,
      exam.title,
    );
  }

  writeSession(cacheKey, { createdAt: Date.now(), pool });
  return pool;
}

function pickQuizQuestions(pool: Question[]): Question[] {
  return shuffle(pool).slice(0, quizLength);
}

function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}

/** Everything that belongs to a quiz attempt, cleared when the student returns to the lists. */
function idleFields(): Partial<QuizState> {
  return {
    phase: 'setup',
    questions: [],
    currentIndex: 0,
    selectedIndex: null,
    review: null,
    score: 0,
    startedAt: null,
    error: null,
    errorKind: undefined,
    errorSubject: undefined,
    errorTheme: undefined,
    errorMockTitle: undefined,
    errorNotice: undefined,
    result: null,
    busy: false,
    mockExam: null,
    acsKind: null,
    acsPosition: null,
  };
}

export class QuizApp {
  private readonly root: HTMLElement;
  private state: QuizState;
  private readonly handleClick = (event: MouseEvent) => this.onClick(event);
  private readonly handleSubmit = (event: SubmitEvent) => this.onSubmit(event);
  private readonly handlePopState = (event: PopStateEvent) => this.onPopState(event);
  /** Bumped on every navigation so a quiz that was still loading cannot appear over the list. */
  private runToken = 0;
  /** Set when the Exit button (not the browser Back button) is what leaves the quiz: no confirm needed. */
  private skipLeaveConfirm = false;
  /** Stops the audio player and saves the notepad of the Academic Communication Skills page on screen. */
  private disposeAcs: (() => void) | null = null;
  /** What the open ACS item looked like when drawn, to notice when a background refresh changed it. */
  private acsRenderedKey = '';

  constructor(root: HTMLElement) {
    this.root = root;
    const initialConfig = loadConfig();
    const initialLevel: QuizLevel = getSubjectLevel(initialConfig.subject);
    this.state = {
      phase: 'setup',
      config: initialConfig,
      selectedLevel: initialLevel,
      selectedSubject: null,
      acsKind: null,
      acsPosition: null,
      userId: null,
      questions: [],
      currentIndex: 0,
      selectedIndex: null,
      review: null,
      score: 0,
      startedAt: null,
      error: null,
      result: null,
      history: loadHistory(),
      busy: false,
      mockExam: null,
    };
  }

  mount(): void {
    initThemeTitles();
    initMockExams();
    initThemeNotes();
    initAcs();
    initSubjectLinks();
    document.body.classList.remove('quiz-fullscreen');
    this.root.addEventListener('click', this.handleClick);
    this.root.addEventListener('submit', this.handleSubmit);
    window.addEventListener('popstate', this.handlePopState);
    // The page always opens on the subject list. A reload keeps the history entry it was on, so when that
    // was a deeper step, rewind to the subject-list entry instead of leaving stale duplicates behind it.
    const reloadedAt = this.currentStep();
    if (reloadedAt === 'subjects') {
      this.writeStep('subjects', undefined, 'replace');
    } else {
      window.history.go(-STEP_DEPTH[reloadedAt]);
    }
    this.render();
    // A failed mock exam sync (e.g. the table is not created yet) stays silent for students.
    void Promise.all([
      syncThemeTitlesFromRemote().catch(() => false),
      syncMockExamsFromRemote().catch(() => false),
      syncThemeNotesFromRemote().catch(() => false),
      syncAcsFromRemote().catch(() => 'failed' as const),
      syncSubjectLinksFromRemote().catch(() => false),
    ]).then(() => {
      if (this.state.phase !== 'setup') return;
      // An open Academic Communication Skills item holds a playing recording and a notepad being typed in: only
      // redraw it when what it shows has really changed, never for unrelated refreshes.
      const { acsKind, acsPosition } = this.state;
      if (acsKind && acsPosition !== null && this.acsRenderedKey === JSON.stringify(getAcsItem(acsKind, acsPosition))) {
        return;
      }
      this.render();
    });
  }

  destroy(): void {
    this.disposeAcs?.();
    this.disposeAcs = null;
    document.body.classList.remove('quiz-fullscreen');
    this.root.removeEventListener('click', this.handleClick);
    this.root.removeEventListener('submit', this.handleSubmit);
    window.removeEventListener('popstate', this.handlePopState);
    this.runToken += 1;
  }

  private currentStep(): QuizHistoryStep {
    const step = (window.history.state as QuizHistoryState | null)?.quizStep;
    return step === 'themes' || step === 'quiz' || step === 'acs-section' || step === 'acs-item' ? step : 'subjects';
  }

  private writeStep(
    step: QuizHistoryStep,
    subject: Subject | undefined,
    mode: 'push' | 'replace',
    acs?: { kind: AcsKind; position?: number },
  ): void {
    const entry: QuizHistoryState = { quizStep: step, subject, acsKind: acs?.kind, acsPosition: acs?.position };
    const url = window.location.pathname + window.location.search;
    if (mode === 'push') {
      window.history.pushState(entry, '', url);
    } else {
      window.history.replaceState(entry, '', url);
    }
  }

  /** Shows the subject list, a subject's theme list or an ACS page, and clears any quiz in progress. */
  private showStep(
    step: 'subjects' | 'themes' | 'acs-section' | 'acs-item',
    subject?: Subject | null,
    acs: AcsLocation = { kind: null, position: null },
  ): void {
    this.runToken += 1;
    this.skipLeaveConfirm = false;
    document.body.classList.remove('quiz-fullscreen');
    const onSubject = step !== 'subjects';
    const nextSubject = onSubject ? (step === 'themes' ? (subject ?? this.state.config?.subject ?? null) : ACS_SUBJECT as Subject) : null;
    const kind: AcsKind | null = step === 'acs-section' || step === 'acs-item' ? 'listening' : null;
    const position = step === 'acs-item' ? acs.position : null;
    this.setState({
      ...idleFields(),
      selectedSubject: nextSubject,
      acsKind: kind,
      acsPosition: position,
      ...(nextSubject ? { selectedLevel: getSubjectLevel(nextSubject) } : {}),
    });
    scrollToTop();
  }

  /** Browser Back / Forward (and the in-app buttons, which use history.back()) land here. */
  private onPopState(event: PopStateEvent): void {
    if (window.location.pathname !== '/quiz') {
      return;
    }

    const entry = event.state as QuizHistoryState | null;
    let step: QuizHistoryStep = entry?.quizStep ?? 'subjects';
    const phase = this.state.phase;
    // An ACS entry without a valid section / item (a hand-edited history entry) falls back to the screen above it.
    const entryKind = isAcsKind(entry?.acsKind) ? entry?.acsKind : null;
    const entryPosition = isAcsPosition(entry?.acsPosition) ? entry?.acsPosition : null;
    if (step === 'acs-item' && entryPosition === null) step = 'acs-section';

    if (step === 'quiz') {
      // Forward onto a quiz entry that no longer has a quiz behind it: step back to the list instead.
      if (phase === 'setup') {
        window.history.back();
      }
      return;
    }

    const quizRunning = phase === 'question' || phase === 'review';
    if (quizRunning && !this.skipLeaveConfirm && !window.confirm('Leave this quiz? Your progress will be lost.')) {
      // Stay: put the quiz entry back so the next Back asks again.
      this.writeStep('quiz', this.state.config?.subject, 'push');
      return;
    }

    this.showStep(step, entry?.subject, { kind: entryKind, position: entryPosition });
  }

  /** In-app "go back one screen": uses the browser history so Back and the buttons never disagree. */
  private goBackSteps(steps: number, fallback: 'subjects' | 'themes'): void {
    const available = STEP_DEPTH[this.currentStep()];
    if (steps > 0 && available >= steps) {
      window.history.go(-steps);
      return;
    }
    this.showStep(fallback, this.state.config?.subject);
  }

  private setState(next: Partial<QuizState>): void {
    this.state = { ...this.state, ...next };
    this.render();
  }

  private render(): void {
    // Stop any recording and save the notepad before the page is replaced.
    this.disposeAcs?.();
    this.disposeAcs = null;
    clearNode(this.root);

    if (this.state.phase === 'setup') {
      this.root.innerHTML = this.renderSetup();
      this.mountAcsPage();
      return;
    }

    if (this.state.phase === 'loading') {
      this.root.innerHTML = this.renderLoading();
      return;
    }

    if (this.state.phase === 'error') {
      this.root.innerHTML = this.renderError();
      return;
    }

    if (this.state.phase === 'results') {
      this.root.innerHTML = this.renderResults();
      return;
    }

    this.root.innerHTML = this.renderQuiz();
  }

  /** Brings the audio player and notepad of an open ACS item to life (a no-op on every other screen). */
  private mountAcsPage(): void {
    const { acsKind, acsPosition } = this.state;
    if (this.state.selectedSubject !== ACS_SUBJECT || !acsKind || acsPosition === null) return;
    this.acsRenderedKey = JSON.stringify(getAcsItem(acsKind, acsPosition));
    this.disposeAcs = mountAcsDetail(this.root, acsKind, acsPosition);
  }

  /** A subject without quizzes: one button that opens its Notion page in a new tab. */
  private renderLinkSubject(subject: Subject): string {
    const label = linkSubjects[subject] ?? 'Open';
    const url = getSubjectLink(subject);
    const icon =
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="M8 7h8M8 11h6"/></svg>';
    const button = url
      ? `<a class="link-subject-card" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
          <span class="link-subject-icon">${icon}</span>
          <span class="link-subject-text">
            <span class="link-subject-title">${escapeHtml(label)}</span>
            <span class="link-subject-sub">Opens in Notion</span>
          </span>
          <span class="link-subject-arrow" aria-hidden="true">↗</span>
          <span class="visually-hidden">(opens in a new tab)</span>
        </a>`
      : `<div class="link-subject-card is-soon" aria-disabled="true">
          <span class="link-subject-icon">${icon}</span>
          <span class="link-subject-text">
            <span class="link-subject-title">${escapeHtml(label)}</span>
            <span class="link-subject-sub">Coming soon</span>
          </span>
        </div>`;
    return `
      <section class="acs-step">
        <button class="back-link" type="button" data-action="back-subjects">← Choose Another Subject</button>
        <div class="selected-subject-header" id="active-subject-title">${escapeHtml(subject)}</div>
        ${button}
      </section>
    `;
  }

  private renderAcs(): string {
    const { acsKind, acsPosition } = this.state;
    const kind: AcsKind = acsKind ?? 'listening';
    return acsPosition !== null ? renderAcsDetail(kind, acsPosition) : renderAcsItemList(kind);
  }

  private renderSetup(): string {
    if (isLinkSubject(this.state.selectedSubject)) {
      return `<section class="quiz-flow">${this.renderLinkSubject(this.state.selectedSubject as Subject)}</section>`;
    }
    if (this.state.selectedSubject === ACS_SUBJECT) {
      return `<section class="quiz-flow">${this.renderAcs()}</section>`;
    }
    const config = this.state.config ?? defaultConfig();
    const activeSubject = this.state.selectedSubject;
    const currentLevel = this.state.selectedLevel;
    const currentSubjects =
      currentLevel === 'Level 5' ? level5Subjects : currentLevel === 'Level 4' ? level4Subjects : cifsSubjects;

    return `
      <section class="quiz-flow">
        <section id="subject-selection-step" class="subject-step ${activeSubject ? 'is-hidden' : ''}">
          <nav class="level-nav" aria-label="Quiz levels">
            <button class="level-tab ${currentLevel === 'CIFS' ? 'active' : ''}" type="button" data-action="level-select" data-level="CIFS">CIFS</button>
            <button class="level-tab ${currentLevel === 'Level 4' ? 'active' : ''}" type="button" data-action="level-select" data-level="Level 4">Level 4</button>
            <button class="level-tab ${currentLevel === 'Level 5' ? 'active' : ''}" type="button" data-action="level-select" data-level="Level 5">Level 5</button>
            <button class="level-tab locked" type="button" disabled>Level 6 (Locked)</button>
          </nav>
          <div class="subjects-grid">
            ${currentSubjects
              .map(
                (subject) => `
                  <button class="subject-card" type="button" data-action="subject-select" data-subject="${escapeHtml(subject)}" title="${escapeHtml(subject)}">
                    <span class="subject-abbr">${escapeHtml(subjectShortName(subject))}</span>
                    <span class="subject-name">${escapeHtml(subject)}</span>
                  </button>
                `,
              )
              .join('')}
          </div>
        </section>

        <section id="theme-step" class="theme-step ${activeSubject ? 'is-active' : ''}">
          <button class="back-link" type="button" data-action="back-subjects">← Choose Another Subject</button>
          <div class="selected-subject-header" id="active-subject-title">${escapeHtml(activeSubject ?? config.subject)}</div>
          <div class="theme-options">
            ${getSubjectOutline(activeSubject ?? config.subject)
              .map((item) => {
                if (item.kind === 'mock') {
                  const exam = item.exam;
                  return `
                  <div class="theme-item">
                  <button class="theme-btn mock-exam-btn" type="button" data-action="mock-select" data-mock-id="${escapeHtml(exam.id)}">
                    <div class="theme-btn-content">
                      <span class="theme-btn-tag mock-exam-tag">Mock Exam</span>
                      <span class="mock-exam-text">
                        <span class="theme-btn-title">${escapeHtml(exam.title)}</span>
                        <span class="mock-exam-meta">${escapeHtml([describeCoverage(exam.source_themes), `${exam.question_count} questions`].filter(Boolean).join(' · '))}</span>
                      </span>
                    </div>
                    <span class="theme-btn-arrow" aria-hidden="true">→</span>
                  </button>
                  </div>
                `;
                }

                const hasCustomTitle = item.hasCustomTitle;
                return `
                  <div class="theme-item">
                  <button class="theme-btn" type="button" data-action="theme-select" data-theme="${item.theme}">
                    <div class="theme-btn-content">
                      ${hasCustomTitle ? `<span class="theme-btn-tag">${item.theme}</span>` : ''}
                      <span class="theme-btn-title">${escapeHtml(hasCustomTitle ? item.title : item.theme)}</span>
                    </div>
                    <span class="theme-btn-arrow" aria-hidden="true">→</span>
                  </button>
                  ${
                    item.notesUrl
                      ? `<a class="theme-notes-link" href="${escapeHtml(item.notesUrl)}" target="_blank" rel="noopener noreferrer">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="M8 7h8M8 11h6"/></svg>
                          <span>Notes From Lecture</span>
                          <span class="theme-notes-ext" aria-hidden="true">↗</span>
                          <span class="visually-hidden">(opens in a new tab)</span>
                        </a>`
                      : ''
                  }
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>
      </section>
    `;
  }

  private renderLoading(): string {
    const subject = this.state.config?.subject;
    const theme = this.state.config?.theme;
    const themeTitle = subject && theme ? getQuizThemeTitle(subject, theme) : theme;
    const mockExamId = this.state.config?.mockExamId;
    const topicLabel = mockExamId
      ? `${subject ?? 'your'} · ${mockLabel(getMockExam(mockExamId)?.title)}`
      : subject && theme
        ? `${subject} · ${themeTitle && themeTitle !== theme ? `${theme}: ${themeTitle}` : theme}`
        : 'your quiz';
    return `
      <section class="panel centered-shell">
        <div class="spinner" aria-hidden="true"></div>
        <h2>Loading ${escapeHtml(topicLabel)}...</h2>
        <p class="subtle">Preparing questions for your session. Good luck with your practice!</p>
      </section>
    `;
  }

  private renderError(): string {
    if (this.state.errorKind === 'insufficient') {
      const subject = this.state.errorSubject ?? this.state.config?.subject ?? 'This topic';
      const theme = this.state.errorTheme ?? this.state.config?.theme ?? '';
      const themeTitle =
        subject && theme ? getQuizThemeTitle(subject as Subject, theme as Theme) : theme;
      const mockTitle = this.state.errorMockTitle;
      const themePillLabel = mockTitle
        ? mockLabel(mockTitle)
        : themeTitle && themeTitle !== theme
          ? `${theme} (${themeTitle})`
          : theme;

      return `
        <section class="panel centered-shell topic-unavailable-panel">
          <div class="empty-topic-icon" aria-hidden="true">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"></path>
              <path d="M8 7h8"></path>
              <path d="M8 11h5"></path>
              <circle cx="16" cy="18" r="3"></circle>
              <path d="M16 17v1l1 .5"></path>
            </svg>
          </div>
          <div class="eyebrow eyebrow-coming-soon">Topic In Preparation</div>
          <h2 class="unavailable-title">Questions are on the way!</h2>
          <div class="unavailable-topic-pill">
            <span class="topic-pill-subject">${escapeHtml(subject)}</span>
            ${theme || mockTitle ? `<span class="topic-pill-divider">·</span><span class="topic-pill-theme">${escapeHtml(themePillLabel)}</span>` : ''}
          </div>
          <p class="lede unavailable-lede">
            The question bank for this module is currently being finalized and reviewed. Practice questions will be published here soon.
          </p>
          <p class="subtle unavailable-subtle">
            In the meantime, choose another theme or subject to keep practicing!
          </p>
          <div class="button-row unavailable-actions">
            <button class="button primary" type="button" data-action="back-themes">Choose another theme</button>
            <button class="button ghost" type="button" data-action="reset-setup">All subjects</button>
          </div>
        </section>
      `;
    }

    const notice = this.state.errorNotice;
    return `
      <section class="panel centered-shell topic-unavailable-panel">
        <div class="empty-topic-icon" aria-hidden="true">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
        </div>
        <div class="eyebrow eyebrow-coming-soon">Service Notice</div>
        <h2 class="unavailable-title">${notice ? 'Mock exam unavailable' : 'Unable to load questions'}</h2>
        <p class="lede unavailable-lede">
          ${
            notice
              ? escapeHtml(notice)
              : 'We could not reach the question server at this moment. Please check your internet connection or try again shortly.'
          }
        </p>
        <div class="button-row unavailable-actions">
          ${
            notice
              ? '<button class="button primary" type="button" data-action="back-themes">Choose another theme</button>'
              : '<button class="button primary" type="button" data-action="retake">Try again</button>'
          }
          <button class="button ghost" type="button" data-action="reset-setup">${notice ? 'All subjects' : 'Back to subjects'}</button>
        </div>
      </section>
    `;
  }

  private renderQuiz(): string {
    const question = this.state.questions[this.state.currentIndex];
    const subject = this.state.config?.subject;
    const theme = this.state.config?.theme;
    const themeTitle = getQuizThemeTitle(subject, theme);
    // Small label above the title says where the quiz comes from; the title stays modest so the question leads.
    const quizTitle = this.state.mockExam ? this.state.mockExam.title : themeTitle;
    const kicker = [
      subject,
      this.state.mockExam ? 'Mock exam' : theme && themeTitle !== theme ? theme : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return `
      <section class="panel quiz-shell">
        <div class="quiz-topbar-centered">
          <div class="quiz-kicker">${escapeHtml(kicker)}</div>
          <h2 class="quiz-title-centered">${escapeHtml(quizTitle)}</h2>
          <div class="quiz-progress-centered">
            <div class="progress-copy">Question ${this.state.currentIndex + 1} of ${this.state.questions.length}</div>
            <div class="progress-bar" aria-hidden="true"><span style="width: ${(this.state.currentIndex / this.state.questions.length) * 100}%"></span></div>
          </div>
        </div>
        <article class="question-card">
          <div class="question-text">${renderMathText(question.question_text)}</div>
          <div class="options-grid">
            ${question.options
              .map((option, index) => {
                const isSelected = this.state.selectedIndex === index;
                const isCorrect = this.state.review ? index === question.correct_index : false;
                const isWrong = this.state.review ? isSelected && !this.state.review.isCorrect : false;
                const className = [
                  'option',
                  isSelected ? 'selected' : '',
                  isCorrect ? 'correct' : '',
                  isWrong ? 'wrong' : '',
                ]
                  .filter(Boolean)
                  .join(' ');

                return `<button class="${className}" type="button" data-option-index="${index}" ${this.state.review ? 'disabled' : ''}>${renderMathText(option)}</button>`;
              })
              .join('')}
          </div>
          <div class="quiz-actions">
            ${
              this.state.review
                ? `<button class="button primary" type="button" data-action="next-question">${this.state.currentIndex === this.state.questions.length - 1 ? 'Finish quiz' : 'Next question'}</button>`
                : `<button class="button primary" type="button" data-action="submit-answer" ${this.state.selectedIndex === null ? 'disabled' : ''}>Submit answer</button>`
            }
            <button class="button ghost" type="button" data-action="abort-quiz">Exit quiz</button>
          </div>
          ${
            this.state.review
              ? `<div class="feedback ${this.state.review.isCorrect ? 'good' : 'bad'}"><strong>${this.state.review.isCorrect ? 'Correct' : 'Incorrect'}</strong><p>${renderMathText(this.state.review.explanation)}</p></div>`
              : '<p class="subtle">Select one option, then submit to reveal the correct answer immediately.</p>'
          }
        </article>
      </section>
    `;
  }

  private renderResults(): string {
    const result = this.state.result;
    if (!result) {
      return `<section class="panel centered-shell"><h2>No results available.</h2></section>`;
    }

    const verdictClass = result.percent >= passPercent ? 'good' : 'bad';
    const verdict = result.percent >= passPercent ? 'Pass' : 'Needs more work';
    const history = this.state.history && this.state.history.length > 0 ? this.state.history : loadHistory();
    const isMockResult = Boolean(result.mock_exam_id);
    const resultThemeTitle = getQuizThemeTitle(result.subject, result.theme);
    const resultThemeDisplay = isMockResult
      ? resultTopicLabel(result)
      : resultThemeTitle && resultThemeTitle !== result.theme
        ? `${result.theme} (${resultThemeTitle})`
        : result.theme;

    return `
      <section class="results-stack">
        <article class="panel results-banner ${verdictClass}">
          <div class="eyebrow">${isMockResult ? 'Mock exam completed' : 'Quiz completed'}</div>
          <h2>${verdict}</h2>
          <p class="lede">Your attempt for <strong>${escapeHtml(result.subject)}</strong> / <strong>${escapeHtml(resultThemeDisplay)}</strong> is complete.</p>
        </article>

        <section class="results-grid ${history.length <= 1 ? 'single-column' : ''}">
          <article class="panel result-hero ${verdictClass}">
            <div class="result-card-heading">
              <span class="result-badge-label">Current Attempt</span>
              <h3>Performance Summary</h3>
            </div>
            <div class="results-summary">
              <div class="summary-card">
                <span>Score</span>
                <strong>${result.score}/${result.total}</strong>
              </div>
              <div class="summary-card">
                <span>Percent</span>
                <strong>${formatPercent(result.percent)}</strong>
              </div>
              <div class="summary-card">
                <span>Time used</span>
                <strong>${formatDuration(result.time_used_seconds)}</strong>
              </div>
            </div>
            <p class="result-summary-copy">${
              isMockResult
                ? result.percent >= passPercent
                  ? 'Great job! You passed this mock exam.'
                  : 'Keep practicing! You can retake this mock exam or review the themes it covers.'
                : result.percent >= passPercent
                  ? 'Great job! You passed this theme with flying colors.'
                  : 'Keep practicing! You can retake this theme or try another one.'
            }</p>
            <div class="result-actions">
              <button class="button primary" type="button" data-action="retake">Retake quiz</button>
              <div class="result-actions-secondary">
                <button class="button ghost" type="button" data-action="back-themes">Choose another theme</button>
                <button class="button ghost" type="button" data-action="change-subject">All subjects</button>
              </div>
            </div>
          </article>

          ${
            history.length > 1
              ? `
                <article class="panel history-panel">
                  <div class="history-header">
                    <div class="history-title-wrap">
                      <span class="result-badge-label">Your Track Record</span>
                      <h3>Recent Attempts</h3>
                    </div>
                    <span class="history-count-badge">${history.length} attempts</span>
                  </div>
                  <div class="history-list">
                    ${history
                      .map((item) => {
                        const isCurrent = item.id === result.id;
                        const itemVerdict = item.percent >= passPercent ? 'good' : 'bad';
                        const itemThemeDisplay = resultTopicLabel(item);
                        return `
                          <div class="history-item ${isCurrent ? 'current-attempt' : ''}">
                            <div class="history-item-details">
                              <div class="history-item-title">
                                <strong>${escapeHtml(item.subject)}</strong>
                                ${isCurrent ? '<span class="history-current-pill">Latest</span>' : ''}
                              </div>
                              <div class="subtle history-item-meta">
                                ${escapeHtml(itemThemeDisplay)} · ${formatDateTime(item.created_at)} · ${formatDuration(item.time_used_seconds)}
                              </div>
                            </div>
                            <div class="history-score ${itemVerdict}">
                              ${item.score}/${item.total} · ${formatPercent(item.percent)}
                            </div>
                          </div>
                        `;
                      })
                      .join('')}
                  </div>
                </article>
              `
              : ''
          }
        </section>
      </section>
    `;
  }


  private onClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    const optionButton = target.closest<HTMLElement>('[data-option-index]');
    if (optionButton && this.state.phase === 'question' && !this.state.review) {
      this.setState({ selectedIndex: Number(optionButton.dataset.optionIndex) });
      return;
    }

    const actionButton = target.closest<HTMLElement>('[data-action]');
    if (!actionButton) {
      return;
    }

    const action = actionButton.dataset.action;

    if (action === 'level-select') {
      const level = actionButton.dataset.level as QuizLevel | undefined;
      if (level && level !== this.state.selectedLevel) {
        this.setState({
          selectedLevel: level,
          selectedSubject: null,
        });
      }
      return;
    }

    if (action === 'subject-select') {
      const subject = actionButton.dataset.subject as Subject | undefined;
      if (!subject) {
        return;
      }

      // Academic Communication Skills has no themes: it opens straight onto its 8 Listening buttons.
      const isAcs = subject === ACS_SUBJECT;
      if (isAcs) this.writeStep('acs-section', subject, 'push', { kind: 'listening' });
      else this.writeStep('themes', subject, 'push');
      this.setState({
        selectedSubject: subject,
        acsKind: isAcs ? 'listening' : null,
        acsPosition: null,
        config: {
          subject,
          theme: this.state.config?.theme ?? themes[0],
        },
      });
      scrollToTop();
      return;
    }

    if (action === 'acs-item-select') {
      const position = Number(actionButton.dataset.position);
      const kind = this.state.acsKind;
      if (!kind || !isAcsPosition(position)) return;
      this.writeStep('acs-item', ACS_SUBJECT as Subject, 'push', { kind, position });
      this.setState({ acsPosition: position });
      scrollToTop();
      return;
    }

    if (action === 'acs-back') {
      // One step up through the browser history, so the button and the Back key always agree.
      if (this.currentStep() === 'acs-item') {
        window.history.back();
      } else {
        this.showStep('acs-section', ACS_SUBJECT as Subject, { kind: 'listening', position: null });
      }
      return;
    }

    if (action === 'back-subjects') {
      const step = this.currentStep();
      this.goBackSteps(step === 'themes' || step === 'acs-section' ? 1 : 0, 'subjects');
      return;
    }

    if (action === 'theme-select') {
      const theme = actionButton.dataset.theme as Theme | undefined;
      if (!theme) {
        return;
      }

      const subject = this.state.selectedSubject ?? this.state.config?.subject ?? defaultConfig().subject;
      void this.startQuiz({ subject, theme });
      return;
    }

    if (action === 'mock-select') {
      const mockExamId = actionButton.dataset.mockId;
      if (!mockExamId) {
        return;
      }

      const subject = this.state.selectedSubject ?? this.state.config?.subject ?? defaultConfig().subject;
      const theme = getMockExam(mockExamId)?.source_themes[0] ?? themes[0];
      void this.startQuiz({ subject, theme, mockExamId });
      return;
    }

    if (action === 'submit-answer') {
      void this.submitAnswer();
      return;
    }

    if (action === 'next-question') {
      void this.nextQuestion();
      return;
    }

    if (action === 'abort-quiz') {
      this.abortQuiz();
      return;
    }

    if (action === 'retake') {
      void this.startQuiz(this.state.config ?? defaultConfig());
      return;
    }

    if (action === 'back-themes') {
      // From a result or error screen the theme list is one entry back.
      this.goBackSteps(this.currentStep() === 'quiz' ? 1 : 0, 'themes');
      return;
    }

    if (action === 'change-subject' || action === 'reset-setup') {
      // From a result or error screen the subject list is two entries back (quiz -> themes -> subjects).
      this.goBackSteps(this.currentStep() === 'quiz' ? 2 : this.currentStep() === 'themes' ? 1 : 0, 'subjects');
      return;
    }
  }

  private onSubmit(event: SubmitEvent): void {
    const form = event.target as HTMLFormElement | null;
    if (!form || form.id !== 'quiz-setup') {
      return;
    }

    event.preventDefault();
    const formData = new FormData(form);
    const subject = formData.get('subject');
    const theme = formData.get('theme');

    if (typeof subject !== 'string' || typeof theme !== 'string') {
      return;
    }

    void this.startQuiz({ subject: subject as Subject, theme: theme as Theme });
  }

  private async startQuiz(config: QuizConfig): Promise<void> {
    const token = (this.runToken += 1);
    this.skipLeaveConfirm = false;
    // One history entry for the whole attempt: Retake replaces it, so Back is never more than one step from the list.
    this.writeStep('quiz', config.subject, this.currentStep() === 'quiz' ? 'replace' : 'push');
    document.body.classList.add('quiz-fullscreen');
    this.setState({
      phase: 'loading',
      config,
      selectedSubject: config.subject,
      selectedLevel: getSubjectLevel(config.subject),
      error: null,
      errorKind: undefined,
      errorSubject: undefined,
      errorTheme: undefined,
      errorMockTitle: undefined,
      errorNotice: undefined,
      busy: true,
      mockExam: null,
      result: null,
      questions: [],
      currentIndex: 0,
      selectedIndex: null,
      review: null,
      score: 0,
      startedAt: null,
    });

    saveConfig(config);

    if (!isSupabaseConfigured) {
      document.body.classList.remove('quiz-fullscreen');
      this.setState({
        phase: 'error',
        busy: false,
        errorKind: 'connection',
        error:
          'We could not connect to the question bank at this moment. Please check your connection or try again shortly.',
      });
      return;
    }


    try {
      const userId = getAnonymousSessionUserId();
      let mockExam: MockExam | null = null;
      let questions: Question[];
      if (config.mockExamId) {
        // The list may be older than the server (exam edited or deleted since the page loaded), so
        // refresh first. If the refresh fails (offline, table missing) the cached copy is used.
        await syncMockExamsFromRemote().catch(() => false);
        mockExam = getMockExam(config.mockExamId) ?? null;
        if (!mockExam) {
          throw new MockExamUnavailableError();
        }
        const pool = await loadMockQuestionPool(config.subject, mockExam);
        questions = pickMockQuestions(pool, mockExam.question_count);
      } else {
        questions = pickQuizQuestions(await loadQuestionPool(config.subject, config.theme));
      }
      if (token !== this.runToken) {
        return; // The student navigated away while the questions were loading.
      }
      this.state = {
        ...this.state,
        phase: 'question',
        userId,
        mockExam,
        questions,
        currentIndex: 0,
        selectedIndex: null,
        review: null,
        score: 0,
        startedAt: Date.now(),
        error: null,
        errorKind: undefined,
        errorSubject: undefined,
        errorTheme: undefined,
        errorMockTitle: undefined,
        errorNotice: undefined,
        result: null,
        busy: false,
      };
      this.render();
      trackQuizStart(
        config.subject,
        config.theme,
        mockExam ? { id: mockExam.id, title: mockExam.title } : undefined,
      );
    } catch (error) {
      if (token !== this.runToken) {
        return;
      }
      document.body.classList.remove('quiz-fullscreen');
      if (error instanceof InsufficientQuestionsError) {
        this.setState({
          phase: 'error',
          busy: false,
          error: error.message,
          errorKind: 'insufficient',
          errorSubject: error.subject,
          errorTheme: error.theme,
          errorMockTitle: error.mockExamTitle,
        });
      } else if (error instanceof MockExamUnavailableError) {
        this.setState({
          phase: 'error',
          busy: false,
          error: error.message,
          errorKind: 'generic',
          errorNotice: error.message,
        });
      } else {
        this.setState({
          phase: 'error',
          busy: false,
          error: error instanceof Error ? error.message : 'Unable to start quiz.',
          errorKind: 'generic',
        });
      }
    }
  }

  private abortQuiz(): void {
    // The Exit button is an explicit choice, so it does not ask "leave this quiz?" like the browser Back button does.
    this.skipLeaveConfirm = true;
    this.goBackSteps(this.currentStep() === 'quiz' ? 1 : 0, 'themes');
  }

  private async submitAnswer(): Promise<void> {
    if (this.state.selectedIndex === null || this.state.phase !== 'question') {
      return;
    }

    const question = this.state.questions[this.state.currentIndex];
    const isCorrect = this.state.selectedIndex === question.correct_index;
    const review: AnswerReview = {
      selectedIndex: this.state.selectedIndex,
      correctIndex: question.correct_index,
      isCorrect,
      explanation: question.explanation,
    };

    this.setState({
      phase: 'review',
      review,
      score: this.state.score + (isCorrect ? 1 : 0),
    });
  }

  private async nextQuestion(): Promise<void> {
    if (this.state.phase !== 'review') {
      return;
    }

    if (this.state.currentIndex >= this.state.questions.length - 1) {
      await this.finishQuiz('completed');
      return;
    }

    this.setState({
      phase: 'question',
      currentIndex: this.state.currentIndex + 1,
      selectedIndex: null,
      review: null,
    });
  }

  private async finishQuiz(_reason: 'timeout' | 'completed'): Promise<void> {
    if (!this.state.startedAt || !this.state.userId) {
      return;
    }

    const mockExam = this.state.mockExam;
    const result: ResultRow = {
      id: uid(),
      user_id: this.state.userId,
      subject: this.state.config?.subject ?? subjects[0],
      theme: this.state.config?.theme ?? themes[0],
      ...(mockExam ? { mock_exam_id: mockExam.id, mock_exam_title: mockExam.title } : {}),
      score: this.state.score,
      total: this.state.questions.length,
      percent: Math.round((this.state.score / this.state.questions.length) * 100),
      time_used_seconds: Math.max(0, Math.round((Date.now() - this.state.startedAt) / 1000)),
      created_at: new Date().toISOString(),
    };

    const history = saveHistoryResult(result);

    this.state = {
      ...this.state,
      phase: 'results',
      busy: false,
      result,
      history,
    };
    this.render();

    trackQuizComplete(
      {
        subject: result.subject,
        theme: result.theme,
        score: result.score,
        total: result.total,
        timeUsedSeconds: result.time_used_seconds,
      },
      mockExam ? { id: mockExam.id, title: mockExam.title } : undefined,
    );
  }
}

