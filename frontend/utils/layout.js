// Shared page chrome for every signed-in page:
//   - one sidebar menu (same items and order everywhere, current page highlighted)
//   - a menu button + slide-in sidebar on phones
//   - light / dark theme switch (remembered per browser)
//   - the avatar in the header opens the Profile page
// Pages only need <aside class="sidebar"></aside> and this script (after utils/auth.js).
(function () {
  'use strict';

  var NAV = [
    { title: 'Overview', items: [
      { href: '/Dashboard/dashboard.html', icon: 'fa-chart-pie', label: 'Dashboard', match: ['/dashboard'] },
      { href: '/Investment/Investments.html', icon: 'fa-arrow-trend-up', label: 'Investments', match: ['/investment'] },
    ] },
    { title: 'Finance', items: [
      { href: '/MoneyTransfer/moneytransfer.html', icon: 'fa-right-left', label: 'Money Transfer', match: ['/money-transfer'] },
      { href: '/Debts/debts.html', icon: 'fa-hand-holding-dollar', label: 'Debts', match: ['/debts'] },
    ] },
    { title: 'Workspace', items: [
      { href: '/Clients/clients.html', icon: 'fa-users', label: 'Clients', match: ['/clients', '/client-management'] },
      { href: '/Team/team.html', icon: 'fa-people-group', label: 'Team & Payroll', match: ['/team'] },
      { href: '/HR/hr.html', icon: 'fa-id-badge', label: 'HR', match: ['/hr'] },
      { href: '/Inventory/inventory.html', icon: 'fa-boxes-stacked', label: 'Inventory', match: ['/inventory'] },
    ] },
    { title: 'Account', items: [
      { href: '/Profile/profile.html', icon: 'fa-user-gear', label: 'Profile & Security', match: ['/profile', '/account'] },
    ] },
  ];

  var THEME_KEY = 'pennyTheme';

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function setTheme(theme, remember) {
    document.documentElement.setAttribute('data-theme', theme);
    if (remember) {
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) { /* private mode */ }
    }
    var buttons = document.querySelectorAll('#theme-toggle [data-theme-choice]');
    Array.prototype.forEach.call(buttons, function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-theme-choice') === theme ? 'true' : 'false');
    });
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0B0B0D' : '#FFFFFF');
    document.dispatchEvent(new CustomEvent('penny:themechange', { detail: { theme: theme } }));
  }

  function isActive(item) {
    var path = location.pathname.toLowerCase();
    if (path === item.href.toLowerCase()) return true;
    var dir = item.href.split('/')[1].toLowerCase();
    if (path.indexOf('/' + dir + '/') === 0) return true;
    return (item.match || []).some(function (m) { return path === m; });
  }

  function sidebarHtml() {
    var sections = NAV.map(function (section) {
      var links = section.items.map(function (item) {
        var active = isActive(item);
        return '<a href="' + item.href + '" class="menu-item' + (active ? ' active' : '') + '"' +
          (active ? ' aria-current="page"' : '') + '>' +
          '<i class="fas ' + item.icon + '" aria-hidden="true"></i><span>' + item.label + '</span></a>';
      }).join('');
      return '<div class="menu-section"><div class="menu-section-title">' + section.title + '</div>' + links + '</div>';
    }).join('');
    return '' +
      '<div class="sidebar-logo"><a class="logo" href="/Dashboard/dashboard.html" aria-label="Penny Pilot home">' +
        '<div class="logo-icon"><i class="fas fa-coins" aria-hidden="true"></i></div>' +
        '<div class="logo-text">Penny Pilot</div></a></div>' +
      '<nav class="sidebar-menu" aria-label="Main">' + sections + '</nav>' +
      '<div class="logout-container">' +
        '<div class="theme-toggle" id="theme-toggle" role="group" aria-label="Theme">' +
          '<button type="button" data-theme-choice="light" title="White theme" aria-pressed="false">' +
            '<i class="fas fa-sun" aria-hidden="true"></i><span>White</span></button>' +
          '<button type="button" data-theme-choice="dark" title="Black theme" aria-pressed="false">' +
            '<i class="fas fa-moon" aria-hidden="true"></i><span>Black</span></button>' +
        '</div>' +
        '<button type="button" class="logout-btn" id="logout-btn">' +
          '<i class="fas fa-arrow-right-from-bracket" aria-hidden="true"></i><span>Sign Out</span></button>' +
      '</div>';
  }

  function setUpMobileMenu(sidebar) {
    if (!sidebar.id) sidebar.id = 'app-sidebar';
    var toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'mobile-nav-toggle';
    toggle.setAttribute('aria-label', 'Open menu');
    toggle.setAttribute('aria-controls', sidebar.id);
    toggle.setAttribute('aria-expanded', 'false');
    toggle.innerHTML = '<i class="fas fa-bars" aria-hidden="true"></i>';
    var backdrop = document.createElement('div');
    backdrop.className = 'nav-backdrop';
    document.body.appendChild(toggle);
    document.body.appendChild(backdrop);

    function setOpen(open) {
      document.body.classList.toggle('nav-open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
      toggle.innerHTML = '<i class="fas ' + (open ? 'fa-xmark' : 'fa-bars') + '" aria-hidden="true"></i>';
    }
    toggle.addEventListener('click', function () { setOpen(!document.body.classList.contains('nav-open')); });
    backdrop.addEventListener('click', function () { setOpen(false); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') setOpen(false); });
  }

  function linkAvatar() {
    var avatar = document.querySelector('.user-profile');
    if (!avatar || avatar.dataset.linked) return;
    avatar.dataset.linked = '1';
    avatar.setAttribute('role', 'link');
    avatar.setAttribute('tabindex', '0');
    avatar.setAttribute('title', 'Profile & Security');
    avatar.style.cursor = 'pointer';
    var go = function () { location.href = '/Profile/profile.html'; };
    avatar.addEventListener('click', go);
    avatar.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    var user = window.PennyAuth && window.PennyAuth.user;
    var icon = document.getElementById('profile-icon');
    if (icon && user && user.name && !icon.textContent.trim()) icon.textContent = user.name.charAt(0).toUpperCase();
    var tip = document.getElementById('username-tooltip');
    if (tip && user && user.name && !tip.textContent.trim()) tip.textContent = user.name;
    var greeting = document.getElementById('user-name');
    if (greeting && user && user.name && /^(user)?$/i.test(greeting.textContent.trim())) greeting.textContent = user.name;
  }

  function init() {
    var sidebar = document.querySelector('.sidebar');
    if (sidebar) {
      sidebar.innerHTML = sidebarHtml();
      setUpMobileMenu(sidebar);
      document.getElementById('theme-toggle').addEventListener('click', function (e) {
        var choice = e.target.closest('[data-theme-choice]');
        if (choice) setTheme(choice.getAttribute('data-theme-choice'), true);
      });
      setTheme(currentTheme(), false);
    }
    linkAvatar();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
