// In the Simulator and Canvas shells the sidebar and action disclosures collapse at phone widths.
(() => {
  const sidebar = document.querySelector('.sidebar');
  const topbar = document.querySelector('.topbar');
  const navToggle = document.getElementById('nav-toggle');
  const topToggle = document.getElementById('top-more');
  const menus = [
    { panel: sidebar, toggle: navToggle },
    { panel: topbar, toggle: topToggle },
  ].filter(({ panel, toggle }) => panel && toggle);
  const isOpen = ({ panel, toggle }) => toggle.offsetWidth > 0 && panel.classList.contains('is-open');
  const setOpen = ({ panel, toggle }, open) => {
    panel.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
  };

  for (const menu of menus) {
    menu.toggle.addEventListener('click', () => {
      const open = !isOpen(menu);
      for (const item of menus) setOpen(item, item === menu && open);
    });
  }
  globalThis.addEventListener('hashchange', () => {
    for (const menu of menus) setOpen(menu, false);
  });
  document.addEventListener('focusin', (event) => {
    for (const menu of menus) {
      if (isOpen(menu) && !menu.panel.contains(event.target)) setOpen(menu, false);
    }
  });
  document.addEventListener('click', (event) => {
    for (const menu of menus) {
      if (!isOpen(menu)) continue;
      if (!menu.panel.contains(event.target)) setOpen(menu, false);
      else if (event.target.closest?.('#top-actions a, #top-actions button, #navigation a')) {
        const selectedView = event.target.closest('#navigation a');
        const heading = document.getElementById('view-title');
        setOpen(menu, false);
        if (selectedView?.hash === location.hash && heading) heading.focus();
        else menu.toggle.focus({ preventScroll: true });
      }
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const menu = menus.find((item) => isOpen(item));
    if (!menu) return;
    event.preventDefault();
    setOpen(menu, false);
    menu.toggle.focus({ preventScroll: true });
  });
  document.querySelector('.sim-workspace .skip-link')?.addEventListener('click', (event) => {
    const main = document.getElementById('main');
    if (!main) return;
    event.preventDefault();
    main.focus();
    main.scrollIntoView({ block: 'start' });
  });
})();
