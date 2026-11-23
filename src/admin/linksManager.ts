import { escapeHtml } from '../dom';
import { linkSubjects } from '../constants';
import { getSubjectLink, saveSubjectLink, syncSubjectLinksFromRemote } from '../subjectLinks';
import type { Subject } from '../types';

// "Subject links" dialog: the Notion link behind the single button of each subject that has no quizzes.

type Notify = (message: string, type?: 'success' | 'error' | 'info') => void;

let open = false;

export function openLinksManager(notify: Notify): void {
  if (open) return;
  open = true;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const entries = Object.entries(linkSubjects) as Array<[Subject, string]>;

  const backdrop = document.createElement('div');
  backdrop.className = 'theme-modal-backdrop links-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'links-modal-title');

  const render = (): void => {
    backdrop.innerHTML = `
      <div class="theme-modal-card links-modal-card">
        <div class="theme-modal-header">
          <div>
            <h2 id="links-modal-title">Subject links</h2>
            <p>These subjects have no quizzes: their page is one button that opens the Notion link you set here. Leave a link blank to show "Coming soon".</p>
          </div>
          <button class="theme-modal-close" type="button" data-links-close aria-label="Close">&times;</button>
        </div>
        <form class="theme-modal-body links-modal-body" data-links-form data-lenis-prevent>
          ${entries
            .map(
              ([subject, label], index) => `
                <div class="links-row">
                  <label for="link-input-${index}"><strong>${escapeHtml(subject)}</strong> <span class="links-label">button: “${escapeHtml(label)}”</span></label>
                  <input id="link-input-${index}" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false"
                    data-link-subject="${escapeHtml(subject)}" value="${escapeHtml(getSubjectLink(subject))}" placeholder="https://notion.so/..." />
                </div>
              `,
            )
            .join('')}
          <p class="links-msg" data-links-msg role="status" aria-live="polite"></p>
        </form>
        <div class="theme-modal-footer">
          <button class="button ghost" type="button" data-links-close>Close</button>
          <button class="button primary" type="button" data-links-save>Save links</button>
        </div>
      </div>
    `;
  };

  const close = (): void => {
    document.removeEventListener('keydown', onKey, true);
    backdrop.remove();
    window.siteScroll?.start();
    open = false;
    opener?.focus?.();
  };

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  };

  const save = async (): Promise<void> => {
    const button = backdrop.querySelector<HTMLButtonElement>('[data-links-save]');
    const message = backdrop.querySelector<HTMLElement>('[data-links-msg]');
    if (button) {
      button.disabled = true;
      button.textContent = 'Saving…';
    }
    try {
      for (const input of backdrop.querySelectorAll<HTMLInputElement>('[data-link-subject]')) {
        const subject = input.dataset.linkSubject as Subject;
        if ((input.value.trim() || '') === getSubjectLink(subject)) continue; // unchanged
        input.value = await saveSubjectLink(subject, input.value);
      }
      if (message) {
        message.textContent = 'Saved ✓';
        message.classList.remove('is-error');
      }
      notify('Subject links saved.', 'success');
    } catch (error) {
      const text = error instanceof Error ? error.message : 'The links were not saved.';
      if (message) {
        message.textContent = text;
        message.classList.add('is-error');
      }
      notify(text, 'error');
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = 'Save links';
      }
    }
  };

  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) close();
  });
  backdrop.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target.closest('[data-links-close]')) close();
    else if (target.closest('[data-links-save]')) void save();
  });
  backdrop.addEventListener('submit', (event) => {
    event.preventDefault();
    void save();
  });

  render();
  document.body.appendChild(backdrop);
  document.addEventListener('keydown', onKey, true);
  window.siteScroll?.stop();
  backdrop.querySelector<HTMLInputElement>('[data-link-subject]')?.focus();
  // Show the latest saved links (another admin may have changed them).
  void syncSubjectLinksFromRemote().then((ok) => {
    if (!ok || !open) return;
    for (const input of backdrop.querySelectorAll<HTMLInputElement>('[data-link-subject]')) {
      if (document.activeElement !== input && !input.dataset.edited) input.value = getSubjectLink(input.dataset.linkSubject as Subject);
    }
  });
  backdrop.addEventListener('input', (event) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement) target.dataset.edited = '1';
  });
}
