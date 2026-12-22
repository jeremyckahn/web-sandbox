import '@xterm/xterm/css/xterm.css';
import './style.css';
import { loadVmAssets, type VmAssets } from './assets';
import { LocalModel, PRESETS, nameOf } from './model';
import { Sandbox } from './sandbox';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

const model = new LocalModel();

// ---- Sandboxes ----

const tabs = $('tabs');
const stage = $('stage');
const newButton = $<HTMLButtonElement>('new');
const open = new Map<Sandbox, HTMLElement>();
let active: Sandbox | undefined;
let count = 0;

function select(sandbox?: Sandbox) {
  active = sandbox;
  for (const [other, tab] of open) {
    other.element.hidden = other !== sandbox;
    tab.querySelector('[role=tab]')!.setAttribute('aria-selected', String(other === sandbox));
  }
  $('empty').hidden = open.size > 0;
  sandbox?.focus();
}

function close(sandbox: Sandbox) {
  const all = [...open.keys()];
  const index = all.indexOf(sandbox);
  open.get(sandbox)!.remove();
  open.delete(sandbox);
  sandbox.destroy();
  if (sandbox === active) select(all[index + 1] ?? all[index - 1]);
}

function spawn(assets: VmAssets) {
  const sandbox = new Sandbox(assets, model.handle);
  const name = `Sandbox ${++count}`;
  const tab = $<HTMLTemplateElement>('tab').content.firstElementChild!.cloneNode(true) as HTMLElement;
  const [selectButton, closeButton] = tab.querySelectorAll('button');
  selectButton!.textContent = name;
  selectButton!.onclick = () => select(sandbox);
  closeButton!.setAttribute('aria-label', `Destroy ${name}`);
  closeButton!.onclick = () => close(sandbox);
  open.set(sandbox, tab);
  tabs.append(tab);
  stage.append(sandbox.element);
  select(sandbox);
  sandbox.open();
  sandbox.focus();
}

// ---- Model ----

const modelButton = $<HTMLButtonElement>('model');
const dialog = $<HTMLDialogElement>('model-dialog');
const form = dialog.querySelector('form')!;
const choices = $('choices');
const customUrl = $<HTMLInputElement>('custom-url');
const file = $<HTMLInputElement>('file');
const confirm = $<HTMLButtonElement>('confirm');
let cachedUrls = new Set<string>();

function renderStatus() {
  const { status } = model;
  modelButton.dataset.state = status.state;
  modelButton.textContent = {
    none: () => 'Choose a model',
    downloading: (s: any) =>
      `Downloading ${s.name}: ${gigabytes(s.loaded)} of ${gigabytes(s.total)}. Cancel`,
    loading: (s: any) => `Loading ${s.name}…`,
    ready: (s: any) => (s.activity ? `${s.name}: ${s.activity}` : s.name),
    error: () => 'Model failed to load',
  }[status.state](status);
  modelButton.disabled = status.state === 'loading';
}

const chosen = () => new FormData(form).get('model') as string;

/** Spells out what pressing the button will do, before anything is fetched. */
function renderChoice() {
  const choice = chosen();
  customUrl.disabled = choice !== 'custom';
  file.disabled = choice !== 'file';
  const url = choice === 'custom' ? customUrl.value : choice;
  const consent = $('consent');
  if (choice === 'file') {
    consent.textContent = 'The file is read from this device. Nothing is downloaded.';
    confirm.textContent = 'Load file';
  } else if (cachedUrls.has(url)) {
    consent.textContent = 'Already on this device. Nothing is downloaded.';
    confirm.textContent = 'Load';
  } else {
    const preset = PRESETS.find((candidate) => candidate.url === url);
    const host = URL.canParse(url) ? new URL(url).host : 'the address above';
    consent.textContent =
      `Your browser will download ${preset ? gigabytes(preset.size) : 'this file'} from ${host} ` +
      'and keep it in this site’s storage. After that the model runs on this device, ' +
      'offline, and your prompts never leave it.' +
      (preset ? ` License: ${preset.license}.` : '');
    confirm.textContent = preset ? `Download ${gigabytes(preset.size)}` : 'Download';
  }
}

async function showModelDialog() {
  cachedUrls = new Set((await model.cached()).map(({ url }) => url));
  const others = [...cachedUrls].filter((url) => !PRESETS.some((preset) => preset.url === url));
  const items = [
    ...PRESETS.map(({ name, url, size }) => ({ name, url, note: gigabytes(size) })),
    ...others.map((url) => ({ name: nameOf(url), url, note: new URL(url).host })),
  ];
  choices.replaceChildren(
    ...items.map(({ name, url, note }, index) => {
      const row = $<HTMLTemplateElement>('choice').content.firstElementChild!.cloneNode(true) as HTMLElement;
      const input = row.querySelector('input')!;
      input.value = url;
      input.checked = index === 0;
      row.querySelector('.name')!.textContent = name;
      row.querySelector('.note')!.textContent = cachedUrls.has(url) ? 'On this device' : note;
      const remove = row.querySelector('button')!;
      remove.hidden = !cachedUrls.has(url);
      remove.setAttribute('aria-label', `Delete ${name} from this device`);
      remove.onclick = async () => {
        await model.remove(url);
        await showModelDialog();
      };
      return row;
    }),
  );
  const { status } = model;
  $('model-error').textContent = status.state === 'error' ? status.message : '';
  renderChoice();
  if (!dialog.open) dialog.showModal();
}

modelButton.onclick = () =>
  model.status.state === 'downloading' ? model.cancelDownload() : void showModelDialog();
$('cancel').onclick = () => dialog.close();
dialog.onclose = () => active?.focus();
form.oninput = renderChoice;
form.onsubmit = (event) => {
  event.preventDefault();
  const choice = chosen();
  if (choice === 'file') void model.loadFile(file.files![0]!);
  else void model.loadUrl(choice === 'custom' ? customUrl.value : choice);
  dialog.close();
};
model.addEventListener('change', renderStatus);

// ---- Start ----

/**
 * The model needs threads, which need the cross-origin isolation headers. The
 * service worker adds them on hosts that can't, and keeps the app available
 * offline. It only takes effect from the next page load, so reload once.
 */
async function registerServiceWorker() {
  if (import.meta.env.DEV) return;
  await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
  await navigator.serviceWorker.ready;
  if (!crossOriginIsolated && !sessionStorage.getItem('reloaded')) {
    sessionStorage.setItem('reloaded', 'yes');
    location.reload();
    await new Promise(() => {});
  }
}

async function start() {
  renderStatus();
  const message = $('message');
  try {
    if (!navigator.serviceWorker || !navigator.storage?.getDirectory) {
      throw new Error('This page needs a current browser and an https:// or localhost address.');
    }
    await registerServiceWorker();
    // Someone who installed the app expects it to keep working offline, so ask
    // the browser not to clear its files when space runs low.
    if (matchMedia('(display-mode: standalone)').matches) void navigator.storage.persist?.();
    const assets = await loadVmAssets((fraction) => {
      message.textContent = `Getting the Linux image: ${Math.floor(fraction * 100)}%`;
    });
    message.textContent = 'No sandboxes are running.';
    newButton.disabled = false;
    newButton.onclick = () => spawn(assets);
    spawn(assets);
  } catch (error) {
    message.textContent = error instanceof Error ? error.message : String(error);
    return;
  }
  await model.restore();
  if (model.status.state === 'none') await showModelDialog();
}

void start();
