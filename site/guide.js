// Guide enhancements: copy buttons, a collapsed contents list on small screens and the contents highlight.
// Without JavaScript the page is complete: every command is selectable text and every link works.
const announcer = Object.assign(document.createElement('p'), { className: 'sr-only' });
announcer.setAttribute('role', 'status');
document.body.append(announcer);

for (const block of document.querySelectorAll('.cmd')) {
  if (!navigator.clipboard) break;
  const button = Object.assign(document.createElement('button'), { type: 'button' });
  const example = block.querySelector('pre').getAttribute('aria-label');
  const label = (text) => {
    button.textContent = text;
    button.setAttribute('aria-label', `${text} “${example}”`);
  };
  label('Copy');
  button.addEventListener('click', async () => {
    let copied = true;
    try {
      await navigator.clipboard.writeText(block.querySelector('code').textContent);
    } catch {
      copied = false;
    }
    label(copied ? 'Copied' : 'Select the text');
    announcer.textContent = copied ? 'Copied to clipboard' : 'Copy failed; select the text instead';
    setTimeout(() => {
      label('Copy');
    }, 1600);
  });
  block.append(button);
}

// The contents list is a sidebar on wide screens and a closed disclosure above the tasks on narrow ones.
const contents = document.querySelector('.toc details');
contents.closest('nav').classList.add('is-enhanced');
const narrow = globalThis.matchMedia('(max-width: 1100px)');
const fit = () => {
  contents.open = !narrow.matches;
};
fit();
narrow.addEventListener('change', fit);
contents.addEventListener('click', (event) => {
  if (narrow.matches && event.target.closest('a')) contents.open = false;
});

contents.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !narrow.matches || !contents.open) return;
  contents.open = false;
  contents.querySelector('summary').focus();
});

// Mark the task being read.
const links = new Map([...document.querySelectorAll('.toc a')].map((link) => [link.hash.slice(1), link]));
if ('IntersectionObserver' in globalThis) {
  const spy = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        for (const link of links.values()) link.removeAttribute('aria-current');
        links.get(entry.target.id)?.setAttribute('aria-current', 'true');
      }
    },
    { rootMargin: '-10% 0px -75% 0px' },
  );
  for (const id of links.keys()) {
    const task = document.getElementById(id);
    if (task) spy.observe(task);
  }
}

// Panel tour. Without this every view is shown in full, one under the other, and a number links to its explanation.
function enhanceTour(tour) {
  const views = [...tour.querySelectorAll('.tour-view')];
  const tabs = Object.assign(document.createElement('div'), { className: 'tour-tabs' });
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Panel views');
  const buttons = views.map((view) => {
    const button = Object.assign(document.createElement('button'), {
      type: 'button',
      id: `${view.id}-tab`,
      textContent: view.querySelector('h4').textContent,
    });
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', view.id);
    view.setAttribute('role', 'tabpanel');
    view.setAttribute('aria-labelledby', button.id);
    tabs.append(button);
    return button;
  });
  const show = (index) => {
    for (const [position, view] of views.entries()) {
      view.hidden = position !== index;
      buttons[position].setAttribute('aria-selected', String(position === index));
      buttons[position].tabIndex = position === index ? 0 : -1;
    }
  };
  function activate(index) {
    show(index);
    // Moving the tab list on focus would move the button out from under a tap before the click.
    if (narrow.matches) tabs.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
  for (const [index, button] of buttons.entries()) button.addEventListener('click', () => activate(index));
  tabs.addEventListener('keydown', (event) => {
    const current = buttons.indexOf(document.activeElement);
    const next = {
      ArrowRight: (current + 1) % buttons.length,
      ArrowLeft: (current + buttons.length - 1) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    activate(next);
    buttons[next].focus();
  });
  tour.prepend(tabs);
  tour.classList.add('is-tabbed');

  const parts = new Map();
  for (const view of views) {
    const caption = view.querySelector('.tour-caption');
    const spots = [...view.querySelectorAll('.spot')];
    const items = [...view.querySelectorAll('.tour-legend > li')];
    const select = (index) => {
      for (const [position, spot] of spots.entries()) {
        spot.classList.toggle('is-on', position === index);
        items[position].classList.toggle('is-on', position === index);
      }
      const number = Object.assign(document.createElement('span'), { className: 'n', textContent: index + 1 });
      caption.replaceChildren(number, ...items[index].cloneNode(true).childNodes);
    };
    caption.hidden = false;
    caption.setAttribute('aria-live', 'polite');
    // The first real use stops the pulse that marks the chips as controls.
    const use = (index) => {
      tour.classList.add('is-used');
      select(index);
    };
    for (const [index, spot] of spots.entries()) {
      parts.set(items[index].id, () => {
        show(views.indexOf(view));
        select(index);
      });
      spot.addEventListener('click', (event) => {
        event.preventDefault();
        use(index);
      });
      spot.addEventListener('mouseenter', () => use(index));
      spot.addEventListener('focus', () => use(index));
      items[index].addEventListener('mouseenter', () => use(index));
      items[index].addEventListener('click', () => use(index));
    }
    select(0);
  }
  function followFragment() {
    const id = location.hash.slice(1);
    if (parts.has(id)) parts.get(id)();
    else {
      const index = views.findIndex((view) => view.id === id);
      if (index >= 0) show(index);
    }
  }
  show(0);
  followFragment();
  globalThis.addEventListener('hashchange', followFragment);
}

for (const tour of document.querySelectorAll('.tour')) enhanceTour(tour);
