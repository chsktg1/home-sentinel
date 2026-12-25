const PAGE = 48;
const MAX_REFRESH = 200; // The API's page limit.
const REFRESH_MS = 10_000;

const $ = (id) => document.getElementById(id);
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const percent = (score) => `${(score * 100).toFixed(1)}%`;

let events = [];
let total = 0;
let drawn = '';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function getJson(url) {
  const response = await fetch(url);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

function origin(event) {
  if (event.source === 'webcam') return 'Webcam';
  const name = { video: 'Video file', folder: 'Frame folder', synthetic: 'Generated test' }[event.source];
  return `${name ?? event.source}, ${(event.sourceOffsetMs / 1000).toFixed(1)} s in`;
}

function card(event) {
  const when = time.format(new Date(event.timestamp));
  const button = element('button', 'event');
  button.type = 'button';
  button.dataset.id = event.id;

  const noImage = () => element('span', 'no-image', 'Image missing');
  const frame = event.frames.find(({ role }) => role === 'trigger');
  if (frame) {
    const image = element('img');
    image.src = frame.url;
    image.alt = '';
    image.loading = 'lazy';
    image.addEventListener('error', () => image.replaceWith(noImage()));
    button.append(image);
  } else {
    button.append(noImage());
  }

  const facts = element('span', 'facts');
  facts.append(
    element('span', 'when', when),
    element('span', 'score', `${percent(event.score)} changed`),
    element('span', 'origin', origin(event)),
  );
  button.append(facts);
  button.addEventListener('click', () => openDetail(event));
  const item = element('li');
  item.append(button);
  return item;
}

function draw() {
  $('count').textContent = total === 0 ? '' : `Showing ${events.length} of ${total}`;
  $('more').hidden = events.length >= total;

  // Redraw only on change, so refreshing does not disturb scrolling or focus.
  const key = events.map(({ id }) => id).join() || 'empty';
  if (key === drawn) return;
  drawn = key;
  const focused = document.activeElement?.dataset?.id;
  if (events.length === 0) {
    $('events').replaceChildren(
      element('li', 'empty', 'No motion recorded yet. Run “ingest-test” to add sample events, or “watch” to use the camera.'),
    );
    return;
  }
  $('events').replaceChildren(...events.map(card));
  if (focused) document.querySelector(`[data-id="${focused}"]`)?.focus();
}

function drawWatcher(watcher) {
  const seen = watcher.lastFrameAt && time.format(new Date(watcher.lastFrameAt));
  const text = {
    'never-started': 'Watcher has not been started',
    running: seen ? `Watching. Last frame ${seen}` : 'Watcher is starting',
    stopped: seen ? `Watcher stopped. Last frame ${seen}` : 'Watcher stopped',
    failed: 'Watcher failed. Check its log',
    'not-responding': 'Watcher is not responding',
  }[watcher.state];
  const problem = watcher.state === 'failed' || watcher.state === 'not-responding';
  $('watcher').textContent = text;
  $('watcher').className = `watcher ${watcher.state === 'running' ? 'running' : problem ? 'problem' : ''}`;
}

function openDetail(event) {
  $('detail-title').textContent = time.format(new Date(event.timestamp));
  $('detail-text').textContent = `${percent(event.score)} of the frame changed. ${origin(event)}.`;
  const captions = { previous: 'Just before', trigger: 'Motion detected' };
  const frames = [...event.frames].sort((a) => (a.role === 'previous' ? -1 : 1));
  $('detail-frames').replaceChildren(
    ...frames.map(({ role, url }) => {
      const figure = element('figure');
      const image = element('img');
      image.src = url;
      image.alt = captions[role];
      figure.append(image, element('figcaption', '', captions[role]));
      return figure;
    }),
  );
  $('detail').showModal();
}

async function refresh() {
  try {
    // Refresh the newest events and keep any older ones that were already loaded.
    // Cleanup removes the oldest first, so trimming to the total drops deleted events.
    const size = Math.min(Math.max(events.length, PAGE), MAX_REFRESH);
    const [page, health] = await Promise.all([getJson(`/api/events?limit=${size}`), getJson('/health')]);
    const fresh = new Set(page.events.map(({ id }) => id));
    const older = events.filter(({ id }) => !fresh.has(id));
    events = [...page.events, ...older].slice(0, page.total);
    total = page.total;
    drawWatcher(health.watcher);
    $('message').hidden = true;
    draw();
  } catch (error) {
    $('message').textContent = `Could not load events: ${error.message}. Trying again shortly.`;
    $('message').hidden = false;
  }
}

$('more').addEventListener('click', async () => {
  $('more').disabled = true;
  try {
    const page = await getJson(`/api/events?limit=${PAGE}&offset=${events.length}`);
    const known = new Set(events.map(({ id }) => id));
    events = [...events, ...page.events.filter(({ id }) => !known.has(id))];
    total = page.total;
    draw();
  } catch (error) {
    $('message').textContent = `Could not load older events: ${error.message}.`;
    $('message').hidden = false;
  } finally {
    $('more').disabled = false;
  }
});
$('close').addEventListener('click', () => $('detail').close());

await refresh();
setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
