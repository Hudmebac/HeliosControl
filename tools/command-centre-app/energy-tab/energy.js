/* Energy view: the local inverter service, embedded.
   The service (energy-server.js) serves its own status page at /view, so this
   tab embeds it rather than duplicating the dashboard. A webview has its own
   origin, so the renderer CSP does not apply and the page talks to the energy
   API directly — no IPC, no token handling in the main process. */
import { h } from '../util.js';
import { textInput } from '../ui.js';

const DEFAULT_URL = 'http://127.0.0.1:8484/view';
const URL_KEY = 'helios.energy.url';

function savedUrl() {
  try {
    return localStorage.getItem(URL_KEY) || DEFAULT_URL;
  } catch {
    return DEFAULT_URL;
  }
}

function rememberUrl(url) {
  try {
    localStorage.setItem(URL_KEY, url);
  } catch {
    /* storage blocked: the tab still works for this session */
  }
}

export function render(host) {
  let frame = null;

  const input = textInput(savedUrl(), { placeholder: DEFAULT_URL, spellcheck: 'false' });
  const status = h('div', { class: 'hint' }, 'Loading the local energy service…');

  function mount(url) {
    if (frame) frame.remove();

    frame = document.createElement('webview');
    frame.className = 'embed energy-embed';
    frame.setAttribute('partition', 'helios-embed-energy');
    frame.setAttribute('src', url);
    frame.setAttribute('aria-label', 'Live inverter readings');
    frame.style.width = '100%';
    frame.style.height = '66vh';
    frame.style.marginTop = '10px';

    frame.addEventListener('dom-ready', () => {
      status.textContent = 'Connected to ' + url;
    });
    frame.addEventListener('did-fail-load', (event) => {
      // -3 is an aborted load, which is what pressing Reload causes.
      if (event.errorCode === -3) return;
      status.textContent =
        'Could not load ' + url + '. Is the energy service running? ' +
        'For a dry run: node energy-server.js --mock (from src/main).';
    });

    host.append(frame);
  }

  function load() {
    const url = input.value.trim() || DEFAULT_URL;
    input.value = url;
    rememberUrl(url);
    status.textContent = 'Loading ' + url;
    mount(url);
  }

  host.append(
    h(
      'div',
      { style: { display: 'grid', gap: '6px', marginBottom: '12px' } },
      h('h1', { style: { margin: 0, fontSize: '20px' } }, 'Energy'),
      h(
        'div',
        { class: 'hint' },
        'Live inverter readings from the local energy service on this PC. ' +
          'Reads cost no GivEnergy API calls, and this keeps working when the ' +
          'cloud allowance is spent.'
      )
    ),
    h(
      'div',
      { class: 'row' },
      input,
      h('button', { class: 'ghost small', onclick: load }, 'Load'),
      h('button', { class: 'ghost small', onclick: () => frame && frame.reload() }, 'Reload'),
      h(
        'button',
        {
          class: 'ghost small',
          onclick: () => window.open(input.value.trim() || DEFAULT_URL, '_blank', 'noopener'),
        },
        'Open in browser'
      )
    ),
    status
  );

  mount(input.value);

  return () => {
    if (frame) frame.remove();
  };
}
